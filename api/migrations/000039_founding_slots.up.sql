-- Before enabling claims, backfill in a separate operational transaction.
-- Lock founding_slots row 1, assign eligible existing accounts their
-- deduplicated canonical emails, founding_1000 cohort and 3-widget limit,
-- insert their email hashes into founding_slot_claims, then initialize
-- claimed to the actual number awarded before committing.
ALTER TABLE user_preferences
    ADD COLUMN IF NOT EXISTS free_widget_limit smallint NOT NULL DEFAULT 1 CHECK (free_widget_limit >= 1),
    ADD COLUMN IF NOT EXISTS plan_cohort text NOT NULL DEFAULT 'standard_v2' CHECK (plan_cohort IN ('founding_1000', 'standard_v2')),
    ADD COLUMN IF NOT EXISTS canonical_email text;

CREATE UNIQUE INDEX IF NOT EXISTS user_preferences_founding_canonical_email_uq
    ON user_preferences (canonical_email)
    WHERE plan_cohort = 'founding_1000' AND canonical_email IS NOT NULL;

-- Claims outlive account deletion. Retain only the timestamp and the
-- deterministic lowercase SHA-256 hex digest of the UTF-8 canonical email:
-- encode(sha256(convert_to(canonical_email, 'UTF8')), 'hex').
CREATE TABLE IF NOT EXISTS founding_slot_claims (
    canonical_email_hash text PRIMARY KEY,
    claimed_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS founding_slots (
    id integer PRIMARY KEY CHECK (id = 1),
    claimed integer NOT NULL DEFAULT 0 CHECK (claimed >= 0),
    cap integer NOT NULL DEFAULT 1000 CHECK (cap >= 1),
    cutoff_at timestamp with time zone NOT NULL DEFAULT '2027-02-01T00:00:00Z'
);

INSERT INTO founding_slots (id, claimed, cap, cutoff_at)
VALUES (1, 0, 1000, '2027-02-01T00:00:00Z')
ON CONFLICT (id) DO NOTHING;
