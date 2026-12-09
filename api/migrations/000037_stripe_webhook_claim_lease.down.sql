ALTER TABLE stripe_webhook_events
    DROP COLUMN IF EXISTS claim_token,
    DROP COLUMN IF EXISTS claimed_at,
    DROP COLUMN IF EXISTS status;
