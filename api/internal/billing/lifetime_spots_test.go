package billing

import (
	"context"
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/brandon-relentnet/myscrollr/api/internal/testsupport"
	"github.com/stripe/stripe-go/v82"
)

func TestLifetimeSpotCap(t *testing.T) {
	orig := os.Getenv("LIFETIME_SPOT_CAP")
	defer os.Setenv("LIFETIME_SPOT_CAP", orig)

	os.Unsetenv("LIFETIME_SPOT_CAP")
	if got := lifetimeSpotCap(); got != 50 {
		t.Fatalf("default cap = %d, want 50", got)
	}

	os.Setenv("LIFETIME_SPOT_CAP", "25")
	if got := lifetimeSpotCap(); got != 25 {
		t.Fatalf("configured cap = %d, want 25", got)
	}

	for _, bad := range []string{"0", "-5", "abc"} {
		os.Setenv("LIFETIME_SPOT_CAP", bad)
		if got := lifetimeSpotCap(); got != 50 {
			t.Fatalf("invalid cap %q = %d, want fallback 50", bad, got)
		}
	}
}

func TestComputeLifetimeAvailability(t *testing.T) {
	tests := []struct {
		name           string
		sold, res, cap int
		want           LifetimeAvailability
	}{
		{
			name: "fresh 50",
			sold: 0, res: 0, cap: 50,
			want: LifetimeAvailability{Total: 50, Claimed: 0, Remaining: 50, SoldOut: false},
		},
		{
			name: "partially claimed",
			sold: 2, res: 3, cap: 50,
			want: LifetimeAvailability{Total: 50, Claimed: 5, Remaining: 45, SoldOut: false},
		},
		{
			name: "exact cap sold out",
			sold: 48, res: 2, cap: 50,
			want: LifetimeAvailability{Total: 50, Claimed: 50, Remaining: 0, SoldOut: true},
		},
		{
			name: "clamps over-cap cleanly",
			sold: 52, res: 0, cap: 50,
			want: LifetimeAvailability{Total: 50, Claimed: 50, Remaining: 0, SoldOut: true},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := computeLifetimeAvailability(tc.sold, tc.res, tc.cap)
			if got != tc.want {
				t.Errorf("computeLifetimeAvailability(%d,%d,%d) = %+v, want %+v", tc.sold, tc.res, tc.cap, got, tc.want)
			}
		})
	}
}

func TestSettleStripePaymentObject_PaymentIntent(t *testing.T) {
	origGet := stripeGetPaymentIntent
	origCancel := stripeCancelPaymentIntent
	defer func() {
		stripeGetPaymentIntent = origGet
		stripeCancelPaymentIntent = origCancel
	}()

	t.Run("already succeeded stays completed", func(t *testing.T) {
		stripeGetPaymentIntent = func(string) (*stripe.PaymentIntent, error) {
			return &stripe.PaymentIntent{Status: stripe.PaymentIntentStatusSucceeded}, nil
		}
		if got := settleStripePaymentObject(lifetimeFlowPaymentIntent, "pi_1"); got != lifetimeStatusCompleted {
			t.Fatalf("got %q, want completed", got)
		}
	})

	t.Run("processing never releases", func(t *testing.T) {
		stripeGetPaymentIntent = func(string) (*stripe.PaymentIntent, error) {
			return &stripe.PaymentIntent{Status: stripe.PaymentIntentStatusProcessing}, nil
		}
		if got := settleStripePaymentObject(lifetimeFlowPaymentIntent, "pi_2"); got != lifetimeStatusReserved {
			t.Fatalf("got %q, want reserved", got)
		}
	})

	t.Run("open intent canceled releases slot", func(t *testing.T) {
		stripeGetPaymentIntent = func(string) (*stripe.PaymentIntent, error) {
			return &stripe.PaymentIntent{Status: stripe.PaymentIntentStatusRequiresPaymentMethod}, nil
		}
		stripeCancelPaymentIntent = func(string) (*stripe.PaymentIntent, error) {
			return &stripe.PaymentIntent{Status: stripe.PaymentIntentStatusCanceled}, nil
		}
		if got := settleStripePaymentObject(lifetimeFlowPaymentIntent, "pi_3"); got != lifetimeStatusReleased {
			t.Fatalf("got %q, want released", got)
		}
	})

	t.Run("cancel error keeps reservation held", func(t *testing.T) {
		stripeGetPaymentIntent = func(string) (*stripe.PaymentIntent, error) {
			return &stripe.PaymentIntent{Status: stripe.PaymentIntentStatusRequiresPaymentMethod}, nil
		}
		stripeCancelPaymentIntent = func(string) (*stripe.PaymentIntent, error) {
			return nil, errors.New("stripe down")
		}
		if got := settleStripePaymentObject(lifetimeFlowPaymentIntent, "pi_4"); got != lifetimeStatusReserved {
			t.Fatalf("got %q, want reserved", got)
		}
	})
}

func TestLifetimeReservations_DB_ConcurrencyAndReconcile(t *testing.T) {
	if platform.DBPool == nil {
		t.Skip("TEST_DATABASE_URL not set")
	}

	t.Setenv("LIFETIME_SPOT_CAP", "2")
	ctx := context.Background()
	testsupport.MustExec(t, `DELETE FROM lifetime_reservations`)
	testsupport.MustExec(t, `DELETE FROM stripe_customers`)
	defer func() {
		testsupport.MustExec(t, `DELETE FROM lifetime_reservations`)
		testsupport.MustExec(t, `DELETE FROM stripe_customers`)
	}()

	// Seed 1 already-sold lifetime user (leaves exactly 1 spot remaining).
	testsupport.MustExec(t, `
		INSERT INTO stripe_customers (logto_sub, stripe_customer_id, plan, status, lifetime)
		VALUES ('user_sold_1', 'cus_sold_1', 'lifetime', 'active', true)
	`)

	// Race 5 concurrent buyers for the final 1 spot across both flows.
	const contenders = 5
	var wg sync.WaitGroup
	winners := make(chan string, contenders)
	soldOuts := make(chan string, contenders)

	for i := 0; i < contenders; i++ {
		wg.Add(1)
		sub := "user_race_" + string(rune('a'+i))
		flow := lifetimeFlowPaymentIntent
		if i%2 == 0 {
			flow = lifetimeFlowCheckout
		}
		go func(u, f string) {
			defer wg.Done()
			_, err := claimLifetimeReservation(ctx, u, f)
			if err == nil {
				winners <- u
			} else if errors.Is(err, errLifetimeSoldOut) {
				soldOuts <- u
			} else {
				t.Errorf("unexpected error for %s: %v", u, err)
			}
		}(sub, flow)
	}
	wg.Wait()
	close(winners)
	close(soldOuts)

	if len(winners) != 1 {
		t.Fatalf("got %d winners for 1 remaining spot, want 1", len(winners))
	}
	if len(soldOuts) != contenders-1 {
		t.Fatalf("got %d sold_out rejections, want %d", len(soldOuts), contenders-1)
	}

	winner := <-winners
	// Look up which flow won so we test exact CAS attach + same-user in-flight conflict.
	var winnerFlow string
	if err := platform.DBPool.QueryRow(ctx, `SELECT flow FROM lifetime_reservations WHERE logto_sub = $1`, winner).Scan(&winnerFlow); err != nil {
		t.Fatalf("read winner flow: %v", err)
	}

	// Concurrent second request from the SAME user while payment_ref == '' must be rejected.
	if _, err := claimLifetimeReservation(ctx, winner, winnerFlow); !errors.Is(err, errLifetimeCheckoutInProgress) {
		t.Fatalf("expected errLifetimeCheckoutInProgress for concurrent in-flight placeholder, got %v", err)
	}

	if err := attachLifetimeReservationRef(ctx, winner, winnerFlow, "pi_winner_1"); err != nil {
		t.Fatalf("attach ref: %v", err)
	}

	// Compare-and-set guard: a stale ref transition must NOT clobber the active ref.
	if updated, err := transitionLifetimeReservation(ctx, winner, "pi_stale_old", lifetimeStatusReleased); err != nil || updated {
		t.Fatalf("stale CAS transition should be a no-op, got updated=%v err=%v", updated, err)
	}

	// Same user retrying same flow gets their existing reservation back idempotently.
	reuse, err := claimLifetimeReservation(ctx, winner, winnerFlow)
	if err != nil || reuse == nil || reuse.paymentRef != "pi_winner_1" {
		t.Fatalf("expected idempotent reuse of pi_winner_1, got reuse=%+v err=%v", reuse, err)
	}

	// Completed reservation without a stripe_customers.lifetime=true row STILL counts against cap.
	if updated, err := transitionLifetimeReservation(ctx, winner, "pi_winner_1", lifetimeStatusCompleted); err != nil || !updated {
		t.Fatalf("transition to completed failed: updated=%v err=%v", updated, err)
	}
	if _, err := claimLifetimeReservation(ctx, "user_while_webhook_pending", lifetimeFlowPaymentIntent); !errors.Is(err, errLifetimeSoldOut) {
		t.Fatalf("completed reservation awaiting webhook must still occupy cap, got %v", err)
	}

	// Reset to expired reserved state, mock Stripe confirming cancel, and verify
	// a new buyer can claim the freed slot.
	testsupport.MustExec(t, `UPDATE lifetime_reservations SET status = 'reserved', expires_at = $1 WHERE logto_sub = $2`,
		time.Now().UTC().Add(-time.Minute), winner)

	origGetPI := stripeGetPaymentIntent
	origCancelPI := stripeCancelPaymentIntent
	origGetCS := stripeGetCheckoutSession
	origExpireCS := stripeExpireCheckout
	defer func() {
		stripeGetPaymentIntent = origGetPI
		stripeCancelPaymentIntent = origCancelPI
		stripeGetCheckoutSession = origGetCS
		stripeExpireCheckout = origExpireCS
	}()
	stripeGetPaymentIntent = func(string) (*stripe.PaymentIntent, error) {
		return &stripe.PaymentIntent{Status: stripe.PaymentIntentStatusCanceled}, nil
	}
	stripeGetCheckoutSession = func(string) (*stripe.CheckoutSession, error) {
		return &stripe.CheckoutSession{Status: stripe.CheckoutSessionStatusExpired}, nil
	}

	if _, err := claimLifetimeReservation(ctx, "user_after_expiry", lifetimeFlowPaymentIntent); err != nil {
		t.Fatalf("expected slot to be reclaimed after Stripe confirmed cancel/expire, got: %v", err)
	}
}
