-- Founding 1,000 rollout. Run once before opening signup, in a single
-- PostgreSQL session with error-stop enabled. Safe to repeat on the same data.
-- For a dry run, replace the final COMMIT with ROLLBACK and inspect the counts
-- printed inside the transaction. The final query then shows the original state.
--
-- Only the verified CSV can grant a new slot. Stored addresses may be stale.
-- Export verified primaryEmail from non-suspended Logto accounts,
-- normalize with accounts.CanonicalEmail (trim, lowercase, strip +aliases from
-- the local part only), and omit invalid or empty results. Load that two-column
-- CSV at the commented psql command below. Never commit the export. Accounts
-- without a verified address stay standard and can claim later.
BEGIN;

CREATE TEMP TABLE _founding_verified_users (
    logto_sub text PRIMARY KEY,
    canonical_email text NOT NULL CHECK (canonical_email ~ '^[^+@[:space:]]+@[^@[:space:]]+$'
                                         AND canonical_email = lower(canonical_email))
) ON COMMIT DROP;
-- \copy _founding_verified_users (logto_sub, canonical_email) FROM 'verified-founding-emails.csv' WITH (FORMAT csv, HEADER true)

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM _founding_verified_users) THEN
        RAISE EXCEPTION 'No verified users loaded into _founding_verified_users';
    END IF;
END;
$$;

-- Take the same lock as ClaimFoundingSlot, then keep the population stable
-- through selection and recount. Load the CSV first to minimize lock time.
SELECT claimed, cap FROM founding_slots WHERE id = 1 FOR UPDATE;
LOCK TABLE user_preferences IN SHARE ROW EXCLUSIVE MODE;

-- Some verified users have never opened the app. Create their preference
-- rows without overwriting existing settings or reviving deleted accounts.
INSERT INTO user_preferences (logto_sub)
SELECT v.logto_sub FROM _founding_verified_users v
WHERE NOT EXISTS (
    SELECT 1 FROM user_deletion_requests d
    WHERE d.logto_sub = v.logto_sub AND d.status IS DISTINCT FROM 'canceled'
)
ON CONFLICT (logto_sub) DO NOTHING;

-- Preserve existing founders, including their original address on a replay.
INSERT INTO founding_slot_claims (canonical_email_hash)
SELECT encode(sha256(convert_to(canonical_email, 'UTF8')), 'hex')
FROM user_preferences
WHERE plan_cohort = 'founding_1000' AND canonical_email IS NOT NULL
ON CONFLICT DO NOTHING;

-- A deletion leaves a permanent claim. Recounting only live users in that
-- situation would reopen a spent slot. Refuse the rollout instead.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM founding_slots WHERE id = 1) THEN
        RAISE EXCEPTION 'Missing founding_slots row 1';
    END IF;
    IF EXISTS (
        SELECT 1 FROM founding_slot_claims c
        WHERE NOT EXISTS (
            SELECT 1 FROM user_preferences p
            WHERE p.plan_cohort = 'founding_1000'
              AND encode(sha256(convert_to(p.canonical_email, 'UTF8')), 'hex') = c.canonical_email_hash
        )
    ) THEN
        RAISE EXCEPTION 'Historical founding claims exist without active accounts. Recount canceled.';
    END IF;
END;
$$;

-- NULL creation times predate tracking. Break ties by the primary key so
-- duplicate addresses and the last slot have a repeatable winner.
WITH candidates AS (
    SELECT p.logto_sub, v.canonical_email, p.created_at
    FROM user_preferences p
    JOIN _founding_verified_users v ON v.logto_sub = p.logto_sub
    WHERE p.plan_cohort = 'standard_v2'
      AND NOT EXISTS (
          SELECT 1 FROM product_analytics_enrollments e
          WHERE e.logto_sub = p.logto_sub AND e.internal = true
      )
      AND NOT EXISTS (
          SELECT 1 FROM user_deletion_requests d
          WHERE d.logto_sub = p.logto_sub AND d.status IS DISTINCT FROM 'canceled'
      )
), eligible AS (
    SELECT c.*, row_number() OVER (
        PARTITION BY canonical_email ORDER BY created_at NULLS FIRST, logto_sub
    ) AS address_rank
    FROM candidates c
    WHERE c.canonical_email <> ''
      AND NOT EXISTS (
          SELECT 1 FROM admin_users a
          WHERE a.logto_sub = c.logto_sub
             OR regexp_replace(lower(btrim(a.email)), '[+][^@]*@', '@') = c.canonical_email
      )
      AND NOT EXISTS (
          SELECT 1 FROM founding_slot_claims f
          WHERE f.canonical_email_hash = encode(sha256(convert_to(c.canonical_email, 'UTF8')), 'hex')
      )
), winners AS (
    SELECT logto_sub, canonical_email
    FROM eligible
    WHERE address_rank = 1
    ORDER BY created_at NULLS FIRST, logto_sub
    LIMIT (SELECT greatest(0, cap - (SELECT count(*) FROM user_preferences WHERE plan_cohort = 'founding_1000'))
           FROM founding_slots WHERE id = 1)
), promoted AS (
    UPDATE user_preferences p
    SET plan_cohort = 'founding_1000', free_widget_limit = 3,
        canonical_email = w.canonical_email, updated_at = now()
    FROM winners w
    WHERE p.logto_sub = w.logto_sub
    RETURNING p.canonical_email
)
INSERT INTO founding_slot_claims (canonical_email_hash)
SELECT encode(sha256(convert_to(canonical_email, 'UTF8')), 'hex') FROM promoted
ON CONFLICT DO NOTHING;

UPDATE founding_slots
SET claimed = (SELECT count(*) FROM user_preferences WHERE plan_cohort = 'founding_1000')
WHERE id = 1;

-- Dry-run verification. The three totals should match and fit the cap.
SELECT s.claimed, s.cap, count(p.logto_sub) AS founding_users,
       (SELECT count(*) FROM founding_slot_claims) AS recorded_claims
FROM founding_slots s
LEFT JOIN user_preferences p ON p.plan_cohort = 'founding_1000'
WHERE s.id = 1
GROUP BY s.claimed, s.cap;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM founding_slots WHERE id = 1
          AND (claimed > cap OR claimed <> (SELECT count(*) FROM founding_slot_claims))
    ) THEN
        RAISE EXCEPTION 'Founding cap or claim ledger mismatch';
    END IF;
END;
$$;

COMMIT;

-- Post-commit parity check. Expect one row with both checks true.
SELECT f.users, s.claimed, s.cap, f.users = s.claimed AS exact_parity,
       s.claimed <= s.cap AS within_cap
FROM founding_slots s
CROSS JOIN (SELECT count(*) AS users FROM user_preferences WHERE plan_cohort = 'founding_1000') f
WHERE s.id = 1;
