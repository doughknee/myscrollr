package support

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/accounts"
	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/gofiber/fiber/v2"
	"github.com/redis/go-redis/v9"
)

// anonymousTicketEmail stands in when an account has no verified address. Mail
// to it goes nowhere, which is the point: it is never a client-chosen address.
const anonymousTicketEmail = "anonymous@scrollr.user"

// lookupVerifiedEmail is the account's Logto-verified primary email; a
// variable so tests can answer without a Logto.
var lookupVerifiedEmail = accounts.LogtoPrimaryEmail

// accountTicketEmail is the address an authenticated ticket is filed under:
// the account's verified primary email, never anything the client sent
// (SCROLLR-459 / SB-9: a client-supplied fallback let a case be linked to the
// caller's account with someone else's address, which the AI reply and the
// osTicket thread then went to). When Logto cannot be reached the token's own
// email claim is used, since it comes from the same account; when Logto says
// the account has no email, the ticket is still accepted so staff see it, but
// under the placeholder, so no mail can reach a third party.
func accountTicketEmail(sub, claimEmail string) string {
	email, err := lookupVerifiedEmail(sub)
	if err != nil {
		log.Printf("[Support] verified email lookup failed for %s (using token claim): %v", platform.HashUserSub(sub), err)
		email = claimEmail
	}
	if email == "" {
		return anonymousTicketEmail
	}
	return email
}

// SupportEpoch is the support reset of 25 Sep 2026. Every case opened before
// it was closed that day and is history: the bot does not learn from those
// cases and the operational queue does not list or count them. Staff history
// search can still find them. Old rows stay in the
// table; nothing was deleted.
var SupportEpoch = time.Date(2026, time.September, 25, 0, 0, 0, 0, time.UTC)

// ===== Support ticket types =====

type SupportTicketRequest struct {
	Category         string                 `json:"category"`
	Subject          string                 `json:"subject"`
	Description      string                 `json:"description"`
	WhatWentWrong    string                 `json:"what_went_wrong"`
	ExpectedBehavior string                 `json:"expected_behavior,omitempty"`
	Frequency        string                 `json:"frequency"`
	Priority         string                 `json:"priority,omitempty"`
	Diagnostics      map[string]interface{} `json:"diagnostics,omitempty"`
	Attachments      []TicketAttachment     `json:"attachments,omitempty"`
	Email            string                 `json:"email,omitempty"`
	Name             string                 `json:"name,omitempty"`
	Widget           string                 `json:"widget,omitempty"`
}

type TicketAttachment struct {
	Filename string `json:"filename"`
	MimeType string `json:"mime_type"`
	Data     string `json:"data"`
}

// OSTicketPayload is the wire shape we send to the OS Ticket REST API.
// Exported so the anonymous public handler in handlers_support_public.go
// can reuse the same forwarding helper as the authenticated handler —
// keeping a single source of truth for the upstream contract. Field
// tags are pinned by what OS Ticket expects; do not rename.
type OSTicketPayload struct {
	Name        string                    `json:"name"`
	Email       string                    `json:"email"`
	Subject     string                    `json:"subject"`
	Message     string                    `json:"message"`
	TopicID     string                    `json:"topicId,omitempty"`
	PriorityID  string                    `json:"priorityId,omitempty"`
	Attachments []osTicketAttachmentEntry `json:"attachments,omitempty"`
}

type osTicketAttachmentEntry struct {
	Filename string `json:"name"`
	MimeType string `json:"type"`
	Data     string `json:"data"`
}

// ===== Per-user rate limiting =====
//
// One accepted ticket per user per minute. "Accepted" means we
// successfully pushed it to OS Ticket — if the OS Ticket API or our own
// validation rejects the submission, the user isn't locked out for 60
// seconds. Otherwise a single server-side glitch could silently trap a
// user behind a cooldown they didn't earn.

const (
	supportRatePrefix       = "support:user-rate:"
	supportInFlightPrefix   = "support:user-inflight:"
	supportInFlightTTL      = 30 * time.Second
	supportRateRedisTimeout = 200 * time.Millisecond
)

var (
	supportRateMu    sync.Mutex
	supportRateMap   = make(map[string]time.Time)
	supportRateLimit = 1 * time.Minute
)

// allowedBySupportRateLimit returns true iff the user hasn't submitted
// an accepted ticket within the last `supportRateLimit` window. Does
// NOT record the submission — the caller must call
// `recordSupportSubmission(userID)` AFTER the ticket is accepted by OS
// Ticket. Backed by Redis across replicas with a pruned in-memory fallback.
func allowedBySupportRateLimit(userID string) bool {
	if platform.Rdb != nil {
		ctx, cancel := context.WithTimeout(context.Background(), supportRateRedisTimeout)
		defer cancel()
		raw, err := platform.Rdb.Get(ctx, supportRatePrefix+userID).Result()
		if err == redis.Nil {
			return true
		}
		if err == nil {
			if expNano, perr := strconv.ParseInt(raw, 10, 64); perr == nil {
				return time.Now().UnixNano() >= expNano
			}
			return false
		}
	}

	supportRateMu.Lock()
	defer supportRateMu.Unlock()

	if last, ok := supportRateMap[userID]; ok {
		if time.Since(last) < supportRateLimit {
			return false
		}
		delete(supportRateMap, userID)
	}
	return true
}

// claimSupportSubmissionInFlight acquires an atomic per-user lock while a
// submission is in flight to osTicket so concurrent requests cannot race
// past allowedBySupportRateLimit.
func claimSupportSubmissionInFlight(userID string) (release func(), claimed bool) {
	if platform.Rdb == nil {
		return func() {}, true
	}
	ctx, cancel := context.WithTimeout(context.Background(), supportRateRedisTimeout)
	defer cancel()
	key := supportInFlightPrefix + userID
	ok, err := platform.Rdb.SetNX(ctx, key, "1", supportInFlightTTL).Result()
	if err != nil {
		return func() {}, true
	}
	if !ok {
		return func() {}, false
	}
	return func() {
		dctx, dcancel := context.WithTimeout(context.Background(), supportRateRedisTimeout)
		defer dcancel()
		_ = platform.Rdb.Del(dctx, key).Err()
	}, true
}

// recordSupportSubmission marks the user's most recent accepted
// submission, starting the rate-limit window.
func recordSupportSubmission(userID string) {
	if platform.Rdb != nil {
		ctx, cancel := context.WithTimeout(context.Background(), supportRateRedisTimeout)
		defer cancel()
		exp := strconv.FormatInt(time.Now().Add(supportRateLimit).UnixNano(), 10)
		if err := platform.Rdb.Set(ctx, supportRatePrefix+userID, exp, supportRateLimit).Err(); err == nil {
			return
		}
	}

	supportRateMu.Lock()
	defer supportRateMu.Unlock()
	now := time.Now()
	for k, ts := range supportRateMap {
		if now.Sub(ts) >= supportRateLimit {
			delete(supportRateMap, k)
		}
	}
	supportRateMap[userID] = now
}

// ===== Handler =====

func HandleSubmitSupportTicket(c *fiber.Ctx) error {
	platform.SetCORSHeaders(c)

	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Authentication required",
		})
	}

	if !allowedBySupportRateLimit(userID) {
		return c.Status(fiber.StatusTooManyRequests).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Please wait a minute before submitting another ticket",
		})
	}
	releaseInFlight, claimed := claimSupportSubmissionInFlight(userID)
	if !claimed {
		return c.Status(fiber.StatusTooManyRequests).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "A support ticket submission is already in progress",
		})
	}
	defer releaseInFlight()

	var req SupportTicketRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Invalid request body",
		})
	}

	if strings.TrimSpace(req.WhatWentWrong) == "" && strings.TrimSpace(req.Description) == "" {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Either 'what_went_wrong' or 'description' is required",
		})
	}

	// Determine user identity (email is set by LogtoAuth middleware in c.Locals)
	claimEmail, _ := c.Locals("user_email").(string)
	email := accountTicketEmail(userID, claimEmail)

	name := req.Name
	if name == "" {
		parts := strings.SplitN(email, "@", 2)
		name = parts[0]
	}

	// Build subject
	var subjectPrefix string
	switch req.Category {
	case "feature":
		subjectPrefix = "Feature Request: "
	case "feedback":
		subjectPrefix = "Feedback: "
	case "billing":
		subjectPrefix = "Billing: "
	case "account":
		subjectPrefix = "Account: "
	case "widget":
		w := strings.TrimSpace(req.Widget)
		if w != "" {
			subjectPrefix = fmt.Sprintf("Widget Help (%s): ", w)
		} else {
			subjectPrefix = "Widget Help: "
		}
	default:
		subjectPrefix = "Bug Report: "
	}

	subject := req.Subject
	if subject == "" {
		content := strings.TrimSpace(req.WhatWentWrong)
		if content == "" {
			content = strings.TrimSpace(req.Description)
		}
		if len(content) > 80 {
			content = content[:80] + "..."
		}
		subject = subjectPrefix + content
	}

	// Build HTML message body (category-aware)
	var body strings.Builder
	switch req.Category {
	case "feature":
		body.WriteString("<h3>Feature Request</h3>")
		body.WriteString(fmt.Sprintf("<p>%s</p>", escapeHTML(req.Description)))
		if req.Priority != "" {
			body.WriteString(fmt.Sprintf("<p><strong>Priority:</strong> %s</p>", escapeHTML(req.Priority)))
		}
	case "feedback":
		body.WriteString("<h3>Feedback</h3>")
		body.WriteString(fmt.Sprintf("<p>%s</p>", escapeHTML(req.Description)))
	case "billing":
		body.WriteString("<h3>Billing &amp; Subscription</h3>")
		body.WriteString(fmt.Sprintf("<p>%s</p>", escapeHTML(req.Description)))
	case "account":
		body.WriteString("<h3>Account &amp; Login</h3>")
		body.WriteString(fmt.Sprintf("<p>%s</p>", escapeHTML(req.Description)))
	case "widget":
		w := strings.TrimSpace(req.Widget)
		if w != "" {
			body.WriteString(fmt.Sprintf("<h3>Widget Help — %s</h3>", escapeHTML(w)))
		} else {
			body.WriteString("<h3>Widget Help</h3>")
		}
		body.WriteString(fmt.Sprintf("<p>%s</p>", escapeHTML(req.Description)))
	default:
		body.WriteString("<h3>What were you trying to do?</h3>")
		body.WriteString(fmt.Sprintf("<p>%s</p>", escapeHTML(req.Description)))
		body.WriteString("<h3>What went wrong?</h3>")
		body.WriteString(fmt.Sprintf("<p>%s</p>", escapeHTML(req.WhatWentWrong)))
		if req.ExpectedBehavior != "" {
			body.WriteString("<h3>What did you expect to happen instead?</h3>")
			body.WriteString(fmt.Sprintf("<p>%s</p>", escapeHTML(req.ExpectedBehavior)))
		}
		if req.Frequency != "" {
			body.WriteString(fmt.Sprintf("<p><strong>Frequency:</strong> %s</p>", escapeHTML(req.Frequency)))
		}
	}

	// Append diagnostics as collapsible block
	if req.Diagnostics != nil {
		diagJSON, err := json.MarshalIndent(req.Diagnostics, "", "  ")
		if err == nil {
			body.WriteString("<details><summary><strong>System Diagnostics</strong></summary>")
			body.WriteString(fmt.Sprintf("<pre>%s</pre>", escapeHTML(string(diagJSON))))
			body.WriteString("</details>")
		}
	}

	// Submit directly to osTicket without blocking on Anthropic AI triage
	// (up to 35s), which otherwise exceeds the desktop's 15s HTTP timeout
	// and causes retries to file duplicate tickets (RES-M10). AI triage,
	// drafting, and partner notification run asynchronously via the bounded
	// triage worker queue once osTicket accepts the ticket.
	originalBody := body.String()
	effectiveCategory := req.Category
	topicID := resolveOSTicketTopicID(effectiveCategory)

	// Post the user's CLEAN body to osTicket. AI metadata (summary,
	// drafted reply, confidence, etc.) lives in the support_drafts row
	// and the partner-notification email — never in the user-visible
	// thread.
	payload := OSTicketPayload{
		Name:    name,
		Email:   email,
		Subject: subject,
		Message: fmt.Sprintf("data:text/html;charset=utf-8,%s", originalBody),
	}

	if topicID != "" {
		payload.TopicID = topicID
	}

	// Forward attachments
	for _, att := range req.Attachments {
		payload.Attachments = append(payload.Attachments, osTicketAttachmentEntry{
			Filename: att.Filename,
			MimeType: att.MimeType,
			Data:     att.Data,
		})
	}

	ticketNumber, err := forwardToOSTicket(c.Context(), payload)
	if err != nil {
		// Distinguish "not configured" so we can keep the existing 500
		// vs. upstream rejection (502).
		if errors.Is(err, errOSTicketNotConfigured) {
			return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
				Status: "error",
				Error:  "Support ticket system is not configured",
			})
		}
		if errors.Is(err, errOSTicketMarshal) {
			return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
				Status: "error",
				Error:  "Failed to prepare ticket",
			})
		}
		return c.Status(fiber.StatusBadGateway).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Failed to submit bug report — support system rejected all API keys",
		})
	}

	log.Printf("[Support] Ticket created for user %s (osTicket=%s)", userID, ticketNumber)
	// Only record the submission AFTER OS Ticket confirms. If the
	// request fails upstream the user isn't trapped in a cooldown
	// they didn't earn — see allowedBySupportRateLimit.
	recordSupportSubmission(userID)

	// Case DB: the ticket row plus the user's opening message. Before the
	// triage side effects so the draft has a case to attach to.
	tier := platform.TierFromRoles(platform.GetUserRoles(c))
	appVersion, osName := caseFieldsFromDiagnostics(req.Diagnostics)
	recordTicketOpened(c.Context(), SupportCase{
		TicketNumber:  ticketNumber,
		UserEmail:     email,
		UserName:      strings.TrimSpace(req.Name),
		ContactSource: contactSourceAuthenticated,
		LogtoSub:      userID,
		AccountSource: accountSourceAuthenticated,
		Subject:       subject,
		Category:      effectiveCategory,
		AppVersion:    appVersion,
		OS:            osName,
		TierAtOpen:    tier,
	}, originalBody)

	// Run AI triage + draft persistence + partner notification asynchronously
	// in the bounded worker queue so the user's HTTP response returns promptly.
	if ticketNumber != "" {
		enqueueAsyncTicketTriage(asyncTriageJob{
			ticketNumber: ticketNumber,
			userEmail:    email,
			userName:     name,
			subject:      subject,
			originalBody: originalBody,
			userCategory: req.Category,
			widget:       req.Widget,
			userID:       userID,
			tier:         tier,
			diagnostics:  req.Diagnostics,
			buildContext: true,
		})
	}

	return c.JSON(fiber.Map{
		"status":  "ok",
		"message": "Bug report submitted successfully",
	})
}

// resolveOSTicketTopicID maps a category string to its osTicket topic
// ID, honoring per-category env var overrides. Default falls back to
// OSTICKET_TOPIC_ID. Extracted as a helper so both authenticated and
// public handlers (and the AI override path) use one source of truth.
func resolveOSTicketTopicID(category string) string {
	topicID := os.Getenv("OSTICKET_TOPIC_ID")
	switch category {
	case "feature":
		if id := os.Getenv("OSTICKET_TOPIC_ID_FEATURE"); id != "" {
			topicID = id
		}
	case "feedback":
		if id := os.Getenv("OSTICKET_TOPIC_ID_FEEDBACK"); id != "" {
			topicID = id
		}
	case "billing":
		if id := os.Getenv("OSTICKET_TOPIC_ID_BILLING"); id != "" {
			topicID = id
		}
	case "account":
		if id := os.Getenv("OSTICKET_TOPIC_ID_ACCOUNT"); id != "" {
			topicID = id
		}
	// "channel" is the wire value the desktop form still sends; "widget" is
	// what triage answers with since the REL-42 rename. Same topic.
	case "channel", "widget":
		if id := os.Getenv("OSTICKET_TOPIC_ID_CHANNEL"); id != "" {
			topicID = id
		}
	}
	return topicID
}

type asyncTriageJob struct {
	ticketNumber string
	userEmail    string
	userName     string
	subject      string
	originalBody string
	triageBody   string
	userCategory string
	widget       string
	userID       string
	tier         string
	diagnostics  map[string]interface{}
	buildContext bool
}

const (
	asyncTriageWorkers   = 4
	asyncTriageQueueSize = 64
)

var (
	asyncTriageOnce  sync.Once
	asyncTriageQueue chan asyncTriageJob
)

func initAsyncTriageWorkers() {
	asyncTriageOnce.Do(func() {
		asyncTriageQueue = make(chan asyncTriageJob, asyncTriageQueueSize)
		for i := 0; i < asyncTriageWorkers; i++ {
			go func() {
				for job := range asyncTriageQueue {
					runAsyncTicketTriage(job)
				}
			}()
		}
	})
}

func enqueueAsyncTicketTriage(job asyncTriageJob) {
	initAsyncTriageWorkers()
	select {
	case asyncTriageQueue <- job:
	default:
		log.Printf("[Support] Async triage queue full; escalating ticket %s without draft", job.ticketNumber)
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			escalateWithoutDraft(ctx, job.ticketNumber, job.subject, "The triage queue was full when this ticket arrived.")
		}()
	}
}

func runAsyncTicketTriage(job asyncTriageJob) {
	ctx, cancel := context.WithTimeout(context.Background(), classifyTimeout+draftTimeout+30*time.Second)
	defer cancel()

	triageBody := job.triageBody
	if triageBody == "" {
		triageBody = job.originalBody
	}
	tctx := TicketContext{Tier: "unknown"}
	if job.buildContext {
		tctx = buildTicketContext(ctx, job.userID, job.tier, job.diagnostics)
	}
	triage := triageTicket(ctx, TriageInput{
		UserCategory: job.userCategory,
		UserEmail:    job.userEmail,
		UserName:     job.userName,
		Subject:      job.subject,
		Body:         triageBody,
		Widget:       job.widget,
		Context:      tctx,
	})
	persistTriageResult(ctx, job.ticketNumber, job.userEmail, job.userName, job.subject, job.originalBody, triage)
}

// persistTriageResult persists the AI draft for partner approval and notifies
// the partner. Runs on the async triage worker goroutine.
func persistTriageResult(ctx context.Context, ticketNumber, userEmail, userName, subject, originalBody string, triage *TriageResult) {
	// A failed triage call used to be silence: no draft row, no
	// notification, a ticket nobody was told about. Under REL-249 that
	// is an escalation like any other — the reply still has to be
	// written, just by hand.
	if triage == nil || strings.TrimSpace(triage.DraftReplyHTML) == "" {
		escalateWithoutDraft(ctx, ticketNumber, subject, "The triage call did not produce a reply.")
		return
	}

	note, ask, grounded, unknowns := triage.groundingFields()

	// Save the draft (even if we don't end up notifying — useful for audit).
	draft, err := createSupportDraft(ctx, &SupportDraft{
		TicketNumber:    ticketNumber,
		UserEmail:       userEmail,
		UserName:        userName,
		OriginalSubject: subject,
		UserMessageHTML: originalBody,
		DraftBodyHTML:   triage.DraftReplyHTML,
		AISummary:       triage.Summary,
		AICategory:      triage.Category,
		AIPriority:      triage.Priority,
		AIWidget:        triage.Widget,
		AIDuplicateOf:   triage.DuplicateOf,
		AIConfidence:    triage.Confidence,
		ShouldClose:     triage.ShouldClose,
		NeedsInfo:       triage.NeedsInfo,
		Sentiment:       triage.Sentiment,
		DrafterCategory: triage.DrafterCategory,
		InternalNote:    note,
		AskUserFor:      ask,
		GroundedIn:      grounded,
		Unknowns:        unknowns,
	})
	if err != nil {
		log.Printf("[Support] createSupportDraft failed for ticket %s: %v", ticketNumber, err)
	}

	// Partner notification — wired in Phase 1D once SendPartnerNotification exists.
	if draft != nil {
		notifyPartnerAfterDraft(ctx, draft)
	}
}

// recordTicketOpened writes the case row and the user's opening message
// when a ticket has been accepted by osTicket. Best-effort: the user
// already has their ticket; a case-DB failure is logged, never surfaced.
// Its ticket number is the only thing osTicket's create response gives
// us, so the message has no entry id yet — the nightly reconcile claims
// it (see support_backfill.go).
func recordTicketOpened(ctx context.Context, sc SupportCase, userBodyHTML string) {
	if platform.DBPool == nil || sc.TicketNumber == "" {
		return
	}
	sc.Status = "open"
	sc.StatusObservedAt = time.Now()
	sc.ContactObservedAt = sc.StatusObservedAt
	if err := upsertSupportCase(ctx, sc); err != nil {
		log.Printf("[Cases] %v", err)
		return
	}
	if err := recordSupportMessage(ctx, SupportMessage{
		TicketNumber: sc.TicketNumber, Kind: "user", BodyHTML: userBodyHTML,
	}); err != nil {
		log.Printf("[Cases] %v", err)
	}
}

// ===== OS Ticket forwarding helper =====
//
// Single source of truth for talking to OS Ticket. Used by both the
// authenticated HandleSubmitSupportTicket and the anonymous
// HandleSubmitPublicSupportTicket so they can't drift on auth headers,
// retry behaviour, or timeouts.
//
// Caller responsibilities (NOT done here):
//   - All input validation (subject/body length, email format, etc.)
//   - Rate limiting (per-user for authed, per-IP for anonymous)
//   - Persisting any local audit trail
//   - Recording cooldown state on success
//
// Returns nil on a 2xx response from OS Ticket. Returns one of the
// sentinel errors below for known-failure modes; otherwise wraps the
// underlying transport / status error so the caller can log it.

var (
	errOSTicketNotConfigured = errors.New("osticket: OSTICKET_URL or OSTICKET_API_KEY not configured")
	errOSTicketMarshal       = errors.New("osticket: failed to marshal payload")
	errOSTicketAllKeysFailed = errors.New("osticket: all API keys rejected")
)

// forwardToOSTicket POSTs a ticket-create payload to OS Ticket via the
// shared transport (postOSTicketJSON, below).
//
// Returns the ticket number on success along with nil error. osTicket's
// REST API returns the bare ticket number as the response body on a
// 201 Created (it is a plain string, not JSON, in default installs).
// We trim whitespace and surrounding quotes defensively to tolerate
// either form. Empty string + nil error is acceptable when osTicket
// answers 201 with no body — caller treats missing ticket numbers as
// non-fatal (no draft will be created, but the ticket itself succeeded).
func forwardToOSTicket(ctx context.Context, payload OSTicketPayload) (string, error) {
	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		log.Printf("[Support] Failed to marshal OS Ticket payload: %v", err)
		return "", fmt.Errorf("%w: %v", errOSTicketMarshal, err)
	}

	status, body, err := postOSTicketJSON(ctx, "/api/tickets.json", payloadBytes)
	if err != nil {
		return "", err
	}
	if status == http.StatusCreated || status == http.StatusOK {
		return parseOSTicketNumber(body), nil
	}
	return "", fmt.Errorf("osticket: unexpected status %d", status)
}

// postOSTicketJSON is the shared transport for any osTicket REST call.
// Tries each comma-separated API key in OSTICKET_API_KEY in order. OS
// Ticket ties keys to source IPs and pods can land on different nodes,
// so a 401 on one key just means try the next; any other non-2xx
// aborts the loop and returns the status + body so the caller can
// decide what to do with it.
//
// Used by both the create-ticket flow (forwardToOSTicket) and the
// reply flow (postOSTicketReply in support_drafts.go).
func postOSTicketJSON(ctx context.Context, path string, payloadBytes []byte) (int, []byte, error) {
	return osTicketRequest(ctx, "POST", path, payloadBytes)
}

// osTicketRequest is postOSTicketJSON for any method; the backfill reads
// the plugin's GET endpoints through it (nil payload).
func osTicketRequest(ctx context.Context, method, path string, payloadBytes []byte) (int, []byte, error) {
	osTicketURL := os.Getenv("OSTICKET_URL")
	apiKeysRaw := os.Getenv("OSTICKET_API_KEY")
	if osTicketURL == "" || apiKeysRaw == "" {
		log.Println("[Support] OSTICKET_URL or OSTICKET_API_KEY not configured")
		return 0, nil, errOSTicketNotConfigured
	}

	fullURL := strings.TrimSuffix(osTicketURL, "/") + path
	apiKeys := strings.Split(apiKeysRaw, ",")
	client := &http.Client{Timeout: 15 * time.Second}

	var lastStatus int
	var lastBody []byte

	for i, key := range apiKeys {
		key = strings.TrimSpace(key)
		if key == "" {
			continue
		}

		httpReq, err := http.NewRequestWithContext(ctx, method, fullURL, bytes.NewReader(payloadBytes))
		if err != nil {
			log.Printf("[Support] Failed to create OS Ticket request: %v", err)
			continue
		}
		if payloadBytes != nil {
			httpReq.Header.Set("Content-Type", "application/json")
		}
		httpReq.Header.Set("X-API-Key", key)

		resp, err := client.Do(httpReq)
		if err != nil {
			log.Printf("[Support] OS Ticket request failed (key %d): %v", i+1, err)
			continue
		}
		respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		resp.Body.Close()

		lastStatus = resp.StatusCode
		lastBody = respBody

		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			return resp.StatusCode, respBody, nil
		}

		// 401 (wrong IP for this key) — try next key.
		if resp.StatusCode == http.StatusUnauthorized {
			log.Printf("[Support] Key %d rejected (401), trying next...", i+1)
			continue
		}

		// Any other error — don't retry, return the status to the caller.
		log.Printf("[Support] OS Ticket returned %d at %s: %s", resp.StatusCode, path, string(respBody))
		return resp.StatusCode, respBody, fmt.Errorf("osticket: status %d", resp.StatusCode)
	}

	log.Printf("[Support] All API keys failed at %s. Last status: %d, body: %s", path, lastStatus, string(lastBody))
	return lastStatus, lastBody, fmt.Errorf("%w: last status %d", errOSTicketAllKeysFailed, lastStatus)
}

// parseOSTicketNumber returns the ticket number from a successful
// osTicket create response. Default osTicket installs return the bare
// number as plain text; some versions / themes wrap it in JSON like
// `{"id":1247}` or `{"number":"TKT-1247"}`. We try plain first, fall
// back to JSON parsing on failure. Returns "" if neither yields a
// usable value — caller is expected to treat that as non-fatal.
func parseOSTicketNumber(body []byte) string {
	s := strings.TrimSpace(string(body))
	s = strings.Trim(s, "\"")
	if s == "" {
		return ""
	}
	// If it parses as a JSON object, extract id/number/ticket_number.
	if strings.HasPrefix(s, "{") {
		var obj map[string]interface{}
		if err := json.Unmarshal([]byte(s), &obj); err == nil {
			for _, k := range []string{"number", "ticket_number", "id"} {
				if v, ok := obj[k]; ok {
					switch t := v.(type) {
					case string:
						return strings.TrimSpace(t)
					case float64:
						return fmt.Sprintf("%d", int64(t))
					}
				}
			}
		}
		return ""
	}
	return s
}

// notifyPartnerAfterDraft is the seam wired up in Phase 1D once
// SendPartnerNotification exists. Defined here as an indirection so
// support.go can compile through the phase boundary without referencing
// a function that doesn't exist yet. Phase 1D replaces the body to
// call SendPartnerNotification.
var notifyPartnerAfterDraft = func(ctx context.Context, draft *SupportDraft) {
	// no-op until Phase 1D wires in the email send
	_ = ctx
	_ = draft
}

// escapeHTML replaces < > & " with HTML entities.
func escapeHTML(s string) string {
	s = strings.ReplaceAll(s, "&", "&amp;")
	s = strings.ReplaceAll(s, "<", "&lt;")
	s = strings.ReplaceAll(s, ">", "&gt;")
	s = strings.ReplaceAll(s, "\"", "&quot;")
	return s
}
