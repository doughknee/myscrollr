package accounts

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/mail"
	"strings"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/gofiber/fiber/v2"
	"github.com/jackc/pgx/v5"
)

const (
	PlanCohortFounding1000         = platform.PlanCohortFounding1000
	PlanCohortStandardV2           = platform.PlanCohortStandardV2
	FoundingFreeWidgetLimit        = platform.FoundingFreeWidgetLimit
	DefaultStandardFreeWidgetLimit = platform.DefaultStandardFreeWidgetLimit
)

type FoundingEntitlement = platform.FoundingEntitlement

type FoundingStatus struct {
	Claimed   int       `json:"claimed"`
	Cap       int       `json:"cap"`
	Remaining int       `json:"remaining"`
	Open      bool      `json:"open"`
	CutoffAt  time.Time `json:"cutoff_at"`
}

func ComputeFoundingStatus(claimed, cap int, cutoffAt, now time.Time) FoundingStatus {
	return FoundingStatus{
		Claimed:   claimed,
		Cap:       cap,
		Remaining: max(0, cap-claimed),
		Open:      claimed < cap && now.Before(cutoffAt),
		CutoffAt:  cutoffAt.UTC(),
	}
}

// CanonicalEmail accepts a bare address and strips only local-part aliases.
func CanonicalEmail(email string) string {
	email = strings.ToLower(strings.TrimSpace(email))
	addr, err := mail.ParseAddress(email)
	if err != nil || addr.Address != email {
		return ""
	}
	local, domain, _ := strings.Cut(email, "@")
	local, _, _ = strings.Cut(local, "+")
	if local == "" || strings.HasSuffix(local, ".") {
		return ""
	}
	return local + "@" + domain
}

// FoundingSlotStore serializes the callback on the counter row and commits
// all its writes together, or none if the callback fails.
type FoundingSlotStore interface {
	WithLockedSlots(ctx context.Context, now time.Time, fn func(FoundingStatus, FoundingSlotTx) error) error
}

type FoundingSlotTx interface {
	FoundingOwners(ctx context.Context, userID, canonicalEmail string) (userFounding, emailTaken, excluded bool, err error)
	TryRecordClaim(ctx context.Context, emailHash string) (inserted bool, err error)
	SaveEntitlement(ctx context.Context, userID, canonicalEmail string, entitlement FoundingEntitlement) (FoundingEntitlement, error)
	IncrementClaimed(ctx context.Context) error
}

// ClaimFoundingSlot is called with the verified email. Replays keep the
// original founding claim even if the email changed or the offer closed.
func ClaimFoundingSlot(ctx context.Context, store FoundingSlotStore, userID, email string, now time.Time) (FoundingEntitlement, error) {
	if strings.TrimSpace(userID) == "" {
		return FoundingEntitlement{}, errors.New("missing founding slot user ID")
	}
	canonical := CanonicalEmail(email)
	founder := FoundingEntitlement{PlanCohort: PlanCohortFounding1000, FreeWidgetLimit: FoundingFreeWidgetLimit}
	result := FoundingEntitlement{PlanCohort: PlanCohortStandardV2, FreeWidgetLimit: platform.StandardFreeWidgetLimit()}
	err := store.WithLockedSlots(ctx, now, func(status FoundingStatus, tx FoundingSlotTx) error {
		alreadyFounding, emailTaken, excluded, err := tx.FoundingOwners(ctx, userID, canonical)
		if err != nil {
			return err
		}
		if alreadyFounding {
			result = founder
			return nil
		}
		if excluded {
			return nil
		}
		if status.Open && canonical != "" && !emailTaken {
			// The ledger survives deletion of user_preferences. Match the
			// deterministic SHA-256 hex used by the operational backfill.
			hash := fmt.Sprintf("%x", sha256.Sum256([]byte(canonical)))
			inserted, err := tx.TryRecordClaim(ctx, hash)
			if err != nil {
				return err
			}
			if inserted {
				if err := tx.IncrementClaimed(ctx); err != nil {
					return err
				}
				result = founder
			}
		}
		result, err = tx.SaveEntitlement(ctx, userID, canonical, result)
		return err
	})
	if err != nil {
		return FoundingEntitlement{}, fmt.Errorf("claim founding slot: %w", err)
	}
	return result, nil
}

type PostgresFoundingSlotStore struct{}

type postgresFoundingSlotTx struct{ pgx.Tx }

const foundingSlotsQuery = `SELECT claimed, cap, cutoff_at FROM founding_slots WHERE id = 1`

func scanFoundingStatus(row pgx.Row, now time.Time) (FoundingStatus, error) {
	var claimed, cap int
	var cutoffAt time.Time
	if err := row.Scan(&claimed, &cap, &cutoffAt); err != nil {
		return FoundingStatus{}, err
	}
	return ComputeFoundingStatus(claimed, cap, cutoffAt, now), nil
}

func (PostgresFoundingSlotStore) WithLockedSlots(ctx context.Context, now time.Time, fn func(FoundingStatus, FoundingSlotTx) error) error {
	if platform.DBPool == nil {
		return errors.New("founding slots database unavailable")
	}
	return pgx.BeginFunc(ctx, platform.DBPool, func(tx pgx.Tx) error {
		// Check ownership in a separate statement AFTER acquiring the lock,
		// so a waiting claimant sees the previous claimant's committed row.
		status, err := scanFoundingStatus(tx.QueryRow(ctx, foundingSlotsQuery+" FOR UPDATE"), now)
		if err != nil {
			return err
		}
		return fn(status, postgresFoundingSlotTx{tx})
	})
}

func (tx postgresFoundingSlotTx) FoundingOwners(ctx context.Context, userID, canonicalEmail string) (bool, bool, bool, error) {
	var userFounding, emailTaken, excluded bool
	err := tx.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM user_preferences WHERE plan_cohort = 'founding_1000' AND logto_sub = $1),
		       EXISTS (SELECT 1 FROM user_preferences WHERE plan_cohort = 'founding_1000' AND canonical_email = $2),
		       EXISTS (SELECT 1 FROM admin_users
		               WHERE logto_sub = $1 OR regexp_replace(lower(btrim(email)), '[+][^@]*@', '@') = $2)
		    OR EXISTS (SELECT 1 FROM product_analytics_enrollments
		               WHERE logto_sub = $1 AND internal = true)
		    OR EXISTS (SELECT 1 FROM user_deletion_requests
		               WHERE logto_sub = $1 AND status IS DISTINCT FROM 'canceled')`,
		userID, canonicalEmail).Scan(&userFounding, &emailTaken, &excluded)
	return userFounding, emailTaken, excluded, err
}

func (tx postgresFoundingSlotTx) TryRecordClaim(ctx context.Context, emailHash string) (bool, error) {
	tag, err := tx.Exec(ctx, `
		INSERT INTO founding_slot_claims (canonical_email_hash) VALUES ($1)
		ON CONFLICT (canonical_email_hash) DO NOTHING`, emailHash)
	return tag.RowsAffected() == 1, err
}

func (tx postgresFoundingSlotTx) IncrementClaimed(ctx context.Context) error {
	_, err := tx.Exec(ctx, `UPDATE founding_slots SET claimed = claimed + 1 WHERE id = 1`)
	return err
}

func (tx postgresFoundingSlotTx) SaveEntitlement(ctx context.Context, userID, canonicalEmail string, entitlement FoundingEntitlement) (FoundingEntitlement, error) {
	var stored FoundingEntitlement
	err := tx.QueryRow(ctx, `
		INSERT INTO user_preferences (logto_sub, canonical_email, plan_cohort, free_widget_limit)
		VALUES ($1, NULLIF($2, ''), $3, $4)
		ON CONFLICT (logto_sub) DO UPDATE SET
			canonical_email = EXCLUDED.canonical_email,
			plan_cohort = EXCLUDED.plan_cohort,
			free_widget_limit = CASE WHEN EXCLUDED.plan_cohort = 'founding_1000'
				THEN EXCLUDED.free_widget_limit ELSE user_preferences.free_widget_limit END,
			updated_at = now()
		RETURNING plan_cohort, free_widget_limit`, userID, canonicalEmail, entitlement.PlanCohort, entitlement.FreeWidgetLimit).
		Scan(&stored.PlanCohort, &stored.FreeWidgetLimit)
	return stored, err
}

func HandleGetFoundingSlots(c *fiber.Ctx) error {
	return handleGetFoundingSlots(c, func(ctx context.Context) (FoundingStatus, error) {
		if platform.DBPool == nil {
			return FoundingStatus{}, errors.New("founding slots database unavailable")
		}
		return scanFoundingStatus(platform.DBPool.QueryRow(ctx, foundingSlotsQuery), time.Now())
	})
}

func handleGetFoundingSlots(c *fiber.Ctx, read func(context.Context) (FoundingStatus, error)) error {
	ctx, cancel := context.WithTimeout(c.UserContext(), 3*time.Second)
	defer cancel()
	status, err := read(ctx)
	if err != nil {
		return c.Status(fiber.StatusServiceUnavailable).JSON(fiber.Map{"error": "founding slots unavailable"})
	}
	c.Set("Cache-Control", "public, max-age=60")
	return c.JSON(status)
}

// Only Logto's verified primary address can establish ownership.
var foundingPrimaryEmail = LogtoPrimaryEmail

func HandleClaimFoundingSlot(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{Status: "unauthorized", Error: "Authentication required"})
	}
	ctx, cancel := context.WithTimeout(c.UserContext(), 5*time.Second)
	defer cancel()
	unavailable := func() error {
		return c.Status(fiber.StatusServiceUnavailable).JSON(platform.ErrorResponse{Status: "unavailable", Error: "Unable to claim a founding slot right now"})
	}
	current, err := platform.UserEntitlementWith(ctx, platform.DBPool, userID)
	if err != nil {
		return unavailable()
	}
	if current.PlanCohort == PlanCohortFounding1000 {
		return c.JSON(current)
	}
	// Fast-path when the offer is closed so non-founders never trigger Logto
	// lookups or queue on the global founding_slots row lock.
	if platform.DBPool != nil {
		status, err := scanFoundingStatus(platform.DBPool.QueryRow(ctx, foundingSlotsQuery), time.Now().UTC())
		if err != nil {
			return unavailable()
		}
		if !status.Open {
			// Re-read after observing !status.Open so a concurrent claim (or
			// backfill) that just filled the final slot for this account cannot
			// return a stale standard_v2 entitlement.
			latest, err := platform.UserEntitlementWith(ctx, platform.DBPool, userID)
			if err != nil {
				return unavailable()
			}
			return c.JSON(latest)
		}
	}

	email, err := foundingPrimaryEmail(userID)
	if err != nil {
		return c.Status(fiber.StatusServiceUnavailable).JSON(platform.ErrorResponse{Status: "unavailable", Error: "Unable to verify account email right now"})
	}
	canonical := CanonicalEmail(email)
	if canonical == "" {
		return c.JSON(fiber.Map{"plan_cohort": current.PlanCohort, "free_widget_limit": current.FreeWidgetLimit, "claimed": false})
	}
	if platform.DBPool == nil {
		return unavailable()
	}

	entitlement, err := ClaimFoundingSlot(ctx, PostgresFoundingSlotStore{}, userID, email, time.Now().UTC())
	if err != nil {
		return unavailable()
	}
	if entitlement.PlanCohort != PlanCohortFounding1000 {
		return c.JSON(current)
	}
	if platform.Rdb != nil {
		platform.InvalidateDashboardCache(userID)
		platform.InvalidateOverviewCache(c.UserContext(), userID)
	}
	return c.JSON(entitlement)
}
