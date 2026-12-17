package accounts

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/mail"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/gofiber/fiber/v2"
	"github.com/jackc/pgx/v5"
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

func standardFreeWidgetLimit() int {
	// Match the positive smallint range in user_preferences.
	n, err := strconv.ParseInt(strings.TrimSpace(os.Getenv("STANDARD_FREE_WIDGET_LIMIT")), 10, 16)
	if err != nil || n < 1 {
		return DefaultStandardFreeWidgetLimit
	}
	return int(n)
}

// FoundingSlotStore serializes the callback on the counter row and commits
// all its writes together, or none if the callback fails.
type FoundingSlotStore interface {
	WithLockedSlots(ctx context.Context, now time.Time, fn func(FoundingStatus, FoundingSlotTx) error) error
}

type FoundingSlotTx interface {
	FoundingOwners(ctx context.Context, userID, canonicalEmail string) (userFounding, emailTaken bool, err error)
	TryRecordClaim(ctx context.Context, emailHash string) (inserted bool, err error)
	SaveEntitlement(ctx context.Context, userID, canonicalEmail string, entitlement FoundingEntitlement) error
	IncrementClaimed(ctx context.Context) error
}

// ClaimFoundingSlot is called with the verified email. Replays keep the
// original founding claim even if the email changed or the offer closed.
func ClaimFoundingSlot(ctx context.Context, store FoundingSlotStore, userID, email string, now time.Time) (FoundingEntitlement, error) {
	if strings.TrimSpace(userID) == "" {
		return FoundingEntitlement{}, errors.New("missing founding slot user ID")
	}
	canonical := CanonicalEmail(email)
	founder := FoundingEntitlement{PlanCohortFounding1000, FoundingFreeWidgetLimit}
	result := FoundingEntitlement{PlanCohortStandardV2, standardFreeWidgetLimit()}
	err := store.WithLockedSlots(ctx, now, func(status FoundingStatus, tx FoundingSlotTx) error {
		alreadyFounding, emailTaken, err := tx.FoundingOwners(ctx, userID, canonical)
		if err != nil {
			return err
		}
		if alreadyFounding {
			result = founder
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
		return tx.SaveEntitlement(ctx, userID, canonical, result)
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

func (tx postgresFoundingSlotTx) FoundingOwners(ctx context.Context, userID, canonicalEmail string) (bool, bool, error) {
	var userFounding, emailTaken bool
	err := tx.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM user_preferences WHERE plan_cohort = 'founding_1000' AND logto_sub = $1),
		       EXISTS (SELECT 1 FROM user_preferences WHERE plan_cohort = 'founding_1000' AND canonical_email = $2)`,
		userID, canonicalEmail).Scan(&userFounding, &emailTaken)
	return userFounding, emailTaken, err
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

func (tx postgresFoundingSlotTx) SaveEntitlement(ctx context.Context, userID, canonicalEmail string, entitlement FoundingEntitlement) error {
	_, err := tx.Exec(ctx, `
		INSERT INTO user_preferences (logto_sub, canonical_email, plan_cohort, free_widget_limit)
		VALUES ($1, NULLIF($2, ''), $3, $4)
		ON CONFLICT (logto_sub) DO UPDATE SET
			canonical_email = EXCLUDED.canonical_email,
			plan_cohort = EXCLUDED.plan_cohort,
			free_widget_limit = EXCLUDED.free_widget_limit,
			updated_at = now()`, userID, canonicalEmail, entitlement.PlanCohort, entitlement.FreeWidgetLimit)
	return err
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
