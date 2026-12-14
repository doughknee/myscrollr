package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/githubapp"
	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/getsentry/sentry-go"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stripe/stripe-go/v82"
	checkoutsession "github.com/stripe/stripe-go/v82/checkout/session"
	stripecustomer "github.com/stripe/stripe-go/v82/customer"
	stripepaymentintent "github.com/stripe/stripe-go/v82/paymentintent"
	stripesubscription "github.com/stripe/stripe-go/v82/subscription"
)

// IsStripeResourceMissing reports whether Stripe answered that the object the
// request names does not exist (code resource_missing). Only this answer may
// be treated as "gone"; any other Stripe error says nothing about the object.
func IsStripeResourceMissing(err error) bool {
	var se *stripe.Error
	return errors.As(err, &se) && se.Code == stripe.ErrorCodeResourceMissing
}

// errPurgeUnderway answers a cancel or a new request once the purge has begun
// its irreversible steps.
const errAccountDeleted = "This account has been deleted."

const errPurgeUnderway = "Your account is already being deleted, so this can no longer be stopped."

// ─── Constants ──────────────────────────────────────────────────────

// GDPRGraceWindow is the "undo period" between a user requesting account
// deletion and the purge actually running. 30 days matches industry
// convention and gives users time to change their mind without enabling
// indefinite soft-delete storage.
const GDPRGraceWindow = 30 * 24 * time.Hour

// GDPRMinGraceForPurge is a floor guard the purge worker uses so a
// misconfigured `purge_at` (e.g. a manual SQL update that set it in the
// past) cannot accidentally trigger an immediate mass-purge. Requests
// must be at least this old before they are eligible for purge, regardless
// of what `purge_at` says.
const GDPRMinGraceForPurge = 24 * time.Hour

// GDPRPurgeInterval is how often the background worker scans for
// expired deletion requests.
const GDPRPurgeInterval = time.Hour

// gdprConfirmPhrase is the exact string a user must type to confirm an
// account deletion request. Mirrored on the client side.
const gdprConfirmPhrase = "DELETE MY ACCOUNT"

// ─── Data export ────────────────────────────────────────────────────

// HandleExportUserData serves a JSON archive of everything we store about
// the authenticated user. Returned as an attachment so browsers download
// rather than display it inline. Security-sensitive fields (Stripe IDs
// that are server-internal) are intentionally omitted.
func HandleExportUserData(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized",
			Error:  "Authentication required",
		})
	}

	ctx := context.Background()
	archive := map[string]any{
		"exported_at": time.Now().UTC().Format(time.RFC3339),
		"user": map[string]any{
			"logto_sub": userID,
			"email":     c.Locals("user_email"),
			"roles":     platform.GetUserRoles(c),
		},
	}

	// preferences
	if prefs, err := GetOrCreatePreferences(userID); err == nil {
		archive["preferences"] = prefs
	} else {
		log.Printf("[Export] preferences for %s: %v", userID, err)
	}

	// Explicit product-measurement consent and the account's own retained
	// daily facts. Admin reporting exposes aggregates only; a user export still
	// includes the data associated with that user as required by the export.
	productAnalytics, err := loadProductAnalyticsExport(ctx, userID)
	if err != nil {
		log.Printf("[Export] product analytics for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Failed to export product analytics",
		})
	}
	archive["product_analytics"] = productAnalytics
	postHogAnalytics, err := loadPostHogAnalyticsExport(ctx, userID)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{Status: "error", Error: "Failed to export PostHog analytics"})
	}
	archive["posthog_analytics"] = postHogAnalytics
	var customFeeds json.RawMessage
	if err := platform.DBPool.QueryRow(ctx, `SELECT COALESCE(jsonb_agg(jsonb_build_object(
		'url', url, 'name', name, 'category', category, 'created_at', created_at) ORDER BY created_at, url), '[]'::jsonb)
		FROM user_custom_feeds WHERE logto_sub=$1`, userID).Scan(&customFeeds); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{Status: "error", Error: "Failed to export custom feeds"})
	}
	archive["custom_feeds"] = customFeeds
	// Support history (SCROLLR-453): cases and replies, and any business lead,
	// tied to this account by its sub or its Logto-verified email.
	email, err := verifiedAccountEmail(userID)
	if err != nil {
		log.Printf("[Export] verified email for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{Status: "error", Error: "Failed to export support history"})
	}
	supportExport, err := loadSupportExport(ctx, userID, email)
	if err != nil {
		log.Printf("[Export] support history for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{Status: "error", Error: "Failed to export support history"})
	}
	archive["support"] = supportExport
	if actor := platform.HashUserSub(userID); actor != "" {
		var audit json.RawMessage
		if err := platform.DBPool.QueryRow(ctx, `SELECT COALESCE(jsonb_agg(jsonb_build_object(
			'hour', hour, 'reason', reason, 'attempts', attempts, 'first_seen', first_seen, 'last_seen', last_seen) ORDER BY hour), '[]'::jsonb)
			FROM rss_security_events WHERE actor=$1`, actor).Scan(&audit); err != nil {
			return c.Status(500).JSON(platform.ErrorResponse{Status: "error", Error: "Failed to export security activity"})
		}
		archive["rss_security_activity"] = audit
		if err := platform.DBPool.QueryRow(ctx, `SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'hour',hour,'method',method,'endpoint',endpoint,'status',status,'requests',requests,
            'first_seen',first_seen,'last_seen',last_seen) ORDER BY hour),'[]'::jsonb)
            FROM security_request_audit WHERE actor=$1`, actor).Scan(&audit); err != nil {
			return c.Status(500).JSON(platform.ErrorResponse{Status: "error", Error: "Failed to export security activity"})
		}
		archive["security_request_activity"] = audit
	}

	// widgets
	if chans, err := platform.GetUserWidgets(userID); err == nil {
		archive["widgets"] = chans
	} else {
		log.Printf("[Export] widgets for %s: %v", userID, err)
		archive["widgets"] = []any{}
	}

	// subscription (stripe_customers minus server-internal IDs)
	subscription := map[string]any{}
	var plan, status string
	var currentPeriodEnd *time.Time
	var lifetime bool
	err = platform.DBPool.QueryRow(ctx,
		`SELECT plan, status, current_period_end, lifetime
		   FROM stripe_customers WHERE logto_sub = $1`,
		userID,
	).Scan(&plan, &status, &currentPeriodEnd, &lifetime)
	if err == nil {
		subscription["plan"] = plan
		subscription["status"] = status
		if currentPeriodEnd != nil {
			subscription["current_period_end"] = currentPeriodEnd
		}
		subscription["lifetime"] = lifetime
	} else if err != pgx.ErrNoRows {
		log.Printf("[Export] subscription for %s: %v", userID, err)
	}
	archive["subscription"] = subscription

	// Connect GitHub (SCROLLR-304): which GitHub account, since when. The
	// tokens themselves are credentials, not the user's data, and stay out.
	var ghLogin string
	var ghSince time.Time
	if err := platform.DBPool.QueryRow(ctx,
		`SELECT github_login, created_at FROM github_connections WHERE logto_sub = $1`, userID,
	).Scan(&ghLogin, &ghSince); err == nil {
		archive["github"] = map[string]any{"login": ghLogin, "connected_at": ghSince}
	} else if err != pgx.ErrNoRows {
		log.Printf("[Export] github for %s: %v", userID, err)
	}

	// deletion status, if any
	if status, _ := getUserDeletionStatus(ctx, userID); status != nil {
		archive["account_deletion"] = status
	}

	filename := fmt.Sprintf("myscrollr-export-%s.json", time.Now().UTC().Format("2006-01-02"))
	c.Set("Content-Type", "application/json")
	c.Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", filename))

	return c.JSON(archive)
}

// ─── Support history (SCROLLR-453) ──────────────────────────────────

// verifiedAccountEmail returns the primary email Logto holds for the account.
// Logto only sets it on an address the user proved they control, so it is the
// one address that may tie email-keyed support rows to this account; the JWT
// claim and anything a form submitted are not. A suspended account keeps its
// address (it is still the person's data). "" means Logto has no such user or
// no email.
func verifiedAccountEmail(logtoSub string) (string, error) {
	user, err := GetLogtoUser(logtoSub)
	if err != nil || user == nil {
		return "", err
	}
	return user.PrimaryEmail, nil
}

type rowQuerier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// accountSupportTickets lists the account's support tickets. A case is the
// account's when it carries the account's logto_sub, or when it carries no sub
// at all and its address equals the verified email (case-insensitive, whole
// string). A case stamped with a different sub is never taken by email. A draft
// with no case row at all is matched by address the same way.
func accountSupportTickets(ctx context.Context, q rowQuerier, logtoSub, email string) ([]string, error) {
	rows, err := q.Query(ctx, `
		SELECT ticket_number FROM support_cases
		 WHERE logto_sub = $1
		    OR ($2 <> '' AND logto_sub IS NULL AND lower(user_email) = lower($2))
		UNION
		SELECT d.ticket_number FROM support_drafts d
		 WHERE $2 <> '' AND lower(d.user_email) = lower($2)
		   AND NOT EXISTS (SELECT 1 FROM support_cases c WHERE c.ticket_number = d.ticket_number)`,
		logtoSub, email)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tickets := []string{}
	for rows.Next() {
		var t string
		if err := rows.Scan(&t); err != nil {
			return nil, err
		}
		tickets = append(tickets, t)
	}
	return tickets, rows.Err()
}

// loadSupportExport returns the account's cases with the messages the user
// wrote or was sent, and its business leads. Staff material (internal notes,
// drafts that were never sent, model summaries and reasoning) is left out: it
// is ours, not the user's.
func loadSupportExport(ctx context.Context, logtoSub, email string) (map[string]any, error) {
	tickets, err := accountSupportTickets(ctx, platform.DBPool, logtoSub, email)
	if err != nil {
		return nil, fmt.Errorf("find tickets: %w", err)
	}
	var cases, leads json.RawMessage
	if err := platform.DBPool.QueryRow(ctx, `
		SELECT COALESCE(jsonb_agg(jsonb_build_object(
			'ticket_number', c.ticket_number, 'subject', c.subject, 'category', c.category,
			'status', c.status, 'email', c.user_email, 'name', c.user_name,
			'app_version', c.app_version, 'os', c.os,
			'opened_at', c.opened_at, 'closed_at', c.closed_at,
			'messages', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
					'from', CASE m.kind WHEN 'user' THEN 'you' ELSE 'scrollr' END,
					'body', m.body_text, 'at', m.created_at) ORDER BY m.created_at, m.id), '[]'::jsonb)
				FROM support_messages m
				WHERE m.ticket_number = c.ticket_number AND m.kind IN ('user', 'sent'))
		) ORDER BY c.opened_at, c.ticket_number), '[]'::jsonb)
		FROM support_cases c WHERE c.ticket_number = ANY($1)`, tickets).Scan(&cases); err != nil {
		return nil, fmt.Errorf("read cases: %w", err)
	}
	if err := platform.DBPool.QueryRow(ctx, `
		SELECT COALESCE(jsonb_agg(jsonb_build_object(
			'name', name, 'email', email, 'company', company, 'use_case', use_case,
			'message', message, 'user_agent', user_agent, 'created_at', created_at)
			ORDER BY created_at, id), '[]'::jsonb)
		FROM business_leads WHERE $1 <> '' AND lower(email) = lower($1)`, email).Scan(&leads); err != nil {
		return nil, fmt.Errorf("read business leads: %w", err)
	}
	return map[string]any{"cases": cases, "business_leads": leads}, nil
}

// purgeSupportData removes what the account's support history says about the
// person. Messages, drafts, the Discord thread copy, mail threading ids and
// business leads are deleted. The case row stays as a counter (category,
// status, app/OS, linked issue, dates) with every identifying field cleared,
// is dismissed so the bot never drafts to it again, and is stamped purged_at so
// the osTicket backfill and webhook never copy the ticket back in. A ticket known
// only through a draft gets a bare case row first, so it carries the marker too.
// Messages go before drafts: support_messages.ai_draft_id references support_drafts.
func purgeSupportData(ctx context.Context, tx pgx.Tx, logtoSub, email string) error {
	tickets, err := accountSupportTickets(ctx, tx, logtoSub, email)
	if err != nil {
		return fmt.Errorf("find support tickets: %w", err)
	}
	if len(tickets) > 0 {
		for _, q := range []struct{ what, sql string }{
			{"mark draft-only tickets", `INSERT INTO support_cases (ticket_number)
				SELECT unnest($1::text[]) ON CONFLICT (ticket_number) DO NOTHING`},
			{"delete support messages", `DELETE FROM support_messages WHERE ticket_number = ANY($1)`},
			{"delete support drafts", `DELETE FROM support_drafts WHERE ticket_number = ANY($1)`},
			{"delete support thread copies", `DELETE FROM support_ticket_threads WHERE ticket_number = ANY($1)`},
			{"delete osticket message ids", `DELETE FROM osticket_message_ids WHERE ticket_number = ANY($1)`},
			{"anonymise support cases", `UPDATE support_cases
				   SET user_email = NULL, user_name = NULL, logto_sub = NULL, subject = '', summary = NULL,
				       discord_thread_id = NULL, contact_source = NULL, contact_observed_at = NULL,
				       account_source = NULL, console_status = 'dismissed', purged_at = now()
				 WHERE ticket_number = ANY($1)`},
		} {
			if _, err := tx.Exec(ctx, q.sql, tickets); err != nil {
				return fmt.Errorf("%s: %w", q.what, err)
			}
		}
	}
	if email != "" {
		if _, err := tx.Exec(ctx, `DELETE FROM business_leads WHERE lower(email) = lower($1)`, email); err != nil {
			return fmt.Errorf("delete business leads: %w", err)
		}
	}
	return nil
}

func loadProductAnalyticsExport(ctx context.Context, userID string) (map[string]any, error) {
	productAnalytics := map[string]any{"enabled": false, "daily_activity": []any{}}
	var enrolledAt time.Time
	var firstActive *time.Time
	var d1, d7, d30 *bool
	err := platform.DBPool.QueryRow(ctx, `
		SELECT enrolled_at, first_active_day, retained_d1, retained_d7, retained_d30
		  FROM product_analytics_enrollments WHERE logto_sub = $1`, userID).
		Scan(&enrolledAt, &firstActive, &d1, &d7, &d30)
	if errors.Is(err, pgx.ErrNoRows) {
		return productAnalytics, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read enrollment: %w", err)
	}
	productAnalytics["enabled"] = true
	productAnalytics["enrolled_at"] = enrolledAt
	productAnalytics["first_active_day"] = firstActive
	productAnalytics["retained_d1"] = d1
	productAnalytics["retained_d7"] = d7
	productAnalytics["retained_d30"] = d30
	rows, err := platform.DBPool.Query(ctx, `
		SELECT day, sports, markets, news, fantasy, predictions, utilities
		  FROM product_activity_daily WHERE logto_sub = $1 ORDER BY day`, userID)
	if err != nil {
		return nil, fmt.Errorf("read daily activity: %w", err)
	}
	defer rows.Close()
	daily := make([]map[string]any, 0)
	for rows.Next() {
		var day time.Time
		var sports, markets, news, fantasy, predictions, utilities bool
		if err := rows.Scan(&day, &sports, &markets, &news, &fantasy, &predictions, &utilities); err != nil {
			return nil, fmt.Errorf("scan daily activity: %w", err)
		}
		daily = append(daily, map[string]any{
			"day": day.Format("2006-01-02"), "sports": sports,
			"markets": markets, "news": news, "fantasy": fantasy,
			"predictions": predictions, "utilities": utilities,
		})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate daily activity: %w", err)
	}
	productAnalytics["daily_activity"] = daily

	// Presence (SCROLLR-210): everything the check-ins left behind, at the
	// resolution it is kept — hourly totals, never individual check-ins.
	presence := map[string]any{"hourly": []any{}, "widget_hourly": []any{}, "widget_changes": []any{}}
	var firstSeen *time.Time
	if err := platform.DBPool.QueryRow(ctx,
		`SELECT first_seen_day FROM presence_accounts WHERE logto_sub = $1`, userID).Scan(&firstSeen); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("read presence account: %w", err)
	}
	if firstSeen != nil {
		presence["first_seen_day"] = firstSeen.Format("2006-01-02")
	}
	hourly, err := platform.DBPool.Query(ctx, `
		SELECT hour, running_seconds, ticker_seconds
		  FROM presence_account_hourly WHERE logto_sub = $1 ORDER BY hour`, userID)
	if err != nil {
		return nil, fmt.Errorf("read presence hours: %w", err)
	}
	hours := make([]map[string]any, 0)
	for hourly.Next() {
		var hour time.Time
		var running, ticker int
		if err := hourly.Scan(&hour, &running, &ticker); err != nil {
			hourly.Close()
			return nil, fmt.Errorf("scan presence hours: %w", err)
		}
		hours = append(hours, map[string]any{"hour": hour.UTC().Format(time.RFC3339), "running_seconds": running, "ticker_seconds": ticker})
	}
	hourly.Close()
	presence["hourly"] = hours
	widgetHours, err := platform.DBPool.Query(ctx, `
		SELECT hour, widget_type, user_seconds
		  FROM presence_widget_account_hourly WHERE logto_sub = $1 ORDER BY hour, widget_type`, userID)
	if err != nil {
		return nil, fmt.Errorf("read presence widget hours: %w", err)
	}
	widgets := make([]map[string]any, 0)
	for widgetHours.Next() {
		var hour time.Time
		var widgetType string
		var secs int
		if err := widgetHours.Scan(&hour, &widgetType, &secs); err != nil {
			widgetHours.Close()
			return nil, fmt.Errorf("scan presence widget hours: %w", err)
		}
		widgets = append(widgets, map[string]any{"hour": hour.UTC().Format(time.RFC3339), "widget_type": widgetType, "seconds": secs})
	}
	widgetHours.Close()
	presence["widget_hourly"] = widgets
	changes, err := platform.DBPool.Query(ctx, `
		SELECT at, widget_type, change FROM presence_widget_changes WHERE logto_sub = $1 ORDER BY at`, userID)
	if err != nil {
		return nil, fmt.Errorf("read widget changes: %w", err)
	}
	changed := make([]map[string]any, 0)
	for changes.Next() {
		var at time.Time
		var widgetType, change string
		if err := changes.Scan(&at, &widgetType, &change); err != nil {
			changes.Close()
			return nil, fmt.Errorf("scan widget changes: %w", err)
		}
		changed = append(changed, map[string]any{"at": at.UTC().Format(time.RFC3339), "widget_type": widgetType, "change": change})
	}
	changes.Close()
	presence["widget_changes"] = changed
	productAnalytics["presence"] = presence
	return productAnalytics, nil
}

// ─── Soft-delete request lifecycle ──────────────────────────────────

// deletionBlockedBySubscription reports whether a live subscription blocks
// an account-deletion request. Live (or still-billable) subscription states
// must be canceled first so we never purge an account Stripe will keep
// charging. Lifetime members are never blocked — their Stripe row is
// anonymized at purge time and kept for tax records.
func deletionBlockedBySubscription(stripeStatus string, lifetime bool) bool {
	if lifetime {
		return false
	}
	switch stripeStatus {
	case "active", "trialing", "canceling", "past_due":
		return true
	}
	return false
}

// HandleRequestAccountDeletion schedules an account for permanent purge
// after the 30-day grace window. Refuses if the user has a live
// (non-lifetime) subscription — the UI should tell them to cancel first.
func HandleRequestAccountDeletion(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized",
			Error:  "Authentication required",
		})
	}

	var req struct {
		Confirm string `json:"confirm"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Invalid request body",
		})
	}
	if req.Confirm != gdprConfirmPhrase {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  fmt.Sprintf("Confirmation must be exactly %q", gdprConfirmPhrase),
		})
	}

	ctx := context.Background()

	// Subscription guard: live subs block deletion. Lifetime is fine —
	// we anonymize their Stripe row at purge time and keep it for tax.
	var stripeStatus string
	var lifetime bool
	_ = platform.DBPool.QueryRow(ctx,
		`SELECT status, lifetime FROM stripe_customers WHERE logto_sub = $1`,
		userID,
	).Scan(&stripeStatus, &lifetime)
	if deletionBlockedBySubscription(stripeStatus, lifetime) {
		return c.Status(fiber.StatusConflict).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Cancel your subscription before deleting your account.",
		})
	}

	now := time.Now().UTC()
	purgeAt := now.Add(GDPRGraceWindow)

	// Idempotent upsert: a second request while pending returns the
	// existing schedule. Resetting a canceled/purged row restarts the
	// countdown (the user changed their mind; acceptable). A purge that has
	// started is never pushed back.
	tag, err := platform.DBPool.Exec(ctx, `
		INSERT INTO user_deletion_requests (logto_sub, requested_at, purge_at, status)
		VALUES ($1, $2, $3, 'pending')
		ON CONFLICT (logto_sub) DO UPDATE SET
			requested_at     = EXCLUDED.requested_at,
			purge_at         = EXCLUDED.purge_at,
			status           = 'pending',
			canceled_at      = NULL,
			purged_at        = NULL,
			purge_email      = NULL,
			purge_started_at = NULL
		WHERE user_deletion_requests.status = 'canceled'
		   OR (user_deletion_requests.status = 'pending'
		       AND user_deletion_requests.purge_started_at IS NULL)
	`, userID, now, purgeAt)
	if err != nil {
		log.Printf("[GDPR] upsert deletion request for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Failed to schedule deletion",
		})
	}
	if tag.RowsAffected() == 0 {
		// Either a purge that has started, or an account already purged: a
		// purged request is never re-opened (a still-valid access token must
		// not be able to cancel it and unlock purchases).
		msg := errPurgeUnderway
		if st, _ := DeletionRequestStatus(ctx, userID); st == "purged" {
			msg = errAccountDeleted
		}
		return c.Status(fiber.StatusConflict).JSON(platform.ErrorResponse{Status: "error", Error: msg})
	}

	log.Printf("[GDPR] Account deletion scheduled: user=%s purge_at=%s", userID, purgeAt.Format(time.RFC3339))

	// New purchases are refused from here on; close the ones already open.
	closeOpenPurchases(ctx, userID)

	// Overview's gdpr block flipped from "none" to "pending".
	platform.InvalidateOverviewCache(ctx, userID)

	return c.JSON(fiber.Map{
		"status":       "pending",
		"requested_at": now,
		"purge_at":     purgeAt,
	})
}

// DeletionRequestStatus returns the account's deletion request status
// ("pending", "canceled" or "purged"), or "" when it never asked. The row
// outlives the purge, so "purged" also answers for an account Logto has
// already forgotten while one of its access tokens is still valid. Billing
// refuses new purchases while pending or purged.
func DeletionRequestStatus(ctx context.Context, logtoSub string) (string, error) {
	var status string
	err := platform.DBPool.QueryRow(ctx,
		`SELECT status FROM user_deletion_requests WHERE logto_sub = $1`, logtoSub).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return status, err
}

// HandleCancelAccountDeletion cancels a pending purge. Returns 404 if no
// pending row exists (idempotent: calling cancel when already canceled
// returns 404 so the UI stays in sync with reality).
func HandleCancelAccountDeletion(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized",
			Error:  "Authentication required",
		})
	}

	now := time.Now().UTC()
	// Once the purge has started (subscriptions canceled, Logto account
	// deleted) a cancel would only strand the local data, so it is refused.
	tag, err := platform.DBPool.Exec(context.Background(), `
		UPDATE user_deletion_requests
		   SET status = 'canceled', canceled_at = $2, purge_email = NULL
		 WHERE logto_sub = $1 AND status = 'pending' AND purge_started_at IS NULL
	`, userID, now)
	if err != nil {
		log.Printf("[GDPR] cancel deletion for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Failed to cancel deletion",
		})
	}
	if tag.RowsAffected() == 0 {
		var underway bool
		if err := platform.DBPool.QueryRow(context.Background(), `
			SELECT EXISTS (SELECT 1 FROM user_deletion_requests
			  WHERE logto_sub = $1 AND status = 'pending' AND purge_started_at IS NOT NULL)`, userID,
		).Scan(&underway); err != nil {
			log.Printf("[GDPR] cancel deletion for %s: %v", userID, err)
			return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
				Status: "error",
				Error:  "Failed to cancel deletion",
			})
		}
		if underway {
			return c.Status(fiber.StatusConflict).JSON(platform.ErrorResponse{Status: "error", Error: errPurgeUnderway})
		}
		return c.Status(fiber.StatusNotFound).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "No pending deletion request to cancel",
		})
	}

	log.Printf("[GDPR] Account deletion canceled: user=%s", userID)

	// Overview's gdpr block flipped back from "pending" to "canceled".
	platform.InvalidateOverviewCache(context.Background(), userID)

	return c.JSON(fiber.Map{
		"status":      "canceled",
		"canceled_at": now,
	})
}

// HandleAccountDeletionStatus returns the current deletion request
// state for the authenticated user, used by the UI to render a
// pending-deletion banner + countdown.
func HandleAccountDeletionStatus(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized",
			Error:  "Authentication required",
		})
	}
	status, err := getUserDeletionStatus(context.Background(), userID)
	if err != nil {
		log.Printf("[GDPR] status lookup for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Failed to read deletion status",
		})
	}
	if status == nil {
		return c.JSON(fiber.Map{"status": "none"})
	}
	return c.JSON(status)
}

// getUserDeletionStatus reads the latest deletion-request row for a
// user and returns a shape suitable for both the status endpoint and
// the export archive. Returns nil if no row exists.
func getUserDeletionStatus(ctx context.Context, logtoSub string) (map[string]any, error) {
	var status string
	var requestedAt, purgeAt time.Time
	var canceledAt, purgedAt, purgeStartedAt *time.Time
	err := platform.DBPool.QueryRow(ctx, `
		SELECT status, requested_at, purge_at, canceled_at, purged_at, purge_started_at
		  FROM user_deletion_requests WHERE logto_sub = $1
	`, logtoSub).Scan(&status, &requestedAt, &purgeAt, &canceledAt, &purgedAt, &purgeStartedAt)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	out := map[string]any{
		"status":       status,
		"requested_at": requestedAt,
		"purge_at":     purgeAt,
	}
	if canceledAt != nil {
		out["canceled_at"] = canceledAt
	}
	if purgedAt != nil {
		out["purged_at"] = purgedAt
	}
	if purgeStartedAt != nil {
		// Present only while it can no longer be canceled (and after).
		out["purge_started_at"] = purgeStartedAt
	}
	return out, nil
}

// ─── Background purge worker ────────────────────────────────────────

// StartGDPRPurgeWorker kicks off a background goroutine that scans
// `user_deletion_requests` for pending rows whose `purge_at` has
// elapsed and cascades the permanent delete. Called once from the
// server init.
func StartGDPRPurgeWorker(ctx context.Context) {
	// Run once on startup so pods that stayed offline past a
	// purge_at don't leave the request pending until the next tick.
	go func() {
		// Brief delay so the rest of the server finishes initializing
		// (JWKS, channel registry) before we start hitting Logto M2M.
		time.Sleep(10 * time.Second)
		RunGDPRPurgePass(ctx)

		ticker := time.NewTicker(GDPRPurgeInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				RunGDPRPurgePass(ctx)
			}
		}
	}()
}

// runGDPRPurgePass scans for and purges every eligible request.
// Eligibility: `status='pending' AND purge_at <= now() AND
// requested_at <= now() - 24h`. The requested_at floor is a defensive
// guard against a misconfigured purge_at (manual SQL edit, code bug)
// triggering an immediate mass-purge.
func RunGDPRPurgePass(ctx context.Context) {
	now := time.Now().UTC()
	floor := now.Add(-GDPRMinGraceForPurge)

	rows, err := platform.DBPool.Query(ctx, `
		SELECT logto_sub FROM user_deletion_requests
		 WHERE status = 'pending'
		   AND purge_at <= $1
		   AND requested_at <= $2
	`, now, floor)
	if err != nil {
		log.Printf("[GDPR Purge] scan failed: %v", err)
		return
	}
	subs := []string{}
	for rows.Next() {
		var sub string
		if err := rows.Scan(&sub); err == nil {
			subs = append(subs, sub)
		}
	}
	rows.Close()

	for _, sub := range subs {
		if err := PurgeUserAccount(ctx, sub); err != nil {
			log.Printf("[GDPR Purge] %s failed: %v (will retry on next pass)", sub, err)
			reportStuckPurge(ctx, sub, err)
			continue
		}
	}
	if postHogDeletionConfigured() {
		pending, err := platform.DBPool.Query(ctx, `
			SELECT logto_sub FROM posthog_analytics_consents
			WHERE decision = 'declined' AND deletion_status = 'pending'
			ORDER BY updated_at LIMIT 100`)
		if err == nil {
			for pending.Next() {
				var sub string
				if pending.Scan(&sub) == nil {
					requestPostHogDeletion(sub)
				}
			}
			pending.Close()
		}
	}
}

// reportStuckPurge sends one Sentry event per failed pass for a purge that has
// already started: from then on cancel is refused and the row is retried every
// pass, so a persistent failure would otherwise leave only a log line. No sub
// or message text, only the hashed account id and the root error's type.
func reportStuckPurge(ctx context.Context, sub string, purgeErr error) {
	var started bool
	if err := platform.DBPool.QueryRow(ctx,
		`SELECT purge_started_at IS NOT NULL FROM user_deletion_requests WHERE logto_sub = $1`, sub,
	).Scan(&started); err != nil || !started {
		return
	}
	root := purgeErr
	for e := errors.Unwrap(root); e != nil; e = errors.Unwrap(root) {
		root = e
	}
	sentry.WithScope(func(scope *sentry.Scope) {
		scope.SetLevel(sentry.LevelError)
		scope.SetTag("feature", "gdpr-purge")
		scope.SetTag("error_class", fmt.Sprintf("%T", root))
		if id := platform.HashUserSub(sub); id != "" {
			scope.SetUser(sentry.User{ID: id})
		}
		sentry.CaptureMessage("GDPR purge failed after it started")
	})
}

// purgeEmail returns the verified address that ties email-keyed support rows to
// the account. While Logto still has the account it is read fresh and kept with
// the pending request (purge_email); once Logto has forgotten the account, a
// failed earlier pass's kept copy is what is left. "" matches by sub only. The
// copy is cleared when the purge commits.
func purgeEmail(ctx context.Context, logtoSub string) (string, error) {
	email, err := verifiedAccountEmail(logtoSub)
	if err != nil {
		return "", err
	}
	if email != "" {
		if _, err := platform.DBPool.Exec(ctx, `
			UPDATE user_deletion_requests SET purge_email = $2
			 WHERE logto_sub = $1 AND status = 'pending'`, logtoSub, email); err != nil {
			return "", fmt.Errorf("keep email for retry: %w", err)
		}
		return email, nil
	}
	var kept *string
	err = platform.DBPool.QueryRow(ctx,
		`SELECT purge_email FROM user_deletion_requests WHERE logto_sub = $1 AND status = 'pending'`, logtoSub,
	).Scan(&kept)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", fmt.Errorf("read kept email: %w", err)
	}
	if kept == nil {
		return "", nil
	}
	return *kept, nil
}

// stripeCustomerFor returns the account's Stripe customer id, or "" when it has
// none or billing is switched off (STRIPE_DISABLED: this deployment cannot have
// taken a payment).
func stripeCustomerFor(ctx context.Context, logtoSub string) (string, error) {
	var customerID string
	err := platform.DBPool.QueryRow(ctx,
		`SELECT stripe_customer_id FROM stripe_customers WHERE logto_sub = $1`, logtoSub,
	).Scan(&customerID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("read stripe customer: %w", err)
	}
	if stripe.Key == "" {
		return "", nil
	}
	return customerID, nil
}

// cancelLiveSubscriptions cancels every subscription Stripe still lists for
// the account's customer that has not ended. Stripe is asked, not the stored
// subscription id, because a second subscription is never stored. A customer
// Stripe does not have (or has deleted) has nothing to cancel; any other
// Stripe error is returned so the purge stops and the next pass retries. A
// lifetime purchase is a payment, not a subscription, and is not touched.
func cancelLiveSubscriptions(ctx context.Context, logtoSub string) error {
	customerID, err := stripeCustomerFor(ctx, logtoSub)
	if err != nil || customerID == "" {
		return err
	}
	params := &stripe.SubscriptionListParams{Customer: stripe.String(customerID), Status: stripe.String("all")}
	params.Context = ctx
	iter := stripesubscription.List(params)
	for iter.Next() {
		sub := iter.Subscription()
		switch sub.Status {
		case stripe.SubscriptionStatusCanceled, stripe.SubscriptionStatusIncompleteExpired:
			continue
		}
		if _, err := stripesubscription.Cancel(sub.ID, nil); err != nil {
			return fmt.Errorf("cancel %s: %w", sub.ID, err)
		}
		log.Printf("[GDPR Purge] Canceled %s subscription %s for %s", sub.Status, sub.ID, logtoSub)
	}
	err = iter.Err()
	if IsStripeResourceMissing(err) {
		// Stripe answers an unknown customer filter with resource_missing
		// (old mode's id, or deleted at Stripe). Confirm on the customer
		// itself before treating it as "nothing to cancel".
		c, getErr := stripecustomer.Get(customerID, &stripe.CustomerParams{Params: stripe.Params{Context: ctx}})
		if IsStripeResourceMissing(getErr) || (getErr == nil && c.Deleted) {
			log.Printf("[GDPR Purge] Stripe has no customer %s for %s; no subscriptions to cancel", customerID, logtoSub)
			return nil
		}
	}
	return err
}

// closeOpenPurchases expires the account's open Checkout Sessions and cancels
// its unconfirmed lifetime PaymentIntents, so a payment page opened before the
// deletion request cannot complete during the grace period. Best effort: the
// deletion stays scheduled if Stripe fails, and the purge still cancels any
// subscription that gets through.
func closeOpenPurchases(ctx context.Context, logtoSub string) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	customerID, err := stripeCustomerFor(ctx, logtoSub)
	if err != nil || customerID == "" {
		if err != nil {
			log.Printf("[GDPR] close open purchases for %s: %v", logtoSub, err)
		}
		return
	}
	sp := &stripe.CheckoutSessionListParams{Customer: stripe.String(customerID), Status: stripe.String("open")}
	sp.Context = ctx
	sessions := checkoutsession.List(sp)
	for sessions.Next() {
		s := sessions.CheckoutSession()
		if _, err := checkoutsession.Expire(s.ID, &stripe.CheckoutSessionExpireParams{Params: stripe.Params{Context: ctx}}); err != nil {
			log.Printf("[GDPR] expire checkout session %s for %s: %v", s.ID, logtoSub, err)
		}
	}
	if err := sessions.Err(); err != nil {
		log.Printf("[GDPR] list checkout sessions for %s: %v", logtoSub, err)
	}
	pp := &stripe.PaymentIntentListParams{Customer: stripe.String(customerID)}
	pp.Context = ctx
	intents := stripepaymentintent.List(pp)
	for intents.Next() {
		pi := intents.PaymentIntent()
		// Only our own lifetime intents (HandleCreatePaymentIntent); an
		// invoice's intent belongs to its subscription.
		if pi.Metadata["plan"] != "lifetime" {
			continue
		}
		switch pi.Status {
		case stripe.PaymentIntentStatusRequiresPaymentMethod, stripe.PaymentIntentStatusRequiresConfirmation, stripe.PaymentIntentStatusRequiresAction:
			if _, err := stripepaymentintent.Cancel(pi.ID, &stripe.PaymentIntentCancelParams{Params: stripe.Params{Context: ctx}}); err != nil {
				log.Printf("[GDPR] cancel payment intent %s for %s: %v", pi.ID, logtoSub, err)
			}
		}
	}
	if err := intents.Err(); err != nil {
		log.Printf("[GDPR] list payment intents for %s: %v", logtoSub, err)
	}
}

// purgeUserAccount executes the full cascade for one user, in order:
// Logto first (revokes sign-in access immediately), then local DB
// rows, then marks the request as purged. Stripe records for lifetime
// customers are anonymized, not deleted, so tax records stay intact.
func PurgeUserAccount(ctx context.Context, logtoSub string) error {
	log.Printf("[GDPR Purge] Starting purge for %s", logtoSub)

	// Email-keyed support rows are matched on the address Logto verified, and
	// Logto is about to forget it: read it first. A failed read aborts before
	// anything is deleted, so the next pass retries.
	email, err := purgeEmail(ctx, logtoSub)
	if err != nil {
		return fmt.Errorf("read logto email: %w", err)
	}

	// The last point where a cancel can still be honoured: the purge is
	// marked started, committed on its own, before anything irreversible
	// (Stripe cancel, Logto delete). A cancel that landed since the scan
	// leaves nothing pending to mark and stops the purge here. From now on
	// the cancel endpoint refuses, and the row stays pending (so the next
	// pass retries) until the cascade commits, even if this pass fails
	// after Logto has forgotten the account (SCROLLR-477 B3-3).
	if tag, err := platform.DBPool.Exec(ctx, `
		UPDATE user_deletion_requests SET purge_started_at = COALESCE(purge_started_at, now())
		 WHERE logto_sub = $1 AND status = 'pending'`, logtoSub); err != nil {
		return fmt.Errorf("mark purge started: %w", err)
	} else if tag.RowsAffected() == 0 {
		log.Printf("[GDPR Purge] %s no longer pending (canceled); skipped", logtoSub)
		return nil
	}
	// The account page must now stop offering Cancel.
	platform.InvalidateOverviewCache(ctx, logtoSub)

	// The cascade's transaction locks the request row across the
	// irreversible steps, so a second replica purging the same account
	// waits here (or on the statement above) and then skips.
	tx, err := platform.DBPool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)
	var stillPending bool
	if err := tx.QueryRow(ctx, `
		SELECT true FROM user_deletion_requests
		 WHERE logto_sub = $1 AND status = 'pending' FOR UPDATE`, logtoSub,
	).Scan(&stillPending); errors.Is(err, pgx.ErrNoRows) {
		log.Printf("[GDPR Purge] %s no longer pending (purged by another pass); skipped", logtoSub)
		return nil
	} else if err != nil {
		return fmt.Errorf("lock deletion request: %w", err)
	}

	// A subscription started during the grace period would keep charging an
	// account nobody can sign in to: cancel it at Stripe while the billing row
	// still names the customer. This runs before the Logto delete and is safe
	// to repeat, so a failed pass retries it.
	if err := cancelLiveSubscriptions(ctx, logtoSub); err != nil {
		return fmt.Errorf("cancel stripe subscriptions: %w", err)
	}

	// Step 1: Logto delete. Doing this first guarantees the user can't
	// sign in even if the local cascade partially fails.
	if err := DeleteLogtoUser(logtoSub); err != nil {
		return fmt.Errorf("delete logto user: %w", err)
	}
	InvalidateAccountAccess(logtoSub)

	// The GitHub grant is revoked at GitHub before its row goes (best
	// effort: GitHub being down must not block a purge).
	githubapp.RevokeGrant(ctx, logtoSub)

	// Step 2: Local DB cascade, in the transaction opened above.
	if err := lockAccountMutation(ctx, tx, logtoSub); err != nil {
		return fmt.Errorf("lock account mutation: %w", err)
	}
	if actor := platform.HashUserSub(logtoSub); actor != "" {
		if _, err := tx.Exec(ctx, `DELETE FROM security_request_audit WHERE actor=$1`, actor); err != nil {
			return fmt.Errorf("delete security request activity: %w", err)
		}
		if _, err := tx.Exec(ctx, `DELETE FROM rss_security_events WHERE actor=$1`, actor); err != nil {
			return fmt.Errorf("delete RSS security activity: %w", err)
		}
	}

	// Targets and articles are shared; remove only this account's ownership and attribution.
	if _, err := tx.Exec(ctx, `DELETE FROM user_custom_feeds WHERE logto_sub=$1`, logtoSub); err != nil {
		return fmt.Errorf("delete custom feed ownership: %w", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE tracked_feeds SET added_by=NULL WHERE added_by=$1`, logtoSub); err != nil {
		return fmt.Errorf("clear feed attribution: %w", err)
	}

	// Widget configs (user_widgets rows)
	if _, err := tx.Exec(ctx,
		`DELETE FROM user_widgets WHERE logto_sub = $1`, logtoSub,
	); err != nil {
		return fmt.Errorf("delete user_widgets: %w", err)
	}

	// Stripe customers: anonymize if lifetime, delete otherwise.
	var lifetime bool
	err = tx.QueryRow(ctx,
		`SELECT lifetime FROM stripe_customers WHERE logto_sub = $1`, logtoSub,
	).Scan(&lifetime)
	if err == nil {
		if lifetime {
			// Anonymize: replace logto_sub with a placeholder so the
			// row no longer references the user, but the payment
			// record survives for accounting / tax audits.
			placeholder := fmt.Sprintf("deleted-%s", uuid.New().String())
			if _, err := tx.Exec(ctx, `
				UPDATE stripe_customers
				   SET logto_sub = $2, updated_at = now()
				 WHERE logto_sub = $1
			`, logtoSub, placeholder); err != nil {
				return fmt.Errorf("anonymize stripe_customers: %w", err)
			}
		} else {
			if _, err := tx.Exec(ctx,
				`DELETE FROM stripe_customers WHERE logto_sub = $1`, logtoSub,
			); err != nil {
				return fmt.Errorf("delete stripe_customers: %w", err)
			}
		}
	} else if err != pgx.ErrNoRows {
		return fmt.Errorf("read stripe_customers: %w", err)
	}

	// Lifetime checkout reservations (always clear logto_sub; completed lifetime
	// occupancy lives on stripe_customers.lifetime = true, which is anonymized above).
	if _, err := tx.Exec(ctx,
		`DELETE FROM lifetime_reservations WHERE logto_sub = $1`, logtoSub,
	); err != nil {
		return fmt.Errorf("delete lifetime_reservations: %w", err)
	}

	// Connect GitHub tokens (SCROLLR-304).
	if _, err := tx.Exec(ctx,
		`DELETE FROM github_connections WHERE logto_sub = $1`, logtoSub,
	); err != nil {
		return fmt.Errorf("delete github_connections: %w", err)
	}

	if err := purgeSupportData(ctx, tx, logtoSub, email); err != nil {
		return err
	}

	// Catalog requests ("tell me when X ships") are keyed on the user.
	if _, err := tx.Exec(ctx,
		`DELETE FROM catalog_requests WHERE logto_sub = $1`, logtoSub,
	); err != nil {
		return fmt.Errorf("delete catalog_requests: %w", err)
	}

	// Opt-in product measurement. Daily facts cascade from the enrollment
	// row, removing both the account association and its cohort metadata.
	if _, err := tx.Exec(ctx,
		`DELETE FROM product_analytics_enrollments WHERE logto_sub = $1`, logtoSub,
	); err != nil {
		return fmt.Errorf("delete product analytics: %w", err)
	}
	if _, err := tx.Exec(ctx,
		`DELETE FROM posthog_analytics_events WHERE logto_sub = $1`, logtoSub,
	); err != nil {
		return fmt.Errorf("delete PostHog analytics export mirror: %w", err)
	}
	deletionStatus := "pending"
	if _, err := tx.Exec(ctx, `
			INSERT INTO posthog_analytics_consents (logto_sub, decision, deletion_status)
			VALUES ($1, 'declined', $2)
			ON CONFLICT (logto_sub) DO UPDATE
			SET decision = 'declined', deletion_status = EXCLUDED.deletion_status,
			    decided_at = NOW(), updated_at = NOW()`, logtoSub, deletionStatus); err != nil {
		return fmt.Errorf("disable PostHog analytics: %w", err)
	}

	// Preferences (must come after anything that might reference them).
	if _, err := tx.Exec(ctx,
		`DELETE FROM user_preferences WHERE logto_sub = $1`, logtoSub,
	); err != nil {
		return fmt.Errorf("delete user_preferences: %w", err)
	}

	// Mark the request as purged.
	if _, err := tx.Exec(ctx, `
		UPDATE user_deletion_requests
		   SET status = 'purged', purged_at = now(), purge_email = NULL
		 WHERE logto_sub = $1
	`, logtoSub); err != nil {
		return fmt.Errorf("mark purged: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit tx: %w", err)
	}

	// User row is gone; drop any cached overview so a stale background
	// poll doesn't briefly return data for a purged account.
	platform.InvalidateOverviewCache(ctx, logtoSub)
	githubapp.ForgetCache(ctx, logtoSub)
	removeRecentPresence(logtoSub)
	RemoveLivePresence(ctx, logtoSub)
	if deletionStatus == "pending" && postHogDeletionConfigured() {
		go requestPostHogDeletion(logtoSub)
	}

	log.Printf("[GDPR Purge] Completed purge for %s", logtoSub)
	return nil
}
