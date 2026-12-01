package support

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log"
	"os"
	"strings"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/gofiber/fiber/v2"
)

// =============================================================================
// osTicket reply-loop webhook
// =============================================================================
//
// The Scrollr core API runs AI triage on the INITIAL message of every
// support ticket via the /support/ticket flow. That flow ends after
// the partner-approved AI reply lands in osTicket.
//
// When the user REPLIES to that reply (or to any subsequent agent
// message), the email lands at osTicket via IMAP polling. osTicket
// creates a new MessageThreadEntry on the existing ticket. Without
// this webhook the conversation dead-ends — no AI follow-up, no
// partner notification, the ticket just sits in osTicket awaiting a
// human.
//
// This handler closes that loop. The scrollr-reply-api plugin
// (scripts/osticket-plugin/notify.message.php) listens for
// osTicket's `threadentry.created` signal, filters to user messages
// that are NOT the first message on a ticket, and POSTs a payload
// here. We:
//
//   1. Validate the X-Scrollr-Webhook-Secret header (constant-time)
//   2. Dedupe — skip if a draft already exists for this thread_entry_id
//   3. Run AI triage with reply-context fields populated so the prompt
//      knows this is a follow-up (no greeting, build on prior advice)
//   4. Persist a support_drafts row tagged with the entry id
//   5. Notify the on-call partner via email with Send/Edit/Skip links
//
// On approval, the existing approval handlers post the AI reply back
// into osTicket via the plugin's /api/tickets/{number}/reply.json
// endpoint, which threads correctly and triggers the standard outbound
// user-notification email. The conversation continues.

type osTicketThreadMessageEvent struct {
	Event         string `json:"event"`
	TicketNumber  string `json:"ticket_number"`
	TicketID      int64  `json:"ticket_id"`
	ThreadEntryID int64  `json:"thread_entry_id"`
	UserEmail     string `json:"user_email"`
	UserName      string `json:"user_name"`
	Subject       string `json:"subject"`
	MessageHTML   string `json:"message_html"`
	Created       string `json:"created"`
}

// HandleOSTicketThreadMessage receives webhooks from the
// scrollr-reply-api plugin when a user posts a follow-up message on
// an existing ticket. Auth via shared secret.
func HandleOSTicketThreadMessage(c *fiber.Ctx) error {
	// 1. Auth — constant-time secret comparison.
	expected := os.Getenv("SCROLLR_WEBHOOK_SECRET")
	if expected == "" {
		log.Println("[OSTicketWebhook] SCROLLR_WEBHOOK_SECRET not set; rejecting")
		return c.Status(fiber.StatusServiceUnavailable).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "webhook secret not configured",
		})
	}
	provided := c.Get("X-Scrollr-Webhook-Secret")
	if provided == "" || subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) != 1 {
		log.Println("[OSTicketWebhook] missing or invalid X-Scrollr-Webhook-Secret")
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "unauthorized",
		})
	}

	// 2. Parse + minimal validation.
	var ev osTicketThreadMessageEvent
	if err := c.BodyParser(&ev); err != nil {
		log.Printf("[OSTicketWebhook] body parse: %v", err)
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "invalid request body",
		})
	}
	if ev.Event != "thread.message" {
		// Unknown event type — accept silently, return 200 so osTicket
		// doesn't think we failed. Log for observability.
		log.Printf("[OSTicketWebhook] ignoring unknown event=%q", ev.Event)
		return c.JSON(fiber.Map{"status": "ignored", "reason": "unknown event"})
	}
	if ev.TicketNumber == "" || ev.MessageHTML == "" || parseThreadMessageTime(ev.Created).IsZero() {
		log.Printf("[OSTicketWebhook] missing required fields (ticket=%q body_len=%d)", ev.TicketNumber, len(ev.MessageHTML))
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "missing required fields",
		})
	}
	if ev.UserEmail == "" {
		// Without an email we can't do anything useful — partner
		// notification etc. would have nowhere to thread back to.
		log.Printf("[OSTicketWebhook] no user_email for ticket %s; skipping", ev.TicketNumber)
		return c.JSON(fiber.Map{"status": "ignored", "reason": "no user email"})
	}

	// 2b. A ticket whose case the account purge anonymised stays gone: do not
	//     copy the user's message back in or draft a reply to it (SCROLLR-457).
	if platform.DBPool != nil {
		purgeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		purged, err := casePurged(purgeCtx, ev.TicketNumber)
		cancel()
		if err != nil {
			log.Printf("[OSTicketWebhook] purge check for ticket %s: %v", ev.TicketNumber, err)
			return c.Status(fiber.StatusServiceUnavailable).JSON(platform.ErrorResponse{
				Status: "error",
				Error:  "try again",
			})
		}
		if purged {
			log.Printf("[OSTicketWebhook] ticket %s was purged with its account; ignoring", ev.TicketNumber)
			return c.JSON(fiber.Map{"status": "ignored", "reason": "purged"})
		}
	}

	// 3. Dedupe via thread_entry_id. Same entry firing twice (osTicket
	//    quirks, plugin retries) won't generate duplicate drafts.
	if hasDraftForThreadEntry(c.Context(), ev.ThreadEntryID) {
		log.Printf("[OSTicketWebhook] draft already exists for thread_entry_id=%d (ticket=%s); skipping", ev.ThreadEntryID, ev.TicketNumber)
		return c.JSON(fiber.Map{"status": "ignored", "reason": "duplicate"})
	}

	// 3b. Loop guard (REL-249). The plugin filters to user messages, but a
	//     mail loop, a shared mailbox or a plugin change would hand us our
	//     own reply — and with nothing waiting for a click, the bot would
	//     answer itself until the reply cap stopped it. Never draft in
	//     response to something we sent.
	if isOurOwnOutbound(c.Context(), ev.ThreadEntryID) {
		log.Printf("[OSTicketWebhook] thread_entry_id=%d (ticket=%s) is our own outbound reply; not drafting", ev.ThreadEntryID, ev.TicketNumber)
		return c.JSON(fiber.Map{"status": "ignored", "reason": "own outbound message"})
	}

	// 4. Acknowledge fast — run triage + draft creation + partner
	//    notification in a background goroutine so we don't hold the
	//    osTicket plugin's HTTP request open while Anthropic ponders.
	//    Plugin's curl is configured with a 5s timeout; triage can
	//    take 5-10s. Fire-and-forget is the right shape.
	go processReplyTriageAsync(ev)

	return c.JSON(fiber.Map{
		"status":          "accepted",
		"ticket_number":   ev.TicketNumber,
		"thread_entry_id": ev.ThreadEntryID,
	})
}

// processReplyTriageAsync runs in a detached goroutine after the
// webhook returns 200. Failures are logged but never surfaced — the
// user's message is already persisted in osTicket; the worst case is
// the partner doesn't get an AI-drafted reply for this round and has
// to handle it manually inside osTicket.
func processReplyTriageAsync(ev osTicketThreadMessageEvent) {
	// Classification and drafting have separate budgets; leave time for context and persistence too.
	ctx, cancel := context.WithTimeout(context.Background(), classifyTimeout+draftTimeout+30*time.Second)
	defer cancel()

	// Case DB first: the user's follow-up is an event whether or not
	// triage produces a draft. A user reply reopens the ticket in osTicket,
	// so the case goes back to open too.
	eventTime := parseThreadMessageTime(ev.Created)
	if platform.DBPool != nil {
		if err := upsertSupportCase(ctx, SupportCase{
			TicketNumber: ev.TicketNumber, UserEmail: ev.UserEmail, UserName: strings.TrimSpace(ev.UserName),
			ContactSource: contactSourceOSTicketWebhook, ContactObservedAt: eventTime,
			Subject: ev.Subject, Status: "open", UpdatedAt: eventTime, StatusObservedAt: eventTime,
		}); err != nil {
			log.Printf("[Cases] %v", err)
		}
		if err := recordSupportMessage(ctx, SupportMessage{
			TicketNumber: ev.TicketNumber, Kind: "user", BodyHTML: ev.MessageHTML,
			OSTicketEntryID: ev.ThreadEntryID, CreatedAt: eventTime,
		}); err != nil {
			log.Printf("[Cases] %v", err)
		}
	}

	// Surface the reply in Discord immediately, before triage runs. The
	// partner sees the question the moment it arrives rather than several
	// seconds later underneath the AI's answer to it.
	notifyDiscordForUserReply(ctx, ev.TicketNumber, ev.Subject, "", ev.MessageHTML)

	// Resolve user name with a fallback. osTicket may have stripped
	// it depending on how the email arrived.
	userName := strings.TrimSpace(ev.UserName)
	if userName == "" {
		userName = fallbackName("", ev.UserEmail)
	}

	// Decode message HTML body. osTicket's Body::getClean() returns
	// the cleaned body — should already be safe. Truncate for the
	// triage prompt budget.
	body := ev.MessageHTML

	// Recent summaries for dupe-detection (same Redis sliding window
	// the initial-message flow uses). Cheap to fetch.

	triage := triageTicket(ctx, TriageInput{
		UserCategory:      "", // user didn't pick anything — they're replying to email
		UserEmail:         ev.UserEmail,
		UserName:          userName,
		Subject:           ev.Subject,
		Body:              body,
		IsReply:           true,
		ReplyTicketNumber: ev.TicketNumber,
		// The whole conversation, not just our last reply: a follow-up
		// usually only makes sense against what came before it. The case
		// row is also the only thing that remembers who this user is —
		// the webhook carries an email address and nothing else.
		Thread:  FetchCaseThread(ctx, ev.TicketNumber),
		Context: ticketContextFromCase(ctx, ev.TicketNumber),
	})
	if triage == nil || strings.TrimSpace(triage.DraftReplyHTML) == "" {
		log.Printf("[OSTicketWebhook] triage produced no reply for ticket %s (entry=%d); escalating", ev.TicketNumber, ev.ThreadEntryID)
		recordReplyTriageFailure(ev, "The bot could not prepare a reply to this follow-up. A staff reply is needed.")
		return
	}

	note, ask, grounded, unknowns := triage.groundingFields()

	// Persist draft tagged with the thread_entry_id.
	draft, err := createSupportDraft(ctx, &SupportDraft{
		TicketNumber:          ev.TicketNumber,
		UserEmail:             ev.UserEmail,
		UserName:              userName,
		OriginalSubject:       ev.Subject,
		UserMessageHTML:       sanitizeReplyHTML(ev.MessageHTML),
		DraftBodyHTML:         triage.DraftReplyHTML,
		AISummary:             triage.Summary,
		AICategory:            triage.Category,
		AIPriority:            triage.Priority,
		AIWidget:              triage.Widget,
		AIDuplicateOf:         triage.DuplicateOf,
		AIConfidence:          triage.Confidence,
		OSTicketThreadEntryID: ev.ThreadEntryID,
		ShouldClose:           triage.ShouldClose,
		NeedsInfo:             triage.NeedsInfo,
		Sentiment:             triage.Sentiment,
		DrafterCategory:       triage.DrafterCategory,
		InternalNote:          note,
		AskUserFor:            ask,
		GroundedIn:            grounded,
		Unknowns:              unknowns,
	})
	if err != nil {
		log.Printf("[OSTicketWebhook] createSupportDraft for ticket %s entry=%d: %v", ev.TicketNumber, ev.ThreadEntryID, err)
		if errors.Is(err, ErrCaseDismissed) || hasDraftForThreadEntry(ctx, ev.ThreadEntryID) {
			return
		}
		recordReplyTriageFailure(ev, "The bot could not save a reply to this follow-up. Refresh the conversation and review the latest draft before replying.")
		return
	}

	// Notify the on-call partner — same email shape as initial-ticket
	// notifications, just with the user's reply quoted instead of the
	// initial complaint.
	notifyPartnerAfterDraft(ctx, draft)

	log.Printf("[OSTicketWebhook] reply triaged for ticket=%s entry=%d draft_id=%d category=%s confidence=%s",
		ev.TicketNumber, ev.ThreadEntryID, draft.ID, triage.Category, triage.Confidence)
}

// fallbackName is defined in handlers_support_public.go and reused here.

// Compile-time assertion that the JSON package is wired (we use it
// indirectly via Fiber's BodyParser). Keeps the import non-redundant
// if the parser layer ever changes.
var _ = json.Marshal

// osTicket getCreated() returns a UTC database timestamp, while exports use RFC3339.
func parseThreadMessageTime(value string) time.Time {
	for _, layout := range []string{time.RFC3339, "2006-01-02 15:04:05"} {
		if parsed, err := time.Parse(layout, value); err == nil {
			return parsed
		}
	}
	return time.Time{}
}

func recordReplyTriageFailure(ev osTicketThreadMessageEvent, reason string) {
	// The triage context may already be expired; recording the failure still needs to succeed.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := recordSupportMessage(ctx, SupportMessage{
		TicketNumber: ev.TicketNumber, Kind: "note", BodyText: reason,
	}); err != nil {
		log.Printf("[OSTicketWebhook] record failure for ticket %s: %v", ev.TicketNumber, err)
	}
	escalateWithoutDraft(ctx, ev.TicketNumber, ev.Subject, reason)
}
