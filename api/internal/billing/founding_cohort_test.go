package billing

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/accounts"
	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/brandon-relentnet/myscrollr/api/internal/testsupport"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestMain(m *testing.M) {
	os.Exit(testsupport.Main(m))
}

func stubCohortRoleRemoval(t *testing.T) {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("POST /oidc/token", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"access_token":"test-token","expires_in":3600}`))
	})
	mux.HandleFunc("DELETE /api/users/{user}/roles/{role}", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	t.Setenv("LOGTO_ENDPOINT", server.URL)
	t.Setenv("LOGTO_M2M_APP_ID", "test-app")
	t.Setenv("LOGTO_M2M_APP_SECRET", "test-secret")
	t.Setenv("LOGTO_UPLINK_ROLE_ID", "uplink")
	t.Setenv("LOGTO_PRO_ROLE_ID", "pro")
	t.Setenv("LOGTO_ULTIMATE_ROLE_ID", "ultimate")
	accounts.ResetM2MTokenCache()
	t.Cleanup(accounts.ResetM2MTokenCache)
}

func TestBillingPreservesFoundingEntitlement(t *testing.T) {
	testsupport.DBAvailable(t)
	stubCohortRoleRemoval(t)
	const secret = "whsec_cohort"
	t.Setenv("STRIPE_WEBHOOK_SECRET", secret)
	// A fresh account would get two. Both stored limits must take precedence.
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "2")

	for _, tc := range []struct {
		cohort string
		limit  int
		count  int
	}{
		{"founding_1000", 3, 5},
		{"founding_1000", 3, 3},
		{"standard_v2", 1, 4},
	} {
		for _, path := range []string{"cancel", "refund_then_cancel", "trial_expiry"} {
			sub := fmt.Sprintf("%s_%d_%s", tc.cohort, tc.count, path)
			t.Run(sub, func(t *testing.T) {
				t.Cleanup(func() {
					testsupport.MustExec(t, `DELETE FROM stripe_webhook_events WHERE event_id IN ($1, $2)`, "evt_cancel_"+sub, "evt_refund_"+sub)
					testsupport.MustExec(t, `DELETE FROM stripe_customers WHERE logto_sub = $1`, sub)
					testsupport.MustExec(t, `DELETE FROM user_widgets WHERE logto_sub = $1`, sub)
					testsupport.MustExec(t, `DELETE FROM user_preferences WHERE logto_sub = $1`, sub)
				})
				email := sub + "@example.test"
				testsupport.MustExec(t, `INSERT INTO user_preferences (logto_sub, plan_cohort, free_widget_limit, canonical_email)
					VALUES ($1, $2, $3, $4)`, sub, tc.cohort, tc.limit, email)
				types := []string{"sports_nfl", "finance_stocks", "news_bbc", "sports_nba", "news_npr"}[:tc.count]
				for i, id := range types {
					testsupport.MustExec(t, `INSERT INTO user_widgets (logto_sub, widget_type, created_at)
						VALUES ($1, $2, now() + make_interval(secs => $3))`, sub, id, i)
				}

				assertState := func(enabled int) {
					t.Helper()
					// Check the raw columns so the defensive entitlement floor
					// cannot hide an accidental write or deleted preference row.
					var cohort, canonical string
					var limit int
					err := platform.DBPool.QueryRow(t.Context(), `SELECT plan_cohort, free_widget_limit, canonical_email
						FROM user_preferences WHERE logto_sub = $1`, sub).Scan(&cohort, &limit, &canonical)
					if err != nil || cohort != tc.cohort || limit != tc.limit || canonical != email {
						t.Fatalf("preferences changed: cohort=%q limit=%d email=%q err=%v", cohort, limit, canonical, err)
					}
					got, err := platform.GetUserWidgets(sub)
					if err != nil || len(got) != len(types) {
						t.Fatalf("widget rows = %d, want all %d intact, err=%v", len(got), len(types), err)
					}
					for i, w := range got {
						if w.WidgetType != types[i] || w.Enabled != (i < enabled) {
							t.Errorf("widget %d = %s enabled=%t, want %s enabled=%t", i, w.WidgetType, w.Enabled, types[i], i < enabled)
						}
					}
				}

				if path == "trial_expiry" {
					testsupport.MustExec(t, `UPDATE user_preferences SET trial_started_at = now() - interval '15 days',
						trial_ends_at = now() - interval '1 day' WHERE logto_sub = $1`, sub)
					expireTrialOnSingleConnection(t, sub)
					trial, err := loadTrial(t.Context(), platform.DBPool, sub)
					if err != nil || trial.ExpiredAt == nil {
						t.Fatalf("trial expiry = %+v, err=%v", trial, err)
					}
					assertState(tc.limit)
					return
				}

				customer := "cus_" + sub
				subscription := "sub_" + sub
				testsupport.MustExec(t, `INSERT INTO stripe_customers (logto_sub, stripe_customer_id, stripe_subscription_id, plan, status)
					VALUES ($1, $2, $3, 'monthly', 'active')`, sub, customer, subscription)
				app := newWebhookTestApp()
				send := func(payload string) {
					t.Helper()
					body := []byte(payload)
					sig := testsupport.SignStripePayload(t, body, secret, time.Now())
					if code := testsupport.PostWebhook(t, app, body, sig); code != http.StatusOK {
						t.Fatalf("webhook status %d for %s", code, payload)
					}
				}
				if path == "refund_then_cancel" {
					// A charge refund alone does not end the subscription. The
					// subscription deletion is what removes paid access.
					send(fmt.Sprintf(`{"id":"evt_refund_%s","object":"event","type":"charge.refunded",
						"data":{"object":{"id":"ch_%s","object":"charge","customer":%q,"refunded":true}}}`, sub, sub, customer))
					assertState(tc.count)
				}
				cancel := fmt.Sprintf(`{"id":"evt_cancel_%s","object":"event","type":"customer.subscription.deleted",
					"data":{"object":{"id":%q,"object":"subscription","customer":%q,"status":"canceled"}}}`, sub, subscription, customer)
				send(cancel)
				send(cancel) // Stripe redelivery
				row, err := loadBillingRow(t.Context(), platform.DBPool, sub)
				if err != nil || row.Plan != "free" || row.Status != "canceled" || row.SubID != nil {
					t.Fatalf("canceled subscription = %+v, err=%v", row, err)
				}
				assertState(tc.limit)
			})
		}
	}
}

// The advisory lock consumes the only connection. An entitlement read via
// DBPool instead of the caller's connection would time out here.
func expireTrialOnSingleConnection(t *testing.T, sub string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	original := platform.DBPool
	cfg := original.Config()
	cfg.MaxConns = 1
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	platform.DBPool = pool
	defer func() { platform.DBPool = original }()
	for range 2 {
		if err := expireTrial(ctx, sub); err != nil {
			t.Fatal(err)
		}
	}
}
