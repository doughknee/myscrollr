package main

import (
	"context"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/getsentry/sentry-go"
	"github.com/joho/godotenv"

	"github.com/brandon-relentnet/myscrollr/api/core"
	"github.com/brandon-relentnet/myscrollr/api/internal/accounts"
	"github.com/brandon-relentnet/myscrollr/api/internal/admin"
	"github.com/brandon-relentnet/myscrollr/api/internal/billing"
	"github.com/brandon-relentnet/myscrollr/api/internal/events"
	"github.com/brandon-relentnet/myscrollr/api/internal/ingestread"
	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/brandon-relentnet/myscrollr/api/internal/support"
)

// envOr returns the env value or fallback when unset.
func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// @title Scrollr API
// @version 2.0
// @description Core API for Scrollr — serves the widget catalog, widget CRUD, reads, SSE, billing and accounts.
// @host api.myscrollr.com
// @BasePath /
// @securityDefinitions.apikey LogtoAuth
// @in header
// @name Authorization
// @description Type 'Bearer ' followed by your Logto JWT.
func main() {
	_ = godotenv.Load()

	// Sentry init — must happen before any infrastructure that might panic.
	// When SENTRY_DSN is empty, Sentry is a no-op (no events sent, no
	// background goroutines started).
	if dsn := os.Getenv("SENTRY_DSN"); dsn != "" {
		err := sentry.Init(sentry.ClientOptions{
			Dsn:              dsn,
			Environment:      envOr("ENVIRONMENT", "development"),
			Release:          envOr("GIT_SHA", "unknown"),
			EnableTracing:    true,
			TracesSampleRate: 0.1,
			AttachStacktrace: true,
			SendDefaultPII:   false,
			BeforeSend: func(event *sentry.Event, _ *sentry.EventHint) *sentry.Event {
				platform.ScrubSentryEvent(event)
				return event
			},
			BeforeSendTransaction: func(event *sentry.Event, _ *sentry.EventHint) *sentry.Event {
				platform.ScrubSentryEvent(event)
				return event
			},
		})
		if err != nil {
			log.Printf("[Sentry] init failed: %v", err)
		} else {
			log.Printf("[Sentry] initialized for environment=%s", envOr("ENVIRONMENT", "development"))
			sentry.ConfigureScope(func(scope *sentry.Scope) {
				scope.SetTag("service", "scrollr-core-api")
			})
			defer sentry.Flush(2 * time.Second)
		}
	}

	// Root context — cancelled on shutdown signal
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Infrastructure
	platform.ConnectDB()
	defer platform.DBPool.Close()

	platform.ConnectRedis()
	defer platform.Rdb.Close()

	events.InitHub(ctx)
	platform.InitAuth()

	// Start GDPR purge worker — scans user_deletion_requests hourly for
	// rows that have aged past their purge_at and cascades the permanent
	// delete across local DB + Logto.
	accounts.StartGDPRPurgeWorker(ctx)

	// Ends cardless Unlimited trials that ran out (v1.9.0).
	billing.StartTrialExpiryWorker(ctx)

	// Writes the per-day request counters the middleware folds in memory, and
	// prunes them past a year (REL-271). Nothing per-request is ever stored.
	platform.StartUsageFlusher(ctx)

	// Samples the live desktop presence index once a minute for the peak
	// concurrency figure (SCROLLR-210). Every replica samples; the upsert
	// keeps the maximum, so no leader is needed.
	accounts.StartPresenceSampler(ctx)

	// Periodic prune of the Stripe webhook idempotency table. Long-lived
	// pods otherwise grow this table unboundedly between restarts.
	platform.StartWebhookEventsPruner(ctx)

	// RSS auto-cleanup janitor (moved in-process with the rss fold,
	// ADR-0002 REL-16). Redis-locked so only one replica sweeps.
	ingestread.StartRSSJanitor(ctx)

	// Keeps the expensive admin reports warm on a schedule, one replica per
	// cycle (SCROLLR-335). ADMIN_WARMER=off disables it.
	admin.StartCacheWarmer(ctx)

	// Register Discord slash commands (idempotent on every boot when
	// configured). No-op if Discord env vars aren't set.
	support.RegisterDiscordSlashCommandsAtBoot(ctx)

	// Nightly re-sync of the support case DB from osTicket (REL-243).
	support.StartSupportCaseReconciler(ctx)

	// Morning digest of the support queue into its pinned Discord thread
	// (REL-245). No-op when Discord isn't configured.
	support.StartSupportDigest(ctx)

	// Sends the drafts whose hold has run out (REL-249). This is what makes
	// doing nothing the thing that answers a user, so it runs wherever the
	// support pipeline does.
	support.StartAutoSendSweeper(ctx)

	// Build and start the gateway server
	srv := core.NewServer()
	srv.Setup()

	// Start Fiber in a goroutine so we can listen for shutdown signals
	go func() {
		if err := srv.Listen(); err != nil {
			log.Printf("Server error: %v", err)
		}
	}()

	// Wait for termination signal
	quit := make(chan os.Signal, 1)
	signal.Notify(quit, os.Interrupt, syscall.SIGTERM)
	sig := <-quit
	log.Printf("Received signal %v, shutting down...", sig)

	// Cancel background workers
	cancel()

	// Gracefully shut down Fiber
	if err := srv.App.Shutdown(); err != nil {
		log.Printf("Error during server shutdown: %v", err)
	}

	log.Println("Scrollr API shut down gracefully")
}
