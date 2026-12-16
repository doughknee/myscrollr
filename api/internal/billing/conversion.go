package billing

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/accounts"
	"github.com/brandon-relentnet/myscrollr/api/internal/events"
	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/brandon-relentnet/myscrollr/api/internal/widgets"
	"github.com/gofiber/fiber/v2"
	"github.com/jackc/pgx/v5"
	"github.com/stripe/stripe-go/v82"
	checkoutsession "github.com/stripe/stripe-go/v82/checkout/session"
)

// =============================================================================
// v1.9.0 conversion: one-click desktop checkout and the cardless trial
// =============================================================================

// CardlessTrialDays is how long the one-per-account Unlimited trial lasts.
const CardlessTrialDays = 14

// TrialExpiryInterval is how often every replica looks for ended trials.
// The claim in expireTrial makes concurrent passes safe.
const TrialExpiryInterval = 10 * time.Minute

// desktopCheckoutPriceEnv maps the desktop's plan choice to the env var
// holding that price: the same two prices the website sells, one source of
// truth. Unset (a dev stack without Stripe) answers 503, and the desktop
// opens the website instead.
var desktopCheckoutPriceEnv = map[string]string{
	"annual":  "STRIPE_PRICE_ANNUAL",
	"monthly": "STRIPE_PRICE_MONTHLY",
}

// HandleDesktopCheckout answers POST /users/me/subscription/desktop-checkout
// with a hosted Stripe Checkout URL for the signed-in desktop user, so
// Upgrade goes straight to payment instead of a website sign-in.
func HandleDesktopCheckout(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized", Error: "Authentication required",
		})
	}

	var req struct {
		Plan string `json:"plan"`
	}
	if len(c.Body()) > 0 {
		if err := c.BodyParser(&req); err != nil {
			return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
				Status: "error", Error: "Invalid request body",
			})
		}
	}
	if req.Plan == "" {
		req.Plan = "annual"
	}
	envName, ok := desktopCheckoutPriceEnv[req.Plan]
	if !ok {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: `plan must be "annual" or "monthly"`,
		})
	}
	priceID := os.Getenv(envName)
	plan, onSale := purchasablePlan(priceID)
	if !onSale {
		return c.Status(fiber.StatusServiceUnavailable).JSON(platform.ErrorResponse{
			Status: "error", Error: "Checkout is not available from the app yet",
		})
	}

	var existingPlan, existingStatus string
	var isLifetime bool
	err := platform.DBPool.QueryRow(context.Background(),
		`SELECT plan, status, lifetime FROM stripe_customers WHERE logto_sub = $1`, userID,
	).Scan(&existingPlan, &existingStatus, &isLifetime)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		log.Printf("[Billing] Desktop checkout lookup failed for %s: %v", platform.HashUserSub(userID), err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to create checkout session",
		})
	}
	// canceling and past_due still have a live subscription: the way back is
	// the portal, not a second subscription.
	stillLive := existingPlan != "free" && (existingStatus == "canceling" || existingStatus == "past_due")
	if err == nil && (stillLive || hasSubscriptionConflict(existingPlan, existingStatus, isLifetime, plan)) {
		return c.Status(fiber.StatusConflict).JSON(platform.ErrorResponse{
			Status: "error", Error: "You already have an active subscription",
		})
	}

	// The desktop token may not carry the email claim; Logto's verified
	// address is the fallback. Neither is required: Checkout asks for one.
	email, _ := c.Locals("user_email").(string)
	if email == "" {
		email, _ = accounts.LogtoPrimaryEmail(userID)
	}
	customerID, err := getOrCreateStripeCustomer(userID, email)
	if err != nil {
		log.Printf("[Billing] Failed to create Stripe customer for %s: %v", platform.HashUserSub(userID), err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to initialize billing",
		})
	}

	frontendURL := configuredFrontendURL()
	// No Stripe trial here: the cardless trial is the trial now, and
	// someone clicking "Upgrade now" chose to pay.
	params := &stripe.CheckoutSessionParams{
		Customer: stripe.String(customerID),
		Mode:     stripe.String(string(stripe.CheckoutSessionModeSubscription)),
		LineItems: []*stripe.CheckoutSessionLineItemParams{
			{Price: stripe.String(priceID), Quantity: stripe.Int64(1)},
		},
		SuccessURL: stripe.String(frontendURL + "/account?upgraded=1"),
		CancelURL:  stripe.String(frontendURL + "/uplink"),
	}
	params.AddMetadata("logto_sub", userID)
	params.AddMetadata("plan", plan)

	session, err := checkoutsession.New(params)
	if err != nil {
		log.Printf("[Billing] Failed to create desktop checkout for %s: %v", platform.HashUserSub(userID), err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to create checkout session",
		})
	}
	return c.JSON(fiber.Map{"url": session.URL})
}

// trialState is the cardless trial as user_preferences stores it.
type trialState struct {
	StartedAt *time.Time
	EndsAt    *time.Time
	ExpiredAt *time.Time
}

// active reports whether the trial is granting access right now.
func (t trialState) active(now time.Time) bool {
	return t.EndsAt != nil && t.ExpiredAt == nil && now.Before(*t.EndsAt)
}

// due reports whether the trial has ended but its access is not yet removed.
func (t trialState) due(now time.Time) bool {
	return t.EndsAt != nil && t.ExpiredAt == nil && !now.Before(*t.EndsAt)
}

func loadTrial(ctx context.Context, db billingDB, userID string) (trialState, error) {
	var t trialState
	err := db.QueryRow(ctx,
		`SELECT trial_started_at, trial_ends_at, trial_expired_at FROM user_preferences WHERE logto_sub = $1`, userID,
	).Scan(&t.StartedAt, &t.EndsAt, &t.ExpiredAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return trialState{}, nil
	}
	return t, err
}

// billingRow is the slice of stripe_customers the trial rules read.
type billingRow struct {
	Exists   bool
	Plan     string
	Status   string
	SubID    *string
	Lifetime bool
}

func loadBillingRow(ctx context.Context, db billingDB, userID string) (billingRow, error) {
	r := billingRow{Exists: true}
	err := db.QueryRow(ctx,
		`SELECT plan, status, stripe_subscription_id, lifetime FROM stripe_customers WHERE logto_sub = $1`, userID,
	).Scan(&r.Plan, &r.Status, &r.SubID, &r.Lifetime)
	if errors.Is(err, pgx.ErrNoRows) {
		return billingRow{}, nil
	}
	return r, err
}

// trialEligible: one trial per account, only for a free account that has
// never had a subscription or lifetime. tier is the JWT's, so a comped or
// staff account (a role without a Stripe row) is not offered one either.
func trialEligible(tier string, t trialState, b billingRow) bool {
	if tier != "free" || t.StartedAt != nil {
		return false
	}
	if !b.Exists {
		return true
	}
	return !b.Lifetime && !hadSubscription(b.Plan, b.Status, b.SubID)
}

// withCardlessTrial adds the trial to a subscription answer. A free plan
// with a running trial reads as "trialing", so the desktop's tier check
// expects Ultimate and refreshes its token to match. A used trial also sets
// HadPriorSub: checkout grants no 7-day Stripe trial after it
// (hadPriorSubscription), so the pricing page must not promise one.
func withCardlessTrial(resp platform.SubscriptionResponse, t trialState, eligible bool, now time.Time) platform.SubscriptionResponse {
	resp.TrialEligible = eligible
	if t.StartedAt != nil {
		resp.HadPriorSub = true
	}
	if resp.Plan == "free" && t.active(now) {
		end := t.EndsAt.Unix()
		resp.Status = "trialing"
		resp.TrialEnd = &end
		resp.CardlessTrial = true
	}
	return resp
}

// HandleStartTrial answers POST /users/me/trial/start: it starts the
// 14-day cardless Unlimited trial once per account. Calling it again while
// the trial runs returns the same trial; after it, 409.
func HandleStartTrial(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized", Error: "Authentication required",
		})
	}
	tier := platform.TierFromRoles(platform.GetUserRoles(c))

	var endsAt time.Time
	refusal := ""
	err := withUserBillingLock(context.Background(), userID, func(db billingDB) error {
		ctx := context.Background()
		t, err := loadTrial(ctx, db, userID)
		if err != nil {
			return fmt.Errorf("read trial: %w", err)
		}
		if t.active(time.Now()) {
			// Re-grant (Logto answers 422 for a role already held): a start
			// whose grant failed, or whose role a webhook removed, is
			// repaired by asking again.
			endsAt = *t.EndsAt
			if err := accounts.AssignUltimateRole(userID); err != nil {
				return fmt.Errorf("assign ultimate role: %w", err)
			}
			return nil
		}
		b, err := loadBillingRow(ctx, db, userID)
		if err != nil {
			return fmt.Errorf("read billing: %w", err)
		}
		if !trialEligible(tier, t, b) {
			refusal = "Your free trial has already been used"
			if t.StartedAt == nil {
				refusal = "Your account is not eligible for a free trial"
			}
			return nil
		}

		err = db.QueryRow(ctx,
			`INSERT INTO user_preferences (logto_sub, trial_started_at, trial_ends_at)
			 VALUES ($1, now(), now() + make_interval(days => $2))
			 ON CONFLICT (logto_sub) DO UPDATE SET
			   trial_started_at = now(), trial_ends_at = now() + make_interval(days => $2)
			 WHERE user_preferences.trial_started_at IS NULL
			 RETURNING trial_ends_at`,
			userID, CardlessTrialDays,
		).Scan(&endsAt)
		if errors.Is(err, pgx.ErrNoRows) {
			refusal = "Your free trial has already been used"
			return nil
		}
		if err != nil {
			return fmt.Errorf("start trial: %w", err)
		}

		if err := accounts.AssignUltimateRole(userID); err != nil {
			// The record stays: a timeout may still have granted the role, and
			// the expiry pass must be able to take it back. Calling start
			// again while the trial runs retries the grant.
			return fmt.Errorf("assign ultimate role: %w", err)
		}
		log.Printf("[Trial] Started for %s, ends %s", platform.HashUserSub(userID), endsAt.Format(time.RFC3339))
		return nil
	})
	if err != nil {
		log.Printf("[Trial] Start failed for %s: %v", platform.HashUserSub(userID), err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to start your trial",
		})
	}
	if refusal != "" {
		return c.Status(fiber.StatusConflict).JSON(platform.ErrorResponse{
			Status: "error", Error: refusal,
		})
	}

	platform.InvalidateOverviewCache(c.Context(), userID)
	events.PublishEntitlementChanged(userID)
	return c.JSON(fiber.Map{"trial_ends_at": endsAt, "tier": tierUltimate})
}

// trialExpiryAction decides what an ended trial takes away, given what the
// account pays for. The trial granted only Ultimate, so only Ultimate is
// ever removed; a paid plan that grants Ultimate (lifetime, an Ultimate
// plan, a Stripe trial) keeps it. pruneTier is the tier whose slot cap the
// remaining widgets must fit.
func trialExpiryAction(b billingRow) (removeUltimate bool, pruneTier string) {
	if b.Lifetime {
		return false, ""
	}
	switch b.Status {
	case "active", "trialing", "past_due", "canceling":
		if b.Plan != "free" {
			if tier := decideCheckoutTier(b.Status, b.Plan); tier != tierUltimate {
				return true, tier
			}
			return false, ""
		}
	}
	return true, "free"
}

// expireTrial ends one user's trial: removes the trial's Ultimate role
// unless a purchase covers it, disables the widgets over the remaining cap
// (never deletes them), and only then marks the trial expired. The billing
// lock keeps replicas from doing it twice; a crash or a Logto failure
// before the mark leaves the trial due, so the next pass redoes the
// (idempotent) work.
func expireTrial(ctx context.Context, userID string) error {
	return withUserBillingLock(ctx, userID, func(db billingDB) error {
		t, err := loadTrial(ctx, db, userID)
		if err != nil {
			return fmt.Errorf("read trial: %w", err)
		}
		if !t.due(time.Now()) {
			return nil // not due, or another replica already ended it
		}
		b, err := loadBillingRow(ctx, db, userID)
		if err != nil {
			return fmt.Errorf("read billing: %w", err)
		}
		removeUltimate, pruneTier := trialExpiryAction(b)
		if removeUltimate {
			if err := accounts.RemoveUltimateRole(userID); err != nil {
				return fmt.Errorf("remove ultimate role: %w", err)
			}
		}
		if pruneTier != "" {
			// On the lock's connection (one pool slot, not two). A failure
			// leaves the trial due, so the next pass retries it.
			if err := widgets.PruneWidgetsForTierWith(ctx, db, userID, pruneTier); err != nil {
				return fmt.Errorf("prune widgets: %w", err)
			}
		}
		if _, err := db.Exec(ctx,
			`UPDATE user_preferences SET trial_expired_at = now() WHERE logto_sub = $1`, userID,
		); err != nil {
			return fmt.Errorf("mark trial expired: %w", err)
		}
		log.Printf("[Trial] Ended for %s (kept tier: %q)", platform.HashUserSub(userID), pruneTier)
		platform.InvalidateOverviewCache(ctx, userID)
		events.PublishEntitlementChanged(userID)
		return nil
	})
}

// keepActiveTrial re-grants Ultimate after a subscription path cleared every
// paid role, when the account's cardless trial is still running, and reports
// whether it did (the caller then skips pruning to Free). A lookup failure
// keeps the roles cleared: the trial start endpoint repairs it on request.
func keepActiveTrial(db billingDB, userID string) bool {
	t, err := loadTrial(context.Background(), db, userID)
	if err != nil || !t.active(time.Now()) {
		return false
	}
	if err := accounts.AssignUltimateRole(userID); err != nil {
		log.Printf("[Trial] Failed to keep trial role for %s: %v", platform.HashUserSub(userID), err)
		return false
	}
	return true
}

// RunTrialExpiryPass ends every trial that is due.
func RunTrialExpiryPass(ctx context.Context) {
	rows, err := platform.DBPool.Query(ctx,
		`SELECT logto_sub FROM user_preferences
		 WHERE trial_ends_at <= now() AND trial_expired_at IS NULL
		 LIMIT 500`)
	if err != nil {
		log.Printf("[Trial] Expiry scan failed: %v", err)
		platform.ReportJobFailure(ctx, "Trial expiry scan")
		return
	}
	subs, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		log.Printf("[Trial] Expiry scan failed: %v", err)
		platform.ReportJobFailure(ctx, "Trial expiry scan")
		return
	}
	failed := false
	for _, sub := range subs {
		if err := expireTrial(ctx, sub); err != nil {
			failed = true
			log.Printf("[Trial] Expiry for %s failed (retrying next pass): %v", platform.HashUserSub(sub), err)
		}
	}
	if failed {
		platform.ReportJobFailure(ctx, "Trial expiry")
	}
}

// StartTrialExpiryWorker runs RunTrialExpiryPass now and every
// TrialExpiryInterval until ctx ends. HandleGetSubscription also ends a due
// trial on request, so the worker's interval is the worst case, not the norm.
func StartTrialExpiryWorker(ctx context.Context) {
	go func() {
		ticker := time.NewTicker(TrialExpiryInterval)
		defer ticker.Stop()
		for {
			RunTrialExpiryPass(ctx)
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
}
