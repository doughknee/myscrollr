package accounts

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/brandon-relentnet/myscrollr/api/internal/testsupport"
	"golang.org/x/sync/singleflight"
)

func TestAccountAccessSuspensionSharedCacheAndRecovery(t *testing.T) {
	mr, cleanup := testsupport.MiniRedis(t)
	defer cleanup()
	var state, hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		switch state.Load() {
		case 2:
			w.WriteHeader(503)
		case 3:
			w.WriteHeader(404)
		case 4:
			fmt.Fprint(w, `{"id":"test-user"}`)
		default:
			fmt.Fprintf(w, `{"id":"test-user","isSuspended":%t}`, state.Load() == 1)
		}
	}))
	defer srv.Close()
	t.Setenv("LOGTO_ENDPOINT", srv.URL)
	m2mMu.Lock()
	m2mToken, m2mTokenExpiry = "test", time.Now().Add(time.Hour)
	m2mMu.Unlock()
	t.Cleanup(ResetM2MTokenCache)
	if err := CheckAccountAccess("test-user"); err != nil {
		t.Fatal(err)
	}
	state.Store(1)
	// A different replica has no shared in-process group, but sees the same Redis TTL.
	accountAccessGroup = singleflight.Group{}
	if err := CheckAccountAccess("test-user"); err != nil {
		t.Fatal(err)
	}
	if hits.Load() != 1 {
		t.Fatal("cache miss on second replica")
	}
	mr.FastForward(accountAccessTTL)
	if err := CheckAccountAccess("test-user"); !errors.Is(err, platform.ErrAccountBlocked) {
		t.Fatalf("suspended: %v", err)
	}
	state.Store(0)
	mr.FastForward(accountAccessTTL)
	if err := CheckAccountAccess("test-user"); err != nil {
		t.Fatalf("reactivated: %v", err)
	}
	state.Store(2)
	mr.FastForward(accountAccessTTL)
	if err := CheckAccountAccess("test-user"); !errors.Is(err, platform.ErrAccountCheckUnavailable) {
		t.Fatalf("outage must fail closed: %v", err)
	}
	state.Store(0)
	if err := CheckAccountAccess("test-user"); err != nil {
		t.Fatalf("outage was cached: %v", err)
	}
	state.Store(3)
	mr.FastForward(accountAccessTTL)
	if err := CheckAccountAccess("test-user"); !errors.Is(err, platform.ErrAccountBlocked) {
		t.Fatalf("deleted: %v", err)
	}
	state.Store(4)
	mr.FastForward(accountAccessTTL)
	if err := CheckAccountAccess("test-user"); !errors.Is(err, platform.ErrAccountCheckUnavailable) {
		t.Fatalf("missing suspension status must fail closed: %v", err)
	}
	previousRedis := platform.Rdb
	platform.Rdb = nil
	defer func() { platform.Rdb = previousRedis }()
	state.Store(0)
	if err := CheckAccountAccess("test-user"); err != nil {
		t.Fatalf("fresh authority check without Redis: %v", err)
	}
	state.Store(1)
	if err := CheckAccountAccess("test-user"); !errors.Is(err, platform.ErrAccountBlocked) {
		t.Fatalf("suspension without Redis: %v", err)
	}
}

func TestInvalidateAccountAccessEvictsCacheImmediately(t *testing.T) {
	_, cleanup := testsupport.MiniRedis(t)
	defer cleanup()
	var suspended atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"id":"evict-user","isSuspended":%t}`, suspended.Load())
	}))
	defer srv.Close()
	t.Setenv("LOGTO_ENDPOINT", srv.URL)
	m2mMu.Lock()
	m2mToken, m2mTokenExpiry = "test", time.Now().Add(time.Hour)
	m2mMu.Unlock()
	t.Cleanup(ResetM2MTokenCache)

	if err := CheckAccountAccess("evict-user"); err != nil {
		t.Fatalf("initial active check failed: %v", err)
	}
	suspended.Store(true)
	// Still cached within the 5-minute TTL before explicit invalidation.
	if err := CheckAccountAccess("evict-user"); err != nil {
		t.Fatalf("expected cached active before invalidation: %v", err)
	}
	InvalidateAccountAccess("evict-user")
	if err := CheckAccountAccess("evict-user"); !errors.Is(err, platform.ErrAccountBlocked) {
		t.Fatalf("expected blocked immediately after invalidation, got: %v", err)
	}
}

func TestLogtoM2M401InvalidatesCacheAndRetriesOnce(t *testing.T) {
	var tokenCalls, apiCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oidc/token":
			n := tokenCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprintf(w, `{"access_token":"fresh-token-%d","expires_in":3600}`, n)
		case "/api/users/u-ok":
			apiCalls.Add(1)
			if r.Header.Get("Authorization") != "Bearer fresh-token-1" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			fmt.Fprint(w, `{"id":"u-ok","isSuspended":false}`)
		case "/api/users/u-always-401":
			apiCalls.Add(1)
			w.WriteHeader(http.StatusUnauthorized)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	t.Setenv("LOGTO_ENDPOINT", srv.URL)
	t.Setenv("LOGTO_M2M_APP_ID", "app-id")
	t.Setenv("LOGTO_M2M_APP_SECRET", "app-secret")
	t.Cleanup(ResetM2MTokenCache)

	// Seed a stale cached token that Logto rejects with 401.
	m2mMu.Lock()
	m2mToken = "stale-token"
	m2mTokenExpiry = time.Now().Add(time.Hour)
	m2mMu.Unlock()

	user, err := GetLogtoUser("u-ok")
	if err != nil {
		t.Fatalf("GetLogtoUser after 401 retry failed: %v", err)
	}
	if user == nil || user.ID != "u-ok" {
		t.Fatalf("unexpected user: %+v", user)
	}
	if tokenCalls.Load() != 1 {
		t.Fatalf("token endpoint calls = %d, want 1", tokenCalls.Load())
	}
	if apiCalls.Load() != 2 {
		t.Fatalf("API calls = %d, want 2 (initial 401 + single retry)", apiCalls.Load())
	}
	if got := readCachedM2MToken(); got != "fresh-token-1" {
		t.Fatalf("cached token = %q, want fresh-token-1", got)
	}

	// Persistent 401 must only retry once (no infinite loop).
	apiCalls.Store(0)
	if _, err := GetLogtoUser("u-always-401"); err == nil {
		t.Fatal("expected error on persistent 401")
	}
	if apiCalls.Load() != 2 {
		t.Fatalf("persistent 401 API calls = %d, want 2", apiCalls.Load())
	}
}
