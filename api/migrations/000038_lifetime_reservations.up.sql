-- Atomic Founding Lifetime spot reservations.
-- Enforces the limited-spot cap across both lifetime checkout entry points
-- (Checkout Session and PaymentIntent) without holding DB locks across Stripe
-- network calls. A reserved row continues to count against capacity until its
-- Stripe payment object is confirmed canceled/expired or completed.
CREATE TABLE IF NOT EXISTS lifetime_reservations (
    logto_sub   text PRIMARY KEY,
    flow        text NOT NULL,
    payment_ref text NOT NULL DEFAULT '',
    status      text NOT NULL,
    expires_at  timestamp with time zone NOT NULL,
    created_at  timestamp with time zone NOT NULL DEFAULT now(),
    updated_at  timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS lifetime_reservations_active_idx
    ON lifetime_reservations (expires_at)
    WHERE status = 'reserved';
