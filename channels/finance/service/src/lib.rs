use std::{sync::Arc, time::{Duration, Instant}, fs};

use chrono::{Timelike, Utc};
use tokio::sync::watch;
use reqwest::Client;
use tokio::{sync::Mutex, time::{self, sleep}};
use crate::log::{error, info, warn};
use crate::database::{
    PgPool, insert_symbol, update_previous_close, update_trade, get_tracked_symbols,
    seed_tracked_symbols, get_symbols_without_exchange,
    update_symbol_exchange_link,
    update_sparkline,
    update_day_range,
    disable_unlisted_symbols,
};

use crate::{types::{FinanceHealth, FinanceState, QuoteResponse, TimeSeriesResponse, TrackedSymbolConfig, TwelveDataStocksResponse}, websocket::connect};

mod crypto_ws;
mod demand;
mod rest_poller;
pub mod types;
mod websocket;
pub mod log;
pub mod database;
pub mod init;

// Protect the handoff of a pair between providers. Hold only across the
// final coverage check, one SQL write and (for Coinbase) publication.
// Never hold while waiting for credits, upstream responses or a timer.
static PRICE_WRITES: Mutex<()> = Mutex::const_new(());

async fn store_rest(
    pool: &PgPool,
    covered: &watch::Receiver<Vec<String>>,
    mut rows: Vec<(String, database::Tick)>,
) -> anyhow::Result<()> {
    let _write = PRICE_WRITES.lock().await;
    rows.retain(|(symbol, _)| !covered.borrow().contains(symbol));
    if !rows.is_empty() {
        let applied = database::update_prices(pool, &rows).await?;
        anyhow::ensure!(applied.len() == rows.len(), "Missing trade rows");
    }
    Ok(())
}

pub async fn start_finance_services(
    pool: Arc<PgPool>,
    health_state: Arc<Mutex<FinanceHealth>>,
    readiness: Arc<init::ReadinessGate>,
) {
    info!("Starting finance service...");

    // Seed from JSON if database is empty, or update name/category for existing symbols
    let existing = get_tracked_symbols(pool.clone()).await;
    if let Ok(file_contents) = fs::read_to_string("./configs/subscriptions.json")
        && let Ok(entries) = serde_json::from_str::<Vec<TrackedSymbolConfig>>(&file_contents)
    {
        if existing.is_empty() {
            info!("Database tracked_symbols is empty, seeding from local config...");
        } else {
            info!("Syncing name/category metadata for tracked symbols...");
        }
        // Retire anything the config no longer lists. seed_tracked_symbols
        // only inserts and updates, so without this a symbol removed from
        // subscriptions.json stays in every existing database forever --
        // which is how DAI/USD and TON/USD sat in the catalog for six weeks
        // showing $0.00, TwelveData carrying neither pair.
        let active: Vec<String> = entries.iter().map(|e| e.symbol.clone()).collect();
        let _ = seed_tracked_symbols(pool.clone(), entries).await;
        let _ = disable_unlisted_symbols(pool.clone(), &active).await;
    }

    // Local dev has no TwelveData key by default. Mirror the sports ingester:
    // stay up, skip polling, and let core keep serving the symbols already in
    // Postgres. Seeding above still runs, so a fresh database gets its symbol
    // rows. Outside development `FinanceState::new` still exits via
    // `fatal_env`, so a real deploy cannot silently stop ingesting.
    if !should_poll(
        std::env::var("ENVIRONMENT").ok().as_deref(),
        std::env::var("TWELVEDATA_API_KEY").ok().as_deref(),
    ) {
        info!("TWELVEDATA_API_KEY not set; not polling. Existing database rows are still served.");
        // Tell the readiness gate this is by design (SCROLLR-7) so
        // /health/ready reports 200/idle instead of 503 forever — no poll
        // is ever coming in this path.
        readiness.mark_polling_disabled().await;
        return;
    }

    // Initialization with database-driven state
    let mut state = FinanceState::new(Arc::clone(&pool)).await;
    let demand_driven = health_state.lock().await.demand_driven;
    if demand_driven {
        // At cold start there is no last good demand snapshot. Keep the
        // enabled catalog on a query failure and retry on the next refresh.
        demand::refresh(&pool, &mut state.subscriptions).await;
    }
    let (publish, active) = tokio::sync::watch::channel(state.subscriptions.clone());
    initialize_symbols(state.clone()).await;
    
    let rest = rest_poller::enabled();
    let (publish_covered, covered) = watch::channel(Vec::new());
    if rest {
        tokio::spawn(crypto_ws::run(
            state.clone(), active.clone(), publish_covered, health_state.clone(),
        ));
    }

    if demand_driven {
        tokio::spawn(demand::run(state.clone(), publish));
    }

    // Spawn background task to verify/refresh exchange metadata every 24 hours
    let mut bg_state = state.clone();
    let metadata_symbols = active.clone();
    tokio::spawn(async move {
        loop {
            sleep(Duration::from_secs(86400)).await; // 24 hours
            info!("[ TwelveData ] Running background exchange metadata verification...");
            bg_state.subscriptions = if demand_driven {
                metadata_symbols.borrow().clone()
            } else {
                get_tracked_symbols(bg_state.pool.clone()).await
            };
            fetch_exchange_metadata(bg_state.clone(), true).await;
        }
    });

    // Spawn background task to refresh previous closes daily, shortly after
    // the US market closes. We target 21:30 UTC (~16:30 ET / 17:30 EDT), which
    // is comfortably after the 4:00pm ET close and after TwelveData's official
    // previous_close values have settled. Without this, previous_close only
    // refreshes when the pod restarts, causing the stale numbers users see.
    // Serialize warmups and daily quotes so a burst of additions cannot
    // double our REST request rate or delay the five-minute demand poll.
    let mut quotes = state.clone();
    let mut close_symbols = active.clone();
    let quote_coverage = covered.clone();
    tokio::spawn(async move {
        // A paced refresh may take minutes. Live ingestion must start immediately.
        let mut daily = time::Instant::now() + duration_until_next_utc(21, 30);
        update_all_previous_closes(&quotes, &quote_coverage).await;
        fetch_exchange_metadata(quotes.clone(), false).await;
        loop {
            let full_refresh = tokio::select! {
                _ = time::sleep_until(daily) => true,
                Ok(()) = close_symbols.changed(), if demand_driven => false,
            };
            // Account for additions even if a change coincides with the daily job.
            let next = close_symbols.borrow_and_update().clone();
            let previous = std::mem::replace(&mut quotes.subscriptions, next);
            let mut added = quotes.clone();
            added.subscriptions.retain(|s| !previous.contains(s));
            if full_refresh {
                info!("[ TwelveData ] Running daily previous close refresh...");
                update_all_previous_closes(&quotes, &quote_coverage).await;
                daily = time::Instant::now() + duration_until_next_utc(21, 30);
            } else if !added.subscriptions.is_empty() {
                // New symbols need a price even when their market is closed.
                update_all_previous_closes(&added, &quote_coverage).await;
            }
            if !added.subscriptions.is_empty() {
                fetch_exchange_metadata(added, false).await;
            }
        }
    });

    if rest {
        return rest_poller::run_with_clock(state, active, covered, health_state, Utc::now).await;
    }

    let mut attempt = 0u32;
    loop {
        let connected_at = Instant::now();
        match connect(active.clone(), state.api_key.clone(), state.client.clone(), pool.clone(), health_state.clone()).await {
            Ok(()) => {
                error!("WebSocket disconnected");
            }
            Err(e) => {
                // Surface connect() failures in the health payload so the
                // /health/ready response actually reflects the pod's state.
                // The previous version only logged to stderr, which meant
                // a pod stuck in a connect-fail loop looked fine to humans
                // scraping /health/ready.
                {
                    let mut h = health_state.lock().await;
                    h.error_count += 1;
                    h.last_error = Some(format!("{e:#}"));
                }
                error!("WebSocket connect failed: {e:#}");
            }
        }
        // A connection that stayed up for a while was healthy: start over at
        // the short delay. Quick drops and failed connects keep backing off.
        if connected_at.elapsed() >= RECONNECT_STABLE_AFTER {
            attempt = 0;
        }
        let delay = reconnect_delay(attempt, jitter_fraction());
        attempt = attempt.saturating_add(1);
        error!("Reconnecting to TwelveData in {}s (attempt {})", delay.as_secs(), attempt);
        sleep(delay).await;
    }
}

/// First reconnect delay; doubles per consecutive failure up to the cap.
const RECONNECT_BASE: Duration = Duration::from_secs(5);
/// The old flat delay, now only the ceiling.
const RECONNECT_CAP: Duration = Duration::from_secs(300);
/// A connection that lasted this long resets the backoff.
const RECONNECT_STABLE_AFTER: Duration = Duration::from_secs(60);

/// Delay before reconnect number `attempt` (0-based): exponential from
/// [`RECONNECT_BASE`], capped at [`RECONNECT_CAP`], then scaled by a jitter in
/// 50%..100% so replicas do not reconnect in lockstep. `jitter` is 0.0..=1.0.
pub(crate) fn reconnect_delay(attempt: u32, jitter: f64) -> Duration {
    let exp = RECONNECT_BASE.saturating_mul(1u32 << attempt.min(10));
    exp.min(RECONNECT_CAP).mul_f64(0.5 + 0.5 * jitter.clamp(0.0, 1.0))
}

/// Cheap jitter source: no RNG dependency, only needs to differ between pods.
fn jitter_fraction() -> f64 {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.subsec_nanos());
    f64::from(nanos % 1_000_000) / 1_000_000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconnect_delay_grows_then_caps_at_five_minutes() {
        let secs = |a| reconnect_delay(a, 1.0).as_secs();
        assert_eq!([secs(0), secs(1), secs(2), secs(3)], [5, 10, 20, 40]);
        assert_eq!(secs(6), 300);
        assert_eq!(secs(500), 300);
        // Jitter only shortens: 50%..100% of the step, never above the cap.
        assert_eq!(reconnect_delay(0, 0.0), Duration::from_millis(2500));
        assert!(reconnect_delay(30, 1.0) <= RECONNECT_CAP);
    }
}

async fn initialize_symbols(state: FinanceState) {
    info!("Ensuring symbols exist in trades table...");
    for symbol in state.subscriptions {
        let _ = insert_symbol(state.pool.clone(), symbol).await;
    }
    info!("[ TwelveData ] Symbol initialization complete")
}

/// Typed error returned by TwelveData REST helpers when upstream signals rate
/// limiting (HTTP 429 or TwelveData in-band code 429 / credit exhaustion).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RateLimitedError {
    pub retry_after: Option<Duration>,
    pub message: String,
}

impl std::fmt::Display for RateLimitedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.retry_after {
            Some(d) => write!(f, "{} (retry after {}s)", self.message, d.as_secs()),
            None => write!(f, "{}", self.message),
        }
    }
}

impl std::error::Error for RateLimitedError {}

/// Base delay when TwelveData rate-limits a REST batch without `Retry-After`.
const REST_RATE_LIMIT_BASE: Duration = Duration::from_secs(15);
/// Ceiling on REST rate-limit backoff (and `Retry-After` clamping).
const REST_RATE_LIMIT_CAP: Duration = Duration::from_secs(120);

/// Parse an HTTP `Retry-After` header (either integer delta-seconds or an
/// RFC 2822 / IMF-fixdate timestamp).
pub(crate) fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    let raw = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?.trim();
    if let Ok(secs) = raw.parse::<u64>() {
        return Some(Duration::from_secs(secs));
    }
    if let Ok(dt) = chrono::DateTime::parse_from_rfc2822(raw) {
        let delta = dt.with_timezone(&Utc).signed_duration_since(Utc::now());
        if delta.num_seconds() > 0 {
            return Some(Duration::from_secs(delta.num_seconds() as u64));
        }
    }
    None
}

/// Choose how long all REST requests pause after a rate-limited
/// batch: honor `Retry-After` when present (clamped to `REST_RATE_LIMIT_CAP`),
/// otherwise apply exponential backoff starting at `REST_RATE_LIMIT_BASE`.
pub(crate) fn rest_rate_limit_delay(streak: u32, retry_after: Option<Duration>) -> Duration {
    let exp = REST_RATE_LIMIT_BASE
        .saturating_mul(1u32 << streak.min(10))
        .min(REST_RATE_LIMIT_CAP);
    match retry_after {
        Some(ra) if !ra.is_zero() => ra.min(REST_RATE_LIMIT_CAP),
        _ => exp,
    }
}

fn is_twelvedata_rate_limit(code: u16, msg: &str) -> bool {
    if code == 429 {
        return true;
    }
    let lower = msg.to_ascii_lowercase();
    lower.contains("api credits") || lower.contains("rate limit") || lower.contains("too many requests")
}

async fn update_all_previous_closes(state: &FinanceState, covered: &watch::Receiver<Vec<String>>) {
    info!("Updating previous closes for {} symbols...", state.subscriptions.len());
    // Price baselines take priority over chart history on cold starts.
    let mut symbols = state.subscriptions.clone();
    symbols.sort_by_key(|s| !database::PUBLIC_SYMBOLS.contains(&s.as_str()));
    for symbol in &symbols {
        if covered.borrow().contains(symbol) {
            continue;
        }
        let quote = match get_quote(symbol.clone(), state.client.clone(), &state.api_key).await {
            Ok(quote) => quote,
            Err(e) => {
                warn!("TwelveData quote for {symbol}: {e}");
                continue;
            }
        };
        if let Err(e) = store_quote(state.pool.clone(), symbol, quote, covered).await {
            warn!("Storing quote for {symbol}: {e}");
        }
    }
    for symbol in symbols {
        match get_time_series(symbol.clone(), state.client.clone(), &state.api_key).await {
            Ok(points) => {
                if let Err(e) = update_sparkline(state.pool.clone(), symbol, points).await {
                    warn!("Storing sparkline: {e}");
                }
            }
            Err(e) => warn!("TwelveData sparkline for {symbol}: {e}"),
        }
    }
}

async fn store_quote(
    pool: Arc<PgPool>,
    symbol: &str,
    quote: QuoteResponse,
    covered: &watch::Receiver<Vec<String>>,
) -> anyhow::Result<()> {
    let pc = quote.previous_close_f64();
    let close = quote.close_f64();
    if rest_poller::enabled() {
        let tick = quote.tick().ok_or_else(|| anyhow::anyhow!("Empty quote"))?;
        return store_rest(&pool, covered, vec![(symbol.into(), tick)]).await;
    }
    if pc > 0.0 {
        update_previous_close(pool.clone(), symbol.into(), pc).await?;
    }
    update_day_range(pool.clone(), symbol.into(), quote.low_f64(), quote.high_f64()).await?;
    if close > 0.0 {
        let change = quote.change_f64();
        let volume = quote.volume.as_deref().and_then(|s| s.parse().ok());
        update_trade(
            pool, symbol.into(), close, change, quote.percent_change_f64(),
            if change >= 0.0 { "up" } else { "down" }, volume,
        ).await?;
    }
    Ok(())
}

/// Returns the `Duration` until the next occurrence of `hour:minute` UTC.
/// If the target time has already passed today, returns the duration until
/// that time tomorrow.
fn duration_until_next_utc(hour: u32, minute: u32) -> Duration {
    let now = Utc::now();
    let target_secs_of_day = (hour * 3600 + minute * 60) as i64;
    let now_secs_of_day =
        (now.hour() * 3600 + now.minute() * 60 + now.second()) as i64;
    let mut delta = target_secs_of_day - now_secs_of_day;
    if delta <= 0 {
        delta += 86_400;
    }
    Duration::from_secs(delta as u64)
}

fn rest_base() -> String {
    std::env::var("TWELVEDATA_REST_URL")
        .unwrap_or_else(|_| "https://api.twelvedata.com".to_string())
        .trim_end_matches('/').to_owned()
}

pub(crate) async fn get_quote(symbol: String, client: Arc<Client>, api_key: &str) -> anyhow::Result<QuoteResponse> {
    get_quote_from_base(&rest_poller::CREDITS, &rest_base(), symbol, client, api_key).await
}

async fn get_quote_from_base(
    credits: &rest_poller::Credits,
    rest_base: &str,
    symbol: String,
    client: Arc<Client>,
    api_key: &str,
) -> anyhow::Result<QuoteResponse> {
    let request = client.get(format!("{rest_base}/quote"))
        .query(&[("symbol", symbol.as_str()), ("apikey", api_key)]);
    let data: QuoteResponse = serde_json::from_value(credits.single(request).await?)?;
    if data.is_error() {
        let code = data.code.unwrap_or(0);
        anyhow::bail!("TwelveData API error {code} for {symbol}");
    }
    Ok(data)
}

/// Number of bars requested per symbol for the sparkline.
///
/// 30 bars at 15-minute spacing covers a full 6.5-hour US session with a
/// little margin, and stays small enough that 500 of these fit comfortably
/// in one jsonb column each.
const SPARKLINE_POINTS: usize = 30;
const SPARKLINE_INTERVAL: &str = "15min";

/// Fetch the recent intraday closes for one symbol, oldest first.
pub(crate) async fn get_time_series(
    symbol: String,
    client: Arc<Client>,
    api_key: &str,
) -> anyhow::Result<Vec<f64>> {
    get_time_series_from_base(&rest_poller::CREDITS, &rest_base(), symbol, client, api_key).await
}

async fn get_time_series_from_base(
    credits: &rest_poller::Credits,
    rest_base: &str,
    symbol: String,
    client: Arc<Client>,
    api_key: &str,
) -> anyhow::Result<Vec<f64>> {
    let request = client.get(format!("{rest_base}/time_series"))
        .query(&[("symbol", symbol.as_str()), ("apikey", api_key), ("interval", SPARKLINE_INTERVAL), ("outputsize", &SPARKLINE_POINTS.to_string())]);
    let data: TimeSeriesResponse = serde_json::from_value(credits.single(request).await?)?;
    if data.is_error() {
        let code = data.code.unwrap_or(0);
        anyhow::bail!("TwelveData API error {code} for {symbol}");
    }
    Ok(data.closes_oldest_first())
}

// =============================================================================
// Exchange Metadata
// =============================================================================

/// Generates a Google Finance URL for a symbol.
/// - Crypto (contains '/'): BTC/USD -> https://www.google.com/finance/quote/BTC-USD
/// - Stock with exchange: AAPL + NASDAQ -> https://www.google.com/finance/quote/AAPL:NASDAQ
/// - Fallback: https://www.google.com/search?q=SYMBOL+stock
fn generate_google_finance_link(symbol: &str, exchange: Option<&str>) -> String {
    if symbol.contains('/') {
        // Crypto: BTC/USD -> BTC-USD
        let cleaned = symbol.replace('/', "-");
        format!("https://www.google.com/finance/quote/{}", cleaned)
    } else if let Some(ex) = exchange {
        // Stock with exchange
        format!("https://www.google.com/finance/quote/{}:{}", symbol, ex)
    } else {
        // Fallback: Google search
        format!("https://www.google.com/search?q={}+stock", symbol)
    }
}

fn stock_exchange(symbol: &str, data: TwelveDataStocksResponse) -> anyhow::Result<Option<String>> {
    anyhow::ensure!(data.status == "ok", "Unsuccessful stock lookup");
    Ok(data.data.into_iter()
        .find(|row| row.symbol == symbol && !row.exchange.trim().is_empty())
        .map(|row| row.exchange))
}

/// Startup and new demand only need missing links. The daily pass
/// verifies existing rows too. A failed lookup must not clear good metadata.
async fn fetch_exchange_metadata(state: FinanceState, verify: bool) {
    let symbols = if verify {
        state.subscriptions
    } else {
        let mut missing = get_symbols_without_exchange(state.pool.clone()).await;
        missing.retain(|s| state.subscriptions.contains(s));
        missing
    };
    for symbol in symbols {
        let exchange = if symbol.contains('/') {
            None
        } else {
            let request = state.client.get(format!("{}/stocks", rest_base())).query(&[
                ("symbol", symbol.as_str()), ("country", "United States"), ("apikey", &state.api_key),
            ]);
            let result = rest_poller::CREDITS.single(request).await
                .and_then(|v| stock_exchange(&symbol, serde_json::from_value(v)?));
            match result {
                Ok(exchange) => exchange,
                Err(e) => {
                    warn!("TwelveData metadata for {symbol}: {e}");
                    continue;
                }
            }
        };
        let link = generate_google_finance_link(&symbol, exchange.as_deref());
        if let Err(e) = update_symbol_exchange_link(
            state.pool.clone(), &symbol, exchange.as_deref(), &link,
        ).await {
            warn!("Storing metadata for {symbol}: {e}");
        }
    }
}

#[cfg(test)]
mod metadata_tests {
    use super::*;

    #[test]
    fn etf_without_a_stock_match_gets_a_search_link_but_errors_are_not_cached() {
        let response = serde_json::from_str(
            r#"{"status":"ok","data":[{"symbol":"VOOG","exchange":"NYSE"}]}"#,
        ).unwrap();
        let exchange = stock_exchange("VOO", response).unwrap();
        assert_eq!(exchange, None);
        assert_eq!(
            generate_google_finance_link("VOO", exchange.as_deref()),
            "https://www.google.com/search?q=VOO+stock"
        );
        let error = serde_json::from_str(r#"{"status":"error","data":[]}"#).unwrap();
        assert!(stock_exchange("VOO", error).is_err());
    }

    #[tokio::test]
    async fn cached_etf_skips_startup_and_can_be_upgraded_by_daily_verification() {
        let Ok(url) = std::env::var("TEST_DATABASE_URL") else { return };
        let pool = Arc::new(sqlx::postgres::PgPoolOptions::new()
            .max_connections(1).connect(&url).await.unwrap());
        sqlx::raw_sql("CREATE TEMP TABLE tracked_symbols (
            symbol varchar(30), exchange varchar(20), link varchar(255), is_enabled boolean
        ); INSERT INTO tracked_symbols VALUES ('VOO', NULL, NULL, true)")
            .execute(&*pool).await.unwrap();
        assert_eq!(get_symbols_without_exchange(pool.clone()).await, ["VOO"]);
        let fallback = generate_google_finance_link("VOO", None);
        update_symbol_exchange_link(pool.clone(), "VOO", None, &fallback).await.unwrap();
        assert!(get_symbols_without_exchange(pool.clone()).await.is_empty());
        let read = "SELECT exchange, link FROM tracked_symbols WHERE symbol = 'VOO'";
        let cached: (Option<String>, String) = sqlx::query_as(read).fetch_one(&*pool).await.unwrap();
        assert_eq!(cached, (None, fallback.clone()));
        let direct = generate_google_finance_link("VOO", Some("NYSEARCA"));
        update_symbol_exchange_link(pool.clone(), "VOO", Some("NYSEARCA"), &direct).await.unwrap();
        update_symbol_exchange_link(pool.clone(), "VOO", None, &fallback).await.unwrap();
        let verified: (String, String) = sqlx::query_as(read).fetch_one(&*pool).await.unwrap();
        assert_eq!(verified, ("NYSEARCA".into(), direct));
    }
}

/// Whether this process should poll TwelveData.
///
/// Extracted from `run` so it can be tested. Local dev deliberately runs with
/// a blank key: the service stays up, skips polling, and serves whatever
/// `make seed` put in Postgres. That promise is written in the generated
/// `channels/finance/.env` and in docs/LOCAL_SETUP.md, and it has been broken
/// before — the service used to require the key and exit, so a fresh checkout
/// could not boot (67c8d68e).
///
/// The other half matters just as much: OUTSIDE development a blank key must
/// NOT be tolerated, or a misconfigured production deploy would silently stop
/// ingesting while looking healthy.
pub fn should_poll(environment: Option<&str>, api_key: Option<&str>) -> bool {
    let have_key = api_key.map(|k| !k.trim().is_empty()).unwrap_or(false);
    if have_key {
        return true;
    }
    // No key: only development is allowed to carry on without one.
    environment != Some("development")
}

#[cfg(test)]
mod keyless_tests {
    use super::should_poll;

    #[tokio::test]
    async fn request_failures_do_not_include_api_keys() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let client = std::sync::Arc::new(reqwest::Client::builder()
            .proxy(reqwest::Proxy::all(proxy).unwrap())
            .timeout(std::time::Duration::from_secs(2)).build().unwrap());
        let key = "SYNTHETIC_SECRET_MUST_NOT_APPEAR";
        let quote = super::get_quote("AAPL".into(), client.clone(), key).await.unwrap_err();
        let series = super::get_time_series("AAPL".into(), client, key).await.unwrap_err();
        for error in [quote, series] {
            assert!(!format!("{error:#?}").contains(key));
            assert!(!format!("{error:#}").contains("apikey="));
        }
    }

    #[test]
    fn development_without_a_key_does_not_poll() {
        assert!(!should_poll(Some("development"), None));
        assert!(!should_poll(Some("development"), Some("")));
        assert!(!should_poll(Some("development"), Some("   ")));
    }

    #[test]
    fn development_with_a_key_still_polls() {
        assert!(should_poll(Some("development"), Some("real-key")));
    }

    #[test]
    fn production_without_a_key_must_not_be_tolerated() {
        // Reaching polling with no key is what makes the caller fatal out.
        // Silently skipping here would mean a production deploy stops
        // ingesting and still reports itself healthy.
        assert!(should_poll(Some("production"), None));
        assert!(should_poll(Some("production"), Some("")));
    }

    #[test]
    fn unset_environment_fails_closed() {
        assert!(should_poll(None, None));
    }
}

#[cfg(test)]
mod rate_limit_tests {
    use super::*;
    use axum::{Router, http::{HeaderMap, StatusCode}, routing::get};

    #[test]
    fn parse_retry_after_handles_seconds_and_invalid_values() {
        let mut headers = reqwest::header::HeaderMap::new();
        assert_eq!(parse_retry_after(&headers), None);

        headers.insert(reqwest::header::RETRY_AFTER, "42".parse().unwrap());
        assert_eq!(parse_retry_after(&headers), Some(Duration::from_secs(42)));

        headers.insert(reqwest::header::RETRY_AFTER, "not-a-number".parse().unwrap());
        assert_eq!(parse_retry_after(&headers), None);
    }

    #[test]
    fn rest_rate_limit_delay_honors_retry_after_and_backs_off_exponentially() {
        assert_eq!(rest_rate_limit_delay(0, None), Duration::from_secs(15));
        assert_eq!(rest_rate_limit_delay(1, None), Duration::from_secs(30));
        assert_eq!(rest_rate_limit_delay(2, None), Duration::from_secs(60));
        assert_eq!(rest_rate_limit_delay(3, None), Duration::from_secs(120));
        assert_eq!(rest_rate_limit_delay(20, None), Duration::from_secs(120));

        // Explicit Retry-After overrides exponential step (clamped to cap).
        assert_eq!(
            rest_rate_limit_delay(0, Some(Duration::from_secs(45))),
            Duration::from_secs(45)
        );
        assert_eq!(
            rest_rate_limit_delay(0, Some(Duration::from_secs(999))),
            REST_RATE_LIMIT_CAP
        );
    }

    #[tokio::test]
    async fn get_quote_and_time_series_detect_http_429_and_in_band_rate_limit() {
        let app = Router::new()
            .route("/http429/quote", get(|| async {
                let mut h = HeaderMap::new();
                h.insert("retry-after", "37".parse().unwrap());
                (StatusCode::TOO_MANY_REQUESTS, h, "slow down")
            }))
            .route("/http429/time_series", get(|| async {
                let mut h = HeaderMap::new();
                h.insert("retry-after", "25".parse().unwrap());
                (StatusCode::TOO_MANY_REQUESTS, h, "slow down")
            }))
            .route("/inband/quote", get(|| async {
                (
                    StatusCode::OK,
                    r#"{"code":429,"message":"You have run out of API credits for the current minute.","status":"error"}"#,
                )
            }))
            .route("/inband/time_series", get(|| async {
                (
                    StatusCode::OK,
                    r#"{"code":429,"message":"Too many requests","status":"error"}"#,
                )
            }));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let client = Arc::new(Client::new());
        let key = "SECRET_KEY_MUST_NOT_LEAK";

        let err = get_quote_from_base(&rest_poller::Credits::new(45, Duration::ZERO), &format!("{base}/http429"), "AAPL".into(), client.clone(), key)
            .await
            .unwrap_err();
        let rl = err.downcast_ref::<RateLimitedError>().expect("HTTP 429 must be RateLimitedError");
        assert_eq!(rl.retry_after, Some(Duration::from_secs(37)));
        assert!(!format!("{err:#}").contains(key));

        let err = get_time_series_from_base(&rest_poller::Credits::new(45, Duration::ZERO), &format!("{base}/http429"), "AAPL".into(), client.clone(), key)
            .await
            .unwrap_err();
        let rl = err.downcast_ref::<RateLimitedError>().expect("HTTP 429 must be RateLimitedError");
        assert_eq!(rl.retry_after, Some(Duration::from_secs(25)));
        assert!(!format!("{err:#}").contains(key));

        let err = get_quote_from_base(&rest_poller::Credits::new(45, Duration::ZERO), &format!("{base}/inband"), "AAPL".into(), client.clone(), key)
            .await
            .unwrap_err();
        assert!(err.downcast_ref::<RateLimitedError>().is_some(), "in-band 429 must be RateLimitedError");

        let err = get_time_series_from_base(&rest_poller::Credits::new(45, Duration::ZERO), &format!("{base}/inband"), "AAPL".into(), client, key)
            .await
            .unwrap_err();
        assert!(err.downcast_ref::<RateLimitedError>().is_some(), "in-band 429 must be RateLimitedError");
    }
}
