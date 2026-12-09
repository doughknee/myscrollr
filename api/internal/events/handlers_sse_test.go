package events

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/brandon-relentnet/myscrollr/api/internal/testsupport"
	"github.com/gofiber/fiber/v2"
	"github.com/golang-jwt/jwt/v5"
)

func TestSuspendedStreamUsesBackoffInsteadOfTokenRefresh(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	doc, _ := json.Marshal(map[string]interface{}{"keys": []interface{}{map[string]string{
		"kty": "RSA", "alg": "RS256", "kid": "sse-test", "use": "sig",
		"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()), "e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
	}}})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(doc) }))
	defer srv.Close()
	t.Setenv("LOGTO_JWKS_URL", srv.URL)
	t.Setenv("LOGTO_URL", "https://auth.example/oidc")
	t.Setenv("API_URL", "https://api.example")
	platform.InitAuth()
	previous := platform.CheckAccountAccess
	defer func() { platform.CheckAccountAccess = previous }()
	platform.CheckAccountAccess = func(string) error { return platform.ErrAccountBlocked }
	app := fiber.New()
	app.Get("/stream", StreamEvents)
	for _, tc := range []struct {
		expiry time.Time
		status int
	}{
		{time.Now().Add(time.Hour), 403}, {time.Now().Add(-time.Minute), 401},
	} {
		token := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{"sub": "stream-test", "iss": "https://auth.example/oidc", "aud": "https://api.example", "exp": tc.expiry.Unix()})
		token.Header["kid"] = "sse-test"
		signed, err := token.SignedString(key)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest("GET", "/stream", nil)
		req.Header.Set("Authorization", "Bearer "+signed)
		resp, err := app.Test(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != tc.status {
			t.Fatalf("status %d; want %d", resp.StatusCode, tc.status)
		}
	}

	// Query-string ?token= fallback must be rejected so JWTs never enter ingress logs.
	validToken := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{
		"sub": "stream-test", "iss": "https://auth.example/oidc",
		"aud": "https://api.example", "exp": time.Now().Add(time.Hour).Unix(),
	})
	validToken.Header["kid"] = "sse-test"
	signedValid, err := validToken.SignedString(key)
	if err != nil {
		t.Fatal(err)
	}
	qReq := httptest.NewRequest("GET", "/stream?token="+signedValid, nil)
	qResp, err := app.Test(qReq)
	if err != nil {
		t.Fatal(err)
	}
	qResp.Body.Close()
	if qResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("query token fallback allowed: status=%d, want 401", qResp.StatusCode)
	}
}

func TestOpenStreamsCloseOnExpirySuspensionAndAuthorityFailure(t *testing.T) {
	for _, mode := range []string{"expiry", "suspension", "unavailable"} {
		t.Run(mode, func(t *testing.T) {
			h := swapHub(t)
			previousCheck, previousInterval := platform.CheckAccountAccess, streamAccessInterval
			var revoked atomic.Bool
			platform.CheckAccountAccess = func(string) error {
				if revoked.Load() {
					if mode == "unavailable" {
						return platform.ErrAccountCheckUnavailable
					}
					return platform.ErrAccountBlocked
				}
				return nil
			}
			streamAccessInterval = 10 * time.Millisecond
			t.Cleanup(func() { platform.CheckAccountAccess, streamAccessInterval = previousCheck, previousInterval })
			client := &Client{UserID: "stream-test", Ch: make(chan []byte, 1)}
			h.register(client)
			app := fiber.New(fiber.Config{DisableStartupMessage: true})
			expires := time.Now().Add(time.Minute)
			if mode == "expiry" {
				expires = time.Now().Add(150 * time.Millisecond)
			}
			app.Get("/stream", func(c *fiber.Ctx) error { return streamToClient(c, client, "test", "stream-test", expires) })
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			go app.Listener(listener)
			defer app.Shutdown()
			httpClient := &http.Client{Timeout: 2 * time.Second}
			resp, err := httpClient.Get("http://" + listener.Addr().String() + "/stream")
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			reader := bufio.NewReader(resp.Body)
			if _, err := reader.ReadString('\n'); err != nil {
				t.Fatal(err)
			}
			client.Ch <- []byte(`{"normal":"feed update"}`)
			for {
				line, err := reader.ReadString('\n')
				if err != nil {
					t.Fatal(err)
				}
				if len(line) > 5 && line[:5] == "data:" {
					break
				}
			}
			revoked.Store(mode != "expiry")
			if _, err := io.ReadAll(reader); err != nil {
				t.Fatalf("stream failed to close: %v", err)
			}
			if h.clientCount.Load() != 0 {
				t.Fatal("stream remains registered")
			}
		})
	}
}

func TestStaffStreamStopsBeforeDeliveringAfterRevocation(t *testing.T) {
	if !testsupport.DBAvailable(t) {
		return
	}
	for _, mode := range []string{"revoked", "idle", "database-unavailable"} {
		t.Run(mode, func(t *testing.T) {
			h := swapHub(t)
			testsupport.MustExec(t, `DELETE FROM admin_users`)
			testsupport.MustExec(t, `INSERT INTO admin_users (email,logto_sub) VALUES ('staff@example.test','staff')`)
			previousCheck, previousInterval, previousTTL := platform.CheckAccountAccess, streamAccessInterval, staffAccessTTL
			platform.CheckAccountAccess = func(string) error { return nil }
			streamAccessInterval = 20 * time.Millisecond
			staffAccessTTL = 0
			defer func() {
				platform.CheckAccountAccess, streamAccessInterval, staffAccessTTL = previousCheck, previousInterval, previousTTL
			}()
			client := &Client{UserID: AdminClientKey("staff"), Ch: make(chan []byte, 2)}
			h.register(client)
			app := fiber.New(fiber.Config{DisableStartupMessage: true})
			app.Get("/stream", func(c *fiber.Ctx) error {
				return streamToClient(c, client, "test", "staff", time.Now().Add(time.Minute))
			})
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			go app.Listener(listener)
			defer app.Shutdown()
			resp, err := (&http.Client{Timeout: 2 * time.Second}).Get("http://" + listener.Addr().String() + "/stream")
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			reader := bufio.NewReader(resp.Body)
			trySend(client, []byte(`{"allowed":true}`))
			for {
				line, err := reader.ReadString('\n')
				if err != nil {
					t.Fatal(err)
				}
				if strings.HasPrefix(line, "data:") {
					break
				}
			}
			if mode == "database-unavailable" {
				testsupport.MustExec(t, `ALTER TABLE admin_users RENAME TO admin_users_unavailable`)
				defer func() {
					_, err := platform.DBPool.Exec(context.Background(), `ALTER TABLE admin_users_unavailable RENAME TO admin_users`)
					if err != nil {
						t.Error(err)
					}
				}()
			} else {
				testsupport.MustExec(t, `DELETE FROM admin_users WHERE logto_sub='staff'`)
			}
			if mode != "idle" {
				trySend(client, []byte(`{"must_not_arrive":true}`))
			}
			rest, err := io.ReadAll(reader)
			if err != nil {
				t.Fatalf("stream did not close: %v", err)
			}
			if strings.Contains(string(rest), "must_not_arrive") {
				t.Fatal("revoked staff received an event")
			}
		})
	}
}

func TestStaffVerdictSetNXNeverResurrectsRevocationTombstone(t *testing.T) {
	mr, cleanup := testsupport.MiniRedis(t)
	defer cleanup()

	cacheKey := platform.RedisAdminAccessPrefix + "revoked-staff"
	if err := mr.Set(cacheKey, "0"); err != nil {
		t.Fatal(err)
	}
	// An in-flight check that read "allowed" before the removal lands now.
	cacheStaffVerdict(cacheKey, true)
	if got, err := mr.Get(cacheKey); err != nil || got != "0" {
		t.Fatalf("after late positive fill = (%q, %v), want (\"0\", nil)", got, err)
	}

	// With no tombstone a positive answer is cached, and a negative one wins.
	mr.Del(cacheKey)
	cacheStaffVerdict(cacheKey, true)
	if got, _ := mr.Get(cacheKey); got != "1" {
		t.Fatalf("positive fill = %q, want \"1\"", got)
	}
	cacheStaffVerdict(cacheKey, false)
	if got, _ := mr.Get(cacheKey); got != "0" {
		t.Fatalf("negative fill = %q, want \"0\"", got)
	}
}

func TestStaffStreamAccessCachesAndInvalidates(t *testing.T) {
	if !testsupport.DBAvailable(t) {
		return
	}
	mr, cleanup := testsupport.MiniRedis(t)
	defer cleanup()

	testsupport.MustExec(t, `DELETE FROM admin_users`)
	testsupport.MustExec(t, `INSERT INTO admin_users (email,logto_sub) VALUES ('cached-staff@example.test','cached-staff')`)

	if !staffStreamAllowed("cached-staff") {
		t.Fatal("initial staffStreamAllowed = false, want true")
	}
	cacheKey := platform.RedisAdminAccessPrefix + "cached-staff"
	if got, err := mr.Get(cacheKey); err != nil || got != "1" {
		t.Fatalf("redis cache = (%q, %v), want (\"1\", nil)", got, err)
	}

	// Remove DB row without evicting Redis: cached entry serves within TTL.
	testsupport.MustExec(t, `DELETE FROM admin_users WHERE logto_sub = 'cached-staff'`)
	if !staffStreamAllowed("cached-staff") {
		t.Fatal("expected cached true before invalidation")
	}

	// Explicit invalidation (as HandleRemoveAdmin performs) revokes immediately.
	mr.Del(cacheKey)
	if staffStreamAllowed("cached-staff") {
		t.Fatal("expected false immediately after cache invalidation")
	}
	if got, err := mr.Get(cacheKey); err != nil || got != "0" {
		t.Fatalf("negative cache = (%q, %v), want (\"0\", nil)", got, err)
	}

	// After TTL elapses, re-inserted admin is recognized again.
	testsupport.MustExec(t, `INSERT INTO admin_users (email,logto_sub) VALUES ('cached-staff@example.test','cached-staff')`)
	mr.FastForward(staffAccessTTL + time.Second)
	if !staffStreamAllowed("cached-staff") {
		t.Fatal("expected true after cache TTL expiry")
	}
}
