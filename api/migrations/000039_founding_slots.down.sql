DROP TABLE IF EXISTS founding_slots;
DROP TABLE IF EXISTS founding_slot_claims;
DROP INDEX IF EXISTS user_preferences_founding_canonical_email_uq;

ALTER TABLE user_preferences
    DROP COLUMN IF EXISTS canonical_email,
    DROP COLUMN IF EXISTS plan_cohort,
    DROP COLUMN IF EXISTS free_widget_limit;
