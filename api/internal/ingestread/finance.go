package ingestread

// The finance widget source, folded in from channels/finance/api per
// ADR-0002 (REL-14). Route shapes, cache keys, and response bodies are
// byte-identical to the proxied originals. The Rust ingester
// (channels/finance/service) is unchanged — it still polls TwelveData
// and writes trades/tracked_symbols; INTERNAL_FINANCE_URL points at it
// for health probes.

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/gofiber/fiber/v2"
	"golang.org/x/sync/singleflight"
)

var (
	financePublicGroup  singleflight.Group
	financeCatalogGroup singleflight.Group
)

const (
	// CacheKeyFinance is the Redis key for cached trade data (all trades).
	CacheKeyFinance = "cache:finance"

	// CacheKeyFinancePrefix is the Redis key prefix for per-user trade
	// caches. Must stay in sync with widgetUserCacheKeys (redis.go),
	// which invalidates these on CDC dispatch.
	CacheKeyFinancePrefix = "cache:finance:"

	// CacheKeyFinanceCatalog is the Redis key for the cached symbol catalog.
	CacheKeyFinanceCatalog = "cache:finance:catalog"

	// FinanceCacheTTL is how long trade data is cached.
	FinanceCacheTTL = 30 * time.Second

	// FinanceCatalogCacheTTL is how long the symbol catalog is cached.
	FinanceCatalogCacheTTL = 5 * time.Minute

	// enabledSymbolFilter hides symbols the ingester has retired.
	//
	// The ingester disables a symbol when the seed config stops listing it,
	// which is how a pair the data provider does not carry gets retired --
	// DAI/USD and TON/USD sat in the catalog for six weeks showing $0.00
	// because no quote ever arrived to overwrite the zero they were inserted
	// with. Disabling them upstream did nothing on its own; this join was
	// serving every row in `trades` regardless.
	//
	// COALESCE defaults to true: the join is a LEFT JOIN, so a trade with no
	// tracked_symbols row at all must still be served rather than silently
	// vanishing.
	enabledSymbolFilter = `WHERE COALESCE(ts.is_enabled, true)`

	// tradeColumns is the shared SELECT list for trade queries.
	// COALESCE guards against NULL columns for rows that have been
	// inserted but not yet updated by the Rust ingestion service.
	tradeColumns = `
			t.symbol,
			COALESCE(t.price, 0),
			COALESCE(t.previous_close, 0),
			COALESCE(t.price_change, 0),
			COALESCE(t.percentage_change, 0),
			COALESCE(t.direction, 'flat'),
			COALESCE(t.day_volume, 0),
			COALESCE(t.last_updated, t.created_at),
			COALESCE(ts.link, 'https://www.google.com/search?q=' || t.symbol || '+stock'),
			COALESCE(t.sparkline, '[]'::jsonb),
			COALESCE(t.day_low, 0),
			COALESCE(t.day_high, 0)`
)

// Trade represents a financial trade from the TwelveData ingestion service.
type Trade struct {
	Symbol           string    `json:"symbol"`
	Price            float64   `json:"price"`
	PreviousClose    float64   `json:"previous_close"`
	PriceChange      float64   `json:"price_change"`
	PercentageChange float64   `json:"percentage_change"`
	Direction        string    `json:"direction"`
	DayVolume        int64     `json:"day_volume"`
	LastUpdated      time.Time `json:"last_updated"`
	Link             string    `json:"link"`
	// Sparkline is the recent intraday close series, oldest first, written
	// daily by the finance ingester. Empty until the first fetch lands, and
	// empty for a symbol TwelveData has no bars for -- the client draws
	// nothing rather than inventing a shape.
	Sparkline []float64 `json:"sparkline"`
	// DayLow/DayHigh bound the chip's day-range rail. Zero means "not
	// fetched yet" -- the client renders an empty track rather than
	// collapsing the row, so chip height stays constant.
	DayLow  float64 `json:"day_low"`
	DayHigh float64 `json:"day_high"`
}

// TrackedSymbol represents a symbol entry from the catalog.
type TrackedSymbol struct {
	Symbol   string `json:"symbol"`
	Name     string `json:"name"`
	Category string `json:"category"`
}

var financeSource = localSource{
	dashboard:      financeDashboard,
	health:         financeHealth,
	invalidateUser: invalidateFinanceUserCache,
}

// RegisterFinanceRoutes mounts the finance routes natively on core.
// Registered before the dynamic proxy so they take priority over any
// still-registered finance-api during cutover.
func RegisterFinanceRoutes(app *fiber.App) {
	app.Get("/finance", platform.LogtoAuth, handleGetFinance)
	app.Get("/finance/public", handleGetFinance)
	app.Get("/finance/health", handleFinanceHealth)
	app.Get("/finance/symbols", handleGetSymbolCatalog)
}

// handleGetFinance returns the latest trades for every tracked symbol.
// Serves cached JSON bytes directly on a Redis hit to avoid decode+re-encode.
func handleGetFinance(c *fiber.Ctx) error {
	ctx := context.Background()
	if raw, ok := cacheGetRaw(ctx, CacheKeyFinance); ok {
		c.Set("X-Cache", "HIT")
		return c.Type("json").Send(raw)
	}
	trades, hit, err := PublicFinance(ctx)
	if err != nil {
		log.Printf("[Finance] getFinance query failed: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Internal server error",
		})
	}
	if hit {
		c.Set("X-Cache", "HIT")
	} else {
		c.Set("X-Cache", "MISS")
	}
	return c.JSON(trades)
}

// PublicFinance returns the payload behind GET /finance/public, along with
// whether it came from cache. Exported so HandlePublicFeed can aggregate it
// in-process: since ADR-0002 finance is a local source, not a discovered
// channel, so there is nothing to reach over HTTP.
func PublicFinance(ctx context.Context) (trades []Trade, cacheHit bool, err error) {
	if cacheGetJSON(ctx, CacheKeyFinance, &trades) {
		return trades, true, nil
	}
	val, err, _ := financePublicGroup.Do(CacheKeyFinance, func() (interface{}, error) {
		var cached []Trade
		if cacheGetJSON(ctx, CacheKeyFinance, &cached) {
			return cached, nil
		}
		loaded, qErr := queryTrades(ctx)
		if qErr != nil {
			return nil, qErr
		}
		cacheSetJSON(ctx, CacheKeyFinance, loaded, FinanceCacheTTL)
		return loaded, nil
	})
	if err != nil {
		return nil, false, err
	}
	return val.([]Trade), false, nil
}

// handleGetSymbolCatalog returns all enabled tracked symbols for the
// dashboard symbol browser.
func handleGetSymbolCatalog(c *fiber.Ctx) error {
	ctx := context.Background()
	if raw, ok := cacheGetRaw(ctx, CacheKeyFinanceCatalog); ok {
		c.Set("X-Cache", "HIT")
		return c.Type("json").Send(raw)
	}

	val, err, _ := financeCatalogGroup.Do(CacheKeyFinanceCatalog, func() (interface{}, error) {
		if raw, ok := cacheGetRaw(ctx, CacheKeyFinanceCatalog); ok {
			return raw, nil
		}
		rows, err := platform.DBPool.Query(ctx,
			"SELECT symbol, COALESCE(name, symbol), COALESCE(category, 'Other') FROM tracked_symbols WHERE is_enabled = true ORDER BY category, symbol")
		if err != nil {
			return nil, err
		}
		defer rows.Close()

		catalog := make([]TrackedSymbol, 0)
		for rows.Next() {
			var s TrackedSymbol
			if err := rows.Scan(&s.Symbol, &s.Name, &s.Category); err != nil {
				log.Printf("[Finance] Catalog scan error: %v", err)
				continue
			}
			catalog = append(catalog, s)
		}

		data, err := json.Marshal(catalog)
		if err != nil {
			return nil, err
		}
		cacheSetRaw(ctx, CacheKeyFinanceCatalog, data, FinanceCatalogCacheTTL)
		return data, nil
	})
	if err != nil {
		log.Printf("[Finance] Catalog query failed: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Failed to fetch symbol catalog",
		})
	}
	c.Set("X-Cache", "MISS")
	return c.Type("json").Send(val.([]byte))
}

// handleFinanceHealth proxies the Rust finance service's full health
// payload for operators.
func handleFinanceHealth(c *fiber.Ctx) error {
	return proxyIngestionHealth(c, os.Getenv("INTERNAL_FINANCE_URL"))
}

// financeHealth reports the finance ingestion status for /health. DB and
// Redis reachability are already covered by core's own top-level checks,
// so only the Rust service's readiness matters here. An unset
// INTERNAL_FINANCE_URL skips the probe (matches the retired finance-api
// behavior).
func financeHealth(ctx context.Context) (string, bool) {
	internalURL := os.Getenv("INTERNAL_FINANCE_URL")
	if internalURL == "" {
		return "healthy", true
	}
	code, pollingDisabled, err := probeIngestion(ctx, internalURL)
	if err != nil || code != http.StatusOK {
		return "down", false
	}
	if pollingDisabled {
		// Keyless local dev (SCROLLR-7): the ingester is intentionally not
		// polling and says so. Healthy, not degraded — just not moving.
		return "idle", true
	}
	return "healthy", true
}

// financeDashboard returns the "finance" dashboard section for a user:
// the latest trades for the symbols across their finance widgets.
func financeDashboard(ctx context.Context, userSub string) (map[string]interface{}, error) {
	cacheKey := CacheKeyFinancePrefix + userSub
	var trades []Trade
	if cacheGetJSON(ctx, cacheKey, &trades) {
		return map[string]interface{}{"finance": trades}, nil
	}

	symbols, err := getUserFinanceSymbols(ctx, userSub)
	if err != nil {
		return nil, err
	}
	if len(symbols) == 0 {
		return map[string]interface{}{"finance": []Trade{}}, nil
	}

	trades, err = queryTradesBySymbols(ctx, symbols)
	if err != nil {
		return nil, err
	}
	if trades == nil {
		trades = make([]Trade, 0)
	}

	cacheSetJSON(ctx, cacheKey, trades, FinanceCacheTTL)
	return map[string]interface{}{"finance": trades}, nil
}

// invalidateFinanceUserCache drops the per-user trades cache after a
// finance widget config change.
func invalidateFinanceUserCache(userSub string) {
	if err := platform.Rdb.Del(context.Background(), CacheKeyFinancePrefix+userSub).Err(); err != nil {
		log.Printf("[Finance] Failed to invalidate cache for %s: %v", userSub, err)
	}
}

// queryTrades fetches all trades.
func queryTrades(ctx context.Context) ([]Trade, error) {
	rows, err := platform.DBPool.Query(ctx, `
		SELECT `+tradeColumns+`
		FROM trades t
		LEFT JOIN tracked_symbols ts ON t.symbol = ts.symbol
		`+enabledSymbolFilter+`
		ORDER BY t.symbol ASC`)
	if err != nil {
		return nil, fmt.Errorf("finance query failed: %w", err)
	}
	defer rows.Close()

	trades := make([]Trade, 0)
	for rows.Next() {
		var t Trade
		if err := rows.Scan(&t.Symbol, &t.Price, &t.PreviousClose, &t.PriceChange, &t.PercentageChange, &t.Direction, &t.DayVolume, &t.LastUpdated, &t.Link, &t.Sparkline, &t.DayLow, &t.DayHigh); err != nil {
			log.Printf("[Finance] Row scan failed: %v", err)
			continue
		}
		trades = append(trades, t)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("finance query failed: %w", err)
	}

	return trades, nil
}

// queryTradesBySymbols fetches trades for a specific set of symbols.
func queryTradesBySymbols(ctx context.Context, symbols []string) ([]Trade, error) {
	if len(symbols) == 0 {
		return nil, nil
	}

	rows, err := platform.DBPool.Query(ctx, `
		SELECT `+tradeColumns+`
		FROM trades t
		LEFT JOIN tracked_symbols ts ON t.symbol = ts.symbol
		WHERE t.symbol = ANY($1)
		  AND COALESCE(ts.is_enabled, true)
		ORDER BY t.symbol ASC
	`, symbols)
	if err != nil {
		log.Printf("[Finance] Trades by symbols query failed: %v", err)
		return nil, err
	}
	defer rows.Close()

	trades := make([]Trade, 0)
	for rows.Next() {
		var t Trade
		if err := rows.Scan(&t.Symbol, &t.Price, &t.PreviousClose, &t.PriceChange, &t.PercentageChange, &t.Direction, &t.DayVolume, &t.LastUpdated, &t.Link, &t.Sparkline, &t.DayLow, &t.DayHigh); err != nil {
			log.Printf("[Finance] Row scan failed: %v", err)
			continue
		}
		trades = append(trades, t)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return trades, nil
}

// getUserFinanceSymbols unions the symbol lists across a user's finance
// widget channels (finance_stocks, finance_crypto, …; plus any legacy
// coarse 'finance' row).
func getUserFinanceSymbols(ctx context.Context, logtoSub string) ([]string, error) {
	rows, err := platform.DBPool.Query(ctx, `
		SELECT config FROM user_widgets
		WHERE logto_sub = $1
		  AND widget_type LIKE 'finance\_%'
	`, logtoSub)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	seen := make(map[string]bool)
	var symbols []string
	for rows.Next() {
		var configJSON []byte
		if err := rows.Scan(&configJSON); err != nil {
			continue
		}
		var config map[string]interface{}
		if err := json.Unmarshal(configJSON, &config); err != nil {
			continue
		}
		for _, s := range platform.ExtractStringArray(config, "symbols") {
			if !seen[s] {
				seen[s] = true
				symbols = append(symbols, s)
			}
		}
	}
	return symbols, rows.Err()
}
