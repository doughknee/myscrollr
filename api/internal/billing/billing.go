package billing

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"strings"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/accounts"
	"github.com/brandon-relentnet/myscrollr/api/internal/events"
	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/gofiber/fiber/v2"
	"github.com/jackc/pgx/v5"
	"github.com/stripe/stripe-go/v82"
	billingportalsession "github.com/stripe/stripe-go/v82/billingportal/session"
	checkoutsession "github.com/stripe/stripe-go/v82/checkout/session"
	stripecustomer "github.com/stripe/stripe-go/v82/customer"
	stripeinvoice "github.com/stripe/stripe-go/v82/invoice"
	stripepaymentmethod "github.com/stripe/stripe-go/v82/paymentmethod"
	stripeprice "github.com/stripe/stripe-go/v82/price"
	stripesetupintent "github.com/stripe/stripe-go/v82/setupintent"
	stripesubscription "github.com/stripe/stripe-go/v82/subscription"
	subscriptionschedule "github.com/stripe/stripe-go/v82/subscriptionschedule"
)

// =============================================================================
// Stripe Billing Handlers
// =============================================================================

// initStripe sets the Stripe API key and optionally redirects the SDK to a
// mock server when STRIPE_API_URL is set (e.g. for local testing with
// stripe-mock).  In production STRIPE_API_URL is unset and the SDK uses
// its default https://api.stripe.com endpoint.
func InitStripe() {
	key := os.Getenv("STRIPE_SECRET_KEY")
	if key == "" {
		// STRIPE_DISABLED is the escape hatch for local dev or staging
		// environments that intentionally run without billing. Production
		// must always have a key set; silently continuing used to leave
		// the /users/me/subscription/* routes 500ing forever.
		if os.Getenv("STRIPE_DISABLED") == "true" {
			log.Println("[Billing] STRIPE_SECRET_KEY not set and STRIPE_DISABLED=true — billing endpoints will return errors")
			return
		}
		log.Fatal("[Billing] STRIPE_SECRET_KEY is required (set STRIPE_DISABLED=true to run without billing)")
	}
	stripe.Key = key

	// Allow redirecting all Stripe SDK calls to a mock server for testing.
	if mockURL := os.Getenv("STRIPE_API_URL"); mockURL != "" {
		stripe.SetBackend(stripe.APIBackend, stripe.GetBackendWithConfig(
			stripe.APIBackend,
			&stripe.BackendConfig{URL: stripe.String(mockURL)},
		))
		log.Printf("[Billing] Stripe API redirected to mock: %s", mockURL)
	}

	log.Println("[Billing] Stripe API initialized")
}

// planFromPriceID maps a Stripe price ID to a plan name. It recognises every
// price an account may still be billed on, which is wider than what is on
// sale: webhooks and renewals for retired prices must keep resolving to a
// real plan. What a customer may BUY is purchasablePlan, below.
func planFromPriceID(priceID string) string {
	priceMap := map[string]string{
		// Retired Uplink prices (the pre-2026-12 $9.99/mo and $79.99/yr).
		// Optional. Once STRIPE_PRICE_MONTHLY/ANNUAL point at the current
		// prices, these keep existing subscribers resolving to their plan
		// instead of "unknown". Listed first so a current price wins if the
		// same ID is ever set in both.
		os.Getenv("STRIPE_PRICE_LEGACY_MONTHLY"): "monthly",
		os.Getenv("STRIPE_PRICE_LEGACY_ANNUAL"):  "annual",
		// Uplink, the one plan on sale
		os.Getenv("STRIPE_PRICE_MONTHLY"):  "monthly",
		os.Getenv("STRIPE_PRICE_ANNUAL"):   "annual",
		os.Getenv("STRIPE_PRICE_LIFETIME"): "lifetime",
		// Uplink Pro (retired, still billed for existing subscribers)
		os.Getenv("STRIPE_PRICE_PRO_MONTHLY"): "pro_monthly",
		os.Getenv("STRIPE_PRICE_PRO_ANNUAL"):  "pro_annual",
		// Uplink Ultimate (retired, still billed for existing subscribers)
		os.Getenv("STRIPE_PRICE_ULTIMATE_MONTHLY"): "ultimate_monthly",
		os.Getenv("STRIPE_PRICE_ULTIMATE_ANNUAL"):  "ultimate_annual",
	}

	// Remove empty-key entry (unset env vars map to "")
	delete(priceMap, "")

	if plan, ok := priceMap[priceID]; ok {
		return plan
	}
	return "unknown"
}

// purchasablePlan reports the plan a price ID buys, and whether that price is
// on sale. Only the current Uplink monthly and annual prices are: a retired
// Pro, Ultimate, legacy or lifetime price ID is refused on every purchase
// path, even though planFromPriceID still recognises it for renewals.
func purchasablePlan(priceID string) (string, bool) {
	if priceID == "" {
		return "", false
	}
	switch priceID {
	case os.Getenv("STRIPE_PRICE_MONTHLY"):
		return "monthly", true
	case os.Getenv("STRIPE_PRICE_ANNUAL"):
		return "annual", true
	}
	return "", false
}

// isProPlan returns true if the plan name corresponds to the Uplink Pro tier.
func isProPlan(plan string) bool {
	switch plan {
	case "pro_monthly", "pro_annual":
		return true
	}
	return false
}

// isUltimatePlan returns true if the plan name corresponds to the top-tier (Uplink Ultimate).
func isUltimatePlan(plan string) bool {
	switch plan {
	case "ultimate_monthly", "ultimate_annual":
		return true
	}
	return false
}

// planRank returns a numeric rank for comparing plan tiers.
// Higher rank = higher tier. Used to determine upgrade vs downgrade.
func planRank(plan string) int {
	switch {
	case isUltimatePlan(plan):
		return 3
	case isProPlan(plan):
		return 2
	default:
		return 1 // uplink (monthly, annual, lifetime)
	}
}

// hasSubscriptionConflict reports whether an existing billing record blocks
// starting a new subscription checkout for newPlan. Any active, trialing or
// past-due paid plan conflicts — including lifetime, which since the 2026-07-02
// repricing IS permanent Ultimate: there is no higher tier a lifetime
// member could subscribe to, so the old "stack a discounted Ultimate on
// top" exception (and its 50%-off coupon) is retired.
//
// Shared by HandleCreateCheckoutSession, HandleCreateSetupIntent, and
// HandleConfirmSubscription so the eligibility rule can't drift between the
// checkout entry points.
func hasSubscriptionConflict(existingPlan, existingStatus string, isLifetime bool, newPlan string) bool {
	_ = newPlan // every plan conflicts equally now; kept for call-site clarity
	if isLifetime {
		return true
	}
	if existingPlan == "free" {
		return false
	}
	// past_due is a live Stripe subscription that is retrying its invoice,
	// and canceling is one that runs to the end of its paid period. A second
	// checkout on either would leave two subscriptions on one account, so
	// the customer is sent to fix the one they have
	// (subscriptionConflictMessage).
	switch existingStatus {
	case "active", "trialing", "past_due", "canceling":
		return true
	}
	return false
}

// subscriptionConflictMessage is what a refused checkout tells the customer.
func subscriptionConflictMessage(existingStatus string) string {
	switch existingStatus {
	case "past_due":
		return "Your last payment failed. Update your payment method from Manage Subscription on your account page instead of starting a new subscription."
	case "canceling":
		return "Your subscription is still active until the end of its billing period. Resume it from Manage Subscription on your account page instead of starting a new one."
	}
	return "You already have an active subscription"
}

// hadPriorSubscription answers "has this account had a subscription before?"
// for trial eligibility. It stays true after a cancellation; see
// hadSubscription for the rule. A cardless trial (v1.9.0) counts too, so
// nobody gets the 7-day Stripe trial on top of the 14-day one. db is the
// caller's connection when it already holds one (a transaction), so a lock
// holder never waits on a second pooled connection (DB_MAX_CONNS is 3).
func hadPriorSubscription(db billingDB, userID string) (bool, error) {
	var usedTrial bool
	if err := db.QueryRow(context.Background(),
		`SELECT EXISTS (SELECT 1 FROM user_preferences WHERE logto_sub = $1 AND trial_started_at IS NOT NULL)`, userID,
	).Scan(&usedTrial); err != nil {
		return false, err
	}
	if usedTrial {
		return true, nil
	}
	var plan, status string
	var subID *string
	err := db.QueryRow(context.Background(),
		`SELECT plan, status, stripe_subscription_id FROM stripe_customers WHERE logto_sub = $1`, userID,
	).Scan(&plan, &status, &subID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return hadSubscription(plan, status, subID), nil
}

// getOrCreateStripeCustomer looks up or creates a Stripe customer for the user.
// Only a customer Stripe reports deleted or missing (e.g. after a Stripe mode
// switch) is replaced: its record is deleted and a fresh customer created. Any
// other Stripe error fails the request and leaves the record alone, so a
// timeout cannot cost the account its trial history or its subscription link.
func getOrCreateStripeCustomer(logtoSub, email string) (string, error) {
	// Check DB first
	var customerID string
	err := platform.DBPool.QueryRow(context.Background(),
		`SELECT stripe_customer_id FROM stripe_customers WHERE logto_sub = $1`, logtoSub,
	).Scan(&customerID)
	if err == nil && customerID != "" {
		// Verify the cached customer still exists in Stripe and isn't deleted
		c, stripeErr := stripecustomer.Get(customerID, nil)
		if stripeErr != nil && !accounts.IsStripeResourceMissing(stripeErr) {
			return "", fmt.Errorf("check stripe customer %s: %w", customerID, stripeErr)
		}
		if stripeErr == nil && !c.Deleted {
			// Backfill email if the Stripe customer was created without one
			if c.Email == "" && email != "" {
				stripecustomer.Update(customerID, &stripe.CustomerParams{
					Email: stripe.String(email),
				})
			}
			return customerID, nil
		}
		// Stale, deleted, or invalid customer — purge and recreate
		log.Printf("[Billing] Stale Stripe customer %s for %s (deleted=%v), recreating", customerID, logtoSub, c != nil && c.Deleted)
		_, _ = platform.DBPool.Exec(context.Background(),
			`DELETE FROM stripe_customers WHERE logto_sub = $1`, logtoSub)
	}

	// Create Stripe customer
	params := &stripe.CustomerParams{
		Email: stripe.String(email),
	}
	params.AddMetadata("logto_sub", logtoSub)
	c, err := stripecustomer.New(params)
	if err != nil {
		return "", err
	}

	// Insert into DB
	_, err = platform.DBPool.Exec(context.Background(),
		`INSERT INTO stripe_customers (logto_sub, stripe_customer_id)
		 VALUES ($1, $2)
		 ON CONFLICT (logto_sub) DO UPDATE SET stripe_customer_id = $2, updated_at = now()`,
		logtoSub, c.ID,
	)
	if err != nil {
		log.Printf("[Billing] DB insert for customer %s failed: %v", logtoSub, err)
	}

	return c.ID, nil
}

// RefuseWhileDeletionPending stops every purchase route while the account is
// scheduled for deletion, and after it has been deleted (an access token can
// outlive the Logto account): the purge would otherwise remove an account
// that Stripe keeps charging (SCROLLR-465, SCROLLR-477). Mounted after
// LogtoAuth.
func RefuseWhileDeletionPending(c *fiber.Ctx) error {
	status, err := accounts.DeletionRequestStatus(context.Background(), platform.GetUserID(c))
	if err != nil {
		log.Printf("[Billing] Deletion status lookup failed: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to initialize billing",
		})
	}
	switch status {
	case "pending":
		return c.Status(fiber.StatusConflict).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Your account is scheduled for deletion. Cancel the deletion on your account page before you subscribe or buy.",
		})
	case "purged":
		return c.Status(fiber.StatusConflict).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "This account has been deleted.",
		})
	}
	return c.Next()
}

// getFrontendURL determines the frontend origin for Stripe return URLs.
// Prefers the request's Origin header so redirects always match the caller.
func getFrontendURL(c *fiber.Ctx) string {
	if origin := c.Get("Origin"); origin != "" {
		// Desktop app sends "tauri://localhost" which isn't a valid browser URL.
		// Only use the Origin if it's an HTTP(S) URL.
		if strings.HasPrefix(origin, "http://") || strings.HasPrefix(origin, "https://") {
			return strings.TrimSuffix(origin, "/")
		}
	}
	return configuredFrontendURL()
}

// configuredFrontendURL is the website, from FRONTEND_URL. Desktop checkout
// uses it directly: the Tauri webview's Origin is no website (on Windows it
// is http://tauri.localhost, which getFrontendURL would accept).
func configuredFrontendURL() string {
	if url := os.Getenv("FRONTEND_URL"); url != "" {
		return strings.TrimSuffix(url, "/")
	}
	return platform.DefaultFrontendURL
}

// HandleCreateCheckoutSession creates a Stripe Checkout Session (embedded UI mode)
// for recurring subscriptions (monthly, quarterly, annual).
func HandleCreateCheckoutSession(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized", Error: "Authentication required",
		})
	}

	var req platform.CheckoutRequest
	if err := c.BodyParser(&req); err != nil || req.PriceID == "" {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "price_id is required",
		})
	}

	// Only a price that is on sale can start a subscription.
	plan, ok := purchasablePlan(req.PriceID)
	if !ok {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "Invalid price_id for subscription checkout",
		})
	}

	// Check if user already has an active subscription
	var existingPlan string
	var existingStatus string
	var isLifetime bool
	err := platform.DBPool.QueryRow(context.Background(),
		`SELECT plan, status, lifetime FROM stripe_customers WHERE logto_sub = $1`, userID,
	).Scan(&existingPlan, &existingStatus, &isLifetime)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		// Not "no billing row yet": the read itself failed. Stop here, or
		// the conflict check below is skipped and a subscriber could be
		// sold a second subscription.
		log.Printf("[Billing] Subscription check for %s failed: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Could not check your subscription. Please try again.",
		})
	}

	// Lifetime = permanent Ultimate: lifetime members have nothing to
	// subscribe to, and any active/trialing/past-due paid plan conflicts.
	if err == nil && hasSubscriptionConflict(existingPlan, existingStatus, isLifetime, plan) {
		return c.Status(fiber.StatusConflict).JSON(platform.ErrorResponse{
			Status: "error", Error: subscriptionConflictMessage(existingStatus),
		})
	}

	// Get email from JWT claims (may be empty)
	email, _ := c.Locals("user_email").(string)

	customerID, err := getOrCreateStripeCustomer(userID, email)
	if err != nil {
		log.Printf("[Billing] Failed to create Stripe customer for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to initialize billing",
		})
	}

	frontendURL := getFrontendURL(c)

	// Only offer a 7-day trial to first-time subscribers.
	// Users who have had any prior subscription (current or ended) skip the trial.
	hadPriorSub, err := hadPriorSubscription(platform.DBPool, userID)
	if err != nil {
		log.Printf("[Billing] Trial eligibility lookup failed for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to create checkout session",
		})
	}

	params := &stripe.CheckoutSessionParams{
		Customer: stripe.String(customerID),
		Mode:     stripe.String(string(stripe.CheckoutSessionModeSubscription)),
		UIMode:   stripe.String(string(stripe.CheckoutSessionUIModeEmbedded)),
		LineItems: []*stripe.CheckoutSessionLineItemParams{
			{
				Price:    stripe.String(req.PriceID),
				Quantity: stripe.Int64(1),
			},
		},
		ReturnURL: stripe.String(frontendURL + "/uplink?session_id={CHECKOUT_SESSION_ID}"),
	}
	if !hadPriorSub {
		params.SubscriptionData = &stripe.CheckoutSessionSubscriptionDataParams{
			TrialPeriodDays: stripe.Int64(7),
		}
	}
	params.AddMetadata("logto_sub", userID)
	params.AddMetadata("plan", plan)

	session, err := checkoutsession.New(params)
	if err != nil {
		log.Printf("[Billing] Failed to create checkout session for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to create checkout session",
		})
	}

	return c.JSON(platform.CheckoutResponse{
		ClientSecret:   session.ClientSecret,
		SessionID:      session.ID,
		PublishableKey: os.Getenv("STRIPE_PUBLISHABLE_KEY"),
	})
}

// lifetimeClosedMessage is what both retired lifetime purchase endpoints say.
const lifetimeClosedMessage = "Founding Lifetime is no longer offered. Uplink is available monthly or annually at myscrollr.com/uplink."

// HandleCreateLifetimeCheckout used to open a one-time Checkout Session for
// lifetime. Lifetime is no longer sold (2026-12), so it answers 410 Gone: the
// route stays registered so an old client gets a clear reason, not a 404.
// Existing stripe_customers.lifetime = true rows are untouched and still
// honored by the webhook handlers.
func HandleCreateLifetimeCheckout(c *fiber.Ctx) error {
	return c.Status(fiber.StatusGone).JSON(platform.ErrorResponse{
		Status: "gone", Error: lifetimeClosedMessage,
	})
}

// HandleCreateSetupIntent creates a Stripe SetupIntent for the Payment Element.
// Used for subscription checkout: collect payment method first, then create subscription.
func HandleCreateSetupIntent(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized", Error: "Authentication required",
		})
	}

	var req platform.CheckoutRequest
	if err := c.BodyParser(&req); err != nil || req.PriceID == "" {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "price_id is required",
		})
	}

	// Only a price that is on sale can start a subscription.
	plan, ok := purchasablePlan(req.PriceID)
	if !ok {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "Invalid price_id for subscription checkout",
		})
	}

	// Check if user already has an active subscription
	var existingPlan string
	var existingStatus string
	var isLifetime bool
	err := platform.DBPool.QueryRow(context.Background(),
		`SELECT plan, status, lifetime FROM stripe_customers WHERE logto_sub = $1`, userID,
	).Scan(&existingPlan, &existingStatus, &isLifetime)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		// Not "no billing row yet": the read itself failed. Stop here, or
		// the conflict check below is skipped and a subscriber could be
		// sold a second subscription.
		log.Printf("[Billing] Subscription check for %s failed: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Could not check your subscription. Please try again.",
		})
	}

	if err == nil && hasSubscriptionConflict(existingPlan, existingStatus, isLifetime, plan) {
		return c.Status(fiber.StatusConflict).JSON(platform.ErrorResponse{
			Status: "error", Error: subscriptionConflictMessage(existingStatus),
		})
	}

	email, _ := c.Locals("user_email").(string)
	customerID, err := getOrCreateStripeCustomer(userID, email)
	if err != nil {
		log.Printf("[Billing] Failed to create Stripe customer for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to initialize billing",
		})
	}

	// Check trial eligibility
	hadPriorSub, err := hadPriorSubscription(platform.DBPool, userID)
	if err != nil {
		log.Printf("[Billing] Trial eligibility lookup failed for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to initialize payment setup",
		})
	}

	// Create SetupIntent
	siParams := &stripe.SetupIntentParams{
		Customer: stripe.String(customerID),
		AutomaticPaymentMethods: &stripe.SetupIntentAutomaticPaymentMethodsParams{
			Enabled: stripe.Bool(true),
		},
	}
	siParams.AddMetadata("logto_sub", userID)
	siParams.AddMetadata("plan", plan)
	siParams.AddMetadata("price_id", req.PriceID)

	si, err := stripesetupintent.New(siParams)
	if err != nil {
		log.Printf("[Billing] Failed to create SetupIntent for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to initialize payment setup",
		})
	}

	// Look up price details to return amount/currency/interval
	p, err := stripeprice.Get(req.PriceID, nil)
	if err != nil {
		log.Printf("[Billing] Failed to fetch price %s: %v", req.PriceID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to fetch price details",
		})
	}

	interval := ""
	if p.Recurring != nil {
		interval = string(p.Recurring.Interval)
	}

	hasTrial := !hadPriorSub
	var trialDays int64
	if hasTrial {
		trialDays = 7
	}

	return c.JSON(platform.SetupIntentResponse{
		ClientSecret:   si.ClientSecret,
		Plan:           plan,
		HasTrial:       hasTrial,
		TrialDays:      trialDays,
		Amount:         p.UnitAmount,
		Currency:       string(p.Currency),
		Interval:       interval,
		PublishableKey: os.Getenv("STRIPE_PUBLISHABLE_KEY"),
	})
}

// trialGoneMessage answers a confirm whose card form promised a trial the
// account no longer has.
const trialGoneMessage = "Your free trial is no longer available — please reopen checkout to confirm the current price."

// HandleConfirmSubscription creates a Stripe Subscription after a SetupIntent is confirmed.
// The frontend calls this after stripe.confirmSetup() succeeds.
func HandleConfirmSubscription(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized", Error: "Authentication required",
		})
	}

	var req platform.SubscribeRequest
	if err := c.BodyParser(&req); err != nil || req.SetupIntentID == "" || req.PriceID == "" {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "setup_intent_id and price_id are required",
		})
	}

	plan, ok := purchasablePlan(req.PriceID)
	if !ok {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "Invalid price_id",
		})
	}

	// One subscribe at a time per account: the check below, the Stripe calls
	// and the upsert run under a transaction-scoped lock, so a second tab with
	// its own SetupIntent waits, then sees the first tab's subscription and
	// gets the conflict answer instead of creating a second one. It is the
	// same key as withUserBillingLock (webhooks, trial start and expiry), so
	// a trial expiring mid-purchase cannot remove the role this grants.
	// Everything under the lock runs on tx: no second pooled connection.
	ctx := context.Background()
	tx, err := platform.DBPool.Begin(ctx)
	if err != nil {
		log.Printf("[Billing] Subscribe lock for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to create subscription",
		})
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('billing:' || $1, 0))`, userID); err != nil {
		log.Printf("[Billing] Subscribe lock for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to create subscription",
		})
	}

	// Re-check for active subscription, under the lock.
	var existingPlan string
	var existingStatus string
	var existingLifetime bool
	err = tx.QueryRow(ctx,
		`SELECT plan, status, lifetime FROM stripe_customers WHERE logto_sub = $1`, userID,
	).Scan(&existingPlan, &existingStatus, &existingLifetime)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		// Not "no billing row yet": the read itself failed. Stop here, or
		// the conflict check below is skipped and a subscriber could be
		// sold a second subscription.
		log.Printf("[Billing] Subscription check for %s failed: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Could not check your subscription. Please try again.",
		})
	}

	if err == nil && hasSubscriptionConflict(existingPlan, existingStatus, existingLifetime, plan) {
		return c.Status(fiber.StatusConflict).JSON(platform.ErrorResponse{
			Status: "error", Error: subscriptionConflictMessage(existingStatus),
		})
	}

	// Trial eligibility, under the lock and before any Stripe call.
	hadPriorSub, err := hadPriorSubscription(tx, userID)
	if err != nil {
		log.Printf("[Billing] Trial eligibility lookup failed for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to create subscription",
		})
	}
	// The card form showed "$0.00 due today" for a trial that is gone now
	// (a cardless trial started in another window, say): charging at once
	// would bill a price the customer never saw.
	trialGone := req.ExpectTrial != nil && *req.ExpectTrial && hadPriorSub
	if req.ExpectTrial == nil && hadPriorSub {
		// A card form from before expect_trial existed cannot say what it
		// showed. If a cardless trial is what used up the Stripe trial, that
		// form may still be promising one: refuse. Other returning customers
		// were never offered a trial there, so they go ahead.
		trial, err := loadTrial(ctx, tx, userID)
		if err != nil {
			log.Printf("[Billing] Trial lookup failed for %s: %v", userID, err)
			return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
				Status: "error", Error: "Failed to create subscription",
			})
		}
		trialGone = trial.StartedAt != nil
	}
	if trialGone {
		return c.Status(fiber.StatusConflict).JSON(platform.ErrorResponse{
			Status: "error", Error: trialGoneMessage,
		})
	}

	// Retrieve the SetupIntent and verify ownership
	si, err := stripesetupintent.Get(req.SetupIntentID, nil)
	if err != nil {
		log.Printf("[Billing] Failed to retrieve SetupIntent %s: %v", req.SetupIntentID, err)
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "Invalid setup intent",
		})
	}

	if si.Status != stripe.SetupIntentStatusSucceeded {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "Setup intent not confirmed",
		})
	}

	// Verify the SetupIntent belongs to this user
	if si.Metadata["logto_sub"] != userID {
		return c.Status(fiber.StatusForbidden).JSON(platform.ErrorResponse{
			Status: "error", Error: "Unauthorized",
		})
	}

	paymentMethodID := ""
	if si.PaymentMethod != nil {
		paymentMethodID = si.PaymentMethod.ID
	}
	if paymentMethodID == "" {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "No payment method on setup intent",
		})
	}

	customerID := ""
	if si.Customer != nil {
		customerID = si.Customer.ID
	}

	// Attach payment method to customer (idempotent if already attached)
	_, err = stripepaymentmethod.Attach(paymentMethodID, &stripe.PaymentMethodAttachParams{
		Customer: stripe.String(customerID),
	})
	if err != nil {
		// "already been attached" is not a real error
		if !strings.Contains(err.Error(), "already been attached") {
			log.Printf("[Billing] Failed to attach payment method %s to customer %s: %v", paymentMethodID, customerID, err)
			return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
				Status: "error", Error: "Failed to attach payment method",
			})
		}
	}

	// Set as default payment method on the customer
	_, err = stripecustomer.Update(customerID, &stripe.CustomerParams{
		InvoiceSettings: &stripe.CustomerInvoiceSettingsParams{
			DefaultPaymentMethod: stripe.String(paymentMethodID),
		},
	})
	if err != nil {
		log.Printf("[Billing] Failed to set default payment method for customer %s: %v", customerID, err)
	}

	// Create subscription
	subParams := &stripe.SubscriptionParams{
		Customer: stripe.String(customerID),
		Items: []*stripe.SubscriptionItemsParams{
			{Price: stripe.String(req.PriceID)},
		},
		DefaultPaymentMethod: stripe.String(paymentMethodID),
	}
	subParams.AddMetadata("logto_sub", userID)
	subParams.AddMetadata("plan", plan)

	if !hadPriorSub {
		subParams.TrialPeriodDays = stripe.Int64(7)
	}
	// One subscription per confirmed SetupIntent and price: a double submit
	// or a client retry gets the first subscription back from Stripe instead
	// of creating (and billing) another. The price is in the key so a retry
	// with another price is a new request, not an idempotency error.
	subParams.SetIdempotencyKey("subscribe-" + req.SetupIntentID + "-" + req.PriceID)

	sub, err := stripesubscription.New(subParams)
	if err != nil {
		log.Printf("[Billing] Failed to create subscription for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to create subscription",
		})
	}

	subStatus := string(sub.Status)
	if !subscriptionGrantsAccess(subStatus) {
		// The first charge was declined or needs 3-D Secure, which this flow
		// cannot complete. Grant nothing, record nothing, and cancel the
		// subscription so Stripe stops trying to collect it.
		log.Printf("[Billing] Subscription %s for %s came back %s; canceling it", sub.ID, userID, subStatus)
		if _, err := stripesubscription.Cancel(sub.ID, nil); err != nil {
			// Already canceled by an earlier identical request, or Stripe is
			// unreachable: an unpaid first invoice expires on its own (23 h).
			log.Printf("[Billing] Failed to cancel %s subscription %s for %s: %v", subStatus, sub.ID, userID, err)
		}
		return c.Status(fiber.StatusPaymentRequired).JSON(platform.ErrorResponse{
			Status: "error", Error: "Your payment did not go through, so your subscription was not started. Please try another card.",
		})
	}

	// Upsert DB record, then release the lock.
	_, err = tx.Exec(ctx,
		`INSERT INTO stripe_customers (logto_sub, stripe_customer_id, stripe_subscription_id, plan, status)
		 VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (logto_sub) DO UPDATE SET
		   stripe_customer_id = $2, stripe_subscription_id = $3,
		   plan = $4, status = $5, updated_at = now()`,
		userID, customerID, sub.ID, plan, subStatus,
	)
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		log.Printf("[Billing] Failed to upsert subscription record for %s: %v", userID, err)
	}

	// Assign Logto role (Ultimate during a trial, else the plan's tier)
	tier := decideCheckoutTier(subStatus, plan)
	if err := assignTierRole(userID, tier); err != nil {
		log.Printf("[Billing] Failed to assign %s role to %s: %v", tier, userID, err)
	}

	var trialEnd *int64
	if sub.TrialEnd > 0 {
		trialEnd = &sub.TrialEnd
	}

	platform.InvalidateOverviewCache(c.Context(), userID)
	events.PublishEntitlementChanged(userID)

	return c.JSON(platform.SubscribeResponse{
		SubscriptionID: sub.ID,
		Status:         subStatus,
		TrialEnd:       trialEnd,
		Plan:           plan,
	})
}

// HandleCreatePaymentIntent used to create the PaymentIntent for a lifetime
// purchase (its only use). Retired with it: 410 Gone, same as the handler above.
func HandleCreatePaymentIntent(c *fiber.Ctx) error {
	return HandleCreateLifetimeCheckout(c)
}

// HandleCheckoutReturn returns the status of a checkout session.
// Frontend calls this after redirect to confirm the outcome.
func HandleCheckoutReturn(c *fiber.Ctx) error {
	sessionID := c.Query("session_id")
	if sessionID == "" {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "session_id is required",
		})
	}

	session, err := checkoutsession.Get(sessionID, nil)
	if err != nil {
		log.Printf("[Billing] Failed to retrieve session %s: %v", sessionID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to retrieve checkout session",
		})
	}

	return c.JSON(platform.CheckoutReturnResponse{
		Status:    string(session.Status),
		SessionID: session.ID,
	})
}

// lifetimeSubscriptionResponse is what every lifetime member's subscription
// reads as, whatever else their row holds: no amount, no interval, no period.
func lifetimeSubscriptionResponse() platform.SubscriptionResponse {
	return platform.SubscriptionResponse{
		Plan:        "lifetime",
		Status:      "active",
		Lifetime:    true,
		HadPriorSub: true,
	}
}

// HandleGetSubscription returns the current user's subscription status.
func HandleGetSubscription(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized", Error: "Authentication required",
		})
	}

	// The cardless trial (v1.9.0). A trial past its end is ended here, on
	// request, rather than waiting up to TrialExpiryInterval for the worker.
	ctx := context.Background()
	now := time.Now()
	trial, trialErr := loadTrial(ctx, platform.DBPool, userID)
	if trialErr == nil && trial.due(now) {
		if err := expireTrial(ctx, userID); err != nil {
			log.Printf("[Trial] On-request expiry for %s failed: %v", platform.HashUserSub(userID), err)
		}
		trial, trialErr = loadTrial(ctx, platform.DBPool, userID)
	}
	if trialErr != nil {
		log.Printf("[Trial] Lookup failed for %s: %v", platform.HashUserSub(userID), trialErr)
		trial = trialState{StartedAt: &now} // unknown: offer nothing
	}
	tier := platform.TierFromRoles(platform.GetUserRoles(c))
	reply := func(resp platform.SubscriptionResponse, b billingRow) error {
		return c.JSON(withCardlessTrial(resp, trial, trialEligible(tier, trial, b), now))
	}

	var sc platform.StripeCustomer
	err := platform.DBPool.QueryRow(context.Background(),
		`SELECT logto_sub, stripe_customer_id, stripe_subscription_id, plan, status,
		        current_period_end, lifetime, created_at, updated_at
		 FROM stripe_customers WHERE logto_sub = $1`, userID,
	).Scan(&sc.LogtoSub, &sc.StripeCustomerID, &sc.StripeSubscriptionID,
		&sc.Plan, &sc.Status, &sc.CurrentPeriodEnd, &sc.Lifetime,
		&sc.CreatedAt, &sc.UpdatedAt)

	if err != nil {
		// No billing record — user is on free plan
		return reply(platform.SubscriptionResponse{
			Plan:   "free",
			Status: "none",
		}, billingRow{})
	}
	row := billingRow{Exists: true, Plan: sc.Plan, Status: sc.Status, SubID: sc.StripeSubscriptionID, Lifetime: sc.Lifetime}

	// Lifetime is permanent and has no recurring subscription behind it. Answer
	// from the flag alone: never ask Stripe about a leftover subscription ID
	// (an older subscription the member held before going lifetime), and never
	// let its absence reset the row to free below.
	if sc.Lifetime {
		return c.JSON(lifetimeSubscriptionResponse())
	}

	// Check if user has ever had a subscription (for trial eligibility display)
	hadPriorSub, err := hadPriorSubscription(platform.DBPool, userID)
	if err != nil {
		log.Printf("[Billing] Trial eligibility lookup failed for %s: %v", userID, err)
	}

	resp := platform.SubscriptionResponse{
		Plan:             sc.Plan,
		Status:           sc.Status,
		CurrentPeriodEnd: sc.CurrentPeriodEnd,
		Lifetime:         sc.Lifetime,
		HadPriorSub:      hadPriorSub,
	}

	// Fetch live subscription data from Stripe for billing details + schedule
	if sc.StripeSubscriptionID != nil && *sc.StripeSubscriptionID != "" {
		sub, err := stripesubscription.Get(*sc.StripeSubscriptionID, nil)
		if err != nil && !accounts.IsStripeResourceMissing(err) {
			// Stripe unreachable, rate-limited, etc.: it said nothing about the
			// subscription. Keep the row (resetting it would unlink a live
			// subscription and let the account buy a second one) and answer
			// from it, without the live price and schedule details.
			log.Printf("[Billing] Could not refresh subscription %s for %s; serving the stored record: %v",
				*sc.StripeSubscriptionID, userID, err)
			return reply(resp, row)
		}
		if err != nil {
			// Subscription no longer exists in Stripe (deleted from Dashboard, etc.)
			// Self-heal: reset the DB record so stale data isn't served. Only
			// the subscription that was looked up is cleared, so a checkout or
			// webhook that stored a new one meanwhile is left alone.
			log.Printf("[Billing] Stripe subscription %s not found, resetting record for %s: %v",
				*sc.StripeSubscriptionID, userID, err)
			_, _ = platform.DBPool.Exec(context.Background(),
				`UPDATE stripe_customers
				 SET plan = 'free', status = 'none', stripe_subscription_id = NULL,
				     current_period_end = NULL, updated_at = now()
				 WHERE logto_sub = $1 AND lifetime = false AND stripe_subscription_id = $2`,
				userID, *sc.StripeSubscriptionID)
			// The account did subscribe once, so it gets no second trial.
			return reply(platform.SubscriptionResponse{Plan: "free", Status: "none", HadPriorSub: true},
				billingRow{Exists: true, Plan: "free", Status: "none"})
		}

		// Extract billing details from the subscription's current price
		if len(sub.Items.Data) > 0 {
			price := sub.Items.Data[0].Price
			resp.Amount = price.UnitAmount
			resp.Currency = string(price.Currency)
			if price.Recurring != nil {
				resp.Interval = string(price.Recurring.Interval)
			}
		}

		// Extract trial end timestamp
		if sub.TrialEnd > 0 {
			trialEnd := sub.TrialEnd
			resp.TrialEnd = &trialEnd
		}

		// Check for pending downgrade via subscription schedule
		if sub.Schedule != nil && sub.Schedule.ID != "" {
			sched, err := subscriptionschedule.Get(sub.Schedule.ID, nil)
			if err == nil && len(sched.Phases) > 1 {
				// Phase 0 = current, Phase 1 = scheduled change
				nextPhase := sched.Phases[1]
				if len(nextPhase.Items) > 0 {
					nextPlan := planFromPriceID(nextPhase.Items[0].Price.ID)
					if nextPlan != "unknown" && planRank(nextPlan) < planRank(sc.Plan) {
						resp.PendingDowngradePlan = nextPlan
						changeAt := time.Unix(nextPhase.StartDate, 0)
						resp.ScheduledChangeAt = &changeAt
					}
				}
			}
		}
	}

	return reply(resp, row)
}

// HandleCancelSubscription cancels the user's Stripe subscription.
// Trials are canceled immediately (no charge occurred). Paid subscriptions
// are scheduled to cancel at the end of the current billing period.
func HandleCancelSubscription(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized", Error: "Authentication required",
		})
	}

	var subID *string
	var isLifetime bool
	err := platform.DBPool.QueryRow(context.Background(),
		`SELECT stripe_subscription_id, lifetime FROM stripe_customers WHERE logto_sub = $1`, userID,
	).Scan(&subID, &isLifetime)
	if err != nil || subID == nil {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "No active subscription found",
		})
	}

	if isLifetime {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "Lifetime memberships cannot be cancelled",
		})
	}

	// Fetch the subscription to check if it's trialing
	sub, err := stripesubscription.Get(*subID, nil)
	if err != nil {
		log.Printf("[Billing] Failed to fetch subscription %s for %s: %v", *subID, userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to cancel subscription",
		})
	}

	// Trialing: cancel immediately (no payment has been collected)
	if sub.Status == stripe.SubscriptionStatusTrialing {
		_, err := stripesubscription.Cancel(*subID, nil)
		if err != nil {
			log.Printf("[Billing] Failed to cancel trial %s for %s: %v", *subID, userID, err)
			return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
				Status: "error", Error: "Failed to cancel trial",
			})
		}

		// Reset DB to free/canceled
		_, _ = platform.DBPool.Exec(context.Background(),
			`UPDATE stripe_customers SET plan = 'free', status = 'canceled',
			        stripe_subscription_id = NULL, current_period_end = NULL, updated_at = now()
			 WHERE logto_sub = $1`, userID,
		)

		// Remove all Logto roles
		_ = accounts.RemoveUplinkRole(userID)
		_ = accounts.RemoveProRole(userID)
		_ = accounts.RemoveUltimateRole(userID)

		log.Printf("[Billing] Trial canceled immediately for %s", userID)
		platform.InvalidateOverviewCache(c.Context(), userID)
		events.PublishEntitlementChanged(userID)
		return c.JSON(fiber.Map{
			"status":  "canceled",
			"message": "Your trial has been ended",
		})
	}

	// Paid subscription: cancel at period end (user keeps access until then)
	params := &stripe.SubscriptionParams{
		CancelAtPeriodEnd: stripe.Bool(true),
	}
	sub, err = stripesubscription.Update(*subID, params)
	if err != nil {
		log.Printf("[Billing] Failed to cancel subscription %s for %s: %v", *subID, userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to cancel subscription",
		})
	}

	// Update local DB — in stripe-go v82, CurrentPeriodEnd moved to SubscriptionItem
	var periodEndUnix int64
	if sub.Items != nil && len(sub.Items.Data) > 0 {
		periodEndUnix = sub.Items.Data[0].CurrentPeriodEnd
	}
	periodEnd := time.Unix(periodEndUnix, 0)
	_, _ = platform.DBPool.Exec(context.Background(),
		`UPDATE stripe_customers SET status = 'canceling', current_period_end = $2, updated_at = now()
		 WHERE logto_sub = $1`,
		userID, periodEnd,
	)

	platform.InvalidateOverviewCache(c.Context(), userID)

	return c.JSON(fiber.Map{
		"status":             "canceling",
		"current_period_end": periodEnd,
		"message":            "Your subscription will end at the current billing period",
	})
}

// HandleChangePlan upgrades or downgrades the user's existing subscription.
// Uses Stripe proration to charge or credit the difference immediately.
func HandleChangePlan(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized", Error: "Authentication required",
		})
	}

	var req platform.PlanChangeRequest
	if err := c.BodyParser(&req); err != nil || req.PriceID == "" {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "price_id is required",
		})
	}

	// A plan change is a purchase too: the target must be a price on sale.
	newPlan, ok := purchasablePlan(req.PriceID)
	if !ok {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "Invalid price_id for plan change",
		})
	}

	// Get the current subscription from DB
	var subID *string
	var currentPlan string
	var isLifetime bool
	err := platform.DBPool.QueryRow(context.Background(),
		`SELECT stripe_subscription_id, plan, lifetime FROM stripe_customers WHERE logto_sub = $1`, userID,
	).Scan(&subID, &currentPlan, &isLifetime)
	if err != nil || subID == nil {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "No active subscription found",
		})
	}

	if isLifetime {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "Lifetime memberships cannot change plan — subscribe to a new tier instead",
		})
	}

	if currentPlan == newPlan {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "You are already on this plan",
		})
	}

	// Get the current subscription from Stripe to find the item ID
	sub, err := stripesubscription.Get(*subID, nil)
	if err != nil {
		log.Printf("[Billing] Failed to retrieve subscription %s for %s: %v", *subID, userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to retrieve subscription",
		})
	}

	if sub.Items == nil || len(sub.Items.Data) == 0 {
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Subscription has no items",
		})
	}

	itemID := sub.Items.Data[0].ID
	currentPriceID := sub.Items.Data[0].Price.ID
	var periodEndUnix int64
	if sub.Items != nil && len(sub.Items.Data) > 0 {
		periodEndUnix = sub.Items.Data[0].CurrentPeriodEnd
	}
	periodEnd := time.Unix(periodEndUnix, 0)

	// ── TRIAL: simple price swap, no proration or scheduling ─────
	if sub.Status == stripe.SubscriptionStatusTrialing {
		updateParams := &stripe.SubscriptionParams{
			ProrationBehavior: stripe.String("none"),
			Items: []*stripe.SubscriptionItemsParams{
				{
					ID:    stripe.String(itemID),
					Price: stripe.String(req.PriceID),
				},
			},
		}

		_, err := stripesubscription.Update(*subID, updateParams)
		if err != nil {
			log.Printf("[Billing] Failed to switch trial plan for %s: %v", userID, err)
			return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
				Status: "error", Error: "Failed to switch plan",
			})
		}

		// Update DB plan (status stays trialing)
		_, _ = platform.DBPool.Exec(context.Background(),
			`UPDATE stripe_customers SET plan = $2, updated_at = now() WHERE logto_sub = $1`,
			userID, newPlan,
		)

		trialEnd := time.Unix(sub.TrialEnd, 0)
		log.Printf("[Billing] Trial plan switched for %s: %s → %s (billing starts %s)", userID, currentPlan, newPlan, trialEnd.Format(time.RFC3339))

		platform.InvalidateOverviewCache(c.Context(), userID)

		return c.JSON(platform.SubscriptionResponse{
			Plan:             newPlan,
			Status:           "trialing",
			CurrentPeriodEnd: &trialEnd,
			Lifetime:         false,
		})
	}

	isUpgrade := planRank(newPlan) > planRank(currentPlan)

	if isUpgrade {
		// ── UPGRADE: immediate charge via always_invoice ───────────
		updateParams := &stripe.SubscriptionParams{
			ProrationBehavior: stripe.String("always_invoice"),
			Items: []*stripe.SubscriptionItemsParams{
				{
					ID:    stripe.String(itemID),
					Price: stripe.String(req.PriceID),
				},
			},
		}

		// Use the proration date from preview so the charge matches exactly
		if req.ProrationDate > 0 {
			updateParams.ProrationDate = stripe.Int64(req.ProrationDate)
		}

		// If the subscription was set to cancel at period end, undo that
		if sub.CancelAtPeriodEnd {
			updateParams.CancelAtPeriodEnd = stripe.Bool(false)
		}

		updatedSub, err := stripesubscription.Update(*subID, updateParams)
		if err != nil {
			log.Printf("[Billing] Failed to upgrade plan for %s from %s to %s: %v", userID, currentPlan, newPlan, err)
			return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
				Status: "error", Error: "Failed to upgrade plan",
			})
		}

		// Update DB optimistically (webhook will also fire and sync)
		var newPeriodEnd int64
		if updatedSub.Items != nil && len(updatedSub.Items.Data) > 0 {
			newPeriodEnd = updatedSub.Items.Data[0].CurrentPeriodEnd
		}
		pe := time.Unix(newPeriodEnd, 0)

		_, _ = platform.DBPool.Exec(context.Background(),
			`UPDATE stripe_customers SET plan = $2, status = 'active', current_period_end = $3, updated_at = now()
			 WHERE logto_sub = $1`,
			userID, newPlan, pe,
		)

		log.Printf("[Billing] Plan upgraded for %s: %s → %s", userID, currentPlan, newPlan)

		platform.InvalidateOverviewCache(c.Context(), userID)

		return c.JSON(platform.SubscriptionResponse{
			Plan:             newPlan,
			Status:           "active",
			CurrentPeriodEnd: &pe,
			Lifetime:         false,
		})
	}

	// ── DOWNGRADE: schedule change at end of billing cycle ────────
	// Create (or reuse existing) subscription schedule, then set two phases:
	// current price until period end, then new (lower) price after.
	var scheduleID string
	var phase1StartDate int64

	if sub.Schedule != nil && sub.Schedule.ID != "" {
		// Schedule already attached — fetch it to get the current phase's start date
		scheduleID = sub.Schedule.ID
		log.Printf("[Billing] Reusing existing schedule %s for %s", scheduleID, userID)

		existing, err := subscriptionschedule.Get(scheduleID, nil)
		if err != nil {
			log.Printf("[Billing] Failed to fetch schedule %s: %v", scheduleID, err)
			return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
				Status: "error", Error: "Failed to fetch existing schedule",
			})
		}
		if len(existing.Phases) > 0 {
			phase1StartDate = existing.Phases[0].StartDate
		}
	} else {
		schedule, err := subscriptionschedule.New(&stripe.SubscriptionScheduleParams{
			FromSubscription: stripe.String(*subID),
		})
		if err != nil {
			log.Printf("[Billing] Failed to create schedule for %s: %v", userID, err)
			return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
				Status: "error", Error: "Failed to schedule downgrade",
			})
		}
		scheduleID = schedule.ID
		if len(schedule.Phases) > 0 {
			phase1StartDate = schedule.Phases[0].StartDate
		}
	}

	_, err = subscriptionschedule.Update(scheduleID, &stripe.SubscriptionScheduleParams{
		EndBehavior: stripe.String("release"),
		Phases: []*stripe.SubscriptionSchedulePhaseParams{
			{
				Items: []*stripe.SubscriptionSchedulePhaseItemParams{
					{Price: stripe.String(currentPriceID)},
				},
				StartDate: stripe.Int64(phase1StartDate),
				EndDate:   stripe.Int64(periodEndUnix),
			},
			{
				Items: []*stripe.SubscriptionSchedulePhaseItemParams{
					{Price: stripe.String(req.PriceID)},
				},
			},
		},
	})
	if err != nil {
		log.Printf("[Billing] Failed to update schedule for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to schedule downgrade",
		})
	}

	log.Printf("[Billing] Downgrade scheduled for %s: %s → %s at %s", userID, currentPlan, newPlan, periodEnd.Format(time.RFC3339))

	platform.InvalidateOverviewCache(c.Context(), userID)

	// Return current plan (unchanged until period end) with pending downgrade info
	return c.JSON(platform.SubscriptionResponse{
		Plan:                 currentPlan,
		Status:               "active",
		CurrentPeriodEnd:     &periodEnd,
		Lifetime:             false,
		PendingDowngradePlan: newPlan,
		ScheduledChangeAt:    &periodEnd,
	})
}

// HandlePreviewPlanChange previews the proration cost of changing plans.
// Returns the exact amount that would be charged or credited today.
func HandlePreviewPlanChange(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized", Error: "Authentication required",
		})
	}

	priceID := c.Query("price_id")
	if priceID == "" {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "price_id query parameter is required",
		})
	}

	// Validate the price: only a price on sale can be the target.
	newPlan, ok := purchasablePlan(priceID)
	if !ok {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "Invalid price_id for plan change",
		})
	}

	// Get the current subscription from DB
	var subID *string
	var customerID string
	var currentPlan string
	err := platform.DBPool.QueryRow(context.Background(),
		`SELECT stripe_subscription_id, stripe_customer_id, plan FROM stripe_customers WHERE logto_sub = $1`, userID,
	).Scan(&subID, &customerID, &currentPlan)
	if err != nil || subID == nil {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "No active subscription found",
		})
	}

	// Get the current subscription item ID
	sub, err := stripesubscription.Get(*subID, nil)
	if err != nil {
		log.Printf("[Billing] Failed to retrieve subscription %s for preview: %v", *subID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to retrieve subscription",
		})
	}

	if sub.Items == nil || len(sub.Items.Data) == 0 {
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Subscription has no items",
		})
	}

	// Trial: no charge, just a price swap — return immediately
	if sub.Status == stripe.SubscriptionStatusTrialing {
		return c.JSON(platform.PlanPreviewResponse{
			AmountDue:     0,
			Currency:      "usd",
			IsTrialChange: true,
			TrialEnd:      sub.TrialEnd,
		})
	}

	// Check if this is a downgrade
	isDowngrade := planRank(newPlan) < planRank(currentPlan)

	if isDowngrade {
		// Downgrade: no charge, just return the scheduled date (current period end)
		var periodEndUnix int64
		if sub.Items != nil && len(sub.Items.Data) > 0 {
			periodEndUnix = sub.Items.Data[0].CurrentPeriodEnd
		}

		return c.JSON(platform.PlanPreviewResponse{
			AmountDue:     0,
			Currency:      "usd",
			ProrationDate: 0,
			IsDowngrade:   true,
			ScheduledDate: periodEndUnix,
		})
	}

	// Upgrade: get exact proration amount from Stripe
	itemID := sub.Items.Data[0].ID
	prorationDate := time.Now().Unix()

	previewParams := &stripe.InvoiceCreatePreviewParams{
		Customer:     stripe.String(customerID),
		Subscription: stripe.String(*subID),
		SubscriptionDetails: &stripe.InvoiceCreatePreviewSubscriptionDetailsParams{
			Items: []*stripe.InvoiceCreatePreviewSubscriptionDetailsItemParams{
				{
					ID:    stripe.String(itemID),
					Price: stripe.String(priceID),
				},
			},
			ProrationBehavior: stripe.String("always_invoice"),
			ProrationDate:     stripe.Int64(prorationDate),
		},
	}

	inv, err := stripeinvoice.CreatePreview(previewParams)
	if err != nil {
		log.Printf("[Billing] Failed to preview plan change for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to preview plan change",
		})
	}

	return c.JSON(platform.PlanPreviewResponse{
		AmountDue:     inv.AmountDue,
		Currency:      string(inv.Currency),
		ProrationDate: prorationDate,
		IsDowngrade:   false,
	})
}

// =============================================================================
// Stripe Customer Portal
// =============================================================================

// HandleCreatePortalSession creates a Stripe Customer Portal session so users
// can manage payment methods, view invoices, and update billing details.
func HandleCreatePortalSession(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized", Error: "Authentication required",
		})
	}

	var customerID string
	err := platform.DBPool.QueryRow(context.Background(),
		`SELECT stripe_customer_id FROM stripe_customers WHERE logto_sub = $1`,
		userID,
	).Scan(&customerID)
	if err != nil {
		log.Printf("[Billing] No Stripe customer found for %s: %v", userID, err)
		return c.Status(fiber.StatusNotFound).JSON(platform.ErrorResponse{
			Status: "error", Error: "No billing account found",
		})
	}

	frontendURL := getFrontendURL(c)

	params := &stripe.BillingPortalSessionParams{
		Customer:  stripe.String(customerID),
		ReturnURL: stripe.String(frontendURL + "/account"),
	}

	session, err := billingportalsession.New(params)
	if err != nil {
		log.Printf("[Billing] Failed to create portal session for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to create billing portal session",
		})
	}

	return c.JSON(fiber.Map{"url": session.URL})
}
