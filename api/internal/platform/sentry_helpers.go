package platform

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"strings"

	"github.com/getsentry/sentry-go"
)

// ReportJobFailure takes a fixed operation name, never an error or item ID.
// Call once per failed pass, excluding normal shutdown.
func ReportJobFailure(ctx context.Context, operation string) {
	if ctx.Err() != nil || os.Getenv("SENTRY_DSN") == "" {
		return
	}
	event := sentry.NewEvent()
	event.Level = sentry.LevelError
	event.Message = operation + " failed"
	event.Fingerprint = []string{"job", operation}
	sentry.CaptureEvent(event)
}

// =============================================================================
// Sentry helpers
//
// Privacy invariants (see AGENTS.md "Error Monitoring — Sentry"):
//   - No IPs, no cookies, no query strings, no request bodies
//   - No user emails, no usernames
//   - User IDs (if any) are an 8-byte hex hash of (logto_sub + SENTRY_USER_SALT)
//   - Only User-Agent, Content-Type, X-Request-Id headers are preserved
// =============================================================================

// HashUserSub deterministically hashes a Logto subject to a short anonymous ID
// suitable for attaching to Sentry events. Returns "" when SENTRY_USER_SALT
// isn't configured, in which case no user ID should be attached.
//
// The salt MUST NOT rotate after the first event is sent — all historical
// events would un-cluster.
func HashUserSub(sub string) string {
	if sub == "" {
		return ""
	}
	salt := os.Getenv("SENTRY_USER_SALT")
	if salt == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(sub + salt))
	return hex.EncodeToString(sum[:8])
}

// ScrubSentryEvent removes PII and sensitive fields from a Sentry event.
// Designed to be called from both BeforeSend and BeforeSendTransaction hooks.
func ScrubSentryEvent(event *sentry.Event) {
	if event == nil {
		return
	}
	if i := strings.IndexAny(event.Transaction, "?#"); i >= 0 {
		event.Transaction = event.Transaction[:i]
	}
	if event.Request != nil {
		event.Request.Cookies = ""
		event.Request.Data = ""
		event.Request.QueryString = ""
		// The URL must not smuggle a query back in: /ops/release?key=… and
		// /github/callback?code=…&state=… (SCROLLR-304) both carry secrets there.
		if i := strings.IndexAny(event.Request.URL, "?#"); i >= 0 {
			event.Request.URL = event.Request.URL[:i]
		}
		// Keep only an explicit allow-list of safe headers. Anything else
		// (Authorization, Cookie, custom auth headers) could leak secrets.
		safe := map[string]string{}
		for k, v := range event.Request.Headers {
			switch strings.ToLower(k) {
			case "user-agent", "content-type", "x-request-id":
				safe[k] = v
			}
		}
		event.Request.Headers = safe
		event.Request.Env = nil
	}
	if event.User.IPAddress != "" {
		event.User.IPAddress = ""
	}
	event.User.Email = ""
	event.User.Username = ""
}
