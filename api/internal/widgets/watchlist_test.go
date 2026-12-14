package widgets

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/brandon-relentnet/myscrollr/api/internal/testsupport"
)

func watchlistConfig(n int) map[string]any {
	symbols := make([]string, n)
	for i := range symbols {
		symbols[i] = fmt.Sprintf("SYM%d", i)
	}
	return map[string]any{"symbols": symbols}
}

func TestWatchlistLimit(t *testing.T) {
	for _, widget := range []string{"finance_stocks", "finance_crypto"} {
		for _, tc := range []struct {
			tier                 string
			old, next, wantLimit int // zero wantLimit means allowed
		}{
			{"free", 0, 9, 0},
			{"free", 0, 10, 0},
			{"free", 0, 11, 10},
			{"free", 8, 9, 0},
			{"free", 9, 10, 0},
			{"free", 10, 11, 10},
			{"free", 353, 352, 0},
			{"free", 353, 353, 0},
			{"free", 353, 354, 10},
			{"free", 352, 353, 10},
			{"free", 353, 0, 0},
			{"uplink", 0, 49, 0},
			{"uplink", 0, 50, 0},
			{"uplink", 0, 51, 50},
			{"uplink_pro", 49, 50, 0},
			{"uplink_pro", 50, 51, 50},
			{"uplink_ultimate", 0, 51, 50},
			{"uplink_ultimate", 353, 352, 0},
			{"uplink_ultimate", 353, 354, 50},
			{"super_user", 0, 353, 0},
			{"super_user", 353, 354, 0},
			{"unknown", 0, 11, 10},
		} {
			t.Run(fmt.Sprintf("%s/%s/%d_to_%d", widget, tc.tier, tc.old, tc.next), func(t *testing.T) {
				got := watchlistLimit(tc.tier, widget, watchlistConfig(tc.next), watchlistConfig(tc.old))
				if tc.wantLimit == 0 {
					if got != nil {
						t.Fatal(got)
					}
				} else if got == nil || got.Field != "symbols" || got.Limit != tc.wantLimit || got.Got != tc.next || got.WidgetType != widget {
					t.Fatalf("got %v, want symbols limit %d", got, tc.wantLimit)
				}
			})
		}
	}
	if err := watchlistLimit("free", "sports_nfl", watchlistConfig(353), nil); err != nil {
		t.Fatal(err)
	}
	if tier := widgetTier([]string{"uplink_ultimate", "super_user"}); tier != "super_user" {
		t.Fatalf("mixed roles resolved to %q", tier)
	}
}

func TestWatchlistCreateForbidden(t *testing.T) {
	body, _ := json.Marshal(map[string]any{"widget_type": "finance_crypto", "config": watchlistConfig(11)})
	req := httptest.NewRequest(http.MethodPost, "/users/me/widgets", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Test-User", "watchlist-free")
	resp, err := logApp().Test(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var result struct {
		Status, Error string
		Detail        TierLimitError
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusForbidden || result.Status != "tier_limit_exceeded" ||
		!strings.Contains(result.Error, "Free plan allows 10 symbols per watchlist") ||
		result.Detail.Field != "symbols" || result.Detail.Got != 11 || result.Detail.Limit != 10 {
		t.Fatalf("status %d, body %+v", resp.StatusCode, result)
	}
}

func TestWatchlistMalformedList(t *testing.T) {
	app := logApp()
	const path = "/users/me/widgets"
	const body = `{"widget_type":"finance_crypto","config":{"symbols":"BTC/USD"}}`
	if status := doRequest(t, app, http.MethodPost, path, "bad-list", body); status != http.StatusBadRequest {
		t.Fatalf("create returned %d, want 400", status)
	}
	if status := doRequest(t, app, http.MethodPut, path+"/finance_crypto", "bad-list", body); status != http.StatusBadRequest {
		t.Fatalf("update returned %d, want 400", status)
	}
}

func TestWatchlistConcurrentReduction(t *testing.T) {
	if !testsupport.DBAvailable(t) {
		return
	}
	const user = "watchlist-reduction"
	const path = "/users/me/widgets/finance_stocks"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	testsupport.MustExec(t, `INSERT INTO user_widgets (logto_sub, widget_type, config)
		VALUES ($1, 'finance_stocks', $2)`, user, watchlistConfig(353))
	t.Cleanup(func() {
		testsupport.MustExec(t, "DELETE FROM user_widgets WHERE logto_sub = $1", user)
	})
	app := logApp()
	for _, body := range []string{`{"ticker_enabled":false}`, `{"config":{"asset_class":"stock"}}`} {
		if status := doRequest(t, app, http.MethodPut, path, user, body); status != http.StatusOK {
			t.Fatalf("non-symbol edit %s returned %d", body, status)
		}
	}
	stale, _ := json.Marshal(map[string]any{"config": watchlistConfig(353)})
	if status := doRequest(t, app, http.MethodPut, path, user, string(stale)); status != http.StatusOK {
		t.Fatalf("equal edit after settings changes returned %d", status)
	}

	// Hold a reduction open until the stale HTTP request is waiting on this
	// exact transaction. A check outside the lock would still see 353.
	tx, err := platform.DBPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	if _, err := tx.Exec(ctx, "UPDATE user_widgets SET config = $2 WHERE logto_sub = $1", user, watchlistConfig(352)); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPut, path, bytes.NewReader(stale))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Test-User", user)
	done := make(chan error, 1)
	go func() {
		resp, err := app.Test(req, 10000)
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden {
				err = fmt.Errorf("stale edit returned %d, want 403", resp.StatusCode)
			}
		}
		done <- err
	}()
	for {
		var blocked bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (
			SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
		)`).Scan(&blocked); err != nil {
			t.Fatal(err)
		}
		if blocked {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	var count int
	if err := platform.DBPool.QueryRow(ctx, `SELECT jsonb_array_length(config->'symbols')
		FROM user_widgets WHERE logto_sub = $1`, user).Scan(&count); err != nil || count != 352 {
		t.Fatalf("stored count = %d, want 352 (err %v)", count, err)
	}
}
