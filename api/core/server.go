package core

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"strings"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/accounts"
	"github.com/brandon-relentnet/myscrollr/api/internal/admin"
	"github.com/brandon-relentnet/myscrollr/api/internal/billing"
	"github.com/brandon-relentnet/myscrollr/api/internal/events"
	"github.com/brandon-relentnet/myscrollr/api/internal/githubapp"
	"github.com/brandon-relentnet/myscrollr/api/internal/ingestread"
	"github.com/brandon-relentnet/myscrollr/api/internal/ops"
	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/brandon-relentnet/myscrollr/api/internal/support"
	"github.com/brandon-relentnet/myscrollr/api/internal/widgets"
	sentryfiber "github.com/getsentry/sentry-go/fiber"
	"github.com/gofiber/fiber/v2"
	"github.com/gofiber/fiber/v2/middleware/compress"
	"github.com/gofiber/fiber/v2/middleware/cors"
	"github.com/gofiber/fiber/v2/middleware/limiter"
	"golang.org/x/sync/singleflight"
)

// singleflight groups prevent thundering herd on cache misses.
// Multiple concurrent requests for the same key coalesce into one.
var (
	dashboardGroup   singleflight.Group
	healthCheckGroup singleflight.Group
)

// Server holds the Fiber app and shared dependencies.
type Server struct {
	App             *fiber.App
	countryResolver countryResolver
	now             func() time.Time
}

// NewServer creates a new Server with a configured Fiber app.
func NewServer() *Server {
	app := fiber.New(fiber.Config{
		AppName:                 "Scrollr API",
		EnableTrustedProxyCheck: true,
		EnableIPValidation:      true,
		TrustedProxies:          []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"},
		// The address ingress-nginx saw, which it writes into X-Real-IP itself.
		// X-Forwarded-For is whatever the caller sent (SB-3), so it is not used:
		// this is the same header analytics_policy.go trusts. c.IP() feeds the
		// rate limiter, the public form caps and the audit source hash.
		ProxyHeader: "X-Real-IP",
		ReadTimeout:             30 * time.Second,
		IdleTimeout:             120 * time.Second,
	})

	server := &Server{
		App: app,
		now: time.Now,
	}
	if path := os.Getenv("COUNTRY_DB_PATH"); path != "" {
		resolver, err := openCountryResolver(path)
		if err != nil {
			log.Printf("[AnalyticsPolicy] country database unavailable: %v", err)
		} else {
			server.countryResolver = resolver
		}
	}
	return server
}

// Setup configures middleware and registers all routes.
func (s *Server) Setup() {
	platform.CheckAccountAccess = accounts.CheckAccountAccess
	billing.InitStripe()
	s.setupMiddleware()
	s.setupRoutes()
}

// setupMiddleware attaches security headers, CORS, and rate limiting.
func (s *Server) setupMiddleware() {
	// Install the request hub first, then sanitize it before any handlers run.
	if os.Getenv("SENTRY_DSN") != "" {
		s.App.Use(sentryfiber.New(sentryfiber.Options{Repanic: true}))
		s.App.Use(reportHTTPFailures)
	}

	// Request counters (REL-271). Placed above everything below it so it sees
	// the rate limiter's 429s and the security-header path too — an error rate
	// that silently excludes the errors is worse than none. It records four
	// bounded dimensions (app version, platform, route pattern, status class)
	// and folds them in memory; see internal/platform/usage.go for the line it
	// must not cross.
	s.App.Use(platform.RecordUsage)
	s.App.Use(platform.RecordSecurityRequest)

	// Log slow (>1s) and 5xx /admin requests (SCROLLR-324).
	s.App.Use("/admin", AdminTiming)

	// Security Headers
	s.App.Use(securityHeaders)

	// CORS
	allowedOrigins := os.Getenv("ALLOWED_ORIGINS")
	if allowedOrigins == "" {
		allowedOrigins = platform.DefaultAllowedOrigins
	} else {
		origins := strings.Split(allowedOrigins, ",")
		for i, o := range origins {
			origins[i] = platform.ValidateURL(o, "")
		}
		allowedOrigins = strings.Join(origins, ",")
	}

	s.App.Use(cors.New(cors.Config{
		AllowOrigins:     allowedOrigins,
		AllowCredentials: true,
		AllowHeaders:     "Origin, Content-Type, Accept, Authorization",
	}))

	// Core paths always exempt from rate limiting
	coreExemptPaths := map[string]bool{
		"/health":                            true,
		"/health/live":                       true,
		"/health/ready":                      true,
		"/public/analytics-policy":           true,
		"/events":                            true,
		"/webhooks/sequin":                   true,
		"/webhooks/stripe":                   true,
		"/webhooks/osticket/thread-message":  true,
		"/webhooks/discord/interactions":     true, // Discord retries on rate-limit and we want them to succeed
		"/webhooks/github/pr-closed":         true, // GitHub Action calls this when a PR with [fixes #N] tags merges
		"/webhooks/github/release-published": true, // Announce Release workflow calls this when a desktop release publishes
		"/catalog":                           true,
		"/tier-limits":                       true,
		"/founding-slots":                    true,
		"/extension/token":                   true,
		"/extension/token/refresh":           true,
	}

	// Counters live in Redis so all replicas share one per-IP budget
	// (ADR-0001); the limiters' KeyGenerators keep their keys disjoint
	// ("oauth:"-prefixed vs bare IP) within the shared prefix.
	limiterStorage := platform.NewRedisLimiterStorage("ratelimit:")

	s.App.Use(limiter.New(limiter.Config{
		Max:        platform.RateLimitMax,
		Expiration: platform.RateLimitExpiration,
		Storage:    limiterStorage,
		KeyGenerator: func(c *fiber.Ctx) string {
			return c.IP()
		},
		Next: func(c *fiber.Ctx) bool {
			return coreExemptPaths[c.Path()]
		},
	}))
}

// securityHeaders sets the headers every response carries. Pages that need a
// looser policy (ops/release) set their own after this runs.
func securityHeaders(c *fiber.Ctx) error {
	c.Set("X-XSS-Protection", "1; mode=block")
	c.Set("X-Content-Type-Options", "nosniff")
	c.Set("X-Download-Options", "noopen")
	c.Set("Strict-Transport-Security", fmt.Sprintf("max-age=%d; includeSubDomains", platform.HSTSMaxAge))
	c.Set("X-DNS-Prefetch-Control", "off")
	c.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'self' https://relentnet.com")
	return c.Next()
}

// setupRoutes mounts core public and protected routes.
func (s *Server) setupRoutes() {
	// Local widget sources (ADR-0002) — served in-process, registered
	// ahead of the dynamic proxy so they win over any still-registered
	// legacy channel service during cutover.
	ingestread.RegisterFinanceRoutes(s.App)
	ingestread.RegisterSportsRoutes(s.App)
	ingestread.RegisterRSSRoutes(s.App)

	// --- Public Routes ---
	s.App.Get("/health", s.healthCheck)
	s.App.Get("/health/live", s.healthLive)
	s.App.Get("/health/ready", s.healthReady)
	s.App.Get("/public/analytics-policy", s.analyticsPolicy)
	// gzip per route, never app-wide: /events is SSE (SCROLLR-313).
	s.App.Get("/public/feed", compress.New(), ingestread.HandlePublicFeed)
	s.App.Get("/events", events.StreamEvents)
	s.App.Get("/events/count", events.GetActiveViewers)
	s.App.Post("/webhooks/sequin", events.HandleSequinWebhook)
	s.App.Post("/webhooks/stripe", billing.HandleStripeWebhook)
	s.App.Post("/webhooks/osticket/thread-message", support.HandleOSTicketThreadMessage)
	s.App.Post("/webhooks/discord/interactions", support.HandleDiscordInteractions)
	s.App.Post("/webhooks/github/pr-closed", HandleGitHubPRClosed)
	s.App.Post("/webhooks/github/release-published", HandleGitHubReleasePublished)

	// Extension auth proxy
	s.App.Options("/extension/token", accounts.HandleExtensionAuthPreflight)
	extLimit := accounts.ExtensionTokenLimiter(platform.NewRedisLimiterStorage("ratelimit:"))
	s.App.Post("/extension/token", extLimit, accounts.HandleExtensionTokenExchange)
	s.App.Options("/extension/token/refresh", accounts.HandleExtensionAuthPreflight)
	s.App.Post("/extension/token/refresh", extLimit, accounts.HandleExtensionTokenRefresh)

	// The "I did it" page that finishes a stalled desktop release
	// (SCROLLR-305). No JWT: OPS_RELEASE_KEY via X-Ops-Key / Authorization
	// header or HttpOnly session cookie (obtained via /ops/release/unlock or
	// POST /ops/release/session, never query string) gates the release routes.
	s.App.Get("/ops/release/unlock", ops.HandleReleaseUnlock)
	s.App.Post("/ops/release/session", ops.HandleReleaseSession)
	s.App.Get("/ops/release", ops.HandleReleasePage)
	s.App.Post("/ops/release/finish", ops.HandleReleaseFinish)
	s.App.Get("/ops/release/status", ops.HandleReleaseStatus)

	// The widget catalog — the single authority clients render from.
	s.App.Get("/catalog", widgets.HandleGetCatalog)
	// "Request it" from the catalog's zero-match card: one row per user
	// and query, count across users. Authenticated; IP-rate-limited.
	s.App.Post("/catalog/requests", platform.LogtoAuth, widgets.HandleCatalogRequest)
	s.App.Get("/tier-limits", widgets.HandleGetTierLimits)
	s.App.Get("/founding-slots", accounts.HandleGetFoundingSlots)
	s.App.Get("/app/min-version", HandleGetMinDesktopVersion)
	s.App.Get("/", s.landingPage)

	// --- Protected Routes ---

	// --- Staff console (REL-260) ---
	//
	// Two middlewares, in this order and never fewer: LogtoAuth proves who the
	// caller is, RequireAdmin proves they are on the admin list. Admin is NOT
	// derived from super_user or any Stripe plan - super_user is a product tier
	// other users already hold, and gating staff tooling on it would hand them
	// every user's email and ticket history.
	s.App.Get("/admin/me", platform.LogtoAuth, admin.RequireAdmin, admin.HandleWhoAmI)
	s.App.Get("/admin/overview", platform.LogtoAuth, admin.RequireAdmin, admin.HandleGetOverview)
	s.App.Get("/admin/analytics", platform.LogtoAuth, admin.RequireAdmin, admin.HandleGetAnalytics)
	s.App.Get("/admin/product-analytics", platform.LogtoAuth, admin.RequireAdmin, admin.HandleGetProductAnalytics)
	s.App.Get("/admin/accounts", platform.LogtoAuth, admin.RequireAdmin, admin.HandleListAccounts)
	s.App.Get("/admin/accounts/:sub", platform.LogtoAuth, admin.RequireAdmin, admin.HandleGetAccount)
	// Version adoption, platform mix and error rate by version, all read from
	// the per-day request counters (REL-271). Its own endpoint and its own
	// page: the Overview is tiles about the business, this is one question
	// about the fleet.
	s.App.Get("/admin/versions", platform.LogtoAuth, admin.RequireAdmin, admin.HandleGetVersions)
	s.App.Get("/admin/admins", platform.LogtoAuth, admin.RequireAdmin, admin.HandleListAdmins)
	s.App.Post("/admin/admins", platform.LogtoAuth, admin.RequireAdmin, admin.HandleAddAdmin)
	s.App.Delete("/admin/admins/:id", platform.LogtoAuth, admin.RequireAdmin, admin.HandleRemoveAdmin)

	// The redesigned Overview and Analytics (SCROLLR-210): one endpoint per
	// source, so a page loads each independently and one unreachable source
	// cannot blank the rest. All share the period contract in
	// platform/period.go and the staff-exclusion setting below.
	s.App.Get("/admin/settings", platform.LogtoAuth, admin.RequireAdmin, admin.HandleGetSettings)
	s.App.Put("/admin/settings", platform.LogtoAuth, admin.RequireAdmin, admin.HandlePutSettings)
	s.App.Get("/admin/presence/live", platform.LogtoAuth, admin.RequireAdmin, admin.HandleGetPresenceLive)
	s.App.Get("/admin/desktop-usage", platform.LogtoAuth, admin.RequireAdmin, admin.HandleGetDesktopUsage)
	s.App.Get("/admin/audience", platform.LogtoAuth, admin.RequireAdmin, admin.HandleGetAudience)
	// The News + first run phase's exit metric (SCROLLR-247): week-1 return
	// of new desktop signups, by weekly cohort.
	s.App.Get("/admin/week1-return", platform.LogtoAuth, admin.RequireAdmin, admin.HandleGetWeek1Return)
	s.App.Get("/admin/website", platform.LogtoAuth, admin.RequireAdmin, admin.HandleGetWebsite)
	s.App.Get("/admin/revenue", platform.LogtoAuth, admin.RequireAdmin, admin.HandleGetRevenue)
	s.App.Get("/admin/support/summary", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminSupportSummary)

	// The support console's read half (REL-263). Same gate as the rest of
	// /admin, and deliberately NOT the SCROLLR_WEBHOOK_SECRET header that
	// guards /internal/support/cases below: that secret is for
	// machine-to-machine callers and a browser has no business holding one.
	// The handlers live in internal/support because everything they read -
	// the disposition vocabulary, the proven-fix walk, the hold clock - is
	// unexported there.
	s.App.Get("/admin/support/queue", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminQueue)
	s.App.Get("/admin/support/search", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminTicketSearch)
	s.App.Get("/admin/support/case/:ticket", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminCase)

	// The write half (REL-261). Every one of these is the same function the
	// Discord button calls, behind the same gate as the read half. Send is the
	// only irreversible one and the only one the page confirms; friction on the
	// reversible ones is what makes people stop using a tool.
	s.App.Post("/admin/support/draft/:draft/send", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminSend)
	s.App.Post("/admin/support/draft/:draft/edit", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminEditAndSend)
	s.App.Post("/admin/support/draft/:draft/ask", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminAsk)
	s.App.Post("/admin/support/draft/:draft/skip", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminSkip)
	s.App.Post("/admin/support/draft/:draft/hold", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminHold)
	s.App.Post("/admin/support/draft/:draft/bug", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminFileAsBug)
	s.App.Post("/admin/support/case/:ticket/dismiss", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminDismissCase)
	s.App.Post("/admin/support/case/:ticket/restore", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminRestoreCase)
	s.App.Post("/admin/support/case/:ticket/reply", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminPrepareReply)
	s.App.Post("/admin/support/case/:ticket/link", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminLinkIssue)
	s.App.Delete("/admin/support/case/:ticket/link", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminUnlinkIssue)
	s.App.Post("/admin/support/autosend", platform.LogtoAuth, admin.RequireAdmin, support.HandleAdminAutoSend)

	// The console's own SSE stream: the support topic and nothing else, so a
	// hold counting down and a reply landing show up without a refresh. Same
	// gate again - and the credential stays in the Authorization header, which
	// is why the page reads this with fetch rather than EventSource.
	s.App.Get("/admin/support/stream", platform.LogtoAuth, admin.RequireAdmin, events.StreamAdminEvents)

	s.App.Get("/dashboard", platform.LogtoAuth, compress.New(), s.getDashboard)

	// Connect GitHub (SCROLLR-304). Core brokers the Scrollr Desktop GitHub
	// App's OAuth and holds the token; the desktop only ever sees runs. The
	// callback is public: GitHub sends the browser there, and the single-use
	// state in Redis is what ties it to the account that started it.
	s.App.Get("/github/connect", platform.LogtoAuth, githubapp.HandleConnect)
	s.App.Get("/github/callback", githubapp.HandleCallback)
	s.App.Get("/github/status", platform.LogtoAuth, githubapp.HandleStatus)
	s.App.Delete("/github/connection", platform.LogtoAuth, githubapp.HandleDisconnect)
	s.App.Get("/github/runs", platform.LogtoAuth, githubapp.HandleRuns)
	s.App.Get("/github/repos", platform.LogtoAuth, githubapp.HandleRepos)
	s.App.Get("/github/prs", platform.LogtoAuth, githubapp.HandlePRs)
	s.App.Get("/github/workflows", platform.LogtoAuth, githubapp.HandleWorkflows)
	s.App.Post("/github/board", platform.LogtoAuth, githubapp.HandleBoard)

	// Support
	s.App.Post("/support/ticket", platform.LogtoAuth, support.HandleSubmitSupportTicket)
	// Anonymous support endpoint for the marketing /support page. NOT
	// added to coreExemptPaths — the IP rate limiter + the per-IP
	// hourly Redis counter inside the handler both protect this route.
	s.App.Post("/support/ticket/public", support.HandleSubmitPublicSupportTicket)

	// B2B lead capture from the marketing /business page. Same
	// abuse-protection model as /support/ticket/public: Fiber IP
	// limiter on the outside, per-IP hourly Redis counter inside
	// the handler.
	s.App.Post("/business-leads", support.HandleSubmitBusinessLead)

	// Partner-approval URLs for AI-drafted replies. No auth — these are
	// HMAC-signed single-use tokens that the partner clicks from email.
	s.App.Get("/support/send", support.HandleSupportSend)
	s.App.Post("/support/send", support.HandleSupportSend)
	s.App.Get("/support/edit", support.HandleSupportEdit)
	s.App.Get("/support/skip", support.HandleSupportSkip)
	s.App.Post("/support/skip", support.HandleSupportSkip)
	s.App.Post("/support/edit/submit", support.HandleSupportEditSubmit)
	// Case DB full-text search (REL-243). Server-to-server: gated by the
	// osTicket webhook's shared secret inside the handler.
	s.App.Get("/internal/support/cases", support.HandleSearchSupportCases)
	s.App.Post("/internal/support/digest", support.HandleRunSupportDigest)

	// Invite (no auth — user isn't logged in yet, token-verified server-side)
	s.App.Post("/invite/complete", accounts.HandleCompleteInvite)
	s.App.Post("/invite/username-available", accounts.HandleCheckUsernameAvailable)

	// Billing Routes
	s.App.Post("/checkout/session", platform.LogtoAuth, billing.RefuseWhileDeletionPending, billing.HandleCreateCheckoutSession)
	s.App.Post("/checkout/lifetime", platform.LogtoAuth, billing.RefuseWhileDeletionPending, billing.HandleCreateLifetimeCheckout)
	s.App.Post("/checkout/setup-intent", platform.LogtoAuth, billing.RefuseWhileDeletionPending, billing.HandleCreateSetupIntent)
	s.App.Post("/checkout/subscribe", platform.LogtoAuth, billing.RefuseWhileDeletionPending, billing.HandleConfirmSubscription)
	s.App.Post("/checkout/payment-intent", platform.LogtoAuth, billing.RefuseWhileDeletionPending, billing.HandleCreatePaymentIntent)
	s.App.Get("/checkout/return", platform.LogtoAuth, billing.HandleCheckoutReturn)
	s.App.Get("/users/me/subscription", platform.LogtoAuth, billing.HandleGetSubscription)
	s.App.Get("/users/me/overview", platform.LogtoAuth, accounts.HandleGetOverview)
	s.App.Post("/users/me/founding-claim", platform.LogtoAuth, accounts.HandleClaimFoundingSlot)
	s.App.Get("/users/me/subscription/preview", platform.LogtoAuth, billing.HandlePreviewPlanChange)
	s.App.Put("/users/me/subscription/plan", platform.LogtoAuth, billing.HandleChangePlan)
	s.App.Post("/users/me/subscription/cancel", platform.LogtoAuth, billing.HandleCancelSubscription)
	s.App.Post("/users/me/subscription/portal", platform.LogtoAuth, billing.HandleCreatePortalSession)
	// v1.9.0 conversion: one-click checkout from the desktop, and the
	// cardless 14-day Unlimited trial.
	s.App.Post("/users/me/subscription/desktop-checkout", platform.LogtoAuth, billing.RefuseWhileDeletionPending, billing.HandleDesktopCheckout)
	s.App.Post("/users/me/trial/start", platform.LogtoAuth, billing.RefuseWhileDeletionPending, billing.HandleStartTrial)

	// Account self-service: profile (name/email) + password reset email
	s.App.Put("/users/me/profile", platform.LogtoAuth, accounts.HandleUpdateProfile)
	s.App.Post("/users/me/password/reset", platform.LogtoAuth, accounts.HandleRequestPasswordReset)

	// User Routes — specific /users/me/* paths BEFORE parameterized /users/:username
	s.App.Get("/users/me/preferences", platform.LogtoAuth, accounts.HandleGetPreferences)
	s.App.Put("/users/me/preferences", platform.LogtoAuth, accounts.HandleUpdatePreferences)
	s.App.Get("/users/me/product-analytics", platform.LogtoAuth, accounts.HandleGetProductAnalyticsConsent)
	s.App.Put("/users/me/product-analytics", platform.LogtoAuth, accounts.HandleSetProductAnalyticsConsent)
	s.App.Post("/users/me/product-activity", platform.LogtoAuth, accounts.HandleRecordProductActivity)
	s.App.Get("/users/me/posthog-analytics", platform.LogtoAuth, accounts.HandleGetPostHogConsent)
	s.App.Put("/users/me/posthog-analytics", platform.LogtoAuth, accounts.HandleSetPostHogConsent)
	s.App.Post("/users/me/posthog-event", platform.LogtoAuth, accounts.HandlePostHogDesktopEvent)
	s.App.Post("/users/me/verify-website-signup", platform.LogtoAuth, accounts.HandleVerifyRecentWebsiteSignup)
	// Desktop presence check-ins (SCROLLR-210). Consent is enforced by the
	// handler through the same enrollment row as the daily activity facts.
	s.App.Post("/users/me/presence", platform.LogtoAuth, accounts.HandlePresenceCheckIn)
	// Widget CRUD. The /users/me/channels aliases were deleted with the wire
	// rename (VISION §4.4) — one name, no compat seam.
	s.App.Get("/users/me/widgets", platform.LogtoAuth, widgets.GetWidgets)
	s.App.Post("/users/me/widgets", platform.LogtoAuth, widgets.CreateWidget)
	s.App.Post("/users/me/widgets/starter", platform.LogtoAuth, widgets.ApplyStarterWidgets)
	s.App.Post("/users/me/widgets/keep", platform.LogtoAuth, widgets.KeepWidgets)
	s.App.Put("/users/me/widgets/:type", platform.LogtoAuth, widgets.UpdateWidget)
	s.App.Delete("/users/me/widgets/:type", platform.LogtoAuth, widgets.DeleteWidget)

	// GDPR: data export + 30-day soft-delete lifecycle
	s.App.Get("/users/me/export", platform.LogtoAuth, accounts.HandleExportUserData)
	s.App.Post("/users/me/delete", platform.LogtoAuth, accounts.HandleRequestAccountDeletion)
	s.App.Post("/users/me/delete/cancel", platform.LogtoAuth, accounts.HandleCancelAccountDeletion)
	s.App.Get("/users/me/delete/status", platform.LogtoAuth, accounts.HandleAccountDeletionStatus)

	s.App.Get("/users/:username", platform.GetProfileByUsername)
}

// healthLive is the Kubernetes liveness probe: the process answers, nothing
// else. It must not depend on Postgres, Redis or an ingester, because a
// restart fixes none of them (RB-1, SCROLLR-367).
func (s *Server) healthLive(c *fiber.Ctx) error {
	return c.JSON(fiber.Map{"status": "alive"})
}

// healthReady is the readiness and startup probe: Postgres is the gate, with a
// bounded wait. Redis is reported in the body but never fails readiness:
// every Redis user in core (dashboard and health caches, rate limiter,
// access-decision cache) degrades without it, while a 503 here pulls every
// replica out of rotation at once and turns a Redis blip into a full outage
// (B2-6). The ingesters are deliberately absent; /health still reports them
// and Redis for people and the status pages.
func (s *Server) healthReady(c *fiber.Ctx) error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	res := fiber.Map{"status": "ready", "database": "healthy", "redis": "healthy"}
	if platform.DBPool == nil || platform.DBPool.Ping(ctx) != nil {
		res["status"], res["database"] = "unready", "unhealthy"
	}
	if platform.Rdb == nil || platform.Rdb.Ping(ctx).Err() != nil {
		res["redis"] = "unhealthy"
	}
	status := fiber.StatusOK
	if res["status"] != "ready" {
		status = fiber.StatusServiceUnavailable
	}
	return c.Status(status).JSON(res)
}

// healthCheck returns the aggregated health status.
// Results are cached in Redis for 10s. Singleflight prevents thundering herd.
//
// Returns HTTP 503 when `status == "degraded"` so Kubernetes readiness
// probes can actually see degradation. Previously returned 200 with
// `{"status":"degraded",…}` in the body, which k8s never inspected —
// making partial outages of the core API invisible to the orchestrator.
// The body shape is unchanged; only the status code in the degraded case
// differs.
func (s *Server) healthCheck(c *fiber.Ctx) error {
	// Check Redis cache first with a short timeout so a stalled Redis does not hang /health.
	if platform.Rdb != nil {
		cacheCtx, cacheCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		val, err := platform.Rdb.Get(cacheCtx, platform.HealthCacheKey).Result()
		cacheCancel()
		if err == nil {
			return sendHealthCached(c, []byte(val), "HIT")
		}
	}

	// Singleflight: only one goroutine computes; others wait and share the result.
	// Bounded with an overall 4s deadline (RES-M18) so stalled probes cannot pile up.
	result, err, _ := healthCheckGroup.Do("health", func() (interface{}, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()

		// Double-check cache (another goroutine may have populated it)
		if platform.Rdb != nil {
			cacheCtx, cacheCancel := context.WithTimeout(ctx, 500*time.Millisecond)
			val, err := platform.Rdb.Get(cacheCtx, platform.HealthCacheKey).Result()
			cacheCancel()
			if err == nil {
				return []byte(val), nil
			}
		}

		res := platform.HealthResponse{Status: "healthy", Services: make(map[string]string)}

		if err := platform.DBPool.Ping(ctx); err != nil {
			res.Database = "unhealthy"
			res.Status = "degraded"
		} else {
			res.Database = "healthy"
		}
		if platform.Rdb == nil {
			res.Redis = "unhealthy"
			res.Status = "degraded"
		} else if err := platform.Rdb.Ping(ctx).Err(); err != nil {
			res.Redis = "unhealthy"
			res.Status = "degraded"
		} else {
			res.Redis = "healthy"
		}

		// Local widget sources (ADR-0002) report in-process concurrently within ctx.
		for name, h := range ingestread.LocalHealth(ctx) {
			res.Services[name] = h.Status
			if !h.Healthy {
				res.Status = "degraded"
			}
		}

		// Informational only: never flips Status (a user's revoked token
		// must not take core out of the load balancer).
		if gh, err := githubapp.ReadHealth(ctx); err == nil {
			res.GitHub = &gh
		}

		cacheData, _ := json.Marshal(res)
		// Only cache fully-healthy results. When degraded, we want every
		// subsequent probe to re-check so k8s readiness flips NotReady
		// immediately instead of waiting up to HealthCacheTTL for a stale
		// "healthy" cache entry to expire.
		if res.Status == "healthy" && platform.Rdb != nil {
			setCtx, setCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
			_ = platform.Rdb.Set(setCtx, platform.HealthCacheKey, cacheData, platform.HealthCacheTTL).Err()
			setCancel()
		}
		return cacheData, nil
	})

	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{Error: "health check failed"})
	}

	return sendHealthCached(c, result.([]byte), "MISS")
}

// sendHealthCached writes a cached HealthResponse body, inferring the HTTP
// status code from the status field inside the JSON. "healthy" → 200,
// anything else → 503. Extracted so the cache hit and cache miss paths
// return consistent status codes.
func sendHealthCached(c *fiber.Ctx, body []byte, cacheHeader string) error {
	c.Set("Content-Type", "application/json")
	c.Set("X-Cache", cacheHeader)
	status := fiber.StatusOK
	var probe struct {
		Status string `json:"status"`
	}
	if err := json.Unmarshal(body, &probe); err == nil && probe.Status != "healthy" {
		status = fiber.StatusServiceUnavailable
	}
	return c.Status(status).Send(body)
}

// getDashboard retrieves aggregated data for the user dashboard.
// Results are cached per-user in Redis for 30s to support efficient polling.
func (s *Server) getDashboard(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized",
			Error:  "Authentication required",
		})
	}

	// The client's pinned subjects ride along on the request; they stay in
	// desktop prefs and are never stored server-side (SCROLLR-9). Cloned
	// because c.Query aliases fasthttp's pooled buffer.
	pins := ingestread.ParsePinnedSubjects(strings.Clone(c.Query("pins")))

	// Check per-user Redis cache first
	cacheKey := platform.RedisDashboardCachePrefix + userID
	if val, err := platform.Rdb.Get(context.Background(), cacheKey).Result(); err == nil {
		var cached platform.DashboardResponse
		if json.Unmarshal([]byte(val), &cached) == nil {
			ingestread.MergePinnedRows(context.Background(), userID, pins, cached.Data)
			c.Set("X-Cache", "HIT")
			return c.JSON(cached)
		}
	}

	// Singleflight: coalesce concurrent cache misses for the same user
	userRoles := platform.GetUserRoles(c)
	result, err, _ := dashboardGroup.Do(userID, func() (interface{}, error) {
		// Double-check cache
		if val, err := platform.Rdb.Get(context.Background(), cacheKey).Result(); err == nil {
			return []byte(val), nil
		}

		res := platform.DashboardResponse{
			Data: make(map[string]interface{}),
		}

		// 1. User preferences (sync tier from JWT roles)
		// A database error is an error, never an empty account: the desktop
		// reads no widgets as "this account has no sources" (RB-5), and the
		// 30 s cache would pin that answer after the database recovers.
		prefs, err := accounts.GetOrCreatePreferences(userID, userRoles)
		if err != nil {
			log.Printf("[Dashboard] preferences unreadable: %v", err)
			return nil, err
		}
		res.Preferences = prefs

		// 2. User widgets + enabled types
		widgets, err := platform.GetUserWidgets(userID)
		if err != nil {
			log.Printf("[Dashboard] widgets unreadable: %v", err)
			return nil, err
		}
		res.Widgets = widgets

		// Key by data SOURCE, not the exact widget type, so split widgets
		// (sports_nfl, finance_stocks, …) still select their backing service's
		// dashboard provider below (matched on intg.Name).
		enabledSources := make(map[string]bool)
		for _, ch := range widgets {
			if ch.Enabled {
				enabledSources[platform.DataSourceForWidget(ch.WidgetType)] = true
			}
		}

		// Local widget sources (ADR-0002) contribute in-process.
		// A source that cannot be read is left out of Data rather than sent as
		// an empty list, and the response is not cached.
		sections, failed := ingestread.LocalDashboard(context.Background(), userID, enabledSources)
		for k, v := range sections {
			res.Data[k] = v
		}

		cacheData, _ := json.Marshal(res)
		if len(failed) == 0 {
			platform.Rdb.Set(context.Background(), cacheKey, cacheData, platform.DashboardCacheTTL)
		}
		return cacheData, nil
	})

	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{Error: "dashboard fetch failed"})
	}

	c.Set("Content-Type", "application/json")
	c.Set("X-Cache", "MISS")
	return c.Send(withPinnedRows(result.([]byte), userID, pins))
}

// withPinnedRows guarantees one row per pinned subject on top of the
// cached dashboard payload (SCROLLR-9).
//
// Deliberately outside the cache: the cached body stays on the single
// `cache:dashboard:<sub>` key that every invalidation path deletes by
// name, and a pin the user just set shows up on the next poll rather
// than after the 30s TTL. A user with no pins pays nothing -- the bytes
// go out untouched.
//
// Best-effort: if the merge cannot be done the original payload is sent.
// A dashboard without a pinned row beats no dashboard.
func withPinnedRows(body []byte, userID string, pins map[string][]string) []byte {
	if len(pins) == 0 {
		return body
	}
	var res platform.DashboardResponse
	if err := json.Unmarshal(body, &res); err != nil {
		return body
	}
	ingestread.MergePinnedRows(context.Background(), userID, pins, res.Data)
	merged, err := json.Marshal(res)
	if err != nil {
		return body
	}
	return merged
}

// landingPage returns basic API info.
func (s *Server) landingPage(c *fiber.Ctx) error {
	frontendURL := os.Getenv("FRONTEND_URL")
	if frontendURL == "" {
		frontendURL = platform.DefaultFrontendURL
	}

	return c.JSON(fiber.Map{
		"name":    "Scrollr API",
		"version": "1.0",
		"status":  "operational",
		"links": fiber.Map{
			"health":   "/health",
			"frontend": frontendURL,
			"status":   frontendURL + "/status",
		},
	})
}

// Listen starts the HTTP server on the configured port.
func (s *Server) Listen() error {
	port := os.Getenv("PORT")
	if port == "" {
		port = platform.DefaultPort
	}

	log.Printf("Starting server on port %s", port)
	return s.App.Listen(":" + port)
}
