package core

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/brandon-relentnet/myscrollr/api/internal/testsupport"
	"github.com/gofiber/fiber/v2"
)

func TestReleaseWebhookIgnoresNonStableTags(t *testing.T) {
	t.Setenv("GITHUB_PR_WEBHOOK_SECRET", "fixture-secret")
	app := fiber.New()
	app.Post("/release", HandleGitHubReleasePublished)
	for _, tag := range []string{"desktop-v1.8.0-beta.1", "server-2026.11.03.1", "desktop-vbanana"} {
		req := httptest.NewRequest("POST", "/release", strings.NewReader(`{"version":"`+tag+`"}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-GitHub-Webhook-Secret", "fixture-secret")
		res, err := app.Test(req)
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != 200 {
			t.Fatalf("status %d", res.StatusCode)
		}
		buf := new(strings.Builder)
		_, _ = io.Copy(buf, res.Body)
		res.Body.Close()
		if !strings.Contains(buf.String(), `"ignored"`) {
			t.Fatalf("non-stable accepted: %s", buf.String())
		}
	}
}

func TestPRClosedWebhookValidatesTicketNumbersAndDeduplicates(t *testing.T) {
	_, cleanup := testsupport.MiniRedis(t)
	defer cleanup()

	var calls atomic.Int32
	osticket := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/api/tickets/123456/reply.json" {
			t.Errorf("unexpected osTicket path %q", r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer osticket.Close()

	t.Setenv("OSTICKET_URL", osticket.URL)
	t.Setenv("OSTICKET_API_KEY", "test-key")
	t.Setenv("SUPPORT_AGENT_STAFF_ID", "1")

	ev := githubPRClosedEvent{
		PRNumber:      777,
		PRTitle:       "Fix crash",
		TicketNumbers: []string{"../admin", "123456?foo=bar", "123456", "123456"},
	}
	closePRReferencedTickets(ev)
	// Second replay of the same PR + ticket must also be deduplicated.
	closePRReferencedTickets(ev)

	if got := calls.Load(); got != 1 {
		t.Fatalf("osTicket reply calls = %d, want 1 (invalid rejected, duplicates skipped)", got)
	}
}
