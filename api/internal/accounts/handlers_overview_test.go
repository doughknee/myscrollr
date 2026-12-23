package accounts

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/testsupport"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/gofiber/fiber/v2"
)

// ─── Test helpers ───────────────────────────────────────────────────

// makeTestUser returns a unique synthetic logto_sub for use as a row key.
func makeTestUser() string {
	return fmt.Sprintf("test-overview-%d", time.Now().UnixNano())
}

// cleanupTestUser drops any rows the overview tests insert.
func cleanupTestUser(_ *testing.T, userID string) {
	if platform.DBPool == nil {
		return
	}
	_, _ = platform.DBPool.Exec(context.Background(),
		`DELETE FROM user_widgets WHERE logto_sub = $1`, userID)
}

// runWithLocals stands up a minimal Fiber app, registers a single GET
// handler that seeds c.Locals before calling fn, and returns the
// captured value. Avoids reaching into Fiber's internal AcquireCtx,
// which is not part of the v2 public API and behaves erratically.
func runWithLocals(t *testing.T, locals map[string]interface{}, fn func(c *fiber.Ctx) interface{}) interface{} {
	t.Helper()
	app := fiber.New()
	var captured interface{}
	app.Get("/_test", func(c *fiber.Ctx) error {
		for k, v := range locals {
			c.Locals(k, v)
		}
		captured = fn(c)
		return c.SendStatus(http.StatusOK)
	})
	req, _ := http.NewRequest(http.MethodGet, "/_test", nil)
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("app.Test failed: %v", err)
	}
	resp.Body.Close()
	return captured
}

// ─── Identity ───────────────────────────────────────────────────────

func TestBuildIdentityFromContext_AllClaimsPresent(t *testing.T) {
	got := runWithLocals(t, map[string]interface{}{
		"user_id":       "logto-uuid-1",
		"user_email":    "user@example.com",
		"user_name":     "Brandon",
		"user_username": "brandon",
	}, func(c *fiber.Ctx) interface{} {
		return buildIdentityFromContext(c)
	}).(OverviewIdentity)

	want := OverviewIdentity{
		Sub:      "logto-uuid-1",
		Email:    "user@example.com",
		Name:     "Brandon",
		Username: "brandon",
	}
	if got != want {
		t.Errorf("identity mismatch:\ngot:  %+v\nwant: %+v", got, want)
	}
}

func TestBuildIdentityFromContext_MissingUsername(t *testing.T) {
	// Simulates the auth middleware writing "" for a missing username
	// claim — which is what auth.go does after the change in this PR.
	got := runWithLocals(t, map[string]interface{}{
		"user_id":       "logto-uuid-2",
		"user_email":    "user2@example.com",
		"user_name":     "",
		"user_username": "",
	}, func(c *fiber.Ctx) interface{} {
		return buildIdentityFromContext(c)
	}).(OverviewIdentity)

	if got.Username != "" {
		t.Errorf("expected empty username when claim missing, got %q", got.Username)
	}
	if got.Sub != "logto-uuid-2" {
		t.Errorf("sub mismatch: got %q", got.Sub)
	}
}

// ─── Tier ───────────────────────────────────────────────────────────

func TestBuildTierFromContext_FreeTier(t *testing.T) {
	// Empty roles slice → tierFromRoles falls through to "free".
	got := runWithLocals(t, map[string]interface{}{
		"user_roles": []string{},
	}, func(c *fiber.Ctx) interface{} {
		return buildTierFromContext(c)
	}).(OverviewTier)

	if got.Current != "free" {
		t.Errorf("expected current=free, got %q", got.Current)
	}
	if got.IsSuperUser {
		t.Error("expected is_super_user=false for free tier")
	}
	if got.Label == "" {
		t.Error("expected non-empty label")
	}
}

func TestBuildTierFromContext_SuperUser(t *testing.T) {
	got := runWithLocals(t, map[string]interface{}{
		"user_roles": []string{"super_user"},
	}, func(c *fiber.Ctx) interface{} {
		return buildTierFromContext(c)
	}).(OverviewTier)

	if !got.IsSuperUser {
		t.Error("expected is_super_user=true for super_user tier")
	}
	if got.Current != "super_user" {
		t.Errorf("current mismatch: got %q", got.Current)
	}
}

func TestBuildTierFromContext_UplinkPro(t *testing.T) {
	got := runWithLocals(t, map[string]interface{}{
		"user_roles": []string{"uplink_pro"},
	}, func(c *fiber.Ctx) interface{} {
		return buildTierFromContext(c)
	}).(OverviewTier)

	if got.Current != "uplink_pro" {
		t.Errorf("expected current=uplink_pro, got %q", got.Current)
	}
	if got.Label != "Uplink Pro" {
		t.Errorf("expected label=Uplink Pro, got %q", got.Label)
	}
	// Simplified pricing (2026-12): every paid tier grants unlimited widgets (nil).
	if got.Limits.MaxWidgets != nil {
		t.Errorf("expected MaxWidgets=nil (unlimited) for uplink_pro; got %v", *got.Limits.MaxWidgets)
	}
}

// ─── Channel summary ────────────────────────────────────────────────

func TestOverviewWidgetSlotEligibility(t *testing.T) {
	got, err := buildWidgetSummary(4, 3, []byte(`[
		{"type":"predictions","enabled":true},
		{"type":"clock","enabled":true},
		{"type":"news_npr","enabled":true},
		{"type":"sports_nfl","enabled":false}
	]`))
	if err != nil || got.Total != 4 || got.Enabled != 3 || len(got.ByType) != 4 {
		t.Fatalf("summary = %+v, err = %v", got, err)
	}
	// Slot eligibility is independent of the user's current toggle.
	for i, want := range []bool{false, false, true, true} {
		if row := got.ByType[i]; row.CountsTowardLimit != want {
			t.Errorf("%s counts_toward_limit = %t, want %t", row.Type, row.CountsTowardLimit, want)
		}
	}
}

func TestGetChannelSummary_NoChannels(t *testing.T) {
	if !testsupport.DBAvailable(t) {
		return
	}
	userID := makeTestUser()
	defer cleanupTestUser(t, userID)

	got, err := getWidgetSummary(context.Background(), userID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.Total != 0 || got.Enabled != 0 || len(got.ByType) != 0 {
		t.Errorf("expected empty summary, got %+v", got)
	}
}

func TestGetChannelSummary_MixedEnabledStates(t *testing.T) {
	if !testsupport.DBAvailable(t) {
		return
	}
	userID := makeTestUser()
	defer cleanupTestUser(t, userID)

	testsupport.MustExec(t, `INSERT INTO user_widgets (logto_sub, widget_type, enabled, ticker_enabled) VALUES
		($1, 'finance', true, true),
		($1, 'sports', true, true),
		($1, 'rss', true, false)`, userID)

	got, err := getWidgetSummary(context.Background(), userID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.Total != 3 {
		t.Errorf("total: want 3, got %d", got.Total)
	}
	if got.Enabled != 3 {
		t.Errorf("enabled: want 3, got %d", got.Enabled)
	}
	if len(got.ByType) != 3 {
		t.Errorf("by_type len: want 3, got %d", len(got.ByType))
	}
}

// ─── Cache invalidation ─────────────────────────────────────────────

func TestInvalidateOverviewCache_DeletesKey(t *testing.T) {
	if !testsupport.RedisAvailable(t) {
		return
	}
	userID := fmt.Sprintf("test-invalidate-%d", time.Now().UnixNano())
	key := platform.RedisOverviewCachePrefix + userID

	if err := platform.Rdb.Set(context.Background(), key, []byte("test"), 60*time.Second).Err(); err != nil {
		t.Fatalf("seed Set failed: %v", err)
	}
	platform.InvalidateOverviewCache(context.Background(), userID)

	_, err := platform.Rdb.Get(context.Background(), key).Result()
	if err == nil {
		t.Error("expected cache key to be deleted, but it still exists")
	}
}

func TestInvalidateOverviewCache_EmptyUserIDIsNoop(t *testing.T) {
	// Defensive: an empty user must never wildcard-delete the namespace.
	// We can verify this without a Redis connection because the function
	// short-circuits before touching the client.
	platform.InvalidateOverviewCache(context.Background(), "")
	// If we got here without panicking, the no-op path works.
}

// ─── Roundtrip cache behavior ───────────────────────────────────────

func TestHandleGetOverview_CacheRoundtrip(t *testing.T) {
	if !testsupport.DBAvailable(t) {
		return
	}
	if !testsupport.RedisAvailable(t) {
		return
	}

	userID := makeTestUser()
	defer cleanupTestUser(t, userID)

	testsupport.MustExec(t, `INSERT INTO user_widgets (logto_sub, widget_type, enabled, ticker_enabled)
		VALUES ($1, 'finance', true, true)`, userID)

	// Ensure no stale entry from a previous run.
	platform.Rdb.Del(context.Background(), platform.RedisOverviewCachePrefix+userID)

	app := fiber.New()
	app.Get("/users/me/overview", func(c *fiber.Ctx) error {
		c.Locals("user_id", userID)
		c.Locals("user_email", "test@example.com")
		c.Locals("user_roles", []string{})
		c.Locals("user_name", "")
		c.Locals("user_username", "")
		return HandleGetOverview(c)
	})

	// First call: cache miss.
	req1, _ := http.NewRequest(http.MethodGet, "/users/me/overview", nil)
	resp1, err := app.Test(req1)
	if err != nil {
		t.Fatalf("first call: %v", err)
	}
	if resp1.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp1.Body)
		t.Fatalf("first call status %d: %s", resp1.StatusCode, body)
	}
	if got := resp1.Header.Get("X-Cache"); got != "miss" {
		t.Errorf("first call X-Cache: want miss, got %q", got)
	}

	// Body must be valid JSON shaped like OverviewResponse.
	body1, _ := io.ReadAll(resp1.Body)
	resp1.Body.Close()
	var ov OverviewResponse
	if err := json.Unmarshal(body1, &ov); err != nil {
		t.Fatalf("first body unmarshal: %v\nbody: %s", err, body1)
	}
	if ov.Identity.Sub != userID {
		t.Errorf("identity.sub want %q, got %q", userID, ov.Identity.Sub)
	}

	// Second call: cache hit.
	req2, _ := http.NewRequest(http.MethodGet, "/users/me/overview", nil)
	resp2, err := app.Test(req2)
	if err != nil {
		t.Fatalf("second call: %v", err)
	}
	if got := resp2.Header.Get("X-Cache"); got != "hit" {
		t.Errorf("second call X-Cache: want hit, got %q", got)
	}
	resp2.Body.Close()

	// Cleanup.
	platform.Rdb.Del(context.Background(), platform.RedisOverviewCachePrefix+userID)
}

func TestOverviewEntitlementsNoPool(t *testing.T) {
	old := platform.DBPool
	platform.DBPool = nil
	t.Cleanup(func() { platform.DBPool = old })
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "2")
	checkOverviewEntitlement(t, makeTestUser(), PlanCohortStandardV2, 2)
}

func checkOverviewEntitlement(t *testing.T, user, cohort string, limit int) {
	t.Helper()
	for _, tier := range []string{"free", "uplink", "uplink_pro", "uplink_ultimate", "super_user"} {
		got := runWithLocals(t, map[string]any{"user_id": user, "user_roles": []string{tier}}, func(c *fiber.Ctx) any {
			out, err := assembleOverview(t.Context(), c, user)
			if err != nil {
				t.Errorf("assemble overview: %v", err)
			}
			return out
		}).(*OverviewResponse)
		if got == nil || got.Tier.Current != tier || got.Entitlements.PlanCohort != cohort || got.Entitlements.FreeWidgetLimit != limit {
			t.Fatalf("overview for %s = %+v", tier, got)
		}
		max := got.Tier.Limits.MaxWidgets
		if tier == "free" && (max == nil || *max != limit) || tier != "free" && max != nil {
			t.Fatalf("unexpected %s limits: %+v", tier, got.Tier.Limits)
		}
	}
}

func TestPreferencesAndOverviewEntitlements(t *testing.T) {
	testsupport.DBAvailable(t)
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "2")
	for _, first := range []string{"GET", "PUT"} {
		user := makeTestUser()
		t.Cleanup(func() { testsupport.MustExec(t, `DELETE FROM user_preferences WHERE logto_sub=$1`, user) })
		checkOverviewEntitlement(t, user, PlanCohortStandardV2, 2)
		app := fiber.New()
		app.Use(func(c *fiber.Ctx) error { c.Locals("user_id", user); return c.Next() })
		app.Get("/", HandleGetPreferences)
		app.Put("/", HandleUpdatePreferences)
		check := func(method, cohort string, limit int) {
			t.Helper()
			req := httptest.NewRequest(method, "/", strings.NewReader(`{"feed_mode":"compact"}`))
			req.Header.Set("Content-Type", "application/json")
			resp, err := app.Test(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			var out map[string]any
			if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
				t.Fatal(err)
			}
			if resp.StatusCode != 200 || out["plan_cohort"] != cohort || out["free_widget_limit"] != float64(limit) || out["canonical_email"] != nil || (method == "PUT" && out["feed_mode"] != "compact") {
				t.Fatalf("%s preferences: %d %v", method, resp.StatusCode, out)
			}
		}
		check(first, PlanCohortStandardV2, 2)
		testsupport.MustExec(t, `UPDATE user_preferences SET plan_cohort='founding_1000',free_widget_limit=3,canonical_email=$2 WHERE logto_sub=$1`, user, user+"@example.test")
		check("PUT", PlanCohortFounding1000, 3)
		check("GET", PlanCohortFounding1000, 3)
		checkOverviewEntitlement(t, user, PlanCohortFounding1000, 3)
	}
}

func TestPreferencesRejectServerOwnedFields(t *testing.T) {
	app := fiber.New()
	app.Put("/", func(c *fiber.Ctx) error {
		c.Locals("user_id", "test-user")
		return HandleUpdatePreferences(c)
	})
	for _, body := range []string{`{"plan_cohort":"founding_1000"}`, `{"free_widget_limit":99}`, `{"canonical_email":null}`} {
		req := httptest.NewRequest("PUT", "/", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		resp, err := app.Test(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != 400 {
			t.Errorf("body %s returned %d", body, resp.StatusCode)
		}
	}
}
