package widgets

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/brandon-relentnet/myscrollr/api/internal/testsupport"
	"github.com/gofiber/fiber/v2"
)

func cohortApp(user, tier string) *fiber.App {
	app := fiber.New()
	app.Use(func(c *fiber.Ctx) error {
		c.Locals("user_id", user)
		c.Locals("user_roles", []string{tier})
		return c.Next()
	})
	app.Post("/widgets", CreateWidget)
	app.Put("/widgets/:type", UpdateWidget)
	app.Post("/widgets/keep", KeepWidgets)
	return app
}

func widgetRequest(t *testing.T, app *fiber.App, method, path, body string, status int) map[string]any {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, 5000)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var result map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != status {
		t.Fatalf("%s %s %s returned %d %v, want %d", method, path, body, resp.StatusCode, result, status)
	}
	return result
}

func assertWidgetLimit(t *testing.T, result map[string]any, limit int) {
	t.Helper()
	d, ok := result["detail"].(map[string]any)
	if !ok || result["status"] != "tier_limit_exceeded" || d["field"] != "widgets" || d["tier"] != "free" || d["limit"] != float64(limit) || d["got"] != float64(limit+1) {
		t.Fatalf("expected limit %d, got %v", limit, result)
	}
}

func TestCohortCreateAndReenable(t *testing.T) {
	testsupport.DBAvailable(t)
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "2")
	for _, tc := range []struct {
		cohort string
		limit  int
	}{
		{"standard_v2", 1}, {"founding_1000", 3},
	} {
		t.Run(tc.cohort, func(t *testing.T) {
			user := starterUser(t)
			testsupport.MustExec(t, `INSERT INTO user_preferences (logto_sub,plan_cohort,free_widget_limit,canonical_email)
				VALUES ($1,$2,$3,$4)`, user, tc.cohort, tc.limit, user+"@example.test")
			app := cohortApp(user, "free")
			types := []string{"sports_nfl", "sports_nba", "finance_stocks", "finance_crypto"}
			for _, id := range types[:tc.limit] {
				widgetRequest(t, app, "POST", "/widgets", fmt.Sprintf(`{"widget_type":%q}`, id), 201)
			}
			extra := types[tc.limit]
			create := fmt.Sprintf(`{"widget_type":%q,"local_widgets":-1}`, extra)
			assertWidgetLimit(t, widgetRequest(t, app, "POST", "/widgets", create, 403), tc.limit)
			widgetRequest(t, cohortApp(user, "uplink"), "POST", "/widgets", create, 201)
			widgetRequest(t, app, "PUT", "/widgets/"+extra, `{"enabled":false}`, 200)
			widgetRequest(t, app, "PUT", "/widgets/sports_nfl", `{"enabled":true}`, 200)
			assertWidgetLimit(t, widgetRequest(t, app, "PUT", "/widgets/"+extra, `{"enabled":true}`, 403), tc.limit)
			widgetRequest(t, app, "PUT", "/widgets/sports_nfl", `{"enabled":false}`, 200)
			assertWidgetLimit(t, widgetRequest(t, app, "PUT", "/widgets/"+extra, `{"enabled":true,"local_widgets":1}`, 403), tc.limit)
			widgetRequest(t, app, "PUT", "/widgets/"+extra, `{"enabled":true}`, 200)
			if n, err := CountEnabledWidgets(t.Context(), user); err != nil || n != tc.limit {
				t.Fatalf("enabled = %d err=%v", n, err)
			}
		})
	}
}

func TestConcurrentCreateAndEnableShareOneSlot(t *testing.T) {
	testsupport.DBAvailable(t)
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "1")
	user := starterUser(t)
	testsupport.MustExec(t, `INSERT INTO user_widgets(logto_sub,widget_type,enabled) VALUES ($1,'sports_nfl',false)`, user)
	app := cohortApp(user, "free")
	start := make(chan struct{})
	var wg sync.WaitGroup
	codes := make(chan int, 3)
	for _, r := range []struct{ method, path, body string }{
		{"POST", "/widgets", `{"widget_type":"sports_nba"}`},
		{"POST", "/widgets", `{"widget_type":"finance_stocks"}`},
		{"PUT", "/widgets/sports_nfl", `{"enabled":true}`},
	} {
		wg.Go(func() {
			req := httptest.NewRequest(r.method, r.path, strings.NewReader(r.body))
			req.Header.Set("Content-Type", "application/json")
			<-start
			resp, err := app.Test(req, 5000)
			if err != nil {
				t.Error(err)
				return
			}
			resp.Body.Close()
			codes <- resp.StatusCode
		})
	}
	close(start)
	wg.Wait()
	close(codes)
	var success, blocked int
	for code := range codes {
		switch code {
		case 200, 201:
			success++
		case 403:
			blocked++
		default:
			t.Errorf("unexpected %d", code)
		}
	}
	if n, err := CountEnabledWidgets(t.Context(), user); err != nil || n != 1 || success != 1 || blocked != 2 {
		t.Fatalf("enabled=%d success=%d blocked=%d err=%v", n, success, blocked, err)
	}
}

func TestKeepValidation(t *testing.T) {
	widgetRequest(t, cohortApp("", "free"), "POST", "/widgets/keep", `{}`, 401)
	app := cohortApp("user", "free")
	for _, body := range []string{`{}`, `{"keep":[]}`, `{"keep":["  "]}`} {
		got := widgetRequest(t, app, "POST", "/widgets/keep", body, 400)
		if got["error"] != "Select at least 1 widget to keep active" {
			t.Fatalf("%v", got)
		}
	}
	for _, body := range []string{`{`, `{"keep":"sports_nfl"}`, `{"keep":["unknown"]}`, `{"keep":["clock"]}`, `{"keep":["news_npr","timer"]}`, `{"keep":["sports_nfl",null]}`, `{"keep":["news_npr"," "]}`} {
		widgetRequest(t, app, "POST", "/widgets/keep", body, 400)
	}
}

func TestKeepWidgetsAtomicSelection(t *testing.T) {
	testsupport.DBAvailable(t)
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "1")
	user, other := starterUser(t), starterUser(t)
	testsupport.MustExec(t, `INSERT INTO user_widgets(logto_sub,widget_type,enabled) VALUES
        ($1,'sports_nba',true),($1,'sports_nfl',true),($1,'finance_stocks',false),($1,'clock',true),($2,'finance_crypto',true)`, user, other)
	app := cohortApp(user, "free")
	const path = "/widgets/keep"
	assertWidgetLimit(t, widgetRequest(t, app, "POST", path, `{"keep":["sports_nba","sports_nfl"]}`, 403), 1)
	paid := cohortApp(user, "uplink")
	got := widgetRequest(t, paid, "POST", path, `{"keep":["finance_stocks","finance_crypto"]}`, 400)
	if got["error"] != "One or more selected widgets are not on your account" {
		t.Fatalf("missing widget: %v", got)
	}
	check := func(want map[string]bool) {
		t.Helper()
		rows, err := platform.GetUserWidgets(user)
		if err != nil {
			t.Fatal(err)
		}
		states := map[string]bool{}
		for _, row := range rows {
			states[row.WidgetType] = row.Enabled
		}
		if !reflect.DeepEqual(states, want) {
			t.Fatalf("widgets = %v, want %v", states, want)
		}
		if n, err := CountEnabledWidgets(t.Context(), other); err != nil || n != 1 {
			t.Fatalf("other account enabled=%d err=%v", n, err)
		}
	}
	check(map[string]bool{"sports_nba": true, "sports_nfl": true, "finance_stocks": false, "clock": true})
	keys := []string{platform.RedisDashboardCachePrefix + user, platform.RedisOverviewCachePrefix + user}
	if platform.Rdb != nil {
		for _, key := range keys {
			if err := platform.Rdb.Set(t.Context(), key, "stale", time.Minute).Err(); err != nil {
				t.Fatal(err)
			}
		}
	}
	for attempt := range 2 {
		disabled := []any{"sports_nba", "sports_nfl"}
		if attempt == 1 {
			disabled = []any{}
			testsupport.MustExec(t, `UPDATE user_widgets SET updated_at = '2000-01-01' WHERE logto_sub=$1 AND NOT enabled`, user)
		}
		got = widgetRequest(t, app, "POST", path, `{"keep":[" finance_stocks ","finance_stocks"]}`, 200)
		want := map[string]any{"kept": []any{"finance_stocks"}, "disabled": disabled, "plan_cohort": "standard_v2", "free_widget_limit": 1.0}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("keep = %v, want %v", got, want)
		}
		check(map[string]bool{"sports_nba": false, "sports_nfl": false, "finance_stocks": true, "clock": true})
	}
	var untouched int
	if err := platform.DBPool.QueryRow(t.Context(), `SELECT count(*) FROM user_widgets
		WHERE logto_sub=$1 AND NOT enabled AND updated_at = '2000-01-01'`, user).Scan(&untouched); err != nil || untouched != 2 {
		t.Fatalf("disabled rows untouched on replay = %d, err=%v", untouched, err)
	}
	if platform.Rdb != nil {
		if n, err := platform.Rdb.Exists(t.Context(), keys...).Result(); err != nil || n != 0 {
			t.Fatalf("remaining cache keys=%d err=%v", n, err)
		}
	}
	const all = `{"keep":["sports_nfl","sports_nba","finance_stocks"]}`
	got = widgetRequest(t, paid, "POST", path, all, 200)
	if got["free_widget_limit"] != 1.0 || !reflect.DeepEqual(got["disabled"], []any{}) {
		t.Fatalf("paid keep: %v", got)
	}
	testsupport.MustExec(t, `INSERT INTO user_preferences(logto_sub,canonical_email,plan_cohort,free_widget_limit)
		VALUES ($1,$2,'founding_1000',3)`, user, user+"@example.test")
	assertWidgetLimit(t, widgetRequest(t, app, "POST", path,
		`{"keep":["sports_nfl","sports_nba","finance_stocks","finance_crypto"]}`, 403), 3)
	got = widgetRequest(t, app, "POST", path, all, 200)
	if got["plan_cohort"] != "founding_1000" || got["free_widget_limit"] != 3.0 {
		t.Fatalf("founder keep: %v", got)
	}
	check(map[string]bool{"sports_nba": true, "sports_nfl": true, "finance_stocks": true, "clock": true})
}
