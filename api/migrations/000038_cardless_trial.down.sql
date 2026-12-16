ALTER TABLE user_preferences
    DROP COLUMN IF EXISTS trial_expired_at,
    DROP COLUMN IF EXISTS trial_ends_at,
    DROP COLUMN IF EXISTS trial_started_at;
