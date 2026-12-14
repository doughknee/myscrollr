//! TwelveData has a single credit counter per key. All calls (including
//! metadata and the legacy WS quote repair) go through the same admission gate.
use std::{
    collections::VecDeque,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use anyhow::{Result, ensure};
use chrono::{DateTime, Datelike, Timelike, Utc};
use reqwest::{RequestBuilder, StatusCode};
use serde_json::Value;
use tokio::{
    sync::{Mutex, watch},
    time::{self, Instant},
};

use crate::{
    RateLimitedError,
    database::{self, PUBLIC_SYMBOLS},
    is_twelvedata_rate_limit,
    log::{info, warn},
    parse_retry_after, rest_rate_limit_delay,
    types::{FinanceHealth, FinanceState, QuoteResponse},
};

const MINUTE: Duration = Duration::from_secs(60);
const TICK: Duration = Duration::from_secs(20);
const BATCH: usize = 15;
const BATCH_RETRY: Duration = Duration::from_secs(60 * 60);

pub(crate) fn enabled() -> bool {
    std::env::var("FINANCE_PRICE_MODE").is_ok_and(|s| s.trim().eq_ignore_ascii_case("rest"))
}

fn budget(raw: Option<&str>) -> usize {
    raw.and_then(|s| s.trim().parse().ok())
        .filter(|n| (1..=45).contains(n))
        .unwrap_or(45)
}

pub(super) static CREDITS: LazyLock<Credits> = LazyLock::new(|| {
    let limit = budget(
        std::env::var("FINANCE_REST_CREDITS_PER_MIN")
            .ok()
            .as_deref(),
    );
    // Recreate prevents overlap, but a replaced process may have spent the
    // whole previous minute. Let those charges expire before the first send.
    Credits::new(limit, if enabled() { MINUTE } else { Duration::ZERO })
});

pub(super) struct Credits {
    limit: usize,
    // One timestamp per credit, not per HTTP request.
    spent: Mutex<VecDeque<Instant>>,
    cooldown: Mutex<(Instant, u32)>,
    maintenance: AtomicBool,
}

impl Credits {
    pub(super) fn new(limit: usize, startup: Duration) -> Self {
        Self {
            limit,
            spent: Mutex::new(VecDeque::new()),
            cooldown: Mutex::new((Instant::now() + startup, 0)),
            maintenance: AtomicBool::new(true),
        }
    }

    // Leave three slots per turn for background work while it is active.
    // This is a scheduling hint only. The gate enforces the actual ceiling.
    fn batch_size(&self) -> usize {
        let slots = (self.limit / 3).clamp(1, BATCH);
        if self.maintenance.swap(false, Ordering::Relaxed) {
            slots - slots / 5
        } else {
            slots
        }
    }

    pub(super) async fn single(&self, request: RequestBuilder) -> Result<Value> {
        self.maintenance.store(true, Ordering::Relaxed);
        self.acquire(1).await;
        self.send(request, 1).await
    }

    async fn acquire(&self, cost: usize) {
        // FIFO admission: a stream of single-credit warmups cannot jump
        // ahead of a pending price batch. Never hold a DB connection here.
        let mut spent = self.spent.lock().await;
        loop {
            let mut due = self.cooldown.lock().await.0;
            if let Some(last) = spent.back() {
                // Smooth batches even across minute boundaries. The rolling
                // check below also protects transitions from small to large.
                let previous = spent.iter().rev().take_while(|t| *t == last).count();
                due = due.max(*last + MINUTE.mul_f64(previous as f64 / self.limit as f64));
            }
            if spent.len() + cost > self.limit {
                due = due.max(spent[spent.len() + cost - self.limit - 1] + MINUTE);
            }
            let now = Instant::now();
            if now >= due {
                while spent
                    .front()
                    .is_some_and(|t| now.duration_since(*t) >= MINUTE)
                {
                    spent.pop_front();
                }
                spent.extend(std::iter::repeat_n(now, cost));
                return;
            }
            time::sleep_until(due).await;
        }
    }

    async fn backoff(&self, retry: Option<Duration>) {
        let mut gate = self.cooldown.lock().await;
        let delay = rest_rate_limit_delay(gate.1, retry);
        gate.0 = gate.0.max(Instant::now() + delay);
        gate.1 = gate.1.saturating_add(1);
        warn!(
            "TwelveData rate limited, pausing all requests for {}s",
            delay.as_secs()
        );
    }

    async fn send(&self, request: RequestBuilder, cost: usize) -> Result<Value> {
        ensure!(
            (1..=self.limit).contains(&cost),
            "Invalid TwelveData batch size"
        );
        let response = request.send().await.map_err(reqwest::Error::without_url)?;
        let status = response.status();
        let retry = parse_retry_after(response.headers());
        if status == StatusCode::TOO_MANY_REQUESTS {
            self.backoff(retry).await;
            return Err(limited(retry));
        }
        let text = response.text().await.map_err(reqwest::Error::without_url)?;
        let data: Value = match serde_json::from_str(&text) {
            Ok(body) => body,
            Err(_) if cost > 1 && status.is_client_error() => serde_json::json!({"status":"error"}),
            Err(e) => return Err(e.into()),
        };
        if is_limited(&data) {
            self.backoff(retry).await;
            return Err(limited(retry));
        }
        if data
            .as_object()
            .is_some_and(|map| map.values().any(is_limited))
        {
            // Preserve valid siblings, but pause even for a per-symbol 429.
            self.backoff(retry).await;
        } else if status.is_success() {
            self.cooldown.lock().await.1 = 0;
        }
        if cost > 1 && matches!(status, StatusCode::FORBIDDEN | StatusCode::BAD_REQUEST) {
            return Ok(serde_json::json!({"status":"error"}));
        }
        ensure!(status.is_success(), "TwelveData HTTP {status}");
        Ok(data)
    }
}

fn limited(retry_after: Option<Duration>) -> anyhow::Error {
    RateLimitedError {
        retry_after,
        message: "TwelveData credit limit".into(),
    }
    .into()
}

fn is_limited(v: &Value) -> bool {
    is_twelvedata_rate_limit(
        v["code"].as_u64().unwrap_or_default() as u16,
        v["message"].as_str().unwrap_or_default(),
    )
}

fn fast_market(now: DateTime<Utc>) -> bool {
    now.weekday().number_from_monday() <= 5
        && (13 * 60..21 * 60 + 15).contains(&(now.hour() * 60 + now.minute()))
}

#[derive(Default)]
struct Rotation {
    priority: usize,
    other: usize,
    turn: usize,
}

fn take_turn(group: &[&String], cursor: &mut usize, count: usize, out: &mut Vec<String>) {
    for _ in 0..count.min(group.len()) {
        out.push(group[*cursor % group.len()].clone());
        *cursor = (*cursor + 1) % group.len();
    }
}

impl Rotation {
    fn next(
        &mut self,
        active: &[String],
        covered: &[String],
        fast: bool,
        size: usize,
    ) -> Vec<String> {
        let (popular, other): (Vec<_>, Vec<_>) = active
            .iter()
            .filter(|s| {
                if s.contains('/') {
                    !covered.contains(s)
                } else {
                    fast
                }
            })
            .partition(|s| PUBLIC_SYMBOLS.contains(&s.as_str()) && !s.contains('/'));
        let mut batch = Vec::new();
        // Five of fifteen slots for the 20 public stocks. Donate unused
        // slots in either tier. Single-request mode needs the same fairness.
        let reserved = if size == 1 {
            self.turn = (self.turn + 1) % 3;
            usize::from(self.turn == 1)
        } else {
            (BATCH / 3).min(size.div_ceil(2))
        };
        let priority = reserved.max(size.saturating_sub(other.len()));
        take_turn(&popular, &mut self.priority, priority, &mut batch);
        take_turn(&other, &mut self.other, size - batch.len(), &mut batch);
        batch
    }
}

// /price has no session baseline, range or volume. Substitute a round of
// /quote (same one credit per symbol) after each half hour, including both
// possible US opens. No second polling loop or extra quota.
fn quote_turn(now: DateTime<Utc>) -> bool {
    fast_market(now) && (1..=5).contains(&(now.minute() % 30))
}

fn prices(data: &Value, requested: &[String], quote: bool) -> Vec<(String, database::Tick)> {
    requested
        .iter()
        .filter_map(|symbol| {
            let entry = if requested.len() == 1 {
                data.get(symbol).unwrap_or(data)
            } else {
                data.get(symbol)?
            };
            let tick = if quote {
                serde_json::from_value::<QuoteResponse>(entry.clone())
                    .ok()?
                    .tick()?
            } else {
                if entry.get("code").is_some() || entry["status"] == "error" {
                    return None;
                }
                let raw = &entry["price"];
                let price = raw.as_f64().or_else(|| raw.as_str()?.parse().ok())?;
                database::Tick {
                    price,
                    ..Default::default()
                }
            };
            (tick.price.is_finite() && tick.price > 0.0 && tick.price < 1e12)
                .then(|| (symbol.clone(), tick))
        })
        .collect()
}

fn batch_rejected(data: &Value) -> bool {
    data["status"] == "error" || data.get("price").is_some() || data.get("close").is_some()
}

#[derive(Default)]
struct BatchMode {
    singles_until: Option<Instant>,
}

impl BatchMode {
    fn singles(&self) -> bool {
        self.singles_until
            .is_some_and(|until| Instant::now() < until)
    }

    fn rejected(&mut self) {
        self.singles_until = Some(Instant::now() + BATCH_RETRY);
        warn!("TwelveData rejected a batch, using paced singles for one hour");
    }
}

async fn poll(
    state: &FinanceState,
    symbols: &[String],
    covered: &watch::Receiver<Vec<String>>,
    mode: &mut BatchMode,
    quote: bool,
) -> Result<()> {
    let path = if quote { "quote" } else { "price" };
    let request = state
        .client
        .get(format!("{}/{path}", crate::rest_base()))
        .query(&[
            ("symbol", symbols.join(",")),
            ("apikey", state.api_key.clone()),
        ]);
    let data = CREDITS.send(request, symbols.len()).await?;
    let rows = prices(&data, symbols, quote);
    if rows.is_empty() && symbols.len() > 1 && batch_rejected(&data) {
        // Some plans reject multi-symbol calls. Charge the failed attempt,
        // then issue ordinary, separately paced singles from the next turn.
        mode.rejected();
    }
    ensure!(
        !rows.is_empty(),
        "No usable prices for {} symbols",
        symbols.len()
    );
    if rows.len() < symbols.len() {
        warn!(
            "TwelveData returned {} of {} requested prices",
            rows.len(),
            symbols.len()
        );
    }
    crate::store_rest(&state.pool, covered, rows).await
}

pub(crate) async fn run_with_clock(
    state: FinanceState,
    active: watch::Receiver<Vec<String>>,
    covered: watch::Receiver<Vec<String>>,
    health: Arc<Mutex<FinanceHealth>>,
    now: impl Fn() -> DateTime<Utc>,
) {
    let mut rotation = Rotation::default();
    let mut mode = BatchMode::default();
    let limit = CREDITS.limit;
    info!("TwelveData REST enabled, shared limit {limit} credits/min");
    loop {
        let started = Instant::now();
        let size = if mode.singles() {
            1
        } else {
            CREDITS.batch_size()
        };
        let demand = active.borrow().clone();
        let mut symbols = rotation.next(&demand, &covered.borrow(), fast_market(now()), size);
        health.lock().await.active_symbols_count = demand.len();
        if !symbols.is_empty() {
            CREDITS.acquire(symbols.len()).await;
            // Demand, market and Coinbase coverage can change during startup
            // or Retry-After. Drop obsolete entries without refunding credits.
            let fast = fast_market(now());
            symbols.retain(|s| {
                active.borrow().contains(s)
                    && if s.contains('/') {
                        !covered.borrow().contains(s)
                    } else {
                        fast
                    }
            });
        }
        let result = if symbols.is_empty() {
            // No open stocks or uncovered pairs. This is intentional idle,
            // not a successful HTTP response. Keep the readiness bridge fresh.
            Ok("idle")
        } else {
            poll(&state, &symbols, &covered, &mut mode, quote_turn(now()))
                .await
                .map(|_| "polling")
        };
        {
            let mut h = health.lock().await;
            match result {
                Ok(status) => {
                    h.batch_number += 1;
                    h.connection_status = status.into();
                    h.last_error = None;
                }
                Err(e) => {
                    warn!("TwelveData prices: {e}");
                    h.error_count += 1;
                    h.connection_status = "disconnected".into();
                    h.last_error = Some(e.to_string());
                }
            }
        }
        let interval = if mode.singles() && !symbols.is_empty() {
            MINUTE.div_f64(limit as f64)
        } else {
            TICK
        };
        time::sleep_until(started + interval).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, routing::get};
    use serde_json::json;
    use std::collections::HashSet;

    fn parsed_prices(value: &Value, symbols: &[String]) -> Vec<(String, f64)> {
        prices(value, symbols, false)
            .into_iter()
            .map(|(s, t)| (s, t.price))
            .collect()
    }

    #[test]
    fn quote_turn_refreshes_the_session_baseline_on_both_open_times() {
        for date in ["2026-07-10T13:31:00Z", "2026-12-14T14:31:00Z"] {
            assert!(quote_turn(date.parse().unwrap()));
        }
        assert!(!quote_turn("2026-12-14T14:42:00Z".parse().unwrap()));
        let quotes = json!({
            "IBM":{"previous_close":"100","close":"101","high":"104","low":"99","volume":"12345"},
            "X":{"status":"error"}
        });
        let ticks = prices(&quotes, &strings(&["IBM", "X"]), true);
        assert_eq!(ticks.len(), 1);
        let tick = &ticks[0].1;
        assert_eq!(
            (tick.price, tick.open, tick.volume),
            (101.0, Some(100.0), Some(12345))
        );
        assert_eq!((tick.low, tick.high), (Some(99.0), Some(104.0)));
    }

    fn strings(xs: &[&str]) -> Vec<String> {
        xs.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn stocks_and_uncovered_crypto_follow_demand_even_when_coinbase_drops() {
        let active = strings(&["AAPL", "BTC/USD", "TRX/USD", "IBM"]);
        let covered = strings(&["BTC/USD"]);
        let mut rotation = Rotation::default();
        assert_eq!(
            rotation.next(&active, &covered, true, BATCH),
            ["AAPL", "TRX/USD", "IBM"]
        );
        assert_eq!(rotation.next(&active, &covered, false, BATCH), ["TRX/USD"]);
        assert_eq!(
            rotation.next(&active, &[], false, BATCH),
            ["BTC/USD", "TRX/USD"]
        );
        assert!(rotation.next(&covered, &covered, true, BATCH).is_empty());
    }

    #[test]
    fn priority_and_tail_are_both_bounded_under_full_demand() {
        let popular = PUBLIC_SYMBOLS
            .iter()
            .filter(|s| !s.contains('/'))
            .map(|s| s.to_string())
            .collect::<Vec<_>>();
        assert_eq!(popular.len(), 20);
        let mut active = popular.clone();
        active.extend((0..100).map(|i| format!("STOCK{i}")));
        let mut rotation = Rotation::default();
        let mut seen = HashSet::new();
        for tick in 0..10 {
            let batch = rotation.next(&active, &[], true, BATCH);
            assert_eq!(batch.len(), 15);
            assert_eq!(batch.iter().filter(|s| popular.contains(s)).count(), 5);
            seen.extend(batch);
            if tick == 3 {
                assert!(popular.iter().all(|s| seen.contains(s)));
                assert_eq!(TICK * 4, Duration::from_secs(80));
            }
        }
        assert_eq!(seen.len(), active.len());
        // A plan restricted to singles still rotates through both tiers.
        let mut rotation = Rotation::default();
        let mut seen = HashSet::new();
        for _ in 0..150 {
            seen.extend(rotation.next(&active, &[], true, 1));
        }
        assert_eq!(seen.len(), active.len());
    }

    #[test]
    fn only_usable_requested_prices_survive() {
        let a = strings(&["AAPL"]);
        assert_eq!(
            parsed_prices(&json!({"price":"42.12"}), &a),
            [("AAPL".into(), 42.12)]
        );
        assert_eq!(
            parsed_prices(&json!({"AAPL":{"price":42}}), &a),
            [("AAPL".into(), 42.0)]
        );
        let symbols = strings(&["AAPL", "TRX/USD", "BAD", "ZERO", "MISSING", "ERR", "INF"]);
        let body = json!({
            "AAPL":{"price":"110.01"}, "TRX/USD":{"price":"0.123456"},
            "BAD":{"price":"garbage"}, "ZERO":{"price":"0"},
            "ERR":{"code":400,"status":"error","price":2}, "INF":{"price":"inf"},
            "UNREQUESTED":{"price":123}
        });
        assert_eq!(
            parsed_prices(&body, &symbols),
            [("AAPL".into(), 110.01), ("TRX/USD".into(), 0.123456)]
        );
        assert!(parsed_prices(&json!({"code":429,"status":"error"}), &symbols).is_empty());
    }

    #[test]
    fn batch_denial_or_silent_single_response_triggers_paced_singles() {
        assert!(batch_rejected(&json!({"status":"error","code":403})));
        assert!(batch_rejected(&json!({"price":"1.25"})));
        assert!(batch_rejected(&json!({"close":"10.25"})));
        assert!(!batch_rejected(
            &json!({"AAPL":{"price":"110"},"BAD":{"status":"error"}})
        ));
    }

    #[test]
    fn configured_budget_fails_safe() {
        for value in [None, Some("0"), Some("610"), Some("-7"), Some("bad")] {
            assert_eq!(budget(value), 45);
        }
        assert_eq!(budget(Some("12")), 12);
        assert_eq!(budget(Some("55")), 45);
    }

    #[tokio::test(start_paused = true)]
    async fn batch_mode_recovers_without_a_restart_and_can_back_off_again() {
        let mut mode = BatchMode::default();
        assert!(!mode.singles());
        for _ in 0..2 {
            mode.rejected();
            assert!(mode.singles());
            time::advance(Duration::from_secs(3599)).await;
            assert!(mode.singles());
            time::advance(Duration::from_secs(1)).await;
            assert!(!mode.singles());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn occupied_turns_leave_room_for_maintenance() {
        let credits = Credits::new(45, Duration::ZERO);
        let start = Instant::now();
        for _ in 0..3 {
            credits.maintenance.store(true, Ordering::Relaxed);
            let n = credits.batch_size();
            assert_eq!(n, 12);
            credits.acquire(n).await;
            for _ in 0..3 {
                credits.acquire(1).await;
            }
        }
        assert!(start.elapsed() < MINUTE);
        assert_eq!(credits.batch_size(), 15);
        credits.acquire(15).await;
        assert!(start.elapsed() >= MINUTE);
    }

    #[tokio::test(start_paused = true)]
    async fn price_batches_and_background_calls_share_every_rolling_minute() {
        let credits = Credits::new(45, MINUTE);
        let start = Instant::now();
        let mut sends = Vec::new();
        for cost in [
            15, 15, 15, 1, 1, 1, 15, 7, 1, 14, 1, 15, 15, 15, 1, 1, 1, 1, 13, 14, 15, 15,
        ] {
            credits.acquire(cost).await;
            let now = Instant::now();
            sends.push((now, cost));
            let used: usize = sends
                .iter()
                .filter(|(sent, _)| now.duration_since(*sent) < MINUTE)
                .map(|(_, cost)| cost)
                .sum();
            assert!(used <= 45, "{used} in a rolling minute");
        }
        assert_eq!(sends[0].0, start + MINUTE);
        assert_eq!(sends[2].0, start + MINUTE + 2 * TICK);
        assert!(sends[3].0 >= start + 2 * MINUTE);
    }

    #[tokio::test(start_paused = true)]
    async fn concurrent_warmups_cannot_bypass_backoff_or_minute_limit() {
        let credits = Credits::new(45, Duration::ZERO);
        let start = Instant::now();
        let calls = (0..60).map(|_| async {
            credits.acquire(1).await;
            Instant::now()
        });
        let sent = futures_util::future::join_all(calls).await;
        assert_eq!(sent.iter().filter(|t| **t < start + MINUTE).count(), 45);
        credits.backoff(None).await;
        let now = Instant::now();
        credits.acquire(15).await;
        assert!(now.elapsed() >= Duration::from_secs(15));
    }

    #[tokio::test]
    async fn price_429_blocks_other_endpoints_and_preserves_partial_results() {
        let app = Router::new()
            .route(
                "/price",
                get(|| async {
                    (
                        StatusCode::TOO_MANY_REQUESTS,
                        [("retry-after", "37")],
                        "slow down",
                    )
                }),
            )
            .route(
                "/partial",
                get(|| async {
                    r#"{"AAPL":{"price":"10.1"},"IBM":{"code":429,"status":"error"}}"#
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::new();
        let credits = Credits::new(45, Duration::ZERO);
        let start = Instant::now();
        let err = credits
            .send(client.get(format!("{base}/price?apikey=hidden")), 2)
            .await
            .unwrap_err();
        assert!(!format!("{err:#}").contains("hidden"));
        assert!(err.is::<RateLimitedError>());
        assert!(credits.cooldown.lock().await.0 >= start + Duration::from_secs(37));
        assert!(
            time::timeout(Duration::from_millis(20), credits.acquire(1))
                .await
                .is_err()
        );
        let credits = Credits::new(45, Duration::ZERO);
        let data = credits
            .send(client.get(format!("{base}/partial")), 2)
            .await
            .unwrap();
        assert_eq!(
            parsed_prices(&data, &strings(&["AAPL", "IBM"])),
            [("AAPL".into(), 10.1)]
        );
        assert!(credits.cooldown.lock().await.0 >= start + Duration::from_secs(15));
    }

    #[test]
    fn weekday_window_covers_summer_and_winter_but_never_weekends() {
        for (date, fast) in [
            ("2026-07-10T12:59:59Z", false),
            ("2026-07-10T13:00:00Z", true),
            ("2026-12-14T21:14:59Z", true),
            ("2026-12-14T21:15:00Z", false),
            ("2026-12-12T15:00:00Z", false),
            ("2026-12-13T18:00:00Z", false),
        ] {
            assert_eq!(fast_market(date.parse().unwrap()), fast);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn closed_market_ticks_keep_the_readiness_bridge_fresh() {
        let h = Arc::new(Mutex::new(FinanceHealth::new()));
        let gate = crate::init::ReadinessGate::new(Some(MINUTE * 10));
        gate.mark_ready().await;
        let active = strings(&["AAPL", "IBM"]);
        let (_publish, demand) = watch::channel(active.clone());
        let (_send, covered) = watch::channel(vec![]);
        let state = FinanceState {
            subscriptions: active,
            api_key: "unused".into(),
            client: Arc::new(reqwest::Client::new()),
            pool: Arc::new(sqlx::PgPool::connect_lazy("postgres://localhost/unused").unwrap()),
        };
        let saturday = "2026-12-12T15:00:00Z".parse().unwrap();
        let job = tokio::spawn(run_with_clock(
            state,
            demand,
            covered,
            h.clone(),
            move || saturday,
        ));
        for expected in 1..=100 {
            tokio::task::yield_now().await;
            let snap = h.lock().await.get_health();
            assert_eq!(snap.batch_number, expected);
            assert_eq!(snap.connection_status, "idle");
            assert!(snap.advances_readiness(expected - 1));
            assert!(!snap.advances_readiness(expected));
            gate.record_poll().await;
            assert_eq!(gate.http_status().await, StatusCode::OK);
            time::advance(TICK).await;
        }
        job.abort();
    }
}
