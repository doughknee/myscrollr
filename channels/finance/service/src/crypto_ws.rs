//! Free, keyless crypto prices from the Coinbase Exchange public ticker feed.
//!
//! Only `BASE/QUOTE` symbols Coinbase lists as online are streamed here; every
//! other symbol (and every crypto symbol during an outage) stays on TwelveData
//! REST. `covered` is the contract with that fallback: it holds exactly the
//! slash symbols with fresh persisted ticks on a live connection, and is empty
//! whenever there is no live connection.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail};
use futures_util::{SinkExt, StreamExt};
use reqwest::Client;
use serde::Deserialize;
use tokio::{
    sync::{Mutex, watch},
    time,
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::protocol::{Message, WebSocketConfig},
};

use crate::{
    database::{PgPool, Tick, update_prices},
    log::{error, info, warn},
    types::{FinanceHealth, FinanceState},
};

const WS_URL: &str = "wss://ws-feed.exchange.coinbase.com";
const PRODUCTS_URL: &str = "https://api.exchange.coinbase.com/products";
/// Coinbase rejects REST calls without a User-Agent; reqwest sends none.
const USER_AGENT: &str = "scrollr-finance-service";
const CHANNELS: [&str; 2] = ["ticker", "heartbeat"];
const PRODUCTS_REFRESH: Duration = Duration::from_secs(24 * 60 * 60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// The heartbeat channel ticks once a second per product, so this much
/// silence is a dead or half-open socket, not a quiet market.
const IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const FLUSH_INTERVAL: Duration = Duration::from_secs(1);
const STALE_TICK: Duration = Duration::from_secs(5 * 60);
const FLUSH_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_MESSAGE_BYTES: usize = 1 << 20;

#[derive(Deserialize)]
struct FeedMsg {
    #[serde(rename = "type")]
    kind: String,
    product_id: Option<String>,
    price: Option<String>,
    open_24h: Option<String>,
    low_24h: Option<String>,
    high_24h: Option<String>,
    volume_24h: Option<String>,
    channels: Option<Vec<FeedChannel>>,
    message: Option<String>,
    reason: Option<String>,
}

#[derive(Deserialize)]
struct FeedChannel {
    name: String,
    #[serde(default)]
    product_ids: Vec<String>,
}

#[derive(Deserialize)]
struct Product {
    id: String,
    status: String,
    #[serde(default)]
    trading_disabled: bool,
}

enum Event {
    Tick(String, Tick),
    /// Product ids Coinbase confirms on the ticker channel.
    Subscribed(Vec<String>),
    Error(String),
    Ignore,
}

/// `BTC/USD` -> `BTC-USD`. Anything without exactly one slash is not crypto.
fn to_product(symbol: &str) -> Option<String> {
    let (base, quote) = symbol.split_once('/')?;
    (!base.is_empty() && !quote.is_empty() && !quote.contains('/')).then(|| {
        format!(
            "{}-{}",
            base.to_ascii_uppercase(),
            quote.to_ascii_uppercase()
        )
    })
}

/// `BTC-USD` -> `BTC/USD`.
fn to_symbol(product: &str) -> String {
    product.replacen('-', "/", 1)
}

/// Product ids to stream: active crypto symbols Coinbase actually trades.
fn wanted(active: &[String], supported: &HashSet<String>) -> Vec<String> {
    let mut ids: Vec<String> = active
        .iter()
        .filter_map(|s| to_product(s))
        .filter(|id| supported.contains(id))
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

fn supported_products(body: &str) -> Result<HashSet<String>> {
    let products: Vec<Product> = serde_json::from_str(body).context("parse Coinbase products")?;
    Ok(products
        .into_iter()
        .filter(|p| p.status == "online" && !p.trading_disabled)
        .map(|p| p.id.to_ascii_uppercase())
        .collect())
}

async fn fetch_products(client: &Client) -> Result<HashSet<String>> {
    let body = client
        .get(PRODUCTS_URL)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    let set = supported_products(&body)?;
    if set.is_empty() {
        bail!("Coinbase listed no online products");
    }
    Ok(set)
}

fn num(raw: &Option<String>) -> Option<f64> {
    raw.as_deref()?
        .parse::<f64>()
        .ok()
        .filter(|v| *v > 0.0 && *v < 1e12)
}

fn parse(text: &str) -> Event {
    let Ok(msg) = serde_json::from_str::<FeedMsg>(text) else {
        return Event::Ignore;
    };
    match msg.kind.as_str() {
        "ticker" => {
            let (Some(id), Some(price)) = (msg.product_id.as_deref(), num(&msg.price)) else {
                return Event::Ignore;
            };
            Event::Tick(
                id.to_string(),
                Tick {
                    price,
                    open: num(&msg.open_24h),
                    low: num(&msg.low_24h),
                    high: num(&msg.high_24h),
                    volume: msg
                        .volume_24h
                        .as_deref()
                        .and_then(|v| v.parse::<f64>().ok())
                        .filter(|v| v.is_finite() && *v >= 0.0 && *v < i64::MAX as f64)
                        .map(|v| v.round() as i64),
                },
            )
        }
        "subscriptions" => Event::Subscribed(
            msg.channels
                .unwrap_or_default()
                .into_iter()
                .filter(|c| c.name == "ticker")
                .flat_map(|c| c.product_ids)
                .collect(),
        ),
        "error" => Event::Error(format!(
            "{} {}",
            msg.message.unwrap_or_default(),
            msg.reason.unwrap_or_default()
        )),
        _ => Event::Ignore,
    }
}

fn subscription(kind: &str, ids: &[String]) -> Message {
    Message::Text(
        serde_json::json!({"type": kind, "product_ids": ids, "channels": CHANNELS})
            .to_string()
            .into(),
    )
}

fn remove_rejected(supported: &mut HashSet<String>, reason: &str) -> bool {
    reason
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '-')
        .filter(|id| supported.remove(*id))
        .count()
        > 0
}

// A subscription acknowledgement or heartbeat is not a usable price.
fn fresh_symbols(written: &mut HashMap<String, time::Instant>) -> Vec<String> {
    written.retain(|_, last| last.elapsed() < STALE_TICK);
    let mut symbols: Vec<_> = written.keys().map(|id| to_symbol(id)).collect();
    symbols.sort();
    symbols
}

fn publish(covered: &watch::Sender<Vec<String>>, next: Vec<String>) {
    covered.send_if_modified(|cur| {
        let changed = *cur != next;
        if changed {
            *cur = next;
        }
        changed
    });
}

async fn set_connected(health: &Mutex<FinanceHealth>, connected: bool) {
    health.lock().await.crypto_connected = connected;
}

async fn flush(
    pool: &PgPool,
    ticks: &mut HashMap<String, Tick>,
    written: &mut HashMap<String, time::Instant>,
    covered: &watch::Sender<Vec<String>>,
) -> Result<usize> {
    let _write = crate::PRICE_WRITES.lock().await;
    let rows: Vec<_> = ticks
        .iter()
        .map(|(id, tick)| (to_symbol(id), tick.clone()))
        .collect();
    let updated = time::timeout(FLUSH_TIMEOUT, update_prices(pool, &rows)).await??;
    for symbol in &updated {
        if let Some(id) = to_product(symbol) {
            ticks.remove(&id);
            written.insert(id, time::Instant::now());
        }
    }
    // A partial UPDATE has already committed. Retry only the missing rows.
    for id in ticks.keys() {
        written.remove(id);
    }
    publish(covered, fresh_symbols(written));
    Ok(updated.len())
}

pub(crate) async fn run(
    state: FinanceState,
    mut active: watch::Receiver<Vec<String>>,
    covered: watch::Sender<Vec<String>>,
    health: Arc<Mutex<FinanceHealth>>,
) {
    let mut supported = HashSet::new();
    let mut refresh_at = time::Instant::now();
    let mut attempt = 0u32;
    loop {
        publish(&covered, Vec::new());
        set_connected(&health, false).await;

        if time::Instant::now() >= refresh_at {
            match fetch_products(&state.client).await {
                Ok(set) => {
                    info!("[ Coinbase ] {} online products", set.len());
                    supported = set;
                    refresh_at = time::Instant::now() + PRODUCTS_REFRESH;
                }
                // Keep yesterday's list on a failed daily refresh; with no
                // list at all, back off and leave crypto on TwelveData.
                Err(e) if supported.is_empty() => {
                    let delay = crate::reconnect_delay(attempt, crate::jitter_fraction());
                    attempt = attempt.saturating_add(1);
                    warn!(
                        "[ Coinbase ] Product list failed, retrying in {}s: {e:#}",
                        delay.as_secs()
                    );
                    time::sleep(delay).await;
                    continue;
                }
                Err(e) => {
                    warn!("[ Coinbase ] Product refresh failed, keeping previous list: {e:#}");
                    refresh_at = time::Instant::now() + Duration::from_secs(3600);
                }
            }
        }

        if wanted(&active.borrow_and_update(), &supported).is_empty() {
            attempt = 0;
            tokio::select! {
                Ok(()) = active.changed() => {}
                _ = time::sleep_until(refresh_at) => {}
            }
            continue;
        }

        let started = Instant::now();
        let result = session(
            WS_URL,
            &state,
            &mut active,
            &covered,
            &health,
            &mut supported,
            &mut refresh_at,
        )
        .await;
        publish(&covered, Vec::new());
        set_connected(&health, false).await;
        match result {
            Ok(()) => attempt = 0,
            Err(e) => {
                if started.elapsed() >= crate::RECONNECT_STABLE_AFTER {
                    attempt = 0;
                }
                let delay = crate::reconnect_delay(attempt, crate::jitter_fraction());
                attempt = attempt.saturating_add(1);
                error!(
                    "[ Coinbase ] {e:#}; crypto on TwelveData, reconnecting in {}s",
                    delay.as_secs()
                );
                time::sleep(delay).await;
            }
        }
    }
}

/// `Ok` = nothing left to stream (closed on purpose); `Err` = connection failure.
async fn session(
    endpoint: &str,
    state: &FinanceState,
    active: &mut watch::Receiver<Vec<String>>,
    covered: &watch::Sender<Vec<String>>,
    health: &Mutex<FinanceHealth>,
    supported: &mut HashSet<String>,
    refresh_at: &mut time::Instant,
) -> Result<()> {
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE_BYTES))
        .max_frame_size(Some(MAX_MESSAGE_BYTES));
    let (ws, _) = time::timeout(
        CONNECT_TIMEOUT,
        connect_async_with_config(endpoint, Some(config), false),
    )
    .await
    .context("Coinbase connect timed out")?
    .context("Coinbase connect")?;
    let (mut tx, mut rx) = ws.split();

    let mut subscribed = wanted(&active.borrow_and_update(), supported);
    if subscribed.is_empty() {
        return Ok(());
    }
    tx.send(subscription("subscribe", &subscribed))
        .await
        .context("subscribe")?;
    info!(
        "[ Coinbase ] Connected, subscribing {} products",
        subscribed.len()
    );

    let mut pending: HashMap<String, Tick> = HashMap::new();
    let mut last_read = time::Instant::now();
    let mut written = HashMap::<String, time::Instant>::new();
    let mut flush_tick = time::interval(FLUSH_INTERVAL);
    flush_tick.set_missed_tick_behavior(time::MissedTickBehavior::Skip);

    loop {
        let mut resync = false;
        tokio::select! {
            msg = rx.next() => {
                last_read = time::Instant::now();
                let text = match msg {
                    None => bail!("Coinbase stream ended"),
                    Some(Err(e)) => bail!("Coinbase read: {e}"),
                    Some(Ok(Message::Close(frame))) => bail!("Coinbase closed: {frame:?}"),
                    Some(Ok(Message::Text(t))) => t,
                    Some(Ok(_)) => continue,
                };
                match parse(&text) {
                    Event::Tick(id, tick) if subscribed.contains(&id) => { pending.insert(id, tick); }
                    Event::Tick(..) => {}
                    Event::Subscribed(ids) => {
                        written.retain(|id, _| ids.contains(id));
                        info!("[ Coinbase ] Streaming {} products", ids.len());
                        set_connected(health, !ids.is_empty()).await;
                    }
                    Event::Error(e) => {
                        // A delisting between product refreshes must not
                        // disable every other pair for a full day.
                        let rejected = remove_rejected(supported, &e);
                        if !rejected { *refresh_at = time::Instant::now(); }
                        bail!("Coinbase subscription error: {e}");
                    }
                    Event::Ignore => {}
                }
            }
            _ = flush_tick.tick() => {
                if pending.is_empty() {
                    publish(covered, fresh_symbols(&mut written));
                } else {
                    match flush(&state.pool, &mut pending, &mut written, covered).await {
                        Ok(n) => {
                            if n > 0 {
                                health.lock().await.batch_number += 1;
                            }
                            if !pending.is_empty() {
                                warn!("[ Coinbase ] Missing {} trade rows, retrying", pending.len());
                            }
                        }
                        Err(e) => {
                            publish(covered, fresh_symbols(&mut written));
                            warn!("[ Coinbase ] Price batch failed, retrying: {e:#}");
                        }
                    }
                }
            }
            Ok(()) = active.changed() => resync = true,
            _ = time::sleep_until(*refresh_at) => {
                let retry = match fetch_products(&state.client).await {
                    Ok(set) => { *supported = set; PRODUCTS_REFRESH }
                    Err(e) => {
                        warn!("[ Coinbase ] Product refresh failed, keeping previous list: {e:#}");
                        Duration::from_secs(3600)
                    }
                };
                *refresh_at = time::Instant::now() + retry;
                resync = true;
            }
            _ = time::sleep_until(last_read + IDLE_TIMEOUT) => {
                bail!("nothing from Coinbase for {}s", IDLE_TIMEOUT.as_secs());
            }
        }

        if resync {
            let next = wanted(&active.borrow_and_update(), supported);
            if next.is_empty() {
                info!("[ Coinbase ] No crypto to stream; closing");
                let _ = tx.send(Message::Close(None)).await;
                return Ok(());
            }
            let removed: Vec<String> = subscribed
                .iter()
                .filter(|s| !next.contains(s))
                .cloned()
                .collect();
            let added: Vec<String> = next
                .iter()
                .filter(|s| !subscribed.contains(s))
                .cloned()
                .collect();
            // Drop removed symbols from `covered` now so TwelveData never
            // waits on the unsubscribe ack; additions wait for a persisted tick.
            if !removed.is_empty() {
                covered.send_if_modified(|cur| {
                    let before = cur.len();
                    cur.retain(|s| to_product(s).is_some_and(|id| !removed.contains(&id)));
                    cur.len() != before
                });
                tx.send(subscription("unsubscribe", &removed))
                    .await
                    .context("unsubscribe")?;
            }
            if !added.is_empty() {
                tx.send(subscription("subscribe", &added))
                    .await
                    .context("subscribe")?;
            }
            written.retain(|id, _| next.contains(id));
            pending.retain(|id, _| next.contains(id));
            subscribed = next;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(ids: &[&str]) -> HashSet<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }

    fn strings(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[tokio::test(start_paused = true)]
    async fn quiet_pairs_and_rejected_products_return_to_rest() {
        let mut written = HashMap::from([("BTC-USD".into(), time::Instant::now())]);
        assert_eq!(fresh_symbols(&mut written), ["BTC/USD"]);
        time::advance(STALE_TICK).await;
        assert!(fresh_symbols(&mut written).is_empty());
        let mut products = set(&["BTC-USD", "OLD-USD"]);
        assert!(remove_rejected(&mut products, "Invalid product: OLD-USD."));
        assert_eq!(products, set(&["BTC-USD"]));
    }

    #[test]
    fn symbols_map_both_ways() {
        assert_eq!(to_product("BTC/USD").as_deref(), Some("BTC-USD"));
        assert_eq!(to_product("eth/usdt").as_deref(), Some("ETH-USDT"));
        assert_eq!(to_symbol("BTC-USD"), "BTC/USD");
        assert_eq!(to_symbol(&to_product("SHIB/USD").unwrap()), "SHIB/USD");
        for not_crypto in ["AAPL", "BRK.B", "/USD", "BTC/", "A/B/C", ""] {
            assert_eq!(to_product(not_crypto), None, "{not_crypto}");
        }
    }

    #[test]
    fn only_supported_crypto_is_routed_to_coinbase() {
        let supported = set(&["BTC-USD", "ETH-USD", "SOL-USD"]);
        let active = strings(&["AAPL", "ETH/USD", "BTC/USD", "TRX/USD", "BTC/USD", "SPY"]);
        // Stocks and TRX/USD (not on Coinbase) stay on TwelveData; deduped, sorted.
        assert_eq!(wanted(&active, &supported), ["BTC-USD", "ETH-USD"]);
        assert!(wanted(&strings(&["AAPL"]), &supported).is_empty());
        assert!(wanted(&active, &HashSet::new()).is_empty());
    }

    #[test]
    fn product_list_keeps_only_online_tradable_pairs() {
        let body = r#"[
            {"id":"BTC-USD","base_currency":"BTC","quote_currency":"USD","status":"online","trading_disabled":false},
            {"id":"ETH-USD","status":"online"},
            {"id":"OLD-USD","status":"delisted","trading_disabled":false},
            {"id":"HALT-USD","status":"online","trading_disabled":true}
        ]"#;
        assert_eq!(
            supported_products(body).unwrap(),
            set(&["BTC-USD", "ETH-USD"])
        );
        assert!(supported_products(r#"{"message":"rate limited"}"#).is_err());
    }

    #[test]
    fn ticker_messages_parse_into_ticks() {
        // Shape from the Coinbase Exchange docs: every number is a string.
        let raw = r#"{"type":"ticker","sequence":37475248783,"product_id":"ETH-USD",
            "price":"1285.22","open_24h":"1310.79","volume_24h":"245532.79269678",
            "low_24h":"1280.52","high_24h":"1313.8","volume_30d":"9788783.60117027",
            "best_bid":"1285.04","best_ask":"1285.27","side":"buy",
            "time":"2022-10-19T23:28:22.061769Z","trade_id":370843401,"last_size":"8.15"}"#;
        let Event::Tick(id, tick) = parse(raw) else {
            panic!("expected a tick")
        };
        assert_eq!(id, "ETH-USD");
        assert_eq!(
            tick,
            Tick {
                price: 1285.22,
                open: Some(1310.79),
                low: Some(1280.52),
                high: Some(1313.8),
                volume: Some(245533),
            }
        );
    }

    #[test]
    fn unusable_ticker_fields_become_none_not_zero() {
        let raw = r#"{"type":"ticker","product_id":"X-USD","price":"0.5","open_24h":"0","low_24h":"junk"}"#;
        let Event::Tick(_, t) = parse(raw) else {
            panic!("expected a tick")
        };
        assert_eq!((t.open, t.low, t.high, t.volume), (None, None, None, None));
        // No price or a zero price is not a tick at all.
        assert!(matches!(
            parse(r#"{"type":"ticker","product_id":"X-USD"}"#),
            Event::Ignore
        ));
        assert!(matches!(
            parse(r#"{"type":"ticker","product_id":"X-USD","price":"0"}"#),
            Event::Ignore
        ));
    }

    #[test]
    fn subscription_ack_reports_ticker_products_only() {
        let raw = r#"{"type":"subscriptions","channels":[
            {"name":"heartbeat","product_ids":["BTC-USD","ETH-USD","SOL-USD"]},
            {"name":"ticker","product_ids":["BTC-USD","ETH-USD"]}]}"#;
        let Event::Subscribed(ids) = parse(raw) else {
            panic!("expected an ack")
        };
        assert_eq!(ids, ["BTC-USD", "ETH-USD"]);
        let Event::Subscribed(none) = parse(r#"{"type":"subscriptions","channels":[]}"#) else {
            panic!()
        };
        assert!(none.is_empty());
    }

    #[test]
    fn errors_heartbeats_and_garbage_are_classified() {
        let err = r#"{"type":"error","message":"Failed to subscribe","reason":"FOO-USD is not a valid product"}"#;
        assert!(matches!(parse(err), Event::Error(e) if e.contains("FOO-USD")));
        let hb = r#"{"type":"heartbeat","last_trade_id":1,"product_id":"BTC-USD","sequence":2,"time":"2022-10-19T23:28:22Z"}"#;
        assert!(matches!(parse(hb), Event::Ignore));
        assert!(matches!(parse("not json"), Event::Ignore));
    }

    #[test]
    fn subscribe_message_names_both_channels() {
        let Message::Text(t) = subscription("subscribe", &strings(&["BTC-USD"])) else {
            panic!()
        };
        let v: serde_json::Value = serde_json::from_str(&t).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "type": "subscribe", "product_ids": ["BTC-USD"], "channels": ["ticker", "heartbeat"]
            })
        );
    }

    #[test]
    fn publish_only_notifies_on_real_changes() {
        let (tx, mut rx) = watch::channel(Vec::<String>::new());
        publish(&tx, Vec::new());
        assert!(!rx.has_changed().unwrap());
        publish(&tx, strings(&["BTC/USD"]));
        assert!(rx.has_changed().unwrap());
        assert_eq!(*rx.borrow_and_update(), ["BTC/USD"]);
        publish(&tx, strings(&["BTC/USD"]));
        assert!(!rx.has_changed().unwrap());
    }

    #[tokio::test]
    async fn socket_tracks_demand_without_covering_a_pair_on_ack_alone() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("ws://{}", listener.local_addr().unwrap());
        let (demand, mut active) = watch::channel(strings(&["BTC/USD", "UNKNOWN/USD", "AAPL"]));
        let (covered, coverage) = watch::channel(Vec::new());
        let health = Mutex::new(FinanceHealth::new());
        let state = FinanceState {
            api_key: String::new(),
            subscriptions: vec![],
            pool: Arc::new(PgPool::connect_lazy("postgres://localhost/unused").unwrap()),
            client: Arc::new(Client::new()),
        };
        let mut supported = set(&["BTC-USD", "ETH-USD"]);
        let mut refresh = time::Instant::now() + PRODUCTS_REFRESH;
        let client = session(
            &endpoint,
            &state,
            &mut active,
            &covered,
            &health,
            &mut supported,
            &mut refresh,
        );
        let server = async {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
            assert_eq!(
                socket.next().await.unwrap().unwrap(),
                subscription("subscribe", &strings(&["BTC-USD"]))
            );
            socket.send(Message::Text(r#"{"type":"subscriptions","channels":[{"name":"ticker","product_ids":["BTC-USD"]}]}"#.into())).await.unwrap();
            while !health.lock().await.crypto_connected {
                tokio::task::yield_now().await;
            }
            assert!(coverage.borrow().is_empty());
            demand.send(strings(&["ETH/USD", "AAPL"])).unwrap();
            assert_eq!(
                socket.next().await.unwrap().unwrap(),
                subscription("unsubscribe", &strings(&["BTC-USD"]))
            );
            assert_eq!(
                socket.next().await.unwrap().unwrap(),
                subscription("subscribe", &strings(&["ETH-USD"]))
            );
            demand.send(strings(&["AAPL"])).unwrap();
            assert!(socket.next().await.unwrap().unwrap().is_close());
        };
        time::timeout(Duration::from_secs(5), async {
            let (result, ()) = tokio::join!(client, server);
            result.unwrap();
        })
        .await
        .unwrap();
    }

    /// The flush SQL against Postgres. Skips without TEST_DATABASE_URL. A TEMP
    /// `trades` (core's column types) on a one-connection pool shadows any real
    /// table: works on a blank schema and never touches persistent rows.
    #[tokio::test]
    async fn flush_updates_trades_in_one_statement() {
        let Ok(url) = std::env::var("TEST_DATABASE_URL") else {
            return;
        };
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect(&url)
            .await
            .unwrap();
        sqlx::query("CREATE TEMP TABLE trades (
            symbol varchar(30) PRIMARY KEY, price numeric(20,8) NOT NULL DEFAULT 0,
            previous_close numeric(20,8) NOT NULL DEFAULT 0, price_change numeric(20,8) NOT NULL DEFAULT 0,
            percentage_change numeric(10,4) NOT NULL DEFAULT 0, direction varchar(10) NOT NULL DEFAULT 'flat',
            day_volume bigint NOT NULL DEFAULT 0, day_low numeric(20,8), day_high numeric(20,8),
            last_updated timestamptz)").execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO trades (symbol, previous_close, day_volume) VALUES ('ZZT/USD', 7, 5), ('ZZU/USD', 7, 5)")
            .execute(&pool).await.unwrap();
        let mut ticks = HashMap::from([
            (
                "ZZT-USD".to_string(),
                Tick {
                    price: 110.0,
                    open: Some(100.0),
                    low: Some(90.0),
                    high: Some(120.0),
                    volume: Some(42),
                },
            ),
            // No open: change is measured from the stored previous close.
            (
                "ZZU-USD".to_string(),
                Tick {
                    price: 3.5,
                    open: None,
                    low: None,
                    high: None,
                    volume: None,
                },
            ),
            (
                "ZZNOPE-USD".to_string(),
                Tick {
                    price: 1.0,
                    open: None,
                    low: None,
                    high: None,
                    volume: None,
                },
            ),
        ]);
        let (covered, coverage) = watch::channel(Vec::new());
        let mut written = HashMap::new();
        assert_eq!(
            flush(&pool, &mut ticks, &mut written, &covered)
                .await
                .unwrap(),
            2
        );
        assert_eq!(ticks.len(), 1);
        assert!(ticks.contains_key("ZZNOPE-USD"));
        assert_eq!(*coverage.borrow(), ["ZZT/USD", "ZZU/USD"]);
        // REST started while Coinbase was down. Its late price must be
        // discarded now that the write and transfer of ownership completed.
        crate::store_rest(
            &pool,
            &coverage,
            vec![(
                "ZZT/USD".into(),
                Tick {
                    price: 77.0,
                    ..Default::default()
                },
            )],
        )
        .await
        .unwrap();
        type Row = (String, f64, f64, f64, f64, String, f64, f64, i64);
        let rows: Vec<Row> = sqlx::query_as(
            "SELECT symbol, price::float8, previous_close::float8, price_change::float8,
                    percentage_change::float8, direction, day_low::float8, day_high::float8, day_volume
             FROM trades ORDER BY symbol",
        ).fetch_all(&pool).await.unwrap();
        assert_eq!(
            rows[0],
            (
                "ZZT/USD".into(),
                110.0,
                100.0,
                10.0,
                10.0,
                "up".into(),
                90.0,
                120.0,
                42
            )
        );
        assert_eq!(
            rows[1],
            (
                "ZZU/USD".into(),
                3.5,
                7.0,
                -3.5,
                -50.0,
                "down".into(),
                3.5,
                3.5,
                5
            )
        );

        // A subsequent REST fallback only supplies price. Keep the baseline
        // and range, widen the low, and recompute change in the same write.
        update_prices(
            &pool,
            &[(
                "ZZT/USD".into(),
                Tick {
                    price: 80.0,
                    ..Default::default()
                },
            )],
        )
        .await
        .unwrap();
        let updated: Row = sqlx::query_as(
            "SELECT symbol, price::float8, previous_close::float8, price_change::float8,
                    percentage_change::float8, direction, day_low::float8, day_high::float8, day_volume
             FROM trades WHERE symbol='ZZT/USD'",
        ).fetch_one(&pool).await.unwrap();
        assert_eq!(
            updated,
            (
                "ZZT/USD".into(),
                80.0,
                100.0,
                -20.0,
                -20.0,
                "down".into(),
                80.0,
                120.0,
                42
            )
        );
    }
}
