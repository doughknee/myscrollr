use std::{env, time::Duration, sync::Arc};
use anyhow::{Context, Result};
use sqlx::postgres::PgPoolOptions;
pub use sqlx::PgPool;
use sqlx::{FromRow, query, query_as};
pub use chrono::Utc;

fn parse_db_max_conns(raw: Option<&str>) -> u32 {
    const DEFAULT: u32 = 20;
    let Some(raw) = raw else {
        return DEFAULT;
    };
    match raw.parse::<u32>() {
        Ok(n) if n > 0 => n,
        _ => {
            eprintln!("[DB] Invalid DB_MAX_CONNS, expected a positive integer. Using {DEFAULT}.");
            DEFAULT
        }
    }
}

pub async fn initialize_pool() -> Result<PgPool> {
    let max_conns = parse_db_max_conns(env::var("DB_MAX_CONNS").ok().as_deref());
    let pool_options = PgPoolOptions::new()
        // Share the database budget across pods. Keep one connection warm
        // and allow bursts to queue for up to 30s on small pools.
        .max_connections(max_conns)
        .min_connections(1)
        .acquire_timeout(Duration::from_secs(30))
        .idle_timeout(Duration::from_secs(30));

    let database_url = if let Ok(url) = env::var("DATABASE_URL") {
        let mut url = url.trim().trim_matches('"').trim_matches('\'').to_string();
        if url.starts_with("postgres:") && !url.starts_with("postgres://") {
            url = url.replacen("postgres:", "postgres://", 1);
        } else if url.starts_with("postgresql:") && !url.starts_with("postgresql://") {
            url = url.replacen("postgresql:", "postgresql://", 1);
        }
        url
    } else {
        let get_env_var = |key: &str| -> Result<String> {
            env::var(key).with_context(|| format!("Missing environment variable: {}", key))
        };

        let raw_host = get_env_var("DB_HOST")?;
        let port_str = get_env_var("DB_PORT")?;
        let user = get_env_var("DB_USER")?;
        let password = get_env_var("DB_PASSWORD")?;
        let database = get_env_var("DB_DATABASE")?;

        // Use the raw host as-is. Older code stripped a `db.` prefix as a
        // holdover from Supabase-era hostnames; that was silently rewriting
        // any legitimate host starting with `db.`, which is undefined
        // behaviour with no logging. If the host is wrong the operator
        // should see a connect failure, not magical rewriting.
        let port: u16 = port_str.parse().context("DB_PORT must be a valid u16 integer")?;

        format!("postgres://{}:{}@{}:{}/{}", user, password, raw_host, port, database)
    };

    eprintln!("[DB] Connecting to database...");
    let pool = tokio::time::timeout(
        Duration::from_secs(15),
        pool_options.connect(&database_url),
    )
    .await
    .map_err(|_| anyhow::anyhow!("Connection attempt timed out (15s)"))?
    .context("Failed to connect to the PostgreSQL database")?;
    eprintln!("[DB] Connected successfully");

    // No migrations here. core-api owns every shared table and runs the
    // single migration chain (VISION 4.3); this service is a pure writer.

    Ok(pool)
}

#[derive(FromRow, Clone, Debug)]
pub struct DatabaseTradeData {
    pub symbol: String, 
    pub price: f64, 
    pub previous_close: f64, 
    pub price_change: f64,
    pub percentage_change: f64,
    pub direction: String,
    pub day_volume: i64,
    pub last_updated: chrono::DateTime<Utc>
}

pub async fn get_tracked_symbols(pool: Arc<PgPool>) -> Vec<String> {
    let statement = "SELECT symbol FROM tracked_symbols WHERE is_enabled = TRUE";
    let res: Result<Vec<(String,)>, sqlx::Error> = async {
        let mut connection = pool.acquire().await?;
        let data = query_as(statement).fetch_all(&mut *connection).await?;
        Ok(data)
    }.await;

    match res {
        Ok(data) => data.into_iter().map(|(s,)| s).collect(),
        Err(e) => {
            log::error!("Failed to get tracked symbols: {}", e);
            Vec::new()
        }
    }
}

/// Keep the public and desktop page fills live even with no watchlists.
/// Mirrors publicFeedFill in core and POPULAR_SYMBOLS in the desktop selector.
pub(crate) const PUBLIC_SYMBOLS: &[&str] = &[
    "AAPL", "MSFT", "NVDA", "AMZN", "TSLA", "GOOGL", "META", "SPY", "QQQ", "AVGO",
    "NFLX", "AMD", "JPM", "V", "COST", "WMT", "DIS", "KO", "MA", "XOM",
    "BTC/USD", "ETH/USD", "SOL/USD", "XRP/USD", "DOGE/USD", "ADA/USD", "BNB/USD",
    "AVAX/USD", "LINK/USD", "DOT/USD", "LTC/USD", "SHIB/USD", "TRX/USD", "BCH/USD",
    "XLM/USD", "SUI/USD", "NEAR/USD", "UNI/USD", "ATOM/USD", "HBAR/USD",
];

/// Only catalog symbols can reach the provider. The lateral limit is per widget,
/// in saved order, before deduplication. Never modify the saved watchlist.
pub async fn get_demand_symbols(conn: &mut sqlx::PgConnection) -> Result<Vec<String>> {
    let symbols = sqlx::query_scalar::<_, String>(
        r#"
        SELECT symbol FROM tracked_symbols
        WHERE is_enabled AND (symbol = ANY($1) OR symbol IN (
            SELECT upper(btrim(item.value))
            FROM user_widgets w
            CROSS JOIN LATERAL (
                SELECT value FROM jsonb_array_elements_text(
                    CASE WHEN jsonb_typeof(w.config->'symbols') = 'array'
                         THEN w.config->'symbols' ELSE '[]'::jsonb END
                ) LIMIT 50
            ) item
            WHERE w.enabled AND w.widget_type IN ('finance_stocks', 'finance_crypto')
        ))
        ORDER BY symbol
        "#,
    )
    .bind(PUBLIC_SYMBOLS)
    .fetch_all(conn)
    .await
    .context("read watchlist demand")?;
    if symbols.is_empty() {
        log::warn!("No enabled public or watchlist symbols in the catalog");
    }
    Ok(symbols)
}

pub async fn seed_tracked_symbols(pool: Arc<PgPool>, symbols: Vec<crate::types::TrackedSymbolConfig>) -> Result<()> {
    let statement = "INSERT INTO tracked_symbols (symbol, name, category, exchange) VALUES ($1, $2, $3, $4) ON CONFLICT (symbol) DO UPDATE SET name = EXCLUDED.name, category = EXCLUDED.category, exchange = COALESCE(EXCLUDED.exchange, tracked_symbols.exchange)";
    let mut connection = pool.acquire().await?;
    for entry in symbols {
        query(statement)
            .bind(&entry.symbol)
            .bind(&entry.name)
            .bind(&entry.category)
            .bind(&entry.exchange)
            .execute(&mut *connection)
            .await?;
    }
    Ok(())
}

/// Disable tracked symbols that are no longer in the seed config.
///
/// `seed_tracked_symbols` only inserts and updates, so a symbol removed from
/// subscriptions.json lingers in every existing database forever. DAI/USD and
/// TON/USD sat there for six weeks showing $0.00 because TwelveData does not
/// carry either pair — a symbol search returns DAI/CAD and TONE/USD, both
/// different instruments — so no quote ever arrived to overwrite the zero.
///
/// Disabled rather than deleted: the row carries a user-visible name and
/// category, and a provider adding a pair later should be a config change
/// rather than a resurrection. Mirrors disable_stale_leagues in the sports
/// service.
pub async fn disable_unlisted_symbols(pool: Arc<PgPool>, active: &[String]) -> Result<()> {
    // An empty config almost certainly means a failed read, not "disable
    // everything". Refuse rather than blank the catalog.
    if active.is_empty() {
        return Ok(());
    }
    let statement = "UPDATE tracked_symbols SET is_enabled = false          WHERE symbol != ALL($1) AND is_enabled = true";
    let mut connection = pool.acquire().await?;
    query(statement).bind(active).execute(&mut *connection).await?;
    Ok(())
}

pub async fn insert_symbol(pool: Arc<PgPool>, symbol: String) -> Result<()> {
    let statement = "INSERT INTO trades (symbol, price, previous_close, price_change, percentage_change, direction) VALUES ($1, 0, 0, 0, 0, 'flat') ON CONFLICT (symbol) DO NOTHING";
    let mut connection = pool.acquire().await?;
    query(statement).bind(symbol).execute(&mut *connection).await?;
    Ok(())
}

pub async fn update_previous_close(pool: Arc<PgPool>, symbol: String, prev_close: f64) -> Result<()> {
    let statement = "UPDATE trades SET previous_close = $1 WHERE symbol = $2";
    let mut connection = pool.acquire().await?;
    query(statement).bind(prev_close).bind(symbol).execute(&mut *connection).await?;
    Ok(())
}

/// Store the intraday close series behind the chip sparkline.
///
/// Written whole, read whole. An empty series is skipped rather than stored
/// as `[]`: a symbol TwelveData has no bars for should keep whatever it had
/// yesterday instead of having its line blanked on a bad fetch.
pub async fn update_sparkline(pool: Arc<PgPool>, symbol: String, points: Vec<f64>) -> Result<()> {
    if points.is_empty() {
        return Ok(());
    }
    let statement = "UPDATE trades SET sparkline = $1 WHERE symbol = $2";
    let mut connection = pool.acquire().await?;
    let encoded = serde_json::to_value(&points)?;
    query(statement).bind(encoded).bind(symbol).execute(&mut *connection).await?;
    Ok(())
}

/// Seed the session range from a quote — authoritative, replaces what is there.
///
/// Only stores a sane pair. A zero or inverted range would make the rail's
/// denominator zero or negative and pin the marker to an end of the track.
pub async fn update_day_range(pool: Arc<PgPool>, symbol: String, low: f64, high: f64) -> Result<()> {
    if !(low > 0.0 && high > low) {
        return Ok(());
    }
    let statement = "UPDATE trades SET day_low = $1, day_high = $2 WHERE symbol = $3";
    let mut connection = pool.acquire().await?;
    query(statement).bind(low).bind(high).bind(symbol).execute(&mut *connection).await?;
    Ok(())
}

/// Also keeps the session range honest (it used to be a second UPDATE, which
/// doubled every CDC event). The quote that seeds day_low/day_high is fetched
/// once a day, so without widening here the stored range is yesterday's for the
/// whole next session and the rail's marker clamps to one end. LEAST/GREATEST
/// over COALESCE also handles the first tick for a symbol with no range yet.
/// Callers only pass price > 0.
pub async fn update_trade(pool: Arc<PgPool>, symbol: String, price: f64, price_change: f64, percentage_change: f64, direction: &str, day_volume: Option<u64>) -> Result<()> {
    let statement = "UPDATE trades SET price = $1, price_change = $2, percentage_change = $3, direction = $4, day_volume = COALESCE($5, day_volume), day_low = LEAST(COALESCE(day_low, $1), $1), day_high = GREATEST(COALESCE(day_high, $1), $1), last_updated = CURRENT_TIMESTAMP WHERE symbol = $6";
    let mut connection = pool.acquire().await?;
    let day_volume = day_volume.and_then(|value| i64::try_from(value).ok());
    query(statement).bind(price).bind(price_change).bind(percentage_change).bind(direction).bind(day_volume).bind(symbol).execute(&mut *connection).await?;
    Ok(())
}

/// Latest values for one product; a newer tick replaces an unflushed one.
#[derive(Debug, Clone, PartialEq, Default)]
pub(crate) struct Tick {
    pub price: f64,
    pub open: Option<f64>,
    pub low: Option<f64>,
    pub high: Option<f64>,
    pub volume: Option<i64>,
}

/// One round trip per batch, reading the baseline under the row lock.
/// Coinbase supplies a rolling open, and /price reuses the stored close.
/// Cold rows without a baseline show a flat price until a quote arrives.
/// Bound percentage_change to numeric(10,4) so one outlier cannot fail a batch.
const FLUSH_SQL: &str = "
UPDATE trades t SET
    price = u.price,
    previous_close = COALESCE(u.open, t.previous_close),
    price_change = CASE WHEN COALESCE(u.open, t.previous_close) > 0
        THEN u.price - COALESCE(u.open, t.previous_close) ELSE 0 END,
    percentage_change = CASE WHEN COALESCE(u.open, t.previous_close) > 0
        THEN GREATEST(-999999, LEAST(999999,
            (u.price - COALESCE(u.open, t.previous_close)) / COALESCE(u.open, t.previous_close) * 100))
        ELSE 0 END,
    direction = CASE WHEN COALESCE(u.open, t.previous_close) <= 0 THEN 'flat'
        WHEN u.price >= COALESCE(u.open, t.previous_close) THEN 'up' ELSE 'down' END,
    day_low = LEAST(COALESCE(u.low, t.day_low, u.price), u.price),
    day_high = GREATEST(COALESCE(u.high, t.day_high, u.price), u.price),
    day_volume = COALESCE(u.volume, t.day_volume),
    last_updated = CURRENT_TIMESTAMP
FROM UNNEST($1::text[], $2::float8[], $3::float8[], $4::float8[], $5::float8[], $6::bigint[])
    AS u(symbol, price, open, low, high, volume)
WHERE t.symbol = u.symbol
RETURNING t.symbol";

pub(crate) async fn update_prices(pool: &PgPool, ticks: &[(String, Tick)]) -> Result<Vec<String>> {
    let mut cols = (vec![], vec![], vec![], vec![], vec![], vec![]);
    for (symbol, t) in ticks {
        cols.0.push(symbol.as_str());
        cols.1.push(t.price);
        cols.2.push(t.open);
        cols.3.push(t.low);
        cols.4.push(t.high);
        cols.5.push(t.volume);
    }
    let done = sqlx::query_scalar(FLUSH_SQL)
        .bind(cols.0)
        .bind(cols.1)
        .bind(cols.2)
        .bind(cols.3)
        .bind(cols.4)
        .bind(cols.5)
        .fetch_all(pool)
        .await?;
    Ok(done)
}

pub async fn get_trades(pool: Arc<PgPool>) -> Result<Vec<DatabaseTradeData>> {
    let statement = "
        SELECT
            symbol,
            price::FLOAT8 as price,
            previous_close::FLOAT8 as previous_close,
            price_change::FLOAT8 as price_change,
            percentage_change::FLOAT8 as percentage_change,
            direction,
            day_volume,
            last_updated
        FROM trades
        ORDER BY symbol ASC
    ";

    let mut connection = pool.acquire().await.context("acquire DB connection for get_trades")?;
    let data = query_as(statement)
        .fetch_all(&mut *connection)
        .await
        .context("query trades table")?;
    Ok(data)
}

/// A fallback link records a successful lookup with no exchange match.
/// Leave those rows to the daily verification pass.
pub async fn get_symbols_without_exchange(pool: Arc<PgPool>) -> Vec<String> {
    let statement = "SELECT symbol FROM tracked_symbols
        WHERE exchange IS NULL AND NULLIF(btrim(link), '') IS NULL AND is_enabled = TRUE";
    let res: Result<Vec<(String,)>, sqlx::Error> = async {
        let mut connection = pool.acquire().await?;
        let data = query_as(statement).fetch_all(&mut *connection).await?;
        Ok(data)
    }.await;

    match res {
        Ok(data) => data.into_iter().map(|(s,)| s).collect(),
        Err(e) => {
            log::error!("Failed to get symbols without exchange: {}", e);
            Vec::new()
        }
    }
}

/// Updates exchange and link for a symbol.
pub async fn update_symbol_exchange_link(
    pool: Arc<PgPool>,
    symbol: &str,
    exchange: Option<&str>,
    link: &str,
) -> Result<()> {
    // A no-match on daily verification must not erase a known exchange.
    let statement = "UPDATE tracked_symbols SET exchange = $1, link = $2
        WHERE symbol = $3 AND ($1::text IS NOT NULL OR exchange IS NULL)";
    let mut connection = pool.acquire().await?;
    query(statement)
        .bind(exchange)
        .bind(link)
        .bind(symbol)
        .execute(&mut *connection)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{PUBLIC_SYMBOLS, parse_db_max_conns};
    use crate::types::TrackedSymbolConfig;
    use std::collections::HashSet;

    #[test]
    fn db_max_conns_defaults_and_overrides() {
        assert_eq!(parse_db_max_conns(None), 20);
        assert_eq!(parse_db_max_conns(Some("1")), 1);
        assert_eq!(parse_db_max_conns(Some("3")), 3);
    }

    #[test]
    fn invalid_db_max_conns_falls_back() {
        for raw in ["", "0", "-1", "abc", "4294967296"] {
            assert_eq!(parse_db_max_conns(Some(raw)), 20, "input {raw:?}");
        }
    }

    #[test]
    fn public_baseline_covers_twenty_stocks_and_twenty_pairs_in_the_catalog() {
        let catalog: Vec<TrackedSymbolConfig> =
            serde_json::from_str(include_str!("../configs/subscriptions.json")).unwrap();
        let unique: HashSet<_> = PUBLIC_SYMBOLS.iter().copied().collect();
        assert_eq!(PUBLIC_SYMBOLS.len(), 40);
        assert_eq!(unique.len(), 40);
        assert_eq!(unique.iter().filter(|s| s.ends_with("/USD")).count(), 20);
        for symbol in unique {
            assert!(catalog.iter().any(|row| row.symbol == symbol), "missing {symbol}");
        }
    }
}
