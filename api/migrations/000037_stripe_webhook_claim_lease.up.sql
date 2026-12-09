-- Distinguish in-flight Stripe webhook claims from completed events and bind
-- each claim to an ownership token so a pod crash, failed DELETE, or slow
-- worker never permanently drops retries or clobbers a reclaimed lease.
-- Existing rows predate this migration and default to 'completed'.
ALTER TABLE stripe_webhook_events
    ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'completed',
    ADD COLUMN IF NOT EXISTS claimed_at timestamp with time zone NOT NULL DEFAULT now(),
    ADD COLUMN IF NOT EXISTS claim_token text NOT NULL DEFAULT '';
