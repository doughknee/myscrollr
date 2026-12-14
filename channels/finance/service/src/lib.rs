use std::{sync::Arc, time::{Duration, Instant}, fs};

use chrono::{Timelike, Utc};
use futures_util::future::join_all;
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

mod demand;
pub mod types;
mod websocket;
pub mod log;
pub mod database;
pub mod init;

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
    
    // Fetch exchange metadata for symbols that don't have it yet
    fetch_exchange_metadata(state.clone()).await;
    
    update_all_previous_closes(state.clone()).await;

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
            verify_exchange_metadata(bg_state.clone()).await;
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
    tokio::spawn(async move {
        let mut daily = time::Instant::now() + duration_until_next_utc(21, 30);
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
            if !added.subscriptions.is_empty() {
                fetch_exchange_metadata(added.clone()).await;
            }
            if full_refresh {
                info!("[ TwelveData ] Running daily previous close refresh...");
                update_all_previous_closes(quotes.clone()).await;
                daily = time::Instant::now() + duration_until_next_utc(21, 30);
            } else if !added.subscriptions.is_empty() {
                // New symbols need a price even when their market is closed.
                update_all_previous_closes(added).await;
            }
        }
    });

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

/// Choose how long `update_all_previous_closes` pauses after a rate-limited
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

fn rate_limited_retry_after(err: &anyhow::Error) -> Option<Option<Duration>> {
    err.downcast_ref::<RateLimitedError>().map(|e| e.retry_after)
}

pub async fn update_all_previous_closes(state: FinanceState) {
    info!("Updating previous closes for {} symbols...", state.subscriptions.len());

    // TwelveData Pro tier: 610 API credits/min, 500 WS symbols.
    //
    // Each symbol now costs TWO requests, not one: a /quote (price, previous
    // close, day high/low) and a /time_series (the sparkline series). At the
    // old batch of 8 that is 16 requests per second — 960/min, comfortably
    // over the ceiling. Halved to 4 so the rate is unchanged at 8 req/s
    // (480/min), which is what this pacing was tuned for.
    //
    // The cost is wall-clock: ~500 symbols now take about 125s instead of
    // 63s. This runs once a day after close, so that is free.
    //
    // If a third per-symbol request is ever added here, halve this again —
    // the June 2026 api-football exhaustion was exactly this, a multiplier
    // added to a batched loop without redoing the arithmetic.
    let batch_size = 4;
    let mut rate_limit_streak: u32 = 0;

    for batch in state.subscriptions.chunks(batch_size) {
        time::sleep(Duration::from_millis(1_000)).await;
        let futures: Vec<_> = batch.iter().map(|symbol| {
            let client = state.client.clone();
            let api_key = state.api_key.clone();
            let pool = &state.pool;
            async move {
                // Fetch the sparkline series alongside the quote. Same
                // symbol, same batch, same pacing -- one extra credit each,
                // once a day. A failure here must not cost the quote: the
                // price is the point of this job, the sparkline is garnish —
                // unless TwelveData explicitly rate-limited us, in which case
                // skip the follow-up quote immediately so we stop hammering it.
                match get_time_series(symbol.to_string(), client.clone(), &api_key).await {
                    Ok(points) if !points.is_empty() => {
                        let _ = update_sparkline(pool.clone(), symbol.to_string(), points).await;
                    }
                    Ok(_) => {}
                    Err(e) => {
                        warn!("[ TwelveData ] Sparkline error for {}: {e}", symbol);
                        if let Some(retry_after) = rate_limited_retry_after(&e) {
                            return Some(retry_after);
                        }
                    }
                }

                let quote_response = get_quote(symbol.to_string(), client, &api_key).await;
                match quote_response {
                    Ok(quote) => {
                        let pc = quote.previous_close_f64();
                        if pc > 0.0 {
                            let _ = update_previous_close(pool.clone(), symbol.to_string(), pc).await;
                        }

                        // Session range for the chip's day-range rail. Rides
                        // along on this quote, so it costs nothing extra.
                        let _ = update_day_range(
                            pool.clone(),
                            symbol.to_string(),
                            quote.low_f64(),
                            quote.high_f64(),
                        )
                        .await;

                        let close = quote.close_f64();
                        if close > 0.0 {
                            let change = quote.change_f64();
                            let pct = quote.percent_change_f64();
                            let direction = if change >= 0.0 { "up" } else { "down" };
                            let _ = update_trade(
                                pool.clone(),
                                symbol.to_string(),
                                close,
                                change,
                                pct,
                                direction,
                                None,
                            ).await;
                        } else {
                            warn!("[ TwelveData ] Skipping price update for {}: close is 0", symbol);
                        }
                        None
                    }
                    Err(e) => {
                        warn!("[ TwelveData ] Quote Error for {}: {e}", symbol);
                        rate_limited_retry_after(&e)
                    }
                }
            }
        }).collect();
        let outcomes = join_all(futures).await;
        let rate_limits: Vec<Option<Duration>> = outcomes.into_iter().flatten().collect();
        if rate_limits.is_empty() {
            rate_limit_streak = 0;
        } else {
            let retry_after = rate_limits.into_iter().flatten().max();
            let delay = rest_rate_limit_delay(rate_limit_streak, retry_after);
            rate_limit_streak = rate_limit_streak.saturating_add(1);
            warn!(
                "[ TwelveData ] Rate limited during previous-closes refresh; backing off {}s (streak {})",
                delay.as_secs(),
                rate_limit_streak
            );
            time::sleep(delay).await;
        }
    }
    info!("[ TwelveData ] Previous closes update complete.");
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

pub(crate) async fn get_quote(symbol: String, client: Arc<Client>, api_key: &str) -> anyhow::Result<QuoteResponse> {
    let rest_base = std::env::var("TWELVEDATA_REST_URL")
        .unwrap_or_else(|_| "https://api.twelvedata.com".to_string());
    get_quote_from_base(&rest_base, symbol, client, api_key).await
}

async fn get_quote_from_base(
    rest_base: &str,
    symbol: String,
    client: Arc<Client>,
    api_key: &str,
) -> anyhow::Result<QuoteResponse> {
    let url = format!(
        "{}/quote?symbol={}&apikey={}",
        rest_base.trim_end_matches('/'), symbol, api_key
    );
    let resp = client.get(&url).send().await.map_err(reqwest::Error::without_url)?;
    let status = resp.status();
    let retry_after = parse_retry_after(resp.headers());
    let response = resp.text().await.map_err(reqwest::Error::without_url)?;
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(anyhow::Error::new(RateLimitedError {
            retry_after,
            message: format!("TwelveData HTTP 429 for {symbol}"),
        }));
    }
    let data: QuoteResponse = serde_json::from_str(&response).map_err(|e| {
        if !status.is_success() {
            anyhow::anyhow!("TwelveData HTTP {status} for {symbol}")
        } else {
            anyhow::Error::new(e)
        }
    })?;
    if data.is_error() {
        let msg = data.message.as_deref().unwrap_or("unknown error");
        let code = data.code.unwrap_or(0);
        if is_twelvedata_rate_limit(code, msg) {
            return Err(anyhow::Error::new(RateLimitedError {
                retry_after,
                message: format!("TwelveData API error {code}: {msg}"),
            }));
        }
        anyhow::bail!("TwelveData API error {code}: {msg}");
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
///
/// Costs the same one API credit as the `/quote` call it runs beside, which
/// is why it lives in the existing daily batch rather than getting a loop of
/// its own — that loop is already paced for the 610 credits/min ceiling.
pub(crate) async fn get_time_series(
    symbol: String,
    client: Arc<Client>,
    api_key: &str,
) -> anyhow::Result<Vec<f64>> {
    let rest_base = std::env::var("TWELVEDATA_REST_URL")
        .unwrap_or_else(|_| "https://api.twelvedata.com".to_string());
    get_time_series_from_base(&rest_base, symbol, client, api_key).await
}

async fn get_time_series_from_base(
    rest_base: &str,
    symbol: String,
    client: Arc<Client>,
    api_key: &str,
) -> anyhow::Result<Vec<f64>> {
    let url = format!(
        "{}/time_series?symbol={}&interval={}&outputsize={}&apikey={}",
        rest_base.trim_end_matches('/'), symbol, SPARKLINE_INTERVAL, SPARKLINE_POINTS, api_key
    );
    let resp = client.get(&url).send().await.map_err(reqwest::Error::without_url)?;
    let status = resp.status();
    let retry_after = parse_retry_after(resp.headers());
    let response = resp.text().await.map_err(reqwest::Error::without_url)?;
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(anyhow::Error::new(RateLimitedError {
            retry_after,
            message: format!("TwelveData HTTP 429 for {symbol}"),
        }));
    }
    let data: TimeSeriesResponse = serde_json::from_str(&response).map_err(|e| {
        if !status.is_success() {
            anyhow::anyhow!("TwelveData HTTP {status} for {symbol}")
        } else {
            anyhow::Error::new(e)
        }
    })?;
    if data.is_error() {
        let msg = data.message.as_deref().unwrap_or("unknown error");
        let code = data.code.unwrap_or(0);
        if is_twelvedata_rate_limit(code, msg) {
            return Err(anyhow::Error::new(RateLimitedError {
                retry_after,
                message: format!("TwelveData API error {code}: {msg}"),
            }));
        }
        anyhow::bail!("TwelveData API error {code}: {msg}");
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

/// Fetches exchange info from TwelveData /stocks endpoint for a single symbol.
/// Returns None if the symbol is not found (crypto, delisted, etc.)
async fn fetch_stock_exchange(
    symbol: &str,
    client: Arc<Client>,
    api_key: &str,
) -> Option<String> {
    let rest_base = std::env::var("TWELVEDATA_REST_URL")
        .unwrap_or_else(|_| "https://api.twelvedata.com".to_string());
    
    // Must include country=United States to get US exchanges (otherwise returns first alphabetical)
    let url = format!(
        "{}/stocks?symbol={}&country=United%20States&apikey={}",
        rest_base, symbol, api_key
    );
    
    match client.get(&url).send().await {
        Ok(resp) => match resp.text().await {
            Ok(text) => {
                match serde_json::from_str::<TwelveDataStocksResponse>(&text) {
                    Ok(data) if !data.data.is_empty() => {
                        Some(data.data[0].exchange.clone())
                    }
                    _ => None,
                }
            }
            Err(_) => None,
        },
        Err(_) => None,
    }
}

/// Fetches exchange metadata for symbols that don't have it yet.
/// Called at startup - fast path if all symbols already have exchange data.
async fn fetch_exchange_metadata(state: FinanceState) {
    let mut symbols = get_symbols_without_exchange(state.pool.clone()).await;
    symbols.retain(|s| state.subscriptions.contains(s));
    
    if symbols.is_empty() {
        info!("[ TwelveData ] All symbols already have exchange metadata.");
        return;
    }
    
    info!("[ TwelveData ] Fetching exchange metadata for {} symbols...", symbols.len());
    
    // Batch 50 at a time with 5-second delays to stay well under 610 req/min limit
    let batch_size = 50;
    let mut processed = 0;
    
    for batch in symbols.chunks(batch_size) {
        let futures: Vec<_> = batch.iter().map(|symbol| {
            let client = state.client.clone();
            let api_key = state.api_key.clone();
            let pool = state.pool.clone();
            let symbol = symbol.clone();
            
            async move {
                // Crypto symbols contain '/' - no need to call TwelveData
                let (exchange, link) = if symbol.contains('/') {
                    let link = generate_google_finance_link(&symbol, None);
                    (None, link)
                } else {
                    // Stock - fetch exchange from TwelveData
                    let exchange = fetch_stock_exchange(&symbol, client, &api_key).await;
                    let link = generate_google_finance_link(&symbol, exchange.as_deref());
                    (exchange, link)
                };
                
                if let Err(e) = update_symbol_exchange_link(
                    pool,
                    &symbol,
                    exchange.as_deref(),
                    &link,
                ).await {
                    warn!("[ TwelveData ] Failed to update exchange/link for {}: {}", symbol, e);
                }
            }
        }).collect();
        
        join_all(futures).await;
        processed += batch.len();
        
        // Only delay if there are more batches to process
        if processed < symbols.len() {
            time::sleep(Duration::from_secs(5)).await;
        }
    }
    
    info!("[ TwelveData ] Exchange metadata fetch complete for {} symbols.", symbols.len());
}

/// Background verification task - re-fetches exchange data for all symbols.
/// Runs every 24 hours to catch any changes or fix previous failures.
async fn verify_exchange_metadata(state: FinanceState) {
    let symbols = state.subscriptions;
    
    if symbols.is_empty() {
        return;
    }
    
    info!("[ TwelveData ] Verifying exchange metadata for {} symbols...", symbols.len());
    
    let batch_size = 50;
    let mut processed = 0;
    
    for batch in symbols.chunks(batch_size) {
        let futures: Vec<_> = batch.iter().map(|symbol| {
            let client = state.client.clone();
            let api_key = state.api_key.clone();
            let pool = state.pool.clone();
            let symbol = symbol.clone();
            
            async move {
                let (exchange, link) = if symbol.contains('/') {
                    let link = generate_google_finance_link(&symbol, None);
                    (None, link)
                } else {
                    let exchange = fetch_stock_exchange(&symbol, client, &api_key).await;
                    let link = generate_google_finance_link(&symbol, exchange.as_deref());
                    (exchange, link)
                };
                
                let _ = update_symbol_exchange_link(pool, &symbol, exchange.as_deref(), &link).await;
            }
        }).collect();
        
        join_all(futures).await;
        processed += batch.len();
        
        if processed < symbols.len() {
            time::sleep(Duration::from_secs(5)).await;
        }
    }
    
    info!("[ TwelveData ] Exchange metadata verification complete.");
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

        let err = get_quote_from_base(&format!("{base}/http429"), "AAPL".into(), client.clone(), key)
            .await
            .unwrap_err();
        let rl = err.downcast_ref::<RateLimitedError>().expect("HTTP 429 must be RateLimitedError");
        assert_eq!(rl.retry_after, Some(Duration::from_secs(37)));
        assert!(!format!("{err:#}").contains(key));

        let err = get_time_series_from_base(&format!("{base}/http429"), "AAPL".into(), client.clone(), key)
            .await
            .unwrap_err();
        let rl = err.downcast_ref::<RateLimitedError>().expect("HTTP 429 must be RateLimitedError");
        assert_eq!(rl.retry_after, Some(Duration::from_secs(25)));
        assert!(!format!("{err:#}").contains(key));

        let err = get_quote_from_base(&format!("{base}/inband"), "AAPL".into(), client.clone(), key)
            .await
            .unwrap_err();
        assert!(err.downcast_ref::<RateLimitedError>().is_some(), "in-band 429 must be RateLimitedError");

        let err = get_time_series_from_base(&format!("{base}/inband"), "AAPL".into(), client, key)
            .await
            .unwrap_err();
        assert!(err.downcast_ref::<RateLimitedError>().is_some(), "in-band 429 must be RateLimitedError");
    }
}
