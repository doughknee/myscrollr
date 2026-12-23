package platform

import (
	"context"
	"errors"
	"os"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	PlanCohortFounding1000         = "founding_1000"
	PlanCohortStandardV2           = "standard_v2"
	FoundingFreeWidgetLimit        = 3
	DefaultStandardFreeWidgetLimit = 1
)

type FoundingEntitlement struct {
	PlanCohort      string `json:"plan_cohort"`
	FreeWidgetLimit int    `json:"free_widget_limit"`
}

// StandardFreeWidgetLimit matches the positive smallint range in user_preferences.
func StandardFreeWidgetLimit() int {
	n, err := strconv.ParseInt(strings.TrimSpace(os.Getenv("STANDARD_FREE_WIDGET_LIMIT")), 10, 16)
	if err != nil || n < 1 {
		return DefaultStandardFreeWidgetLimit
	}
	return int(n)
}

// UserEntitlementWith reads on the caller's connection, including when billing
// holds a lock. Only a missing pool or missing row gets the new-account default.
func UserEntitlementWith(ctx context.Context, q Querier, logtoSub string) (FoundingEntitlement, error) {
	var e FoundingEntitlement
	if q != nil && q != (*pgxpool.Pool)(nil) {
		err := q.QueryRow(ctx, `SELECT plan_cohort, free_widget_limit FROM user_preferences WHERE logto_sub = $1`, logtoSub).
			Scan(&e.PlanCohort, &e.FreeWidgetLimit)
		if err == nil {
			floor := 1
			if e.PlanCohort == PlanCohortFounding1000 {
				floor = FoundingFreeWidgetLimit
			}
			e.FreeWidgetLimit = max(e.FreeWidgetLimit, floor)
			return e, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return FoundingEntitlement{}, err
		}
	}
	return FoundingEntitlement{PlanCohort: PlanCohortStandardV2, FreeWidgetLimit: StandardFreeWidgetLimit()}, nil
}
