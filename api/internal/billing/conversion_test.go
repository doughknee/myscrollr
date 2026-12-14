package billing

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/gofiber/fiber/v2"
)

func TestTrialEligible(t *testing.T) {
	now := time.Now()
	subID := "sub_1"
	tests := []struct {
		name  string
		tier  string
		trial trialState
		row   billingRow
		want  bool
	}{
		{"new free account", "free", trialState{}, billingRow{}, true},
		{"customer row that never subscribed", "free", trialState{}, billingRow{Exists: true, Plan: "free", Status: "active"}, true},
		{"trial already used", "free", trialState{StartedAt: &now}, billingRow{}, false},
		{"paid role in token", "uplink", trialState{}, billingRow{}, false},
		{"staff", "super_user", trialState{}, billingRow{}, false},
		{"active subscription", "free", trialState{}, billingRow{Exists: true, Plan: "annual", Status: "active", SubID: &subID}, false},
		{"canceled subscription", "free", trialState{}, billingRow{Exists: true, Plan: "free", Status: "canceled"}, false},
		{"self-healed subscription", "free", trialState{}, billingRow{Exists: true, Plan: "free", Status: "none"}, false},
		{"lifetime", "free", trialState{}, billingRow{Exists: true, Plan: "lifetime", Status: "active", Lifetime: true}, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := trialEligible(tt.tier, tt.trial, tt.row); got != tt.want {
				t.Errorf("trialEligible = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestTrialStateActiveAndDue(t *testing.T) {
	now := time.Now()
	past, future := now.Add(-time.Minute), now.Add(time.Minute)
	if !(trialState{StartedAt: &past, EndsAt: &future}).active(now) {
		t.Error("running trial is not active")
	}
	if (trialState{StartedAt: &past, EndsAt: &past}).active(now) {
		t.Error("ended trial is active")
	}
	if !(trialState{StartedAt: &past, EndsAt: &past}).due(now) {
		t.Error("ended, unprocessed trial is not due")
	}
	if (trialState{StartedAt: &past, EndsAt: &past, ExpiredAt: &past}).due(now) {
		t.Error("processed trial is still due")
	}
	if (trialState{}).active(now) || (trialState{}).due(now) {
		t.Error("no trial is active or due")
	}
}

func TestTrialExpiryAction(t *testing.T) {
	tests := []struct {
		name       string
		row        billingRow
		wantRemove bool
		wantPrune  string
	}{
		{"no purchase", billingRow{}, true, "free"},
		{"customer row only", billingRow{Exists: true, Plan: "free", Status: "active"}, true, "free"},
		{"lifetime keeps everything", billingRow{Exists: true, Plan: "lifetime", Status: "active", Lifetime: true}, false, ""},
		{"bought Unlimited", billingRow{Exists: true, Plan: "unlimited_annual", Status: "active"}, false, ""},
		{"bought Ultimate", billingRow{Exists: true, Plan: "ultimate_monthly", Status: "active"}, false, ""},
		{"Stripe trial keeps Ultimate", billingRow{Exists: true, Plan: "annual", Status: "trialing"}, false, ""},
		{"bought Uplink", billingRow{Exists: true, Plan: "annual", Status: "active"}, true, tierUplink},
		{"Pro in dunning", billingRow{Exists: true, Plan: "pro_monthly", Status: "past_due"}, true, tierPro},
		{"Uplink canceling", billingRow{Exists: true, Plan: "monthly", Status: "canceling"}, true, tierUplink},
		{"ended subscription", billingRow{Exists: true, Plan: "free", Status: "canceled"}, true, "free"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			remove, prune := trialExpiryAction(tt.row)
			if remove != tt.wantRemove || prune != tt.wantPrune {
				t.Errorf("trialExpiryAction = (%v, %q), want (%v, %q)", remove, prune, tt.wantRemove, tt.wantPrune)
			}
		})
	}
}

func TestWithCardlessTrial(t *testing.T) {
	now := time.Now()
	started, ends := now.Add(-time.Hour), now.Add(13*24*time.Hour)
	running := trialState{StartedAt: &started, EndsAt: &ends}

	got := withCardlessTrial(platform.SubscriptionResponse{Plan: "free", Status: "none"}, running, false, now)
	if got.Status != "trialing" || !got.CardlessTrial || got.TrialEnd == nil || *got.TrialEnd != ends.Unix() {
		t.Errorf("running trial = %+v, want trialing with trial_end", got)
	}

	// A paid plan is reported as it is, trial or not.
	got = withCardlessTrial(platform.SubscriptionResponse{Plan: "unlimited_annual", Status: "active"}, running, false, now)
	if got.Status != "active" || got.CardlessTrial {
		t.Errorf("paid plan = %+v, want untouched", got)
	}

	got = withCardlessTrial(platform.SubscriptionResponse{Plan: "free", Status: "none"}, trialState{}, true, now)
	if got.Status != "none" || !got.TrialEligible || got.CardlessTrial {
		t.Errorf("no trial = %+v, want none + eligible", got)
	}
}

func TestUnlimitedPlansAreUltimate(t *testing.T) {
	t.Setenv("STRIPE_PRICE_UNLIMITED_ANNUAL", "price_unl_annual")
	t.Setenv("STRIPE_PRICE_UNLIMITED_MONTHLY", "price_unl_monthly")
	for price, plan := range map[string]string{"price_unl_annual": "unlimited_annual", "price_unl_monthly": "unlimited_monthly"} {
		if got := planFromPriceID(price); got != plan {
			t.Errorf("planFromPriceID(%s) = %q, want %q", price, got, plan)
		}
		if tierForPlan(plan) != tierUltimate || decideCheckoutTier("active", plan) != tierUltimate {
			t.Errorf("%s does not grant Ultimate", plan)
		}
	}
}

// The request checks that need no database or Stripe.
func TestHandleDesktopCheckoutRefusals(t *testing.T) {
	t.Setenv("STRIPE_PRICE_UNLIMITED_ANNUAL", "")
	t.Setenv("STRIPE_PRICE_UNLIMITED_MONTHLY", "")
	app := fiber.New()
	app.Post("/anon", HandleDesktopCheckout)
	app.Post("/me", func(c *fiber.Ctx) error {
		c.Locals("user_id", "user_dc")
		return c.Next()
	}, HandleDesktopCheckout)

	tests := []struct {
		name, path, body string
		want             int
	}{
		{"signed out", "/anon", `{}`, fiber.StatusUnauthorized},
		{"unknown plan", "/me", `{"plan":"weekly"}`, fiber.StatusBadRequest},
		{"price not configured", "/me", `{"plan":"monthly"}`, fiber.StatusServiceUnavailable},
		{"empty body defaults to annual", "/me", ``, fiber.StatusServiceUnavailable},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequest("POST", tt.path, strings.NewReader(tt.body))
			req.Header.Set("Content-Type", "application/json")
			resp, err := app.Test(req)
			if err != nil {
				t.Fatal(err)
			}
			if resp.StatusCode != tt.want {
				t.Errorf("status = %d, want %d", resp.StatusCode, tt.want)
			}
		})
	}
}
