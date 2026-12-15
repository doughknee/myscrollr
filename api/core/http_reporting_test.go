package core

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/getsentry/sentry-go"
	"github.com/gofiber/fiber/v2"
)

type recordingTransport struct{ events []*sentry.Event }

func (r *recordingTransport) Configure(sentry.ClientOptions)        {}
func (r *recordingTransport) SendEvent(e *sentry.Event)             { r.events = append(r.events, e) }
func (r *recordingTransport) Flush(time.Duration) bool              { return true }
func (r *recordingTransport) FlushWithContext(context.Context) bool { return true }
func (r *recordingTransport) Close()                                {}

func recordReports(t *testing.T) *recordingTransport {
	t.Helper()
	t.Setenv("SENTRY_DSN", "https://key@example.invalid/1")
	rec := &recordingTransport{}
	client, err := sentry.NewClient(sentry.ClientOptions{
		Transport: rec, EnableTracing: true, TracesSampleRate: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	hub := sentry.CurrentHub()
	old := hub.Client()
	hub.BindClient(client)
	t.Cleanup(func() {
		hub.BindClient(old)
		client.Close()
	})
	return rec
}

func TestReportHTTPFailures(t *testing.T) {
	const route = "/reports/:id"
	const secret = "private-canary"
	rec := recordReports(t)
	for _, tc := range []struct {
		name   string
		status int
		err    error
		want   int
	}{
		{"ok", 200, nil, 200},
		{"bad request", 400, nil, 400},
		{"unauthorized", 401, nil, 401},
		{"forbidden", 403, nil, 403},
		{"not found", 404, nil, 404},
		{"conflict", 409, nil, 409},
		{"unprocessable", 422, nil, 422},
		{"rate limited", 200, fiber.ErrTooManyRequests, 429},
		{"internal", 500, nil, 500},
		{"bad gateway", 502, nil, 502},
		{"unavailable", 503, nil, 503},
		{"wrapped", 200, fmt.Errorf("%s: %w", secret, fiber.ErrBadGateway), 502},
		{"unhandled", 200, errors.New(secret), 500},
		{"panic", 200, nil, 500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec.events = nil
			s := NewServer()
			s.setupMiddleware()
			s.App.Post(route, func(c *fiber.Ctx) error {
				if tc.name == "panic" {
					panic(secret)
				}
				c.Status(tc.status)
				return tc.err
			})
			req := httptest.NewRequest("POST", "/reports/"+secret+"?code="+secret, strings.NewReader(secret))
			req.Header.Set("Authorization", "Bearer "+secret)
			req.Header.Set("Cookie", "session="+secret)
			req.Header.Set("User-Agent", secret)
			req.Header.Set("X-Real-IP", "203.0.113.5")
			resp, err := s.App.Test(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != tc.want {
				t.Fatalf("status %d, want %d", resp.StatusCode, tc.want)
			}
			failures, traces := 0, 0
			for _, e := range rec.events {
				data, err := json.Marshal(e)
				if err != nil {
					t.Fatal(err)
				}
				if e.Request != nil || strings.Contains(string(data), secret) || strings.Contains(string(data), "203.0.113.5") {
					t.Fatal("request data reached transport")
				}
				if e.Type == "transaction" {
					traces++
					if e.Transaction != "POST "+route {
						t.Errorf("transaction = %q", e.Transaction)
					}
					if tc.want >= 500 && !strings.Contains(string(data), `"http.response.status_code":`+strconv.Itoa(tc.want)) {
						t.Errorf("transaction did not record status %d", tc.want)
					}
					continue
				}
				failures++
				code := strconv.Itoa(tc.want)
				if e.Level != sentry.LevelError || e.Tags["http.method"] != "POST" || e.Tags["http.route"] != route ||
					e.Tags["http.status_code"] != code || !slices.Equal(e.Fingerprint, []string{"http-5xx", "POST", route, code}) {
					t.Errorf("unexpected event: %s %v %v", e.Level, e.Tags, e.Fingerprint)
				}
			}
			if failures > 1 || (failures == 1) != (tc.want >= 500) {
				t.Fatalf("got %d failures for %d", failures, tc.want)
			}
			if (tc.want == 200 || tc.want >= 500) && traces != 1 {
				t.Fatalf("expected a sampled transaction, got %d", traces)
			}
		})
	}
}

func TestHTTPReportingDisabled(t *testing.T) {
	rec := recordReports(t)
	t.Setenv("SENTRY_DSN", "")
	s := NewServer()
	s.setupMiddleware()
	s.App.Get("/failure", func(c *fiber.Ctx) error { return fiber.ErrBadGateway })
	resp, err := s.App.Test(httptest.NewRequest("GET", "/failure", nil))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 502 || len(rec.events) != 0 {
		t.Fatalf("status %d, reports %d", resp.StatusCode, len(rec.events))
	}
}

func TestReportJobFailure(t *testing.T) {
	rec := recordReports(t)
	ctx, cancel := context.WithCancel(t.Context())
	platform.ReportJobFailure(ctx, "Trial expiry")
	cancel()
	platform.ReportJobFailure(ctx, "Trial expiry")
	t.Setenv("SENTRY_DSN", "")
	platform.ReportJobFailure(t.Context(), "Trial expiry")
	if len(rec.events) != 1 || !slices.Equal(rec.events[0].Fingerprint, []string{"job", "Trial expiry"}) {
		t.Fatalf("expected one grouped job failure, got %v", rec.events)
	}
}
