package core

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/billing"
	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/brandon-relentnet/myscrollr/api/internal/testsupport"
	"github.com/gofiber/fiber/v2"
)

// =============================================================================
// v1.9.0 conversion: cardless trial and one-click desktop checkout
// =============================================================================

func postJSON(t *testing.T, app *fiber.App, method, path, body string) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, 10_000)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

func enabledWidgets(t *testing.T, sub string) map[string]bool {
	t.Helper()
	rows, err := platform.DBPool.Query(context.Background(),
		`SELECT widget_type, enabled FROM user_widgets WHERE logto_sub = $1`, sub)
	if err != nil {
		t.Fatalf("read widgets: %v", err)
	}
	defer rows.Close()
	got := map[string]bool{}
	for rows.Next() {
		var w string
		var on bool
		if err := rows.Scan(&w, &on); err != nil {
			t.Fatalf("scan widget: %v", err)
		}
		got[w] = on
	}
	return got
}

func TestIntegrationCardlessTrialLifecycle(t *testing.T) {
	setupIntegrationDB(t)
	stub := newLogtoStub(t)
	const sub = "user_trial_life"
	testsupport.MustExec(t, `INSERT INTO user_preferences (logto_sub, canonical_email, plan_cohort, free_widget_limit)
		VALUES ($1, $2, 'founding_1000', 3)`, sub, sub+"@example.test")
	// Four widgets: one over the free cap once the trial ends.
	for i, w := range []string{"sports_nfl", "finance_stocks", "news_bbc", "sports_nba"} {
		testsupport.MustExec(t, `INSERT INTO user_widgets (logto_sub, widget_type, enabled, config, created_at)
		             VALUES ($1, $2, true, '{}', now() + make_interval(secs => $3))`, sub, w, i)
	}
	start := asUser("POST", "/users/me/trial/start", sub, billing.HandleStartTrial)
	getSub := asUser("GET", "/users/me/subscription", sub, billing.HandleGetSubscription)

	// Before: free and eligible.
	if code, body := postJSON(t, getSub, "GET", "/users/me/subscription", ""); code != 200 || body["trial_eligible"] != true {
		t.Fatalf("subscription before trial = %d %v, want 200 trial_eligible", code, body)
	}

	code, body := postJSON(t, start, "POST", "/users/me/trial/start", "")
	if code != 200 || body["tier"] != "uplink_ultimate" {
		t.Fatalf("start = %d %v, want 200 uplink_ultimate", code, body)
	}
	endsAt, err := time.Parse(time.RFC3339Nano, body["trial_ends_at"].(string))
	if err != nil || endsAt.Before(time.Now().Add(13*24*time.Hour)) || endsAt.After(time.Now().Add(15*24*time.Hour)) {
		t.Fatalf("trial_ends_at = %v (%v), want about 14 days out", body["trial_ends_at"], err)
	}
	if got := stub.assignedRoles(); len(got) != 1 || got[0] != sub+":"+stubRoleUltimate {
		t.Fatalf("assigned roles = %v, want [%s:%s]", got, sub, stubRoleUltimate)
	}

	// Again while running: the same trial (the role is re-asserted, which
	// is how a failed or stripped grant gets repaired).
	code, body = postJSON(t, start, "POST", "/users/me/trial/start", "")
	if code != 200 || body["trial_ends_at"] == nil {
		t.Fatalf("repeat start = %d %v, want 200 with the running trial", code, body)
	}
	if n := queryCount(t, `SELECT count(*) FROM user_preferences WHERE logto_sub = $1 AND trial_started_at IS NOT NULL`, sub); n != 1 {
		t.Errorf("trial rows after repeat = %d, want 1", n)
	}

	// The subscription answer reports the trial so the desktop's tier check
	// expects Ultimate.
	code, body = postJSON(t, getSub, "GET", "/users/me/subscription", "")
	if code != 200 || body["status"] != "trialing" || body["cardless_trial"] != true || body["trial_eligible"] != false {
		t.Fatalf("subscription during trial = %d %v, want trialing cardless, not eligible", code, body)
	}

	// The trial ends: Ultimate goes, the newest widget is paused, none deleted.
	testsupport.MustExec(t, `UPDATE user_preferences SET trial_ends_at = now() - interval '1 minute' WHERE logto_sub = $1`, sub)
	billing.RunTrialExpiryPass(context.Background())
	if got := stub.removedRoles(); len(got) != 1 || got[0] != sub+":"+stubRoleUltimate {
		t.Errorf("removed roles = %v, want [%s:%s]", got, sub, stubRoleUltimate)
	}
	want := map[string]bool{"sports_nfl": true, "finance_stocks": true, "news_bbc": true, "sports_nba": false}
	got := enabledWidgets(t, sub)
	for w, on := range want {
		if got[w] != on {
			t.Errorf("widgets after expiry = %v, want %v", got, want)
			break
		}
	}
	if len(got) != 4 {
		t.Errorf("widget rows after expiry = %d, want 4 (paused, never deleted)", len(got))
	}

	// A second pass does nothing more.
	billing.RunTrialExpiryPass(context.Background())
	if got := stub.removedRoles(); len(got) != 1 {
		t.Errorf("removed roles after second pass = %v, want one removal", got)
	}

	// One per account.
	if code, _ := postJSON(t, start, "POST", "/users/me/trial/start", ""); code != fiber.StatusConflict {
		t.Errorf("start after expiry = %d, want 409", code)
	}
	if code, body := postJSON(t, getSub, "GET", "/users/me/subscription", ""); code != 200 || body["status"] != "none" || body["trial_eligible"] != false {
		t.Errorf("subscription after trial = %d %v, want none, not eligible", code, body)
	}
}

func TestIntegrationTrialRefusedAfterASubscription(t *testing.T) {
	setupIntegrationDB(t)
	stub := newLogtoStub(t)
	const sub = "user_trial_had_sub"
	seedStripeCustomer(t, sub, "cus_trial_had", "free", "canceled", false)
	start := asUser("POST", "/users/me/trial/start", sub, billing.HandleStartTrial)

	if code, _ := postJSON(t, start, "POST", "/users/me/trial/start", ""); code != fiber.StatusConflict {
		t.Fatalf("start = %d, want 409", code)
	}
	if got := stub.assignedRoles(); len(got) != 0 {
		t.Errorf("assigned roles = %v, want none", got)
	}
	if n := queryCount(t, `SELECT count(*) FROM user_preferences WHERE logto_sub = $1 AND trial_started_at IS NOT NULL`, sub); n != 0 {
		t.Errorf("trial rows = %d, want 0", n)
	}
}

func TestIntegrationTrialExpiryKeepsPurchasedUltimate(t *testing.T) {
	setupIntegrationDB(t)
	stub := newLogtoStub(t)
	const sub = "user_trial_bought"
	testsupport.MustExec(t, `INSERT INTO user_preferences (logto_sub, trial_started_at, trial_ends_at)
	             VALUES ($1, now() - interval '15 days', now() - interval '1 day')`, sub)
	seedStripeCustomer(t, sub, "cus_trial_bought", "annual", "active", false)

	billing.RunTrialExpiryPass(context.Background())
	if got := stub.removedRoles(); len(got) != 0 {
		t.Errorf("removed roles = %v, want none: the purchase grants Ultimate", got)
	}
	if n := queryCount(t, `SELECT count(*) FROM user_preferences WHERE logto_sub = $1 AND trial_expired_at IS NOT NULL`, sub); n != 1 {
		t.Errorf("expired trials = %d, want 1", n)
	}
}

func TestIntegrationDesktopCheckoutRefusesActiveSubscriber(t *testing.T) {
	setupIntegrationDB(t)
	t.Setenv("STRIPE_PRICE_ANNUAL", "price_unl_annual_it")
	const sub = "user_dc_active"
	seedStripeCustomer(t, sub, "cus_dc_active", "annual", "active", false)
	app := asUser("POST", "/users/me/subscription/desktop-checkout", sub, billing.HandleDesktopCheckout)

	if code, _ := postJSON(t, app, "POST", "/users/me/subscription/desktop-checkout", `{"plan":"annual"}`); code != fiber.StatusConflict {
		t.Errorf("active subscriber = %d, want 409", code)
	}

	const life = "user_dc_life"
	seedStripeCustomer(t, life, "cus_dc_life", "lifetime", "active", true)
	app = asUser("POST", "/users/me/subscription/desktop-checkout", life, billing.HandleDesktopCheckout)
	if code, _ := postJSON(t, app, "POST", "/users/me/subscription/desktop-checkout", ``); code != fiber.StatusConflict {
		t.Errorf("lifetime = %d, want 409", code)
	}

	// A subscription set to cancel, or in dunning, is still live.
	for _, status := range []string{"canceling", "past_due"} {
		u := "user_dc_" + status
		seedStripeCustomer(t, u, "cus_dc_"+status, "annual", status, false)
		app = asUser("POST", "/users/me/subscription/desktop-checkout", u, billing.HandleDesktopCheckout)
		if code, _ := postJSON(t, app, "POST", "/users/me/subscription/desktop-checkout", ``); code != fiber.StatusConflict {
			t.Errorf("%s = %d, want 409", status, code)
		}
	}
}

// A subscription ending while the cardless trial still runs must not take
// the trial's access away.
func TestIntegrationSubscriptionEndKeepsRunningTrial(t *testing.T) {
	setupIntegrationDB(t)
	stub := newLogtoStub(t)
	const sub = "user_trial_sub_end"
	testsupport.MustExec(t, `INSERT INTO user_preferences (logto_sub, trial_started_at, trial_ends_at)
	             VALUES ($1, now() - interval '2 days', now() + interval '12 days')`, sub)
	seedStripeCustomer(t, sub, "cus_trial_sub_end", "annual", "active", false)
	for i, w := range []string{"sports_nfl", "finance_stocks", "news_bbc", "sports_nba"} {
		testsupport.MustExec(t, `INSERT INTO user_widgets (logto_sub, widget_type, enabled, config, created_at)
		             VALUES ($1, $2, true, '{}', now() + make_interval(secs => $3))`, sub, w, i)
	}

	billing.HandleSubscriptionDeleted(stripeEvent("customer.subscription.deleted", `{
		"id": "sub_trial_end_1", "object": "subscription", "customer": "cus_trial_sub_end"
	}`))

	if got := stub.assignedRoles(); len(got) != 1 || got[0] != sub+":"+stubRoleUltimate {
		t.Errorf("assigned roles = %v, want the trial's Ultimate re-granted", got)
	}
	if got := enabledWidgets(t, sub); !got["sports_nba"] {
		t.Errorf("widgets = %v, want none paused while the trial runs", got)
	}
}

// checkoutStripeStub answers every Stripe call the purchase paths make for
// sub, and returns the last form body POSTed to a Stripe path.
func checkoutStripeStub(t *testing.T, sub string) func(path string) (string, bool) {
	t.Helper()
	var mu sync.Mutex
	posted := map[string]string{}
	stubStripeAPI(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Method == http.MethodPost {
			mu.Lock()
			posted[r.URL.Path] = string(body)
			mu.Unlock()
		}
		w.Header().Set("Content-Type", "application/json")
		var out string
		switch {
		case strings.HasPrefix(r.URL.Path, "/v1/customers"):
			out = `{"id":"cus_buys","object":"customer","email":"t@example.com"}`
		case r.URL.Path == "/v1/checkout/sessions":
			out = `{"id":"cs_buys","object":"checkout.session","url":"https://checkout.example/cs_buys","client_secret":"cs_secret"}`
		case r.URL.Path == "/v1/setup_intents":
			out = `{"id":"seti_buys","object":"setup_intent","client_secret":"seti_secret"}`
		case strings.HasPrefix(r.URL.Path, "/v1/setup_intents/"):
			out = `{"id":"seti_buys","object":"setup_intent","status":"succeeded",
				"metadata":{"logto_sub":"` + sub + `"},"payment_method":"pm_buys","customer":"cus_buys"}`
		case strings.HasPrefix(r.URL.Path, "/v1/prices/"):
			out = `{"id":"price_annual_t","object":"price","unit_amount":5900,"currency":"usd","recurring":{"interval":"year"}}`
		case strings.HasPrefix(r.URL.Path, "/v1/payment_methods/"):
			out = `{"id":"pm_buys","object":"payment_method"}`
		case r.URL.Path == "/v1/subscriptions":
			out = `{"id":"sub_buys","object":"subscription","status":"active"}`
		default:
			t.Errorf("unexpected Stripe call %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			out = `{"error":{"message":"not stubbed"}}`
		}
		_, _ = w.Write([]byte(out))
	})
	return func(path string) (string, bool) {
		mu.Lock()
		defer mu.Unlock()
		body, ok := posted[path]
		delete(posted, path)
		return body, ok
	}
}

// SCROLLR-507: someone on the cardless trial (no Stripe subscription) buys
// Uplink. Every purchase path must let them through, and none may stack the
// 7-day Stripe trial on top of the 14-day cardless one.
func TestIntegrationCardlessTrialUserCanSubscribe(t *testing.T) {
	setupIntegrationDB(t)
	newLogtoStub(t)
	setStripePriceEnv(t)
	t.Setenv("FRONTEND_URL", "https://site.example")
	const sub = "user_trial_buys"
	posted := checkoutStripeStub(t, sub)
	noStripeTrial := func(path string) string {
		t.Helper()
		body, ok := posted(path)
		if !ok {
			t.Errorf("no Stripe POST to %s", path)
		}
		if strings.Contains(body, "trial_period_days") {
			t.Errorf("POST %s stacks a Stripe trial on the cardless one: %s", path, body)
		}
		return body
	}

	start := asUser("POST", "/users/me/trial/start", sub, billing.HandleStartTrial)
	if code, body := postJSON(t, start, "POST", "/users/me/trial/start", ""); code != 200 {
		t.Fatalf("start trial = %d %v", code, body)
	}

	// The pricing page reads this: trialing, cardless, and no Stripe trial on offer.
	getSub := asUser("GET", "/users/me/subscription", sub, billing.HandleGetSubscription)
	if code, body := postJSON(t, getSub, "GET", "/users/me/subscription", ""); code != 200 ||
		body["plan"] != "free" || body["status"] != "trialing" || body["cardless_trial"] != true || body["had_prior_sub"] != true {
		t.Fatalf("subscription during trial = %d %v, want free/trialing/cardless/had_prior_sub", code, body)
	}

	// Desktop one-click checkout, from the Windows webview: its Origin
	// (http://tauri.localhost) is no website to return to.
	dc := asUser("POST", "/users/me/subscription/desktop-checkout", sub, billing.HandleDesktopCheckout)
	req := httptest.NewRequest("POST", "/users/me/subscription/desktop-checkout", strings.NewReader(`{"plan":"annual"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", "http://tauri.localhost")
	resp, err := dc.Test(req, 10_000)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("desktop checkout = %v %v, want 200", resp, err)
	}
	form := noStripeTrial("/v1/checkout/sessions")
	for _, want := range []string{
		"success_url=" + url.QueryEscape("https://site.example/account?upgraded=1"),
		"cancel_url=" + url.QueryEscape("https://site.example/uplink"),
	} {
		if !strings.Contains(form, want) {
			t.Errorf("desktop checkout session = %s, want %s", form, want)
		}
	}
	if strings.Contains(form, "tauri.localhost") {
		t.Errorf("desktop checkout returns to the webview origin: %s", form)
	}

	// Website embedded checkout.
	co := asUser("POST", "/checkout", sub, billing.HandleCreateCheckoutSession)
	if code, body := postJSON(t, co, "POST", "/checkout", `{"price_id":"price_annual_t"}`); code != 200 {
		t.Fatalf("website checkout = %d %v, want 200", code, body)
	}
	noStripeTrial("/v1/checkout/sessions")

	// Website card form: setup-intent, then confirm.
	si := asUser("POST", "/checkout/setup-intent", sub, billing.HandleCreateSetupIntent)
	code, body := postJSON(t, si, "POST", "/checkout/setup-intent", `{"price_id":"price_annual_t"}`)
	if code != 200 || body["has_trial"] != false {
		t.Fatalf("setup-intent = %d %v, want 200, has_trial false", code, body)
	}
	confirm := asUser("POST", "/checkout/subscribe", sub, billing.HandleConfirmSubscription)
	code, body = postJSON(t, confirm, "POST", "/checkout/subscribe",
		`{"setup_intent_id":"seti_buys","price_id":"price_annual_t","expect_trial":false}`)
	if code != 200 || body["status"] != "active" || body["plan"] != "annual" {
		t.Fatalf("confirm = %d %v, want 200 active annual", code, body)
	}
	noStripeTrial("/v1/subscriptions")
	if row := readStripeCustomer(t, sub); row.Plan != "annual" || row.Status != "active" {
		t.Errorf("stripe_customers = %+v, want annual/active", row)
	}
}

// The card form showed a free trial ($0.00 today), but the account lost it
// before confirming (a cardless trial started in the app meanwhile).
// Confirm must refuse rather than charge a price the customer never saw.
func TestIntegrationConfirmRefusesVanishedTrial(t *testing.T) {
	setupIntegrationDB(t)
	newLogtoStub(t)
	setStripePriceEnv(t)
	const sub = "user_trial_vanished"
	posted := checkoutStripeStub(t, sub)
	testsupport.MustExec(t, `INSERT INTO user_preferences (logto_sub, trial_started_at, trial_ends_at)
	             VALUES ($1, now(), now() + interval '14 days')`, sub)

	confirm := asUser("POST", "/checkout/subscribe", sub, billing.HandleConfirmSubscription)
	// expect_trial true: the form said so. Omitted: a form from before the
	// field existed, which may be promising the trial the cardless one used.
	for _, req := range []string{
		`{"setup_intent_id":"seti_buys","price_id":"price_annual_t","expect_trial":true}`,
		`{"setup_intent_id":"seti_buys","price_id":"price_annual_t"}`,
	} {
		code, body := postJSON(t, confirm, "POST", "/checkout/subscribe", req)
		if code != fiber.StatusConflict || !strings.Contains(fmt.Sprint(body["error"]), "no longer available") {
			t.Fatalf("confirm %s = %d %v, want 409 trial no longer available", req, code, body)
		}
	}
	if body, ok := posted("/v1/subscriptions"); ok {
		t.Errorf("a subscription was created anyway: %s", body)
	}
	if n := queryCount(t, `SELECT count(*) FROM stripe_customers WHERE logto_sub = $1`, sub); n != 0 {
		t.Errorf("stripe_customers rows = %d, want 0", n)
	}
}

// A returning customer who never had the cardless trial was never offered a
// Stripe trial on the card form, so an older form (no expect_trial) still
// goes through.
func TestIntegrationConfirmWithoutExpectTrialReturningCustomer(t *testing.T) {
	setupIntegrationDB(t)
	newLogtoStub(t)
	setStripePriceEnv(t)
	const sub = "user_returning_old_form"
	posted := checkoutStripeStub(t, sub)
	testsupport.MustExec(t, `INSERT INTO stripe_customers (logto_sub, stripe_customer_id, stripe_subscription_id, plan, status)
	             VALUES ($1, 'cus_buys', 'sub_old', 'free', 'canceled')`, sub)

	confirm := asUser("POST", "/checkout/subscribe", sub, billing.HandleConfirmSubscription)
	code, body := postJSON(t, confirm, "POST", "/checkout/subscribe", `{"setup_intent_id":"seti_buys","price_id":"price_annual_t"}`)
	if code != 200 || body["status"] != "active" {
		t.Fatalf("confirm = %d %v, want 200 active", code, body)
	}
	if form, ok := posted("/v1/subscriptions"); !ok || strings.Contains(form, "trial_period_days") {
		t.Errorf("subscription form = %q (posted %v), want one with no trial", form, ok)
	}
}
