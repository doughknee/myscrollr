package billing

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/gofiber/fiber/v2"
	"github.com/jackc/pgx/v5"
	"github.com/stripe/stripe-go/v82"
	checkoutsession "github.com/stripe/stripe-go/v82/checkout/session"
	stripepaymentintent "github.com/stripe/stripe-go/v82/paymentintent"
)

// =============================================================================
// Founding Lifetime Spot Cap & Atomic Reservations
// =============================================================================
//
// Founding Lifetime is hard-capped at LIFETIME_SPOT_CAP (default 50). Both
// checkout entry points (HandleCreateLifetimeCheckout and
// HandleCreatePaymentIntent) share this reservation protocol so concurrent
// buyers cannot oversell the final spot:
//
//   1. Acquire a short Postgres transaction-scoped advisory lock and count
//      sold (stripe_customers.lifetime = true) + active reservations
//      (status IN ('reserved', 'completed') without a matching lifetime=true
//      stripe_customers row).
//   2. Any 'reserved' row counts against capacity until its Stripe object is
//      confirmed canceled/expired on Stripe via compare-and-set on payment_ref
//      (never released by wall-clock alone while a Stripe object is payable).
//   3. Duplicate concurrent requests from the same user are rejected inside
//      the locked transaction if a placeholder (payment_ref == '') is in flight;
//      completed placeholders with a live payment_ref are returned idempotently.
//   4. Commit the placeholder reservation BEFORE calling Stripe so no DB lock
//      is ever held across network I/O; attach payment_ref with CAS on
//      payment_ref == '' after Stripe replies. If attach fails, cancel/expire
//      the Stripe object and never return an untracked client_secret.
//   5. On webhook payment completion, mark the reservation 'completed'.

const (
	defaultLifetimeSpotCap    = 50
	lifetimeReservationTTL    = 30 * time.Minute
	lifetimeCheckoutStripeTTL = 35 * time.Minute // Stripe requires >=30m from server receipt; +5m clock/network margin
	lifetimeSpotsLockKey      = "billing:lifetime-spots"
	lifetimeReconcileThrottle = 60 * time.Second
	lifetimeReconcileRedisKey = "scrollr:billing:lifetime:reconcile-lock"

	lifetimeFlowCheckout      = "checkout"
	lifetimeFlowPaymentIntent = "payment_intent"

	lifetimeStatusReserved  = "reserved"
	lifetimeStatusCompleted = "completed"
	lifetimeStatusReleased  = "released"
)

var (
	errLifetimeSoldOut            = errors.New("all Founding Lifetime spots have been claimed")
	errLifetimeCheckoutInProgress = errors.New("a lifetime checkout is already in progress for your account; please wait a moment")
	errLifetimeAlreadyCompleted   = errors.New("your lifetime purchase has already completed")
	errLifetimePendingSettlement  = errors.New("your previous checkout is still settling; please retry shortly")

	// Testable Stripe hooks used during reservation reconciliation/reuse.
	stripeGetPaymentIntent    = func(id string) (*stripe.PaymentIntent, error) { return stripepaymentintent.Get(id, nil) }
	stripeCancelPaymentIntent = func(id string) (*stripe.PaymentIntent, error) { return stripepaymentintent.Cancel(id, nil) }
	stripeGetCheckoutSession  = func(id string) (*stripe.CheckoutSession, error) { return checkoutsession.Get(id, nil) }
	stripeExpireCheckout      = func(id string) (*stripe.CheckoutSession, error) { return checkoutsession.Expire(id, nil) }

	reconcileThrottleMu   sync.Mutex
	lastLocalReconcileAt  time.Time
)

// LifetimeAvailability is returned by GET /billing/lifetime-availability.
type LifetimeAvailability struct {
	Total     int  `json:"total"`
	Claimed   int  `json:"claimed"`
	Remaining int  `json:"remaining"`
	SoldOut   bool `json:"sold_out"`
}

type expiredReservation struct {
	logtoSub   string
	flow       string
	paymentRef string
}

// existingReservation holds an in-flight reservation for a user.
type existingReservation struct {
	flow       string
	paymentRef string
	expiresAt  time.Time
}

// lifetimeSpotCap returns the configured Founding Lifetime cap (default 50).
func lifetimeSpotCap() int {
	raw := strings.TrimSpace(os.Getenv("LIFETIME_SPOT_CAP"))
	if raw == "" {
		return defaultLifetimeSpotCap
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return defaultLifetimeSpotCap
	}
	return n
}

// computeLifetimeAvailability builds the public availability struct from raw
// sold + reserved counts and cap.
func computeLifetimeAvailability(sold, reserved, cap int) LifetimeAvailability {
	if cap < 0 {
		cap = 0
	}
	claimed := sold + reserved
	if claimed < 0 {
		claimed = 0
	}
	if claimed > cap {
		claimed = cap
	}
	remaining := cap - claimed
	return LifetimeAvailability{
		Total:     cap,
		Claimed:   claimed,
		Remaining: remaining,
		SoldOut:   remaining == 0,
	}
}

// HandleGetLifetimeAvailability serves the live Founding Lifetime spot counts
// to the pricing pages. Runs at most one background-throttled expired-slot
// reconcile per 60s across all replicas (via Redis SETNX, falling back to a
// local mutex) so abandoned PaymentIntents cannot leave the counter stuck at
// sold_out while still protecting Stripe against unauthenticated request storms.
func HandleGetLifetimeAvailability(c *fiber.Ctx) error {
	ctx := c.Context()
	cap := lifetimeSpotCap()

	maybeReconcileExpiredLifetimeReservations(ctx)

	sold, reserved, err := countLifetimeOccupancy(ctx, "")
	if err != nil {
		log.Printf("[Billing] Failed to read lifetime availability: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "Failed to check lifetime availability",
		})
	}

	c.Set("Cache-Control", "public, max-age=10")
	return c.JSON(computeLifetimeAvailability(sold, reserved, cap))
}

// countLifetimeOccupancy counts sold lifetime memberships plus active or
// webhook-pending reservations held by accounts other than excludeSub (pass ""
// to include all). Counting both 'reserved' and 'completed' rows without a
// matching stripe_customers.lifetime=true row prevents overselling when a
// Stripe payment succeeds before its webhook has committed stripe_customers.
func countLifetimeOccupancy(ctx context.Context, excludeSub string) (sold int, reserved int, err error) {
	if platform.DBPool == nil {
		return 0, 0, errors.New("database not initialized")
	}
	err = platform.DBPool.QueryRow(ctx, `
		SELECT
			(SELECT count(*) FROM stripe_customers WHERE lifetime = true) AS sold,
			(SELECT count(*) FROM lifetime_reservations r
			  WHERE r.status IN ('reserved', 'completed')
			    AND ($1 = '' OR r.logto_sub <> $1)
			    AND NOT EXISTS (
			      SELECT 1 FROM stripe_customers sc
			       WHERE sc.logto_sub = r.logto_sub AND sc.lifetime = true
			    )) AS reserved`,
		excludeSub,
	).Scan(&sold, &reserved)
	return sold, reserved, err
}

// claimLifetimeReservation atomically reserves a Founding Lifetime slot for
// userID under a short transaction-scoped advisory lock.
//
// Return semantics:
//   - (reuse != nil, nil): user already holds a non-expired reservation with a
//     Stripe payment_ref for this flow; caller may inspect/reuse it idempotently.
//   - (nil, nil): fresh placeholder reservation (payment_ref == '') was claimed
//     exclusively for userID; caller must create the Stripe object and attach it.
//   - (nil, sentinelErr): user-facing 409 conflict (sold out, checkout in
//     progress, already completed, or pending settlement).
//   - (nil, otherErr): internal infrastructure error (caller returns 500).
func claimLifetimeReservation(ctx context.Context, userID, flow string) (reuse *existingReservation, err error) {
	reconciled := false
	for attempt := 0; attempt < 3; attempt++ {
		res, stale, soldOut, claimErr := tryClaimReservationTx(ctx, userID, flow)
		if claimErr != nil {
			return nil, claimErr
		}
		if res != nil {
			return res, nil
		}
		if stale != nil {
			// User holds an expired or different-flow reservation; settle its
			// Stripe object outside the DB lock using CAS on payment_ref.
			outcome := lifetimeStatusReleased
			if stale.paymentRef != "" {
				outcome = settleStripePaymentObject(stale.flow, stale.paymentRef)
			}
			if outcome == lifetimeStatusCompleted {
				_, _ = transitionLifetimeReservation(ctx, userID, stale.paymentRef, lifetimeStatusCompleted)
				return nil, errLifetimeAlreadyCompleted
			}
			if outcome != lifetimeStatusReleased {
				return nil, errLifetimePendingSettlement
			}
			_, _ = transitionLifetimeReservation(ctx, userID, stale.paymentRef, lifetimeStatusReleased)
			continue
		}
		if soldOut {
			if !reconciled {
				reconciled = true
				if reconcileExpiredLifetimeReservations(ctx) > 0 {
					continue
				}
			}
			return nil, errLifetimeSoldOut
		}
		// Fresh placeholder claimed!
		return nil, nil
	}
	return nil, errLifetimePendingSettlement
}

// tryClaimReservationTx runs entirely inside a single Postgres transaction
// protected by lifetimeSpotsLockKey. It never performs external Stripe I/O.
func tryClaimReservationTx(ctx context.Context, userID, flow string) (reuse *existingReservation, stale *existingReservation, soldOut bool, err error) {
	if platform.DBPool == nil {
		return nil, nil, false, errors.New("database not initialized")
	}
	tx, err := platform.DBPool.Begin(ctx)
	if err != nil {
		return nil, nil, false, fmt.Errorf("begin lifetime reservation tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, lifetimeSpotsLockKey); err != nil {
		return nil, nil, false, fmt.Errorf("acquire lifetime spots lock: %w", err)
	}

	// Inspect this user's own row INSIDE the lock so two concurrent requests
	// for the same account can never both claim placeholders.
	var curFlow, curRef, curStatus string
	var curExpires time.Time
	rowErr := tx.QueryRow(ctx, `
		SELECT flow, payment_ref, status, expires_at
		  FROM lifetime_reservations
		 WHERE logto_sub = $1`,
		userID,
	).Scan(&curFlow, &curRef, &curStatus, &curExpires)
	if rowErr != nil && !errors.Is(rowErr, pgx.ErrNoRows) {
		return nil, nil, false, fmt.Errorf("read user lifetime reservation: %w", rowErr)
	}
	if rowErr == nil {
		switch curStatus {
		case lifetimeStatusCompleted:
			return nil, nil, false, errLifetimeAlreadyCompleted
		case lifetimeStatusReserved:
			now := time.Now().UTC()
			if curRef == "" {
				if now.Before(curExpires) {
					// Another concurrent request from this user is currently
					// calling Stripe; refuse to create a second payable object.
					return nil, nil, false, errLifetimeCheckoutInProgress
				}
				// Crashed placeholder past expiry: safe to release & re-claim below.
				if _, err := tx.Exec(ctx, `
					UPDATE lifetime_reservations
					   SET status = 'released', updated_at = now()
					 WHERE logto_sub = $1 AND status = 'reserved' AND payment_ref = ''`,
					userID,
				); err != nil {
					return nil, nil, false, fmt.Errorf("release expired empty reservation: %w", err)
				}
			} else if curFlow == flow && now.Before(curExpires) {
				// Usable reservation for the same flow: let caller reuse it.
				return &existingReservation{flow: curFlow, paymentRef: curRef, expiresAt: curExpires}, nil, false, nil
			} else {
				// Expired or different-flow reservation with a Stripe ref:
				// caller must settle it on Stripe outside the lock first.
				return nil, &existingReservation{flow: curFlow, paymentRef: curRef, expiresAt: curExpires}, false, nil
			}
		}
	}

	var sold, otherReserved int
	err = tx.QueryRow(ctx, `
		SELECT
			(SELECT count(*) FROM stripe_customers WHERE lifetime = true) AS sold,
			(SELECT count(*) FROM lifetime_reservations r
			  WHERE r.status IN ('reserved', 'completed')
			    AND r.logto_sub <> $1
			    AND NOT EXISTS (
			      SELECT 1 FROM stripe_customers sc
			       WHERE sc.logto_sub = r.logto_sub AND sc.lifetime = true
			    )) AS reserved`,
		userID,
	).Scan(&sold, &otherReserved)
	if err != nil {
		return nil, nil, false, fmt.Errorf("count lifetime occupancy: %w", err)
	}

	cap := lifetimeSpotCap()
	if sold+otherReserved >= cap {
		return nil, nil, true, nil
	}

	expiresAt := time.Now().UTC().Add(lifetimeReservationTTL)
	tag, err := tx.Exec(ctx, `
		INSERT INTO lifetime_reservations (logto_sub, flow, payment_ref, status, expires_at, created_at, updated_at)
		VALUES ($1, $2, '', 'reserved', $3, now(), now())
		ON CONFLICT (logto_sub) DO UPDATE SET
			flow = EXCLUDED.flow,
			payment_ref = '',
			status = 'reserved',
			expires_at = EXCLUDED.expires_at,
			updated_at = now()
		WHERE lifetime_reservations.status <> 'reserved'`,
		userID, flow, expiresAt,
	)
	if err != nil {
		return nil, nil, false, fmt.Errorf("upsert lifetime reservation: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return nil, nil, false, errLifetimeCheckoutInProgress
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, nil, false, fmt.Errorf("commit lifetime reservation: %w", err)
	}
	return nil, nil, false, nil
}

// attachLifetimeReservationRef binds a newly created Stripe paymentRef to the
// user's active empty placeholder row via compare-and-set. Returns an error if
// zero rows were updated so the caller never hands out an untracked secret.
func attachLifetimeReservationRef(ctx context.Context, userID, flow, paymentRef string) error {
	if platform.DBPool == nil {
		return errors.New("database not initialized")
	}
	tag, err := platform.DBPool.Exec(ctx, `
		UPDATE lifetime_reservations
		   SET payment_ref = $3, updated_at = now()
		 WHERE logto_sub = $1
		   AND flow = $2
		   AND status = 'reserved'
		   AND payment_ref = ''`,
		userID, flow, paymentRef,
	)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return fmt.Errorf("expected 1 lifetime reservation row for attach, updated %d", tag.RowsAffected())
	}
	return nil
}

func releaseEmptyLifetimeReservation(ctx context.Context, userID string) {
	if platform.DBPool == nil {
		return
	}
	_, _ = platform.DBPool.Exec(ctx, `
		UPDATE lifetime_reservations
		   SET status = 'released', updated_at = now()
		 WHERE logto_sub = $1 AND status = 'reserved' AND payment_ref = ''`,
		userID,
	)
}

// transitionLifetimeReservation performs a compare-and-set status transition
// guarded by status = 'reserved' AND payment_ref = expectedRef so a slow
// reconciler inspecting an older Stripe object can never clobber a newer retry
// reservation for the same account.
func transitionLifetimeReservation(ctx context.Context, userID, expectedRef, newStatus string) (bool, error) {
	if platform.DBPool == nil {
		return false, nil
	}
	tag, err := platform.DBPool.Exec(ctx, `
		UPDATE lifetime_reservations
		   SET status = $3, updated_at = now()
		 WHERE logto_sub = $1
		   AND status = 'reserved'
		   AND payment_ref = $2`,
		userID, expectedRef, newStatus,
	)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

func markLifetimeReservationCompletedOn(ctx context.Context, db billingDB, userID string) {
	if db == nil {
		return
	}
	if _, err := db.Exec(ctx, `
		UPDATE lifetime_reservations
		   SET status = 'completed', updated_at = now()
		 WHERE logto_sub = $1`,
		userID,
	); err != nil {
		log.Printf("[Billing] Failed to mark lifetime reservation completed for user=%s: %v", platform.HashUserSub(userID), err)
	}
}

// mapLifetimeClaimError maps reservation claim errors to safe HTTP status and
// user-facing message so internal DB errors never leak as 409s.
func mapLifetimeClaimError(err error) (status int, code string, msg string) {
	switch {
	case errors.Is(err, errLifetimeSoldOut):
		return fiber.StatusConflict, "sold_out", "All Founding Lifetime spots have been claimed."
	case errors.Is(err, errLifetimeCheckoutInProgress):
		return fiber.StatusConflict, "error", errLifetimeCheckoutInProgress.Error()
	case errors.Is(err, errLifetimeAlreadyCompleted):
		return fiber.StatusConflict, "error", "You already have a lifetime membership"
	case errors.Is(err, errLifetimePendingSettlement):
		return fiber.StatusConflict, "error", errLifetimePendingSettlement.Error()
	default:
		return fiber.StatusInternalServerError, "error", "Failed to initialize checkout"
	}
}

// maybeReconcileExpiredLifetimeReservations runs reconcile at most once per
// lifetimeReconcileThrottle (60s) across the cluster (Redis SETNX) or process.
func maybeReconcileExpiredLifetimeReservations(ctx context.Context) {
	if platform.Rdb != nil {
		ok, err := platform.Rdb.SetNX(ctx, lifetimeReconcileRedisKey, "1", lifetimeReconcileThrottle).Result()
		if err != nil || !ok {
			return
		}
		reconcileExpiredLifetimeReservations(ctx)
		return
	}
	reconcileThrottleMu.Lock()
	if time.Since(lastLocalReconcileAt) < lifetimeReconcileThrottle {
		reconcileThrottleMu.Unlock()
		return
	}
	lastLocalReconcileAt = time.Now()
	reconcileThrottleMu.Unlock()
	reconcileExpiredLifetimeReservations(ctx)
}

// reconcileExpiredLifetimeReservations inspects reservations past expires_at,
// confirms each underlying Stripe payment object is canceled/expired (or
// already paid), and updates the DB row via CAS on payment_ref. Never releases
// a slot while Stripe reports it could still be paid.
func reconcileExpiredLifetimeReservations(ctx context.Context) int {
	if platform.DBPool == nil {
		return 0
	}
	rows, err := platform.DBPool.Query(ctx, `
		SELECT logto_sub, flow, payment_ref
		  FROM lifetime_reservations
		 WHERE status = 'reserved' AND expires_at <= now()
		 ORDER BY updated_at ASC
		 LIMIT 25`,
	)
	if err != nil {
		return 0
	}
	var expired []expiredReservation
	for rows.Next() {
		var r expiredReservation
		if scanErr := rows.Scan(&r.logtoSub, &r.flow, &r.paymentRef); scanErr == nil {
			expired = append(expired, r)
		}
	}
	rows.Close()

	freed := 0
	for _, r := range expired {
		// Empty payment_ref past expires_at means the server crashed before
		// creating a Stripe object; guard with AND expires_at <= now() so a
		// freshly created empty placeholder from a retry is never clobbered.
		if r.paymentRef == "" {
			tag, execErr := platform.DBPool.Exec(ctx, `
				UPDATE lifetime_reservations
				   SET status = 'released', updated_at = now()
				 WHERE logto_sub = $1
				   AND status = 'reserved'
				   AND payment_ref = ''
				   AND expires_at <= now()`,
				r.logtoSub,
			)
			if execErr == nil && tag.RowsAffected() > 0 {
				freed++
			}
			continue
		}
		outcome := settleStripePaymentObject(r.flow, r.paymentRef)
		if outcome == lifetimeStatusReleased {
			if updated, err := transitionLifetimeReservation(ctx, r.logtoSub, r.paymentRef, lifetimeStatusReleased); err == nil && updated {
				freed++
			}
		} else if outcome == lifetimeStatusCompleted {
			_, _ = transitionLifetimeReservation(ctx, r.logtoSub, r.paymentRef, lifetimeStatusCompleted)
		} else {
			// Bump updated_at so stuck rows rotate to the back of ORDER BY updated_at ASC.
			_, _ = platform.DBPool.Exec(ctx, `
				UPDATE lifetime_reservations
				   SET updated_at = now()
				 WHERE logto_sub = $1 AND status = 'reserved' AND payment_ref = $2`,
				r.logtoSub, r.paymentRef,
			)
		}
	}
	return freed
}

// settleStripePaymentObject attempts to cancel/expire a Stripe Checkout Session
// or PaymentIntent and returns the resulting reservation status:
//   - lifetimeStatusReleased  if confirmed canceled/expired on Stripe
//   - lifetimeStatusCompleted if confirmed paid/succeeded on Stripe
//   - lifetimeStatusReserved  if still payable or Stripe could not be reached
func settleStripePaymentObject(flow, ref string) string {
	switch flow {
	case lifetimeFlowPaymentIntent:
		pi, err := stripeGetPaymentIntent(ref)
		if err != nil {
			log.Printf("[Billing] Failed to inspect PaymentIntent %s: %v", ref, err)
			return lifetimeStatusReserved
		}
		switch pi.Status {
		case stripe.PaymentIntentStatusCanceled:
			return lifetimeStatusReleased
		case stripe.PaymentIntentStatusSucceeded:
			return lifetimeStatusCompleted
		case stripe.PaymentIntentStatusProcessing:
			// Payment is in flight; never release.
			return lifetimeStatusReserved
		default:
			canceled, cancelErr := stripeCancelPaymentIntent(ref)
			if cancelErr != nil {
				log.Printf("[Billing] Failed to cancel expired PaymentIntent %s: %v", ref, cancelErr)
				return lifetimeStatusReserved
			}
			if canceled.Status == stripe.PaymentIntentStatusCanceled {
				return lifetimeStatusReleased
			}
			return lifetimeStatusReserved
		}

	case lifetimeFlowCheckout:
		sess, err := stripeGetCheckoutSession(ref)
		if err != nil {
			log.Printf("[Billing] Failed to inspect Checkout Session %s: %v", ref, err)
			return lifetimeStatusReserved
		}
		switch sess.Status {
		case stripe.CheckoutSessionStatusExpired:
			return lifetimeStatusReleased
		case stripe.CheckoutSessionStatusComplete:
			if checkoutPaid(string(sess.PaymentStatus)) {
				return lifetimeStatusCompleted
			}
			// Async payment method still settling; never release or mark completed yet.
			return lifetimeStatusReserved
		default:
			exp, expErr := stripeExpireCheckout(ref)
			if expErr != nil {
				log.Printf("[Billing] Failed to expire Checkout Session %s: %v", ref, expErr)
				return lifetimeStatusReserved
			}
			if exp.Status == stripe.CheckoutSessionStatusExpired {
				return lifetimeStatusReleased
			}
			return lifetimeStatusReserved
		}
	default:
		return lifetimeStatusReserved
	}
}
