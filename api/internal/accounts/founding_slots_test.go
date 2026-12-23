package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/brandon-relentnet/myscrollr/api/internal/testsupport"
	"github.com/gofiber/fiber/v2"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

var foundingCutoff = time.Date(2027, 2, 1, 0, 0, 0, 0, time.UTC)

func TestFoundingCanonicalEmail(t *testing.T) {
	for email, want := range map[string]string{
		"User+tag@Example.com":         "user@example.com",
		" \tFirst.Last@Example.ORG ":   "first.last@example.org",
		"User+one+two@sub.Example.com": "user@sub.example.com",
		"":                             "",
		"   ":                          "",
		"missing-at":                   "",
		"user@":                        "",
		"@example.com":                 "",
		"+tag@example.com":             "",
		"user@@example.com":            "",
		"user name@example.com":        "",
		"User <user@example.com>":      "",
	} {
		if got := CanonicalEmail(email); got != want {
			t.Errorf("CanonicalEmail(%q) = %q, want %q", email, got, want)
		}
	}
}

func TestComputeFoundingStatus(t *testing.T) {
	for _, tc := range []struct {
		claimed   int
		offset    time.Duration
		remaining int
		open      bool
	}{
		{700, -time.Hour, 300, true},
		{999, -time.Nanosecond, 1, true},
		{1000, -time.Hour, 0, false},
		{1001, -time.Hour, 0, false},
		{700, 0, 300, false},
		{700, time.Hour, 300, false},
	} {
		got := ComputeFoundingStatus(tc.claimed, 1000, foundingCutoff, foundingCutoff.Add(tc.offset))
		want := FoundingStatus{tc.claimed, 1000, tc.remaining, tc.open, foundingCutoff}
		if got != want {
			t.Errorf("offset %v: got %+v, want %+v", tc.offset, got, want)
		}
	}
}

type memoryFoundingStore struct {
	mu       sync.Mutex
	claimed  int
	users    map[string]FoundingEntitlement
	emails   map[string]bool
	claims   map[string]bool
	excluded map[string]bool
}

func newMemoryFoundingStore(claimed int) *memoryFoundingStore {
	return &memoryFoundingStore{
		claimed:  claimed,
		users:    make(map[string]FoundingEntitlement),
		emails:   make(map[string]bool),
		claims:   make(map[string]bool),
		excluded: make(map[string]bool),
	}
}

func (s *memoryFoundingStore) WithLockedSlots(_ context.Context, now time.Time, fn func(FoundingStatus, FoundingSlotTx) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return fn(ComputeFoundingStatus(s.claimed, 1000, foundingCutoff, now), s)
}

func (s *memoryFoundingStore) FoundingOwners(_ context.Context, userID, email string) (bool, bool, bool, error) {
	return s.users[userID].PlanCohort == PlanCohortFounding1000, s.emails[email], s.excluded[userID], nil
}

func (s *memoryFoundingStore) SaveEntitlement(_ context.Context, userID, email string, entitlement FoundingEntitlement) (FoundingEntitlement, error) {
	if prior, ok := s.users[userID]; ok && entitlement.PlanCohort == PlanCohortStandardV2 {
		entitlement.FreeWidgetLimit = prior.FreeWidgetLimit
	}
	s.users[userID] = entitlement
	if entitlement.PlanCohort == PlanCohortFounding1000 {
		s.emails[email] = true
	}
	return entitlement, nil
}

func (s *memoryFoundingStore) TryRecordClaim(_ context.Context, emailHash string) (bool, error) {
	if s.claims[emailHash] {
		return false, nil
	}
	s.claims[emailHash] = true
	return true, nil
}

func (s *memoryFoundingStore) IncrementClaimed(context.Context) error {
	s.claimed++
	return nil
}

func TestClaimFoundingSlot(t *testing.T) {
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "2")
	store := newMemoryFoundingStore(700)
	founder := FoundingEntitlement{PlanCohort: PlanCohortFounding1000, FreeWidgetLimit: 3}
	standard := FoundingEntitlement{PlanCohort: PlanCohortStandardV2, FreeWidgetLimit: 2}
	before := foundingCutoff.Add(-time.Hour)
	for _, tc := range []struct {
		userID, email string
		now           time.Time
		want          FoundingEntitlement
	}{
		{"first", "User+one@example.com", before, founder},
		{"first", "user@example.com", before, founder},
		{"alias", " USER+other@Example.com ", before, standard},
		{"invalid", "bad", before, standard},
		{"late", "late@example.com", foundingCutoff, standard},
		{"first", "changed@example.com", foundingCutoff, founder},
	} {
		got, err := ClaimFoundingSlot(t.Context(), store, tc.userID, tc.email, tc.now)
		if err != nil || got != tc.want || store.users[tc.userID] != tc.want || store.claimed != 701 {
			t.Fatalf("%s: got %+v, stored %+v, claimed %d, err %v", tc.email, got, store.users[tc.userID], store.claimed, err)
		}
	}
}

func TestClaimFoundingSlotSkipsExcludedAccounts(t *testing.T) {
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "2")
	store := newMemoryFoundingStore(700)
	store.excluded["internal-user"] = true
	got, err := ClaimFoundingSlot(t.Context(), store, "internal-user", "internal@example.com", foundingCutoff.Add(-time.Hour))
	want := FoundingEntitlement{PlanCohort: PlanCohortStandardV2, FreeWidgetLimit: 2}
	if err != nil || got != want || store.claimed != 700 || len(store.claims) != 0 {
		t.Fatalf("excluded claim = %+v, claimed=%d claims=%d err=%v", got, store.claimed, len(store.claims), err)
	}
	if _, written := store.users["internal-user"]; written {
		t.Fatalf("excluded account unexpectedly persisted: %+v", store.users["internal-user"])
	}
}

func TestFoundingInvalidStandardLimit(t *testing.T) {
	for _, value := range []string{"", "0", "-1", "32768", "invalid"} {
		t.Setenv("STANDARD_FREE_WIDGET_LIMIT", value)
		if got := platform.StandardFreeWidgetLimit(); got != 1 {
			t.Errorf("limit for %q = %d, want 1", value, got)
		}
	}
}

func raceForLastFoundingSlot(t *testing.T, store FoundingSlotStore) {
	t.Helper()
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "")
	const n = 20
	start := make(chan struct{})
	var wg sync.WaitGroup
	var results [n]FoundingEntitlement
	for i := range n {
		wg.Go(func() {
			<-start
			userID := fmt.Sprintf("founding-racer-%d", i)
			got, err := ClaimFoundingSlot(t.Context(), store, userID, userID+"@example.com", foundingCutoff.Add(-time.Minute))
			if err != nil {
				t.Errorf("claim %s: %v", userID, err)
			}
			results[i] = got
		})
	}
	close(start)
	wg.Wait()
	winners := 0
	for _, got := range results {
		switch got {
		case FoundingEntitlement{PlanCohort: PlanCohortFounding1000, FreeWidgetLimit: 3}:
			winners++
		case FoundingEntitlement{PlanCohort: PlanCohortStandardV2, FreeWidgetLimit: 1}:
		default:
			t.Errorf("unexpected entitlement %+v", got)
		}
	}
	if winners != 1 {
		t.Fatalf("got %d winners, want 1", winners)
	}
}

func TestFoundingLastSlot(t *testing.T) {
	store := newMemoryFoundingStore(999)
	raceForLastFoundingSlot(t, store)
	if store.claimed != 1000 {
		t.Fatalf("claimed = %d, want 1000", store.claimed)
	}
}

func setupFoundingPostgres(t *testing.T, claimed int) PostgresFoundingSlotStore {
	t.Helper()
	testsupport.DBAvailable(t)
	t.Cleanup(func() {
		testsupport.MustExec(t, `DELETE FROM founding_slot_claims WHERE canonical_email_hash IN (
			SELECT encode(sha256(convert_to(canonical_email, 'UTF8')), 'hex')
			FROM user_preferences WHERE logto_sub LIKE 'founding-racer-%')`)
		testsupport.MustExec(t, `DELETE FROM user_preferences WHERE logto_sub LIKE 'founding-racer-%'`)
		testsupport.MustExec(t, `UPDATE founding_slots SET claimed = 0 WHERE id = 1`)
	})
	testsupport.MustExec(t, `UPDATE founding_slots SET claimed = $1 WHERE id = 1`, claimed)
	return PostgresFoundingSlotStore{}
}

func assertFoundingClaim(t *testing.T, canonicalEmail string, wantCount int, wantRecorded bool) {
	t.Helper()
	var claimed int
	var recorded bool
	err := platform.DBPool.QueryRow(t.Context(), `
		SELECT claimed, EXISTS (SELECT 1 FROM founding_slot_claims
		    WHERE canonical_email_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex'))
		FROM founding_slots WHERE id = 1`, canonicalEmail).Scan(&claimed, &recorded)
	if err != nil || claimed != wantCount || recorded != wantRecorded {
		t.Fatalf("claimed=%d recorded=%t, want %d/%t, err=%v", claimed, recorded, wantCount, wantRecorded, err)
	}
}

func TestFoundingPostgresDeletedAccountCannotReclaim(t *testing.T) {
	store := setupFoundingPostgres(t, 700)
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "2")
	now := foundingCutoff.Add(-time.Hour)
	got, err := ClaimFoundingSlot(t.Context(), store, "founding-racer-original", "Owner+first@example.com", now)
	if err != nil || got.PlanCohort != PlanCohortFounding1000 {
		t.Fatalf("initial claim = %+v, err=%v", got, err)
	}
	tag, err := platform.DBPool.Exec(t.Context(), `DELETE FROM user_preferences WHERE logto_sub = 'founding-racer-original'`)
	if err != nil || tag.RowsAffected() != 1 {
		t.Fatalf("deleted %d preferences, want 1, err=%v", tag.RowsAffected(), err)
	}
	assertFoundingClaim(t, "owner@example.com", 701, true)

	got, err = ClaimFoundingSlot(t.Context(), store, "founding-racer-returning", " OWNER+again@Example.com ", now)
	if err != nil || got != (FoundingEntitlement{PlanCohort: PlanCohortStandardV2, FreeWidgetLimit: 2}) {
		t.Fatalf("re-registration = %+v, err=%v", got, err)
	}
	var stored FoundingEntitlement
	err = platform.DBPool.QueryRow(t.Context(), `
		SELECT plan_cohort, free_widget_limit FROM user_preferences
		WHERE logto_sub = 'founding-racer-returning'`).Scan(&stored.PlanCohort, &stored.FreeWidgetLimit)
	if err != nil || stored != got {
		t.Fatalf("stored entitlement = %+v, want %+v, err=%v", stored, got, err)
	}
	assertFoundingClaim(t, "owner@example.com", 701, true)
}

func TestFoundingPostgresSaveFailureRollsBack(t *testing.T) {
	store := setupFoundingPostgres(t, 999)
	// Reject only the first entitlement write, after the ledger and counter writes.
	testsupport.MustExec(t, `ALTER TABLE user_preferences ADD CONSTRAINT reject_test_entitlement
		CHECK (logto_sub <> 'founding-racer-failing')`)
	t.Cleanup(func() {
		testsupport.MustExec(t, `ALTER TABLE user_preferences DROP CONSTRAINT reject_test_entitlement`)
	})
	now := foundingCutoff.Add(-time.Hour)
	const email = "retry@example.com"
	_, err := ClaimFoundingSlot(t.Context(), store, "founding-racer-failing", email, now)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.ConstraintName != "reject_test_entitlement" {
		t.Fatalf("expected the entitlement constraint to reject the write, got %v", err)
	}
	assertFoundingClaim(t, email, 999, false)

	got, err := ClaimFoundingSlot(t.Context(), store, "founding-racer-retry", email, now)
	if err != nil || got != (FoundingEntitlement{PlanCohort: PlanCohortFounding1000, FreeWidgetLimit: 3}) {
		t.Fatalf("retry = %+v, err=%v", got, err)
	}
	assertFoundingClaim(t, email, 1000, true)
}

func TestFoundingPostgresLastSlot(t *testing.T) {
	store := setupFoundingPostgres(t, 998)
	testsupport.MustExec(t, `INSERT INTO user_preferences (logto_sub) VALUES ('founding-racer-existing')`)
	before := foundingCutoff.Add(-time.Hour)
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "2")
	for _, tc := range []struct {
		id, email string
		want      FoundingEntitlement
	}{
		{"existing", "Owner+one@example.com", FoundingEntitlement{PlanCohort: PlanCohortFounding1000, FreeWidgetLimit: 3}},
		{"existing", "owner@example.com", FoundingEntitlement{PlanCohort: PlanCohortFounding1000, FreeWidgetLimit: 3}},
		{"duplicate", "owner+two@example.com", FoundingEntitlement{PlanCohort: PlanCohortStandardV2, FreeWidgetLimit: 2}},
	} {
		got, err := ClaimFoundingSlot(t.Context(), store, "founding-racer-"+tc.id, tc.email, before)
		if err != nil || got != tc.want {
			t.Fatalf("%s: got %+v, want %+v, err=%v", tc.id, got, tc.want, err)
		}
	}
	raceForLastFoundingSlot(t, store)
	var claimed, winners, total int
	err := platform.DBPool.QueryRow(t.Context(), `
		SELECT (SELECT claimed FROM founding_slots WHERE id = 1),
		       count(*) FILTER (WHERE plan_cohort = 'founding_1000' AND free_widget_limit = 3), count(*)
		  FROM user_preferences WHERE logto_sub ~ '^founding-racer-[0-9]+$'`).Scan(&claimed, &winners, &total)
	if err != nil || claimed != 1000 || winners != 1 || total != 20 {
		t.Fatalf("claimed=%d winners=%d total=%d err=%v", claimed, winners, total, err)
	}
	app := fiber.New()
	app.Get("/founding-slots", HandleGetFoundingSlots)
	res, err := app.Test(httptest.NewRequest(http.MethodGet, "/founding-slots", nil))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var status FoundingStatus
	if err := json.NewDecoder(res.Body).Decode(&status); err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != http.StatusOK || status != (FoundingStatus{1000, 1000, 0, false, foundingCutoff}) {
		t.Fatalf("GET /founding-slots returned %d %+v", res.StatusCode, status)
	}
}

func TestHandleGetFoundingSlots(t *testing.T) {
	for _, tc := range []struct {
		name  string
		err   error
		code  int
		cache string
		body  map[string]any
	}{
		{"available", nil, http.StatusOK, "public, max-age=60", map[string]any{
			"claimed": 700.0, "cap": 1000.0, "remaining": 300.0, "open": true, "cutoff_at": "2027-02-01T00:00:00Z",
		}},
		{"missing row", pgx.ErrNoRows, http.StatusServiceUnavailable, "", map[string]any{"error": "founding slots unavailable"}},
		{"unavailable", errors.New("database down"), http.StatusServiceUnavailable, "", map[string]any{"error": "founding slots unavailable"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			app := fiber.New()
			app.Get("/founding-slots", func(c *fiber.Ctx) error {
				return handleGetFoundingSlots(c, func(context.Context) (FoundingStatus, error) {
					return ComputeFoundingStatus(700, 1000, foundingCutoff, foundingCutoff.Add(-time.Hour)), tc.err
				})
			})
			res, err := app.Test(httptest.NewRequest(http.MethodGet, "/founding-slots", nil))
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			var body map[string]any
			if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
				t.Fatal(err)
			}
			if res.StatusCode != tc.code || res.Header.Get("Cache-Control") != tc.cache || !reflect.DeepEqual(body, tc.body) {
				t.Fatalf("status=%d cache=%q body=%v", res.StatusCode, res.Header.Get("Cache-Control"), body)
			}
		})
	}
}

func TestClaimFoundingSlotConcurrentAliasesAfterDeletion(t *testing.T) {
	store := newMemoryFoundingStore(0)
	now := foundingCutoff.Add(-time.Hour)
	var wg sync.WaitGroup
	for i := range 12 {
		wg.Go(func() {
			if _, err := ClaimFoundingSlot(t.Context(), store, "original", fmt.Sprintf("owner+%d@example.test", i), now); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if store.claimed != 1 || len(store.claims) != 1 || store.users["original"].PlanCohort != PlanCohortFounding1000 {
		t.Fatalf("replayed claim: %+v", store)
	}
	delete(store.users, "original")
	delete(store.emails, "owner@example.test")
	got, err := ClaimFoundingSlot(t.Context(), store, "new", "Owner+new@example.test", now)
	if err != nil || got.PlanCohort != PlanCohortStandardV2 || store.claimed != 1 {
		t.Fatalf("deleted owner reclaimed: %+v, claimed=%d err=%v", got, store.claimed, err)
	}
}

func TestClaimEndpointRequiresVerifiedEmail(t *testing.T) {
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "2")
	old := foundingPrimaryEmail
	t.Cleanup(func() { foundingPrimaryEmail = old })
	for _, tc := range []struct {
		user   string
		err    error
		status int
		body   map[string]any
	}{
		{"", nil, 401, map[string]any{"status": "unauthorized", "error": "Authentication required"}},
		{"account", errors.New("logto down"), 503, map[string]any{"status": "unavailable", "error": "Unable to verify account email right now"}},
		{"account", nil, 200, map[string]any{"plan_cohort": "standard_v2", "free_widget_limit": 2.0, "claimed": false}},
	} {
		foundingPrimaryEmail = func(user string) (string, error) {
			if user == "" || user != tc.user {
				t.Errorf("unexpected primary email lookup for %q", user)
			}
			return "", tc.err
		}
		app := fiber.New()
		app.Post("/", func(c *fiber.Ctx) error {
			c.Locals("user_id", tc.user)
			c.Locals("user_email", "untrusted@example.test")
			return HandleClaimFoundingSlot(c)
		})
		resp, err := app.Test(httptest.NewRequest(http.MethodPost, "/", nil))
		if err != nil {
			t.Fatal(err)
		}
		var got map[string]any
		err = json.NewDecoder(resp.Body).Decode(&got)
		resp.Body.Close()
		if err != nil || resp.StatusCode != tc.status || !reflect.DeepEqual(got, tc.body) {
			t.Fatalf("status=%d got=%v err=%v", resp.StatusCode, got, err)
		}
	}
}

func TestClaimEndpointReplaysAndInvalidatesCaches(t *testing.T) {
	setupFoundingPostgres(t, 0)
	testsupport.MustExec(t, `UPDATE founding_slots SET cutoff_at = now() + interval '1 day' WHERE id=1`)
	t.Cleanup(func() { testsupport.MustExec(t, `UPDATE founding_slots SET cutoff_at = $1 WHERE id=1`, foundingCutoff) })
	const user = "founding-racer-endpoint"
	old := foundingPrimaryEmail
	t.Cleanup(func() { foundingPrimaryEmail = old })
	foundingPrimaryEmail = func(id string) (string, error) {
		if id != user {
			t.Errorf("wrong account: %q", id)
		}
		return "Verified+alias@example.test", nil
	}
	app := fiber.New()
	app.Post("/", func(c *fiber.Ctx) error {
		c.Locals("user_id", user)
		return HandleClaimFoundingSlot(c)
	})
	keys := []string{platform.RedisDashboardCachePrefix + user, platform.RedisOverviewCachePrefix + user}
	if platform.Rdb != nil {
		for _, key := range keys {
			if err := platform.Rdb.Set(t.Context(), key, "stale", time.Minute).Err(); err != nil {
				t.Fatal(err)
			}
		}
	}
	for attempt := range 2 {
		if attempt == 1 {
			foundingPrimaryEmail = func(string) (string, error) {
				t.Error("founder replay called Logto")
				return "", errors.New("Logto unavailable")
			}
		}
		resp, err := app.Test(httptest.NewRequest(http.MethodPost, "/", nil))
		if err != nil {
			t.Fatal(err)
		}
		var got map[string]any
		err = json.NewDecoder(resp.Body).Decode(&got)
		resp.Body.Close()
		if err != nil || resp.StatusCode != 200 || !reflect.DeepEqual(got, map[string]any{"plan_cohort": "founding_1000", "free_widget_limit": 3.0}) {
			t.Fatalf("status=%d got=%v err=%v", resp.StatusCode, got, err)
		}
		if platform.Rdb != nil {
			if n, err := platform.Rdb.Exists(t.Context(), keys...).Result(); err != nil || n != 0 {
				t.Fatalf("remaining cache keys=%d err=%v", n, err)
			}
		}
		assertFoundingClaim(t, "verified@example.test", 1, true)
	}
}

func TestClaimEndpointExcludedAccounts(t *testing.T) {
	setupFoundingPostgres(t, 0)
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "2")
	old := foundingPrimaryEmail
	t.Cleanup(func() {
		foundingPrimaryEmail = old
		testsupport.MustExec(t, `DELETE FROM admin_users WHERE email IN ('slot-staff@example.test', 'Slot-Admin+staff@example.test')`)
		testsupport.MustExec(t, `DELETE FROM product_analytics_enrollments WHERE logto_sub LIKE 'founding-racer-%'`)
		testsupport.MustExec(t, `DELETE FROM user_deletion_requests WHERE logto_sub LIKE 'founding-racer-%'`)
		testsupport.MustExec(t, `UPDATE founding_slots SET cutoff_at = $1 WHERE id=1`, foundingCutoff)
	})
	testsupport.MustExec(t, `UPDATE founding_slots SET cutoff_at = now() + interval '1 day' WHERE id=1`)
	testsupport.MustExec(t, `INSERT INTO admin_users (logto_sub, email) VALUES
		('founding-racer-admin','slot-staff@example.test'), (NULL,'Slot-Admin+staff@example.test')`)
	testsupport.MustExec(t, `INSERT INTO product_analytics_enrollments (logto_sub, internal) VALUES
		('founding-racer-internal', true)`)
	testsupport.MustExec(t, `INSERT INTO user_deletion_requests (logto_sub, status, purge_at) VALUES
		('founding-racer-pending', 'pending', now()), ('founding-racer-purged', 'purged', now()),
		('founding-racer-canceled', 'canceled', now())`)
	for _, tc := range []struct {
		id, email string
		eligible  bool
	}{
		{"admin", "changed@example.test", false},
		{"by-email", "slot-admin+other@example.test", false},
		{"internal", "internal-only@example.test", false},
		{"pending", "pending@example.test", false},
		{"purged", "purged@example.test", false},
		{"canceled", "canceled@example.test", true},
	} {
		t.Run(tc.id, func(t *testing.T) {
			foundingPrimaryEmail = func(string) (string, error) { return tc.email, nil }
			app := fiber.New()
			app.Post("/", func(c *fiber.Ctx) error {
				c.Locals("user_id", "founding-racer-"+tc.id)
				return HandleClaimFoundingSlot(c)
			})
			resp, err := app.Test(httptest.NewRequest(http.MethodPost, "/", nil))
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			want := FoundingEntitlement{PlanCohort: PlanCohortStandardV2, FreeWidgetLimit: 2}
			claimed := 0
			if tc.eligible {
				want = FoundingEntitlement{PlanCohort: PlanCohortFounding1000, FreeWidgetLimit: 3}
				claimed = 1
			}
			var got FoundingEntitlement
			if err := json.NewDecoder(resp.Body).Decode(&got); err != nil || resp.StatusCode != 200 || got != want {
				t.Fatalf("status=%d got=%+v want=%+v err=%v", resp.StatusCode, got, want, err)
			}
			assertFoundingClaim(t, CanonicalEmail(tc.email), claimed, tc.eligible)
		})
	}
}

func TestClaimEndpointClosedOfferSkipsLogtoAndLock(t *testing.T) {
	setupFoundingPostgres(t, 1000)
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "2")
	old := foundingPrimaryEmail
	t.Cleanup(func() { foundingPrimaryEmail = old })
	foundingPrimaryEmail = func(string) (string, error) {
		t.Error("closed offer unexpectedly called Logto")
		return "", errors.New("Logto should not be called")
	}
	app := fiber.New()
	app.Post("/", func(c *fiber.Ctx) error {
		c.Locals("user_id", "founding-racer-closed")
		return HandleClaimFoundingSlot(c)
	})
	resp, err := app.Test(httptest.NewRequest(http.MethodPost, "/", nil))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var got FoundingEntitlement
	want := FoundingEntitlement{PlanCohort: PlanCohortStandardV2, FreeWidgetLimit: 2}
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil || resp.StatusCode != 200 || got != want {
		t.Fatalf("status=%d got=%+v want=%+v err=%v", resp.StatusCode, got, want, err)
	}
}

func TestPostCutoffReplayPreservesStandardLimit(t *testing.T) {
	store := setupFoundingPostgres(t, 0)
	const user = "founding-racer-standard"
	testsupport.MustExec(t, `INSERT INTO user_preferences (logto_sub,plan_cohort,free_widget_limit)
		VALUES ($1,'standard_v2',2)`, user)
	want := FoundingEntitlement{PlanCohort: PlanCohortStandardV2, FreeWidgetLimit: 2}
	for _, setting := range []string{"1", "4"} {
		t.Setenv("STANDARD_FREE_WIDGET_LIMIT", setting)
		got, err := ClaimFoundingSlot(t.Context(), store, user, "late@example.test", foundingCutoff.Add(time.Hour))
		if err != nil || got != want {
			t.Fatalf("claim with default %s = %+v, err=%v", setting, got, err)
		}
		stored, err := platform.UserEntitlementWith(t.Context(), platform.DBPool, user)
		if err != nil || stored != want {
			t.Fatalf("stored with default %s = %+v, err=%v", setting, stored, err)
		}
		assertFoundingClaim(t, "late@example.test", 0, false)
	}
}
