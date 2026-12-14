package platform

import (
	"bytes"
	"context"
	"log"
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

// isLoopbackDB decides whether the migration connection may skip TLS. Getting
// it wrong in the permissive direction silently sends the whole DDL chain, and
// the database password, in the clear to a remote host — so the interesting
// cases are the ones that merely LOOK local.
func TestIsLoopbackDB(t *testing.T) {
	cases := []struct {
		name string
		url  string
		want bool
	}{
		// Genuinely local — TLS is not expected and require would just fail.
		{"localhost", "postgres://u:p@localhost:5432/scrollr", true},
		{"127.0.0.1", "postgres://u:p@127.0.0.1:5432/scrollr", true},
		{"ipv6 loopback", "postgres://u:p@[::1]:5432/scrollr", true},
		{"compose service name", "postgres://scrollr:scrollr@postgres:5432/scrollr", true},
		{"docker host alias", "postgres://u:p@host.docker.internal:5432/scrollr", true},

		// Remote — must keep the secure default.
		{"managed postgres", "postgres://u:p@db-do-user-1.k.db.ondigitalocean.com:25060/defaultdb", false},

		// The traps: "localhost" appearing somewhere that is not the host.
		{"localhost as db name", "postgres://u:p@prod.example.com:5432/localhost", false},
		{"localhost in password", "postgres://u:localhost@prod.example.com:5432/scrollr", false},
		{"localhost as username", "postgres://localhost:p@prod.example.com:5432/scrollr", false},
		{"host merely ends with localhost", "postgres://u:p@evil-localhost.example.com:5432/db", false},

		// Unparseable input must not be treated as local.
		{"garbage", "not a url at all", false},
		{"empty", "", false},
	}

	for _, c := range cases {
		if got := isLoopbackDB(c.url); got != c.want {
			t.Errorf("%s: isLoopbackDB = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestPoolConfigConnectionLimits(t *testing.T) {
	const unset = "<unset>"
	cases := []struct {
		name             string
		maxEnv, minEnv   string
		wantMax, wantMin int32
		warnMax, warnMin bool
	}{
		{"unset", unset, unset, 20, 2, false, false},
		{"empty", "", "", 20, 2, false, false},
		{"only max", "6", unset, 6, 2, false, false},
		{"only min", unset, "4", 20, 4, false, false},
		{"both set", "8", "3", 8, 3, false, false},
		{"zero min", "1", "0", 1, 0, false, false},
		{"decimal", "010", "08", 10, 8, false, false},
		{"int32 limit", "2147483647", "2147483647", 2147483647, 2147483647, false, false},
		{"zero max", "0", "3", 20, 3, true, false},
		{"negative max", "-1", "0", 20, 0, true, false},
		{"negative min", "8", "-1", 8, 2, false, true},
		{"non-integers", "abc", "1.5", 20, 2, true, true},
		{"max overflow", "2147483648", "4", 20, 4, true, false},
		{"min overflow", "8", "2147483648", 8, 2, false, true},
		{"clamp default min", "1", unset, 1, 1, false, false},
		{"clamp explicit min", "4", "7", 4, 4, false, false},
		{"clamp fallback min", "1", "bad", 1, 1, false, true},
		{"clamp to fallback max", "bad", "21", 20, 20, true, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			for key, value := range map[string]string{"DB_MAX_CONNS": c.maxEnv, "DB_MIN_CONNS": c.minEnv} {
				t.Setenv(key, value)
				if value == unset {
					if err := os.Unsetenv(key); err != nil {
						t.Fatal(err)
					}
				}
			}

			var logs bytes.Buffer
			defer log.SetOutput(log.Writer())
			log.SetOutput(&logs)
			cfg, err := poolConfig("postgres://u:p@localhost:5432/scrollr?sslmode=disable")
			if err != nil {
				t.Fatal(err)
			}
			if cfg.MaxConns != c.wantMax || cfg.MinConns != c.wantMin {
				t.Errorf("max/min = %d/%d, want %d/%d", cfg.MaxConns, cfg.MinConns, c.wantMax, c.wantMin)
			}
			for key, want := range map[string]bool{"DB_MAX_CONNS": c.warnMax, "DB_MIN_CONNS": c.warnMin} {
				if got := strings.Contains(logs.String(), "[Database] Warning: invalid "+key); got != want {
					t.Errorf("warning for %s = %t, want %t, log = %q", key, got, want, logs.String())
				}
			}
		})
	}
}

// RB-8: every DBPool connection carries a statement_timeout, so a stuck query
// cannot hold a pool connection for ever.
func TestPoolConnectionsHaveStatementTimeout(t *testing.T) {
	dbURL := os.Getenv("TEST_DATABASE_URL")
	if dbURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	cfg, err := poolConfig(dbURL)
	if err != nil {
		t.Fatal(err)
	}
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	var got string
	if err := pool.QueryRow(context.Background(), "SHOW statement_timeout").Scan(&got); err != nil {
		t.Fatal(err)
	}
	if got != "1min" {
		t.Fatalf("statement_timeout = %q, want 1min", got)
	}
}
