package accounts

import (
	"os"
	"strings"
	"testing"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/brandon-relentnet/myscrollr/api/internal/testsupport"
)

func TestFoundingBackfillVerifiedUsersAndReplay(t *testing.T) {
	testsupport.DBAvailable(t)
	script, err := os.ReadFile("../../../scripts/founding-1000-backfill.sql")
	if err != nil {
		t.Fatal(err)
	}

	// Keep both runs inside one rollback. Replace the operator's CSV load
	// with fixture rows and drop the staging table at each simulated commit.
	_, body, ok := strings.Cut(string(script), "\nBEGIN;\n")
	if !ok || strings.Count(body, "\nCOMMIT;\n") != 1 {
		t.Fatal("expected a single transaction in the backfill script")
	}
	before, copyLine, ok := strings.Cut(body, `-- \copy _founding_verified_users`)
	if !ok {
		t.Fatal("missing verified CSV import")
	}
	_, after, _ := strings.Cut(copyLine, "\n")
	backfill := before + `
        INSERT INTO _founding_verified_users (logto_sub, canonical_email) VALUES
            ('z-oldest', 'same@example.test'), ('a-duplicate', 'same@example.test'),
            ('admin', 'admin@example.test'), ('internal', 'internal@example.test'),
            ('pending', 'pending@example.test'), ('canceled', 'current@example.test'),
            ('new', 'new@example.test'), ('overflow', 'overflow@example.test');
    ` + strings.Replace(after, "\nCOMMIT;\n", "\nDROP TABLE _founding_verified_users;\n", 1)

	ctx := t.Context()
	tx, err := platform.DBPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)

	// Shadow the package tables with empty copies of the migrated schema.
	// The two new CSV-only users tie on created_at, so 'new' wins the last slot.
	_, err = tx.Exec(ctx, `
        CREATE TEMP TABLE admin_users (LIKE admin_users INCLUDING ALL) ON COMMIT DROP;
        CREATE TEMP TABLE product_analytics_enrollments (LIKE product_analytics_enrollments INCLUDING ALL) ON COMMIT DROP;
        CREATE TEMP TABLE user_deletion_requests (LIKE user_deletion_requests INCLUDING ALL) ON COMMIT DROP;
        CREATE TEMP TABLE user_preferences (LIKE user_preferences INCLUDING ALL) ON COMMIT DROP;
        CREATE TEMP TABLE founding_slot_claims (LIKE founding_slot_claims INCLUDING ALL) ON COMMIT DROP;
        CREATE TEMP TABLE founding_slots ON COMMIT DROP AS SELECT * FROM founding_slots;
        UPDATE founding_slots SET cap = 3, claimed = 0 WHERE id = 1;
        INSERT INTO user_preferences (logto_sub, canonical_email, created_at) VALUES
            ('z-oldest', NULL, NULL),
            ('a-duplicate', NULL, '2020-01-01'),
            ('stale', 'unverified@example.test', '2020-01-01'),
            ('admin', NULL, '2020-01-01'),
            ('internal', NULL, '2020-01-01'),
            ('pending', NULL, '2020-01-01'),
            ('canceled', 'obsolete@example.test', '2020-01-02');
        INSERT INTO admin_users (id, email) VALUES (1, 'Admin+work@example.test');
        INSERT INTO product_analytics_enrollments (logto_sub, internal) VALUES ('internal', true);
        INSERT INTO user_deletion_requests (logto_sub, status, purge_at) VALUES
            ('pending', 'pending', now() + interval '1 day'),
            ('canceled', 'canceled', now() + interval '1 day');
    `)
	if err != nil {
		t.Fatal(err)
	}

	for pass := 1; pass <= 2; pass++ {
		if _, err := tx.Exec(ctx, backfill); err != nil {
			t.Fatalf("backfill pass %d: %v", pass, err)
		}
		var winners string
		var claimed, founders, hashes, matched int
		err := tx.QueryRow(ctx, `
            SELECT string_agg(p.logto_sub || '=' || p.canonical_email, ',' ORDER BY p.logto_sub),
                   (SELECT claimed FROM founding_slots WHERE id = 1), count(*),
                   (SELECT count(*) FROM founding_slot_claims),
                   count(c.canonical_email_hash) FILTER (WHERE p.free_widget_limit = 3)
            FROM user_preferences p
            LEFT JOIN founding_slot_claims c ON c.canonical_email_hash =
                encode(sha256(convert_to(p.canonical_email, 'UTF8')), 'hex')
            WHERE p.plan_cohort = 'founding_1000'
        `).Scan(&winners, &claimed, &founders, &hashes, &matched)
		if err != nil {
			t.Fatal(err)
		}
		const want = "canceled=current@example.test,new=new@example.test,z-oldest=same@example.test"
		if winners != want || claimed != 3 || founders != claimed || hashes != claimed || matched != claimed {
			t.Fatalf("pass %d: winners=%q claimed=%d founders=%d hashes=%d matched=%d", pass, winners, claimed, founders, hashes, matched)
		}
	}

	// Running the script without loading any rows into _founding_verified_users
	// must abort instead of committing zero founders.
	emptyBackfill := before + strings.Replace(after, "\nCOMMIT;\n", "\nDROP TABLE _founding_verified_users;\n", 1)
	if _, err := tx.Exec(ctx, emptyBackfill); err == nil || !strings.Contains(err.Error(), "No verified users loaded") {
		t.Fatalf("expected empty-import guard error, got %v", err)
	}
}
