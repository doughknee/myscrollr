-- Cardless 14-day Unlimited trial (v1.9.0). One per account: a non-null
-- trial_started_at means the trial has been used, forever. The columns live
-- on user_preferences, not stripe_customers, because a trial needs no Stripe
-- customer (stripe_customer_id is NOT NULL there) and must not change what
-- hadSubscription reads. trial_expired_at marks the expiry pass as done so
-- the background worker claims each ended trial exactly once.
ALTER TABLE user_preferences
    ADD COLUMN IF NOT EXISTS trial_started_at timestamp with time zone,
    ADD COLUMN IF NOT EXISTS trial_ends_at timestamp with time zone,
    ADD COLUMN IF NOT EXISTS trial_expired_at timestamp with time zone;
