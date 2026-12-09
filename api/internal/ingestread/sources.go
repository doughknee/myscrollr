package ingestread

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/gofiber/fiber/v2"
)

// A localSource is a first-party widget data source served in-process by
// core instead of a proxied channel service (ADR-0002). Each fold
// (finance, sports, rss) registers one entry in localSources. Discovered
// channels whose name matches a local source are skipped by the /health
// and /dashboard aggregators so a still-registered legacy service can't
// double-report during the cutover window.
type localSource struct {
	// dashboard contributes this source's section(s) to /dashboard for
	// one user. Returned keys merge into DashboardResponse.Data.
	// An error means the source could not be read: LocalDashboard then omits
	// its keys instead of serving an empty section as if it were the truth.
	dashboard func(ctx context.Context, userSub string) (map[string]interface{}, error)

	// health reports the source's ingestion status for /health. The
	// string lands in HealthResponse.Services[name]; healthy=false marks
	// the whole response degraded — the same semantics the proxied
	// /internal/health probe had.
	health func(ctx context.Context) (status string, healthy bool)

	// invalidateUser drops the source's per-user caches after a channel
	// config change — for most sources the only live behavior of the
	// retired HTTP lifecycle contract (ADR-0002 Appendix A).
	invalidateUser func(userSub string)

	// lifecycle, when set, receives the full channel lifecycle event and
	// takes precedence over invalidateUser. Only rss needs it — its
	// lifecycle syncs the user's custom feeds into the polling-target
	// tables in addition to cache invalidation.
	lifecycle func(event, userSub string, config, oldConfig map[string]interface{}, enabled bool)
}

// localSources is keyed by data-source name (the values returned by
// DataSourceForWidget).
var LocalSources = map[string]localSource{
	"finance": financeSource,
	"sports":  sportsSource,
	"rss":     rssSource,
}

// LocalHealth reports each local source's ingestion status concurrently, keyed
// by source name. `healthy=false` on any entry means the aggregate /health
// response is degraded — the same semantics the proxied /internal/health
// probe had.
func LocalHealth(ctx context.Context) map[string]struct {
	Status  string
	Healthy bool
} {
	out := make(map[string]struct {
		Status  string
		Healthy bool
	}, len(LocalSources))
	var mu sync.Mutex
	var wg sync.WaitGroup
	for name, src := range LocalSources {
		if src.health == nil {
			continue
		}
		wg.Add(1)
		go func(sourceName string, probe func(context.Context) (string, bool)) {
			defer wg.Done()
			status, healthy := probe(ctx)
			mu.Lock()
			out[sourceName] = struct {
				Status  string
				Healthy bool
			}{status, healthy}
			mu.Unlock()
		}(name, src.health)
	}
	wg.Wait()
	return out
}

// LocalDashboard merges each enabled local source's /dashboard section for
// one user. `enabled` is keyed by source name. A source that cannot be read
// contributes nothing and is named in `failed`, so the caller can send what it
// has without caching it (RB-5).
func LocalDashboard(ctx context.Context, userSub string, enabled map[string]bool) (out map[string]interface{}, failed []string) {
	out = map[string]interface{}{}
	for name, src := range LocalSources {
		if src.dashboard == nil || !enabled[name] {
			continue
		}
		section, err := src.dashboard(ctx, userSub)
		if err != nil {
			log.Printf("[Dashboard] source %s unreadable for a user: %v", name, err)
			failed = append(failed, name)
			continue
		}
		for k, v := range section {
			out[k] = v
		}
	}
	return out, failed
}

// DispatchLifecycle delivers a widget lifecycle event to a local source,
// reporting whether the source was local (and therefore handled here).
// Most sources only need per-user cache invalidation — the one live
// behavior of the retired HTTP lifecycle contract (ADR-0002 Appendix A);
// rss provides a full hook because it also syncs custom feeds into the
// polling-target tables.
func DispatchLifecycle(source, event, userSub string, config, oldConfig map[string]interface{}, enabled *bool) bool {
	src, ok := LocalSources[source]
	if !ok {
		return false
	}
	if src.lifecycle != nil {
		enabledVal := false
		if enabled != nil {
			enabledVal = *enabled
		}
		src.lifecycle(event, userSub, config, oldConfig, enabledVal)
	} else if src.invalidateUser != nil {
		// Every event, "created" included. Dropping created here looked
		// safe -- a widget that did not exist cannot have a stale cache --
		// but the cache is keyed by USER, not by widget: a user who already
		// had sports_nfl holds a cache:sports:<sub> entry built from the
		// NFL-only league set. Adding sports_mls left that entry in place,
		// so the desktop's post-create refetch got a cache HIT with no MLS
		// games in it, and nothing refetched again (the query has a
		// staleTime and no interval). The widget stayed empty until some
		// unrelated add invalidated the key. rss was unaffected only
		// because it has its own lifecycle hook that already handled
		// "created".
		src.invalidateUser(userSub)
	}
	return true
}

// --- Ingestion-probe plumbing shared by local sources ---

// ingestionProbeTimeout is the HTTP timeout for probing a Rust ingestion
// service's health endpoint.
const ingestionProbeTimeout = 5 * time.Second

// maxHealthResponseBytes limits the body size read from internal health
// endpoints.
const maxHealthResponseBytes = 1 << 20 // 1 MB

// buildReadyURL returns the /health/ready endpoint on the given base URL.
// Idempotent for trailing slashes and pre-existing /health or /health/ready.
func buildReadyURL(baseURL string) string {
	url := strings.TrimSuffix(baseURL, "/")
	switch {
	case strings.HasSuffix(url, "/health/ready"):
		return url
	case strings.HasSuffix(url, "/health"):
		return url + "/ready"
	default:
		return url + "/health/ready"
	}
}

// ingestionReadyBody is the subset of a Rust ingester's /health/ready
// payload that core cares about. `polling_disabled` is set by the
// ReadinessGate (channels/{finance,sports}/service/src/init.rs) when the
// service intentionally never polls — the keyless local-dev path
// (SCROLLR-7). Unknown fields are ignored by json.Decode.
type ingestionReadyBody struct {
	PollingDisabled bool `json:"polling_disabled"`
}

// probeIngestion checks a Rust ingestion service's /health/ready endpoint
// and returns the HTTP status code it emitted (200 when ready, 503 when
// starting/failed/stale) plus whether the body reports polling
// intentionally disabled. An empty URL is a no-op returning (0, false, nil).
func probeIngestion(ctx context.Context, internalURL string) (int, bool, error) {
	if internalURL == "" {
		return 0, false, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, buildReadyURL(internalURL), nil)
	if err != nil {
		return 0, false, err
	}
	httpClient := &http.Client{Timeout: ingestionProbeTimeout}
	resp, err := httpClient.Do(req)
	if err != nil {
		return 0, false, err
	}
	defer resp.Body.Close()

	var body ingestionReadyBody
	// Best-effort decode: a malformed/empty body just leaves
	// PollingDisabled false, same as an ingester that predates this field.
	_ = json.NewDecoder(io.LimitReader(resp.Body, maxHealthResponseBytes)).Decode(&body)
	return resp.StatusCode, body.PollingDisabled, nil
}

// proxyIngestionHealth proxies a health check to an ingestion service URL.
// Used by the public /{source}/health endpoints so operators can curl the
// full Rust-side payload without having to exec into the cluster.
func proxyIngestionHealth(c *fiber.Ctx, internalURL string) error {
	if internalURL == "" {
		return c.Status(fiber.StatusServiceUnavailable).JSON(platform.ErrorResponse{
			Status: "unknown",
			Error:  "Internal URL not configured",
		})
	}

	httpClient := &http.Client{Timeout: ingestionProbeTimeout}
	resp, err := httpClient.Get(buildReadyURL(internalURL))
	if err != nil {
		return c.Status(fiber.StatusServiceUnavailable).JSON(platform.ErrorResponse{
			Status: "down",
			Error:  err.Error(),
		})
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxHealthResponseBytes))
	if err != nil {
		log.Printf("[Sources] Failed to read health response body: %v", err)
	}
	c.Set("Content-Type", "application/json")
	return c.Status(resp.StatusCode).Send(body)
}

// --- Small JSON cache helpers shared by local sources ---

// cacheGetRaw retrieves raw cached JSON bytes from Redis without decoding.
// Returns (bytes, true) on a usable hit.
func cacheGetRaw(ctx context.Context, key string) ([]byte, bool) {
	if platform.Rdb == nil {
		return nil, false
	}
	val, err := platform.Rdb.Get(ctx, key).Bytes()
	if err != nil || len(val) == 0 {
		return nil, false
	}
	return val, true
}

// cacheSetRaw stores pre-serialized JSON bytes in Redis with an expiration.
func cacheSetRaw(ctx context.Context, key string, data []byte, expiration time.Duration) {
	if platform.Rdb == nil {
		return
	}
	if err := platform.Rdb.Set(ctx, key, data, expiration).Err(); err != nil {
		log.Printf("[Sources] Failed to set cache for %s: %v", key, err)
	}
}

// cacheGetJSON retrieves and deserializes a value from Redis. Returns
// true on a usable hit.
func cacheGetJSON(ctx context.Context, key string, target interface{}) bool {
	if platform.Rdb == nil {
		return false
	}
	val, err := platform.Rdb.Get(ctx, key).Result()
	if err != nil {
		return false
	}
	return json.Unmarshal([]byte(val), target) == nil
}

// cacheSetJSON serializes and stores a value in Redis with an expiration.
func cacheSetJSON(ctx context.Context, key string, value interface{}, expiration time.Duration) {
	if platform.Rdb == nil {
		return
	}
	data, err := json.Marshal(value)
	if err != nil {
		log.Printf("[Sources] Failed to marshal cache data for %s: %v", key, err)
		return
	}
	cacheSetRaw(ctx, key, data, expiration)
}
