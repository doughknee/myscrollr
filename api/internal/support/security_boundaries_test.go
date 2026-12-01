package support

import (
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/brandon-relentnet/myscrollr/api/internal/testsupport"
	"github.com/gofiber/fiber/v2"
)

func TestApprovalVerifierRejectsEmptyKeyAndMissingExpiry(t *testing.T) {
	t.Setenv("SUPPORT_APPROVAL_HMAC_SECRET", "")
	t.Setenv("LOGTO_M2M_APP_SECRET", "")
	body, _ := json.Marshal(SupportApprovalToken{DraftID: 1, Action: "send", Exp: time.Now().Add(time.Hour).Unix()})
	encoded := base64.RawURLEncoding.EncodeToString(body)
	mac := hmac.New(sha256.New, nil)
	mac.Write([]byte(encoded))
	if _, err := verifyApprovalToken(encoded + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))); err == nil {
		t.Fatal("empty-key forgery accepted")
	}
	// SEC-4.3: must NOT fall back to LOGTO_M2M_APP_SECRET when SUPPORT_APPROVAL_HMAC_SECRET is unset.
	t.Setenv("LOGTO_M2M_APP_SECRET", "master-logto-m2m-secret")
	if _, err := signApprovalToken(SupportApprovalToken{DraftID: 1, Action: "send", Exp: time.Now().Add(time.Hour).Unix()}); err == nil {
		t.Fatal("signApprovalToken fell back to LOGTO_M2M_APP_SECRET")
	}
	m2mMAC := hmac.New(sha256.New, []byte("master-logto-m2m-secret"))
	m2mMAC.Write([]byte(encoded))
	if _, err := verifyApprovalToken(encoded + "." + base64.RawURLEncoding.EncodeToString(m2mMAC.Sum(nil))); err == nil {
		t.Fatal("verifyApprovalToken accepted token signed with LOGTO_M2M_APP_SECRET")
	}

	t.Setenv("SUPPORT_APPROVAL_HMAC_SECRET", "test-key")
	token, err := signApprovalToken(SupportApprovalToken{DraftID: 1, Action: "send"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifyApprovalToken(token); err == nil {
		t.Fatal("nonexpiring token accepted")
	}
}

// SEC-3.1: external UserMessageHTML embedded in partner approval emails must
// pass through sanitizeReplyHTML so scripts, javascript: links, and spoofed
// styled buttons are stripped before rendering above the real Send/Edit/Skip controls.
func TestPartnerNotificationEmailSanitizesUserMessageHTML(t *testing.T) {
	draft := &SupportDraft{
		ID:              42,
		TicketNumber:    "10042",
		UserEmail:       "attacker@example.com",
		OriginalSubject: "Help needed",
		AISummary:       "User asked a question",
		AICategory:      "bug",
		AIPriority:      "normal",
		AIConfidence:    "high",
		UserMessageHTML: `<p>Hello support</p><script>alert(1)</script><style>.evil{color:red}</style><a href="javascript:alert(2)">Bad JS Link</a><a href="https://evil.example/phish" style="background:#10b981;padding:12px;">Fake Send Button</a>`,
		DraftBodyHTML:   `<p>Safe draft reply</p>`,
	}

	rendered := renderPartnerNotificationHTML(
		draft,
		"https://api.myscrollr.com/support/send?token=send-tok",
		"https://api.myscrollr.com/support/edit?token=edit-tok",
		"https://api.myscrollr.com/support/skip?token=skip-tok",
	)

	for _, forbidden := range []string{
		"<script",
		"alert(1)",
		"<style",
		".evil",
		"javascript:",
		"https://evil.example/phish",
	} {
		if strings.Contains(rendered, forbidden) {
			t.Errorf("rendered partner notification retained unsafe content %q", forbidden)
		}
	}
	if !strings.Contains(rendered, "Hello support") {
		t.Error("safe user message text was unexpectedly dropped")
	}
}

// SEC-3.3: /support/edit sets no-store, no-referrer, strict CSP, and embeds a
// skip-scoped token on the "Skip instead" link instead of reusing the edit token.
func TestSupportEditSetsSecurityHeadersAndSkipToken(t *testing.T) {
	if !testsupport.DBAvailable(t) {
		return
	}
	resetCases(t)
	t.Setenv("SUPPORT_APPROVAL_HMAC_SECRET", "edit-header-secret")
	draft := seedPendingDraft(t, "edit-headers-1", "edit-header-secret")
	editTok, err := signApprovalToken(SupportApprovalToken{
		DraftID: draft.ID,
		Action:  "edit",
		Exp:     time.Now().Add(time.Hour).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}

	app := fiber.New()
	app.Get("/support/edit", HandleSupportEdit)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go app.Listener(listener)
	defer app.Shutdown()
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Get("http://" + listener.Addr().String() + "/support/edit?token=" + editTok)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	if resp.StatusCode != 200 {
		t.Fatalf("GET /support/edit status = %d, want 200 (body: %s)", resp.StatusCode, body)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", got)
	}
	if got := resp.Header.Get("Referrer-Policy"); got != "no-referrer" {
		t.Errorf("Referrer-Policy = %q, want no-referrer", got)
	}
	csp := resp.Header.Get("Content-Security-Policy")
	for _, directive := range []string{"default-src 'none'", "style-src 'unsafe-inline'", "form-action 'self'", "frame-ancestors 'none'"} {
		if !strings.Contains(csp, directive) {
			t.Errorf("CSP %q missing %q", csp, directive)
		}
	}
	if strings.Contains(string(body), "/support/skip?token="+editTok) {
		t.Fatal("skip link reused the edit-scoped token")
	}
	const prefix = `/support/skip?token=`
	idx := strings.Index(string(body), prefix)
	if idx < 0 {
		t.Fatal("skip link missing from edit page")
	}
	rest := string(body)[idx+len(prefix):]
	skipTok, _, _ := strings.Cut(rest, `"`)
	parsed, err := verifyApprovalToken(skipTok)
	if err != nil {
		t.Fatalf("skip token invalid: %v", err)
	}
	if parsed.Action != "skip" || parsed.DraftID != draft.ID {
		t.Fatalf("skip token claims = %+v, want action=skip draft=%d", parsed, draft.ID)
	}
}

func TestApprovalGETCannotSendAndPOSTIsSingleUse(t *testing.T) {
	if !testsupport.DBAvailable(t) {
		return
	}
	resetCases(t)
	t.Setenv("SUPPORT_APPROVAL_HMAC_SECRET", "fixture")
	var calls atomic.Int32
	original := sendApprovedReply
	sendApprovedReply = func(context.Context, *SupportDraft, string) error { calls.Add(1); return nil }
	defer func() { sendApprovedReply = original }()
	draft := seedPendingDraft(t, "security-approval", "fixture")
	token, err := signApprovalToken(SupportApprovalToken{DraftID: draft.ID, Action: "send", Exp: time.Now().Add(time.Hour).Unix()})
	if err != nil {
		t.Fatal(err)
	}
	app := fiber.New()
	app.Get("/support/send", HandleSupportSend)
	app.Post("/support/send", HandleSupportSend)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go app.Listener(listener)
	defer app.Shutdown()
	base := "http://" + listener.Addr().String()
	client := &http.Client{Timeout: 3 * time.Second}

	resp, err := client.Get(base + "/support/send?token=" + token)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || !strings.Contains(string(body), `method="post"`) || calls.Load() != 0 || draftStatus(t, draft.ID) != "pending" {
		t.Fatalf("GET did not preserve draft: status=%d calls=%d draft=%q body=%s", resp.StatusCode, calls.Load(), draftStatus(t, draft.ID), body)
	}
	for i, want := range []int{200, 409} {
		req := httptest.NewRequest("POST", base+"/support/send", strings.NewReader(url.Values{"token": {token}}.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.RequestURI = ""
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != want {
			t.Fatalf("POST %d returned %d, want %d", i, resp.StatusCode, want)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("sent %d times", calls.Load())
	}
}

func TestDiscordStaffGate(t *testing.T) {
	t.Setenv("DISCORD_GUILD_ID", "our-guild")
	t.Setenv("DISCORD_APPLICATION_ID", "our-app")
	ix := discordInteraction{GuildID: "our-guild", ApplicationID: "our-app", Member: &discordMember{User: &discordUser{ID: "staff"}, Permissions: "8"}}
	if !discordStaffAuthorized(&ix) {
		t.Fatal("administrator denied")
	}
	for _, p := range []string{"", "0", "1024", "invalid"} {
		ix.Member.Permissions = p
		if discordStaffAuthorized(&ix) {
			t.Fatal("ordinary member permitted")
		}
	}
	ix.Member.Permissions = "32"
	if !discordStaffAuthorized(&ix) {
		t.Fatal("server manager denied")
	}
	ix.GuildID = "foreign"
	if discordStaffAuthorized(&ix) {
		t.Fatal("foreign guild permitted")
	}
	ix.GuildID = "our-guild"
	ix.ApplicationID = "foreign"
	if discordStaffAuthorized(&ix) {
		t.Fatal("foreign app permitted")
	}
	ix.ApplicationID = "our-app"
	ix.Member = nil
	if discordStaffAuthorized(&ix) {
		t.Fatal("direct message permitted")
	}
}

func TestSignedDiscordInteractionStillRequiresStaffPermission(t *testing.T) {
	pub, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("DISCORD_PUBLIC_KEY", hex.EncodeToString(pub))
	t.Setenv("DISCORD_GUILD_ID", "our-guild")
	t.Setenv("DISCORD_APPLICATION_ID", "our-app")
	app := fiber.New()
	app.Post("/discord", HandleDiscordInteractions)
	for _, kind := range []int{discordInteractionMessageComponent, discordInteractionModalSubmit, discordInteractionApplicationCommand} {
		body, _ := json.Marshal(discordInteraction{Type: kind, GuildID: "our-guild", ApplicationID: "our-app", Member: &discordMember{User: &discordUser{ID: "ordinary-member"}, Permissions: "0"}})
		stamp := strconv.FormatInt(time.Now().Unix(), 10)
		req := httptest.NewRequest("POST", "/discord", strings.NewReader(string(body)))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Signature-Timestamp", stamp)
		req.Header.Set("X-Signature-Ed25519", hex.EncodeToString(ed25519.Sign(private, append([]byte(stamp), body...))))
		resp, err := app.Test(req)
		if err != nil {
			t.Fatal(err)
		}
		result, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != 200 || !strings.Contains(string(result), "require an administrator") {
			t.Fatalf("signed nonstaff interaction %d escaped authorization: %d %s", kind, resp.StatusCode, result)
		}
	}
}

func TestDraftPromptExcludesOtherCustomers(t *testing.T) {
	in := TriageInput{Body: "my current ticket", Similar: []SimilarCase{{UserWrote: "FOREIGN_PRIVATE_MESSAGE", WeSent: "FOREIGN_PRIVATE_REPLY", Subject: "FOREIGN_SUBJECT"}}}
	prompt := buildDraftPrompt(in, &classification{})
	if strings.Contains(prompt, "FOREIGN_") {
		t.Fatal("another customer's content entered a reply prompt")
	}
	if !strings.Contains(prompt, "my current ticket") {
		t.Fatal("current ticket missing")
	}
}

// SCROLLR-387: a signed interaction is accepted once, only while fresh, and
// fails closed without Redis. PING keeps working.
func TestDiscordInteractionReplayProtection(t *testing.T) {
	pub, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("DISCORD_PUBLIC_KEY", hex.EncodeToString(pub))
	t.Setenv("DISCORD_GUILD_ID", "our-guild")
	t.Setenv("DISCORD_APPLICATION_ID", "our-app")
	_, cleanup := testsupport.MiniRedis(t)
	defer cleanup()
	app := fiber.New()
	app.Post("/discord", HandleDiscordInteractions)

	send := func(ix discordInteraction, at time.Time) (int, string) {
		body, _ := json.Marshal(ix)
		stamp := strconv.FormatInt(at.Unix(), 10)
		req := httptest.NewRequest("POST", "/discord", strings.NewReader(string(body)))
		req.Header.Set("X-Signature-Timestamp", stamp)
		req.Header.Set("X-Signature-Ed25519", hex.EncodeToString(ed25519.Sign(private, append([]byte(stamp), body...))))
		resp, err := app.Test(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		out, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(out)
	}
	staff := func(id string) discordInteraction {
		return discordInteraction{ID: id, Type: discordInteractionApplicationCommand, GuildID: "our-guild", ApplicationID: "our-app",
			Member: &discordMember{User: &discordUser{ID: "staff"}, Permissions: "8"}}
	}

	if code, _ := send(discordInteraction{Type: discordInteractionPing}, time.Now()); code != 200 {
		t.Fatalf("PING: want 200, got %d", code)
	}
	if code, _ := send(staff("ix-1"), time.Now()); code == 401 || code == 503 {
		t.Fatalf("first delivery refused: %d", code)
	}
	if code, _ := send(staff("ix-1"), time.Now()); code != 401 {
		t.Fatalf("replayed interaction id: want 401, got %d", code)
	}
	if code, _ := send(staff("ix-2"), time.Now().Add(-10*time.Minute)); code != 401 {
		t.Fatalf("stale timestamp: want 401, got %d", code)
	}
	live := platform.Rdb
	platform.Rdb = nil
	defer func() { platform.Rdb = live }()
	if code, _ := send(staff("ix-3"), time.Now()); code != 503 {
		t.Fatalf("no Redis: want 503, got %d", code)
	}
}
