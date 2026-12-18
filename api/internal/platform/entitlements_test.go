package platform

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestStandardFreeWidgetLimit(t *testing.T) {
	for input, want := range map[string]int{"": 1, " 2 ": 2, "0": 1, "-2": 1, "32767": 32767, "32768": 1, "1.5": 1, "3x": 1} {
		t.Setenv("STANDARD_FREE_WIDGET_LIMIT", input)
		if got := StandardFreeWidgetLimit(); got != want {
			t.Errorf("limit %q = %d, want %d", input, got, want)
		}
	}
}

type entitlementQuery struct {
	Querier
	cohort string
	limit  int
	err    error
}

func (q entitlementQuery) QueryRow(_ context.Context, _ string, args ...any) pgx.Row {
	if len(args) != 1 || args[0] != "subject" {
		panic("wrong account in entitlement query")
	}
	return q
}

func (q entitlementQuery) Scan(dst ...any) error {
	*dst[0].(*string) = q.cohort
	*dst[1].(*int) = q.limit
	return q.err
}

func TestUserEntitlementWith(t *testing.T) {
	t.Setenv("STANDARD_FREE_WIDGET_LIMIT", "2")
	for _, q := range []Querier{nil, (*pgxpool.Pool)(nil), entitlementQuery{err: pgx.ErrNoRows}} {
		got, err := UserEntitlementWith(t.Context(), q, "subject")
		if err != nil || got != (FoundingEntitlement{PlanCohortStandardV2, 2}) {
			t.Errorf("default = %+v, err %v", got, err)
		}
	}
	for _, tc := range []struct {
		cohort       string
		stored, want int
	}{
		{"standard_v2", 0, 1}, {"standard_v2", 1, 1}, {"standard_v2", 7, 7},
		{"founding_1000", 1, 3}, {"founding_1000", 3, 3}, {"founding_1000", 5, 5},
	} {
		got, err := UserEntitlementWith(t.Context(), entitlementQuery{cohort: tc.cohort, limit: tc.stored}, "subject")
		if err != nil || got != (FoundingEntitlement{tc.cohort, tc.want}) {
			t.Errorf("%+v = %+v, err %v", tc, got, err)
		}
	}
	failure := errors.New("read failed")
	if _, err := UserEntitlementWith(t.Context(), entitlementQuery{err: failure}, "subject"); !errors.Is(err, failure) {
		t.Fatalf("read failure returned %v", err)
	}
}
