use std::{collections::HashMap, sync::{Arc, LazyLock}, time::{Duration, Instant}};

use anyhow::Context;

use reqwest::Client;
use tokio::{net::TcpStream, sync::{Mutex, RwLock, watch}, time};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::protocol::{Message, WebSocketConfig},
};
use futures_util::{SinkExt, StreamExt, stream};
use crate::{database::{PgPool, DatabaseTradeData, Utc, get_trades, insert_symbol, update_previous_close, update_trade}, log::{error, info, warn}};

/// Maximum WebSocket message / frame size we will accept from TwelveData.
/// The real feed sends ~200 byte price events; anything larger is either a
/// protocol error or a hostile server trying to pin memory. 1 MiB is a huge
/// safety margin — more than enough for malformed but legitimate messages.
const MAX_WS_MESSAGE_BYTES: usize = 1 << 20;

use crate::{get_quote, types::{FinanceHealth, PriceEvent, TradeData, WebSocketState}};

const UPDATE_BATCH_SIZE: usize = 10;
const UPDATE_BATCH_TIMEOUT: u64 = 1000;
const UPDATE_BATCH_SIZE_DELAY: u64 = 500;

/// Maximum number of retries for a single trade after transient DB failures so
/// a broken symbol or persistent DB outage cannot spin the queue forever.
const MAX_TRADE_RETRIES: u32 = 3;

/// Base delay before retrying a batch after a DB/trade failure (2 seconds).
const BATCH_FAILURE_BACKOFF_BASE_MS: u64 = 2_000;

/// Maximum delay for exponential batch failure backoff (10 seconds).
const BATCH_FAILURE_BACKOFF_CAP_MS: u64 = 10_000;

/// Symbols whose previous close could not be fetched: symbol -> (failures, next
/// allowed attempt). Without it every tick of such a symbol spends a TwelveData
/// credit. The delay doubles from one minute up to 30 minutes; a success clears it.
#[derive(Default)]
struct QuoteBackoff(HashMap<String, (u32, Instant)>);

impl QuoteBackoff {
    fn blocked(&self, symbol: &str, now: Instant) -> bool {
        self.0.get(symbol).is_some_and(|(_, next)| now < *next)
    }

    fn record_failure(&mut self, symbol: &str, now: Instant) {
        let failures = self.0.get(symbol).map_or(0, |(n, _)| *n).saturating_add(1);
        let delay = Duration::from_secs(60u64 << (failures - 1).min(5)).min(Duration::from_secs(30 * 60));
        self.0.insert(symbol.to_string(), (failures, now + delay));
    }

    fn record_success(&mut self, symbol: &str) {
        self.0.remove(symbol);
    }
}

static QUOTE_BACKOFF: LazyLock<std::sync::Mutex<QuoteBackoff>> = LazyLock::new(Default::default);

const LOG_THROTTLE_INTERVAL: Duration = Duration::from_secs(5);

/// Interval between heartbeat messages sent to TwelveData (30 seconds).
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);

/// Reconnect when nothing at all (price, heartbeat ack, ping) has been read
/// for this long. The heartbeat above elicits traffic every 30 s, so silence
/// this long means a half-open or hung connection, not a quiet market.
const READ_IDLE_TIMEOUT: Duration = Duration::from_secs(120);

/// Maximum time to wait for the TwelveData WebSocket TCP/TLS + HTTP upgrade
/// handshake before failing the attempt so the reconnect loop can back off
/// instead of hanging indefinitely.
const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

async fn connect_ws_with_timeout(
    url: String,
    ws_config: WebSocketConfig,
    timeout_dur: Duration,
) -> anyhow::Result<WebSocketStream<MaybeTlsStream<TcpStream>>> {
    let (ws_stream, _) = time::timeout(
        timeout_dur,
        connect_async_with_config(url, Some(ws_config), false),
    )
    .await
    .map_err(|_| {
        let msg = format!(
            "Timed out after {}s connecting to TwelveData WebSocket",
            timeout_dur.as_secs()
        );
        error!("{}", msg);
        anyhow::anyhow!(msg)
    })?
    .map_err(|e| {
        error!("Failed to connect to TwelveData WebSocket: {}", e);
        anyhow::Error::new(e)
    })?;
    Ok(ws_stream)
}

pub(crate) async fn connect(mut subscriptions: watch::Receiver<Vec<String>>, api_key: String, client: Arc<Client>, pool: Arc<PgPool>, health_state: Arc<Mutex<FinanceHealth>>) -> Result<(), anyhow::Error> {
    let state = Arc::new(RwLock::new(WebSocketState::new()));

    let ws_base = std::env::var("TWELVEDATA_WS_URL")
        .unwrap_or_else(|_| "wss://ws.twelvedata.com/v1/quotes/price".to_string());
    let url = format!("{}?apikey={}", ws_base, api_key);

    // Cap message and frame sizes so a misbehaving server can't stream an
    // unbounded blob into memory. TwelveData events are tiny (~200B).
    // `WebSocketConfig` is `#[non_exhaustive]` in tungstenite 0.28 so we
    // have to use the builder methods instead of struct-literal syntax.
    let ws_config = WebSocketConfig::default()
        .max_message_size(Some(MAX_WS_MESSAGE_BYTES))
        .max_frame_size(Some(MAX_WS_MESSAGE_BYTES));

    let ws_stream = connect_ws_with_timeout(url, ws_config, WS_CONNECT_TIMEOUT).await?;
    info!("WebSocket client connected to TwelveData");

    let (mut writer, reader) = ws_stream.split();
    let current = subscriptions.borrow_and_update().clone();
    send_symbols(&mut writer, "subscribe", &current).await?;
    {
        let mut health = health_state.lock().await;
        health.update_health("connected".into(), 0, 0, None);
        health.active_symbols_count = current.len();
    }

    // A failed write ends the reader through its normal batch-drain path.
    // Reconnects always start from the latest complete snapshot.
    let writes = write_loop(writer, subscriptions, current, health_state.clone());
    tokio::pin!(writes);
    let mut reader = reader.take_until(writes);
    ws_read_loop(&mut reader, state, health_state, move |state_clone, health_clone| {
        process_batch(
            state_clone,
            Arc::clone(&client),
            api_key.clone(),
            Arc::clone(&pool),
            health_clone,
        )
    }).await;
    if let Some(result) = reader.take_result() {
        result?;
    }
    Ok(())
}

async fn send_symbols<S>(writer: &mut S, action: &str, symbols: &[String]) -> anyhow::Result<()>
where
    S: futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
{
    if !symbols.is_empty() {
        let msg = serde_json::json!({"action": action, "params": {"symbols": symbols.join(",")}});
        writer.send(Message::Text(msg.to_string().into())).await
            .with_context(|| format!("send {action} for {} symbols", symbols.len()))?;
    }
    Ok(())
}

async fn write_loop<S>(
    mut writer: S,
    mut subscriptions: watch::Receiver<Vec<String>>,
    mut current: Vec<String>,
    health: Arc<Mutex<FinanceHealth>>,
) -> anyhow::Result<()>
where
    S: futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
{
    let mut heartbeat = time::interval_at(time::Instant::now() + HEARTBEAT_INTERVAL, HEARTBEAT_INTERVAL);
    heartbeat.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = heartbeat.tick() => {
                writer.send(Message::Text(r#"{"action":"heartbeat"}"#.into())).await?;
            }
            Ok(()) = subscriptions.changed() => {
                let next = subscriptions.borrow_and_update().clone();
                // Release credits before asking for replacements at the provider cap.
                let removed: Vec<_> = current.iter().filter(|s| !next.contains(s)).cloned().collect();
                let added: Vec<_> = next.iter().filter(|s| !current.contains(s)).cloned().collect();
                send_symbols(&mut writer, "unsubscribe", &removed).await?;
                send_symbols(&mut writer, "subscribe", &added).await?;
                health.lock().await.active_symbols_count = next.len();
                current = next;
            }
        }
    }
}

async fn wait_for_timer(deadline: Option<time::Instant>) {
    match deadline {
        Some(d) => time::sleep_until(d).await,
        // No timer armed — park forever so select! picks another branch.
        None => std::future::pending::<()>().await,
    }
}

async fn join_active_batch(
    active_batch: &mut Option<tokio::task::JoinHandle<()>>,
) -> Result<(), tokio::task::JoinError> {
    match active_batch.as_mut() {
        Some(handle) => handle.await,
        None => std::future::pending().await,
    }
}

async fn ws_read_loop<S, E, F, Fut>(
    mut reader: S,
    state: Arc<RwLock<WebSocketState>>,
    health_state: Arc<Mutex<FinanceHealth>>,
    mut run_batch: F,
) where
    S: futures_util::Stream<Item = Result<Message, E>> + Unpin,
    E: std::fmt::Display,
    F: FnMut(Arc<RwLock<WebSocketState>>, Arc<Mutex<FinanceHealth>>) -> Fut,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    info!("Now listening for TwelveData price events...");

    let mut last_read = time::Instant::now();
    let mut active_batch: Option<tokio::task::JoinHandle<()>> = None;

    loop {
        // Poll the batch timer without holding the state lock across the
        // await. We snapshot the deadline under a short read lock, then
        // sleep until that instant outside the lock. The previous version
        // did `read → is_some() → drop → write → unwrap()` which would
        // panic if another task cleared the timer in the gap. If the
        // deadline we sleep on is stale (timer was reset while we waited),
        // the post-wake check below treats a missing timer as a benign
        // spurious wake and falls through.
        let timer_deadline = state.read().await.batch_timer.as_ref().map(|t| t.deadline());

        tokio::select! {
            biased;

            join_res = join_active_batch(&mut active_batch) => {
                active_batch = None;
                if let Err(e) = join_res {
                    warn!("Batch task failed to join: {}", e);
                    state.write().await.is_processing_batch = false;
                }
                // Re-arm if trades are queued with no timer (for example, if a
                // timer fired just before the previous task exited).
                let mut state_w = state.write().await;
                if !state_w.update_queue.is_empty() && state_w.batch_timer.is_none() {
                    let delay = next_batch_delay(state_w.update_queue.len());
                    arm_batch_timer(&mut state_w, delay);
                }
            }

            _ = wait_for_timer(timer_deadline) => {
                // After the sleep fires, re-check state under a single write
                // guard. The timer may have been reset (deadline pushed out)
                // or cleared entirely while we slept — in either case treat
                // this as a spurious wake and loop back to re-arm.
                let mut state_w = state.write().await;
                let fire_now = match state_w.batch_timer.as_ref() {
                    Some(t) => t.deadline() <= time::Instant::now(),
                    None => false,
                };
                if !fire_now {
                    continue;
                }
                state_w.batch_timer = None;

                if active_batch.is_none() && !state_w.is_processing_batch {
                    info!("Timer fired, processing batch.");
                    let state_clone = Arc::clone(&state);
                    let health_clone = Arc::clone(&health_state);
                    drop(state_w);
                    active_batch = Some(tokio::spawn(run_batch(state_clone, health_clone)));
                } else {
                    info!("Timer fired, but a batch is already in process. Waiting.");
                }
            }

            _ = time::sleep_until(last_read + READ_IDLE_TIMEOUT) => {
                let error_msg = format!("Nothing received from TwelveData for {}s; reconnecting", READ_IDLE_TIMEOUT.as_secs());
                error!("{}", error_msg);
                state.write().await.last_error_message = Some(error_msg);
                break;
            }

            maybe_msg = reader.next() => {
                let Some(msg) = maybe_msg else {
                    info!("WebSocket stream ended");
                    break;
                };
                last_read = time::Instant::now();
                match msg {
                    Ok(msg) => {
                        if msg.is_text() {
                            let text = msg.to_string();
                            let event: Result<PriceEvent, serde_json::Error> = serde_json::from_str(&text);
                            match event {
                                Ok(ev) if ev.event == "price" => {
                                    // Real-time price update
                                    if let (Some(symbol), Some(price), Some(ts)) = (ev.symbol, ev.price, ev.timestamp) {
                                        let trade = TradeData {
                                            symbol,
                                            price,
                                            timestamp: ts,
                                            day_volume: ev.day_volume,
                                            retries: 0,
                                        };
                                        handle_trade_update(trade, &state).await;
                                    }
                                }
                                Ok(ev) if ev.event == "subscribe-status" => {
                                    info!("Subscription status: {}", text);
                                }
                                Ok(ev) if ev.event == "heartbeat" => {
                                    // Heartbeat acknowledged, nothing to do
                                }
                                Ok(ev) => {
                                    // Unknown event type — log it
                                    warn!("Unhandled event type '{}': {}", ev.event, text);
                                }
                                Err(_) => {
                                    // Could be an error object or unexpected format
                                    if text.contains("error") || text.contains("\"code\"") {
                                        let error_msg = text.clone();
                                        error!("Error message from TwelveData: {}", error_msg);
                                        state.write().await.last_error_message = Some(error_msg);
                                    } else {
                                        warn!("Unexpected message format: {}", text);
                                    }
                                }
                            }
                        } else if msg.is_close() {
                            error!("Server closed connection");
                            state.write().await.last_error_message = Some(String::from("Server closed connection"));
                            break;
                        }
                    }
                    Err(e) => {
                        let error_msg = format!("Error receiving message: {}", e);
                        error!("{}", error_msg);
                        state.write().await.last_error_message = Some(error_msg);
                        break;
                    }
                }
            }
        }
    }

    info!("WebSocket read loop completed.");

    // Update health status to disconnected
    {
        let state_read = state.read().await;
        let mut health = health_state.lock().await;
        health.active_symbols_count = 0;
        let current_batch = health.batch_number;
        health.update_health(
            String::from("disconnected"),
            current_batch,
            state_read.stats.errors,
            state_read.last_error_message.clone(),
        );
    }

    // Wait for any in-flight batch task before draining so we never race it on
    // `is_processing_batch` and strand trades queued while it was running.
    if let Some(handle) = active_batch.take() {
        info!("Waiting for in-flight batch task to finish before exit...");
        if let Err(e) = handle.await {
            warn!("In-flight batch task failed to join on disconnect: {}", e);
            state.write().await.is_processing_batch = false;
        }
    }

    // Drain any remaining queued trades synchronously until empty. Bounded
    // retry counts in `process_batch` guarantee termination even on DB outage.
    while !state.read().await.update_queue.is_empty() {
        info!("Processing final batch before exit...");
        run_batch(Arc::clone(&state), Arc::clone(&health_state)).await;
    }
}

/// Queue a single trade update (TwelveData sends one price event per message).
async fn handle_trade_update(trade: TradeData, state_arc: &Arc<RwLock<WebSocketState>>) {
    let mut state = state_arc.write().await;

    // Validation: Ignore suspiciously long symbols
    if trade.symbol.len() > 20 {
        return;
    }

    let ref_in_queue = state.update_queue.get(&trade.symbol);

    if let Some(trade_in_queue) = ref_in_queue
        && trade_in_queue.timestamp >= trade.timestamp
    {
        return;
    }

    state.update_queue.insert(trade.symbol.clone(), trade);
    drop(state);
    schedule_batch_processing(state_arc).await;
}

fn next_batch_delay(queue_len: usize) -> Duration {
    let delay_ms = if queue_len >= UPDATE_BATCH_SIZE {
        UPDATE_BATCH_SIZE_DELAY
    } else {
        UPDATE_BATCH_TIMEOUT
    };
    Duration::from_millis(delay_ms)
}

fn batch_failure_backoff(consecutive_failures: u32) -> Duration {
    let shift = consecutive_failures.saturating_sub(1).min(4);
    let ms = BATCH_FAILURE_BACKOFF_BASE_MS.saturating_mul(1u64 << shift);
    Duration::from_millis(ms.min(BATCH_FAILURE_BACKOFF_CAP_MS))
}

/// Arm `batch_timer` if none is set, or shorten an existing timer when
/// `candidate < timer.deadline()`. Never pushes an existing deadline later so
/// steady tick streams cannot starve batch flushing.
fn arm_batch_timer(state: &mut WebSocketState, delay: Duration) {
    let now = time::Instant::now();
    let mut candidate = now + delay;
    if let Some(backoff_until) = state.retry_backoff_until
        && backoff_until > candidate
    {
        candidate = backoff_until;
    }

    if let Some(timer) = &mut state.batch_timer {
        if candidate < timer.deadline() {
            timer.as_mut().reset(candidate);
        }
    } else {
        let effective_delay = candidate.saturating_duration_since(now);
        info!(
            "Scheduling batch processing in {}ms (queue: {})",
            effective_delay.as_millis(),
            state.update_queue.len()
        );
        state.batch_timer = Some(Box::pin(time::sleep_until(candidate)));
    }
}

/// Ensure the next batch does not fire before `deadline` (used for failure
/// backoff so transient DB errors do not hot-loop).
fn arm_batch_timer_at_least(state: &mut WebSocketState, deadline: time::Instant) {
    if let Some(timer) = &mut state.batch_timer {
        if timer.deadline() < deadline {
            timer.as_mut().reset(deadline);
        }
    } else {
        state.batch_timer = Some(Box::pin(time::sleep_until(deadline)));
    }
}

async fn schedule_batch_processing(state_arc: &Arc<RwLock<WebSocketState>>) {
    let mut state = state_arc.write().await;
    let delay = next_batch_delay(state.update_queue.len());
    arm_batch_timer(&mut state, delay);
}

/// Requeue failed trades for retry unless they have reached `MAX_TRADE_RETRIES`
/// or a newer (or same-timestamp) trade for that symbol is already queued.
fn requeue_failed_trades(
    update_queue: &mut HashMap<String, TradeData>,
    failed_trades: Vec<TradeData>,
) -> usize {
    let mut requeued = 0;
    for mut trade in failed_trades {
        if trade.retries >= MAX_TRADE_RETRIES {
            warn!(
                "Dropping failed trade for {} (ts={}) after {} retries",
                trade.symbol, trade.timestamp, trade.retries
            );
            continue;
        }
        let superseded = update_queue
            .get(&trade.symbol)
            .is_some_and(|queued| queued.timestamp >= trade.timestamp);
        if superseded {
            continue;
        }
        trade.retries += 1;
        update_queue.insert(trade.symbol.clone(), trade);
        requeued += 1;
    }
    requeued
}

enum BatchRunOutcome {
    Completed {
        processed: u64,
        errors: u64,
        failed_trades: Vec<TradeData>,
    },
    Fatal {
        error: anyhow::Error,
        failed_trades: Vec<TradeData>,
    },
}

async fn process_batch(
    state_arc: Arc<RwLock<WebSocketState>>,
    client: Arc<Client>,
    api_key: String,
    pool: Arc<PgPool>,
    health_state: Arc<Mutex<FinanceHealth>>,
) {
    process_batch_with(state_arc, health_state, move |trades| {
        execute_db_batch(trades, client, api_key, pool)
    })
    .await;
}

async fn execute_db_batch(
    trades: Vec<TradeData>,
    client: Arc<Client>,
    api_key: String,
    pool: Arc<PgPool>,
) -> BatchRunOutcome {
    let all_trades = match get_trades(Arc::clone(&pool)).await {
        Ok(all) => all,
        Err(error) => {
            return BatchRunOutcome::Fatal {
                error,
                failed_trades: trades,
            };
        }
    };
    let trades_map = Arc::new(
        all_trades
            .into_iter()
            .map(|t| (t.symbol.clone(), t))
            .collect::<HashMap<_, _>>(),
    );

    let batch_size = 5;
    let results: Vec<Option<TradeData>> = stream::iter(trades)
        .map(|trade| {
            let trades_map_clone = Arc::clone(&trades_map);
            let client_clone = Arc::clone(&client);
            let api_key_clone = api_key.clone();
            let pool_clone = Arc::clone(&pool);

            async move {
                match process_single_trade(
                    &trade,
                    trades_map_clone,
                    client_clone,
                    &api_key_clone,
                    pool_clone,
                )
                .await
                {
                    Ok(()) => None,
                    Err(e) => {
                        warn!("Error processing trade {}: {}", trade.symbol, e);
                        Some(trade)
                    }
                }
            }
        })
        .buffer_unordered(batch_size)
        .collect()
        .await;

    let total = results.len() as u64;
    let failed_trades: Vec<TradeData> = results.into_iter().flatten().collect();
    let errors = failed_trades.len() as u64;
    let processed = total - errors;

    BatchRunOutcome::Completed {
        processed,
        errors,
        failed_trades,
    }
}

async fn process_batch_with<F, Fut>(
    state_arc: Arc<RwLock<WebSocketState>>,
    health_state: Arc<Mutex<FinanceHealth>>,
    run_batch: F,
) where
    F: FnOnce(Vec<TradeData>) -> Fut,
    Fut: std::future::Future<Output = BatchRunOutcome>,
{
    let (trades, batch_num) = {
        let mut state = state_arc.write().await;

        if state.is_processing_batch || state.update_queue.is_empty() {
            info!(
                "Skipping batch processing (processing: {}, queue: {})",
                state.is_processing_batch,
                state.update_queue.len()
            );
            return;
        }

        state.is_processing_batch = true;

        let trades: Vec<TradeData> = state.update_queue.values().cloned().collect();
        state.update_queue.clear();

        state.stats.batches_processed += 1;
        let batch_num = state.stats.batches_processed;

        info!("Processing batch #{} with {} trades", batch_num, trades.len());

        (trades, batch_num)
    };

    let outcome = run_batch(trades).await;

    let mut state = state_arc.write().await;
    state.is_processing_batch = false;

    let mut had_failure = false;

    match outcome {
        BatchRunOutcome::Completed {
            processed,
            errors,
            failed_trades,
        } => {
            state.stats.total_updates_processed += processed;
            state.stats.errors += errors;

            // Track last error if there were any errors in this batch
            if errors > 0 {
                had_failure = true;
                if state.last_error_message.is_none() {
                    state.last_error_message = Some(format!(
                        "Batch #{} had {} errors processing trades",
                        batch_num, errors
                    ));
                }
                let requeued = requeue_failed_trades(&mut state.update_queue, failed_trades);
                if requeued > 0 {
                    warn!(
                        "Requeued {} failed trade(s) from batch #{} for retry",
                        requeued, batch_num
                    );
                }
            }

            let now = Instant::now();
            let should_log = state.last_log_time.is_none_or(|last| {
                now.duration_since(last) >= LOG_THROTTLE_INTERVAL
            });

            let mut health = health_state.lock().await;
            // Connection status is owned by connect()/ws_read(); preserve the
            // current status so batch completion never overwrites "disconnected".
            let current_status = health.connection_status.clone();
            health.update_health(
                current_status,
                batch_num,
                state.stats.errors,
                state.last_error_message.clone(),
            );
            drop(health);

            if should_log {
                state.last_log_time = Some(now);
                info!(
                    "Batch #{} complete: {} processed, {} errors",
                    batch_num, processed, errors
                );
                info!("Total updates processed: {}", state.stats.total_updates_processed);
            }
        }
        BatchRunOutcome::Fatal {
            error,
            failed_trades,
        } => {
            had_failure = true;
            let error_msg = format!("Batch #{} processing error: {}", batch_num, error);
            warn!("{}", error_msg);
            state.stats.errors += 1;
            state.last_error_message = Some(error_msg.clone());

            let requeued = requeue_failed_trades(&mut state.update_queue, failed_trades);
            if requeued > 0 {
                warn!(
                    "Requeued {} trade(s) from failed batch #{} for retry",
                    requeued, batch_num
                );
            }

            let mut health = health_state.lock().await;
            let current_batch = health.batch_number;
            let current_status = health.connection_status.clone();
            health.update_health(
                current_status,
                current_batch,
                state.stats.errors,
                Some(error_msg),
            );
        }
    }

    if had_failure {
        state.consecutive_batch_failures = state.consecutive_batch_failures.saturating_add(1);
        let backoff = batch_failure_backoff(state.consecutive_batch_failures);
        let backoff_deadline = time::Instant::now() + backoff;
        state.retry_backoff_until = Some(backoff_deadline);
        if !state.update_queue.is_empty() {
            info!(
                "Trades queued after failure ({}), backing off next batch by {}ms",
                state.update_queue.len(),
                backoff.as_millis()
            );
            arm_batch_timer_at_least(&mut state, backoff_deadline);
        }
    } else {
        state.consecutive_batch_failures = 0;
        state.retry_backoff_until = None;
        if !state.update_queue.is_empty() {
            info!("More trades queued ({}), scheduling next batch", state.update_queue.len());
            let delay = next_batch_delay(state.update_queue.len());
            arm_batch_timer(&mut state, delay);
        }
    }
}

async fn process_single_trade(trade: &TradeData, trades_map: Arc<HashMap<String, DatabaseTradeData>>, client: Arc<Client>, api_key: &str, pool: Arc<PgPool>) -> anyhow::Result<()> {
    let (symbol, price, day_volume) = (trade.symbol.clone(), trade.price, trade.day_volume);

    let existing_record = trades_map.get(&symbol).cloned();
    if existing_record.is_none() {
        // A failed insert is an error for this trade (counted in batch errors
        // and health); the stream and the other symbols carry on.
        insert_symbol(Arc::clone(&pool), symbol.clone())
            .await
            .with_context(|| format!("insert symbol {symbol}"))?;
    }
    let mut write_error: Option<anyhow::Error> = None;
    let mut current_record = existing_record.unwrap_or_else(|| {
        info!("Inserting new symbol {}", symbol);

        DatabaseTradeData {
            symbol: symbol.clone(),
            price,
            previous_close: 0.0,
            price_change: 0.0,
            percentage_change: 0.0,
            direction: String::from("up"),
            day_volume: 0,
            last_updated: Utc::now(),
        }
    });

    let quote_blocked = current_record.previous_close <= 0.0
        && QUOTE_BACKOFF.lock().is_ok_and(|b| b.blocked(&symbol, Instant::now()));

    if current_record.previous_close <= 0.0 && !quote_blocked {
        info!("Fetching quote for {}", symbol);

        let mut determined_previous_close: Option<f64> = None;

        match get_quote(symbol.clone(), client, api_key).await {
            Ok(quote) => {
                let pc = quote.previous_close_f64();
                let cp = quote.close_f64();
                if pc > 0.0 {
                    determined_previous_close = Some(pc);
                } else if cp > 0.0 {
                    determined_previous_close = Some(cp);
                }
            }

            Err(e) => {
                error!("Quote API error for {}: {}", symbol, e);
            }
        }

        // Intentionally NO fallback to the current live price. Using the
        // live tick as "previous close" produces a permanently-incorrect
        // baseline that polluted change/percentage calculations for the
        // lifetime of the pod. If TwelveData can't give us a real previous
        // close right now, skip this trade — the daily refresh task in
        // lib.rs::update_all_previous_closes will fill it in on its next run.

        if let Ok(mut b) = QUOTE_BACKOFF.lock() {
            match determined_previous_close {
                Some(_) => b.record_success(&symbol),
                None => b.record_failure(&symbol, Instant::now()),
            }
        }

        if let Some(pc) = determined_previous_close {
            current_record.previous_close = pc;
            if let Err(e) = update_previous_close(Arc::clone(&pool), symbol.clone(), pc).await {
                write_error = Some(e.context(format!("update previous close for {symbol}")));
            }
        }
    }

    if current_record.previous_close <= 0.0 {
        if quote_blocked {
            return Ok(());
        }
        warn!("Skipping {}, unable to determine previous close", symbol);
        return Ok(());
    }

    let previous_close = current_record.previous_close;
    let current_price = price;

    if current_price <= 0.0 {
        warn!("Invalid prices for {}: current={}", symbol, current_price);
        return Ok(());
    }

    let price_change = current_price - previous_close;
    let percentage_change = if previous_close == 0.0 {
        0.0
    } else {
        (price_change / previous_close) * 100.0
    };

    let direction = if price_change >= 0.0 { "up" } else { "down" };

    // One statement: price fields plus the session range (see update_trade).
    // A failed write is an error for the batch, not silently dropped.
    update_trade(
        Arc::clone(&pool),
        symbol.clone(),
        current_price,
        price_change,
        percentage_change,
        direction,
        day_volume,
    ).await?;

    match write_error {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn changed_demand_releases_then_adds_only_the_delta() {
        use tokio_tungstenite::tungstenite::protocol::Role;
        let (client, server) = tokio::io::duplex(4096);
        let writer = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
        let mut reader = WebSocketStream::from_raw_socket(server, Role::Server, None).await;
        let current = vec!["KO".into(), "AAPL".into()];
        let (tx, rx) = watch::channel(current.clone());
        let health = Arc::new(Mutex::new(FinanceHealth::new()));
        let task = tokio::spawn(write_loop(writer, rx, current, health.clone()));
        tx.send(vec!["AAPL".into(), "AMD".into(), "V".into()]).unwrap();
        for (action, symbols) in [("unsubscribe", "KO"), ("subscribe", "AMD,V")] {
            let msg = time::timeout(Duration::from_secs(2), reader.next())
                .await.unwrap().unwrap().unwrap();
            let json: serde_json::Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
            assert_eq!(json["action"], action);
            assert_eq!(json["params"]["symbols"], symbols);
        }
        assert_eq!(health.lock().await.active_symbols_count, 3);
        task.abort();
    }

    #[test]
    fn quote_backoff_grows_caps_and_resets() {
        let t0 = Instant::now();
        let mut b = QuoteBackoff::default();
        assert!(!b.blocked("DAI/USD", t0));
        b.record_failure("DAI/USD", t0);
        assert!(b.blocked("DAI/USD", t0 + Duration::from_secs(59)));
        assert!(!b.blocked("DAI/USD", t0 + Duration::from_secs(61)));
        b.record_failure("DAI/USD", t0);
        assert!(b.blocked("DAI/USD", t0 + Duration::from_secs(119)));
        for _ in 0..40 {
            b.record_failure("DAI/USD", t0);
        }
        assert!(!b.blocked("DAI/USD", t0 + Duration::from_secs(30 * 60 + 1)));
        assert!(!b.blocked("TON/USD", t0), "other symbols are unaffected");
        b.record_success("DAI/USD");
        assert!(!b.blocked("DAI/USD", t0));
    }

    #[tokio::test]
    async fn ws_connect_times_out_when_server_stalls_handshake() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        // Accept TCP and hold the socket open without completing the WS upgrade.
        let _server = tokio::spawn(async move {
            let (_stream, _) = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let url = format!("ws://{addr}/v1/quotes/price?apikey=SECRET");
        let err = connect_ws_with_timeout(url, WebSocketConfig::default(), Duration::from_millis(100))
            .await
            .expect_err("stalled handshake must time out");
        let msg = format!("{err:#}");
        assert!(msg.contains("Timed out"), "unexpected error: {msg}");
        assert!(!msg.contains("SECRET"), "timeout error must not leak API key");
    }

    #[tokio::test]
    async fn process_batch_aborts_on_get_trades_db_error_without_calling_quote() {
        use sqlx::postgres::PgPoolOptions;

        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = closed.local_addr().unwrap().port();
        drop(closed);
        let pool = Arc::new(
            PgPoolOptions::new()
                .acquire_timeout(Duration::from_millis(100))
                .connect_lazy(&format!("postgres://postgres@127.0.0.1:{closed_port}/unused"))
                .unwrap(),
        );

        // Verify get_trades itself propagates the DB error rather than returning empty.
        assert!(get_trades(Arc::clone(&pool)).await.is_err());

        let state = Arc::new(RwLock::new(WebSocketState::new()));
        state.write().await.update_queue.insert(
            "AAPL".to_string(),
            TradeData {
                symbol: "AAPL".to_string(),
                price: 150.0,
                timestamp: 1_700_000_000,
                day_volume: Some(1000),
                retries: 0,
            },
        );
        let health = Arc::new(Mutex::new(FinanceHealth::new()));
        let client = Arc::new(Client::new());

        process_batch(
            Arc::clone(&state),
            client,
            "unused-key".to_string(),
            pool,
            Arc::clone(&health),
        )
        .await;

        let st = state.read().await;
        assert_eq!(st.stats.total_updates_processed, 0);
        assert_eq!(st.stats.errors, 1);
        assert!(
            st.last_error_message
                .as_deref()
                .is_some_and(|m| m.contains("Batch #1 processing error"))
        );
        let requeued = st
            .update_queue
            .get("AAPL")
            .expect("failed get_trades batch must requeue drained trades");
        assert_eq!(requeued.timestamp, 1_700_000_000);
        assert_eq!(requeued.retries, 1);
        assert!(st.batch_timer.is_some(), "requeued trades must arm a backoff timer");
        let h = health.lock().await.get_health();
        assert_eq!(h.batch_number, 0, "failed batch must not advance batch_number");
        assert_eq!(h.error_count, 1);
    }

    fn make_trade(symbol: &str, price: f64, timestamp: u64) -> TradeData {
        TradeData {
            symbol: symbol.to_string(),
            price,
            timestamp,
            day_volume: Some(100),
            retries: 0,
        }
    }

    fn price_msg(symbol: &str, price: f64, timestamp: u64) -> Result<Message, &'static str> {
        let json = format!(
            r#"{{"event":"price","symbol":"{symbol}","price":{price},"timestamp":{timestamp},"day_volume":100}}"#
        );
        Ok(Message::Text(json.into()))
    }

    fn mpsc_ws_stream(
        rx: tokio::sync::mpsc::UnboundedReceiver<Result<Message, &'static str>>,
    ) -> std::pin::Pin<Box<dyn futures_util::Stream<Item = Result<Message, &'static str>> + Send>>
    {
        Box::pin(stream::unfold(rx, |mut rx| async move {
            rx.recv().await.map(|item| (item, rx))
        }))
    }

    #[tokio::test]
    async fn batch_timer_preserves_earlier_deadline_and_shortens_at_batch_size() {
        let state = Arc::new(RwLock::new(WebSocketState::new()));
        let t_before = time::Instant::now();

        // First tick arms the timer at ~now + 1000ms.
        handle_trade_update(make_trade("SYM0", 10.0, 1), &state).await;
        let t_after = time::Instant::now();
        let d1 = state.read().await.batch_timer.as_ref().unwrap().deadline();
        assert!(d1 >= t_before + Duration::from_millis(UPDATE_BATCH_TIMEOUT));
        assert!(d1 <= t_after + Duration::from_millis(UPDATE_BATCH_TIMEOUT));

        // Second tick 50ms later must NOT slide the deadline out.
        time::sleep(Duration::from_millis(50)).await;
        handle_trade_update(make_trade("SYM1", 11.0, 2), &state).await;
        let d2 = state.read().await.batch_timer.as_ref().unwrap().deadline();
        assert_eq!(d2, d1, "later tick below batch size must not push deadline later");

        // Reaching UPDATE_BATCH_SIZE ~100ms in shortens the 1000ms deadline to ~now + 500ms.
        time::sleep(Duration::from_millis(50)).await;
        let t_batch_before = time::Instant::now();
        for i in 2..UPDATE_BATCH_SIZE {
            handle_trade_update(
                make_trade(&format!("SYM{i}"), 10.0 + i as f64, 10 + i as u64),
                &state,
            )
            .await;
        }
        let t_batch_after = time::Instant::now();
        let d_shortened = state.read().await.batch_timer.as_ref().unwrap().deadline();
        assert!(d_shortened < d1, "reaching UPDATE_BATCH_SIZE should shorten an earlier 1000ms timer");
        assert!(d_shortened >= t_batch_before + Duration::from_millis(UPDATE_BATCH_SIZE_DELAY));
        assert!(d_shortened <= t_batch_after + Duration::from_millis(UPDATE_BATCH_SIZE_DELAY));

        // Further steady ticks (<500ms apart) must NEVER push d_shortened later.
        time::sleep(Duration::from_millis(50)).await;
        handle_trade_update(make_trade("SYM_EXTRA", 99.0, 100), &state).await;
        let d_after_extra = state.read().await.batch_timer.as_ref().unwrap().deadline();
        assert_eq!(
            d_after_extra, d_shortened,
            "ticks after reaching UPDATE_BATCH_SIZE must never starve the timer"
        );

        // Separately verify that reaching UPDATE_BATCH_SIZE late (when now + 500ms > existing deadline)
        // preserves the earlier existing deadline instead of pushing it out.
        let late_state = Arc::new(RwLock::new(WebSocketState::new()));
        let original = time::Instant::now() + Duration::from_millis(200);
        late_state.write().await.batch_timer = Some(Box::pin(time::sleep_until(original)));
        for i in 0..UPDATE_BATCH_SIZE {
            handle_trade_update(
                make_trade(&format!("L{i}"), 1.0, 10 + i as u64),
                &late_state,
            )
            .await;
        }
        let after_late_full = late_state.read().await.batch_timer.as_ref().unwrap().deadline();
        assert_eq!(
            after_late_full, original,
            "reaching UPDATE_BATCH_SIZE late must not push an earlier deadline later"
        );
    }

    #[tokio::test]
    async fn ws_read_loop_flushes_batches_under_continuous_fast_ticks() {
        let state = Arc::new(RwLock::new(WebSocketState::new()));
        let health = Arc::new(Mutex::new(FinanceHealth::new()));
        health.lock().await.connection_status = String::from("connected");

        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let flushed_batches = Arc::new(Mutex::new(Vec::<Vec<String>>::new()));
        let flushed_for_runner = Arc::clone(&flushed_batches);

        let reader_task = tokio::spawn(ws_read_loop(
            mpsc_ws_stream(rx),
            Arc::clone(&state),
            Arc::clone(&health),
            move |st, hl| {
                let flushed = Arc::clone(&flushed_for_runner);
                async move {
                    process_batch_with(st, hl, move |trades| async move {
                        let count = trades.len() as u64;
                        let mut syms: Vec<String> = trades.into_iter().map(|t| t.symbol).collect();
                        syms.sort();
                        flushed.lock().await.push(syms);
                        BatchRunOutcome::Completed {
                            processed: count,
                            errors: 0,
                            failed_trades: Vec::new(),
                        }
                    })
                    .await;
                }
            },
        ));

        // Stream 15 ticks 150ms apart (~2.25s total, faster than the 500ms batch-size delay).
        // Under the old sliding-reset bug, zero batches would flush until disconnect.
        for i in 0..15u64 {
            tx.send(price_msg(&format!("T{i}"), 100.0 + i as f64, 1_000 + i))
                .unwrap();
            time::sleep(Duration::from_millis(150)).await;
        }

        let batches_before_disconnect = flushed_batches.lock().await.len();
        assert!(
            batches_before_disconnect >= 2,
            "expected multiple batches to flush during steady 150ms ticks, got {batches_before_disconnect}"
        );

        drop(tx);
        reader_task.await.unwrap();

        let total_processed: usize = flushed_batches.lock().await.iter().map(Vec::len).sum();
        assert_eq!(total_processed, 15);
        assert!(state.read().await.update_queue.is_empty());
    }

    #[tokio::test]
    async fn process_batch_preserves_disconnected_health_status() {
        let state = Arc::new(RwLock::new(WebSocketState::new()));
        state
            .write()
            .await
            .update_queue
            .insert("AAPL".to_string(), make_trade("AAPL", 180.0, 1_700_000_000));
        let health = Arc::new(Mutex::new(FinanceHealth::new()));
        health.lock().await.connection_status = String::from("disconnected");

        process_batch_with(Arc::clone(&state), Arc::clone(&health), |trades| async move {
            BatchRunOutcome::Completed {
                processed: trades.len() as u64,
                errors: 0,
                failed_trades: Vec::new(),
            }
        })
        .await;

        let h = health.lock().await.get_health();
        assert_eq!(
            h.connection_status, "disconnected",
            "completing a batch must never overwrite disconnected status with connected"
        );
        assert_eq!(h.batch_number, 1);
    }

    #[tokio::test]
    async fn ws_read_loop_awaits_inflight_batch_and_drains_remaining_queue_on_disconnect() {
        let state = Arc::new(RwLock::new(WebSocketState::new()));
        let health = Arc::new(Mutex::new(FinanceHealth::new()));
        health.lock().await.connection_status = String::from("connected");

        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let batch1_started = Arc::new(tokio::sync::Notify::new());
        let allow_batch1_finish = Arc::new(tokio::sync::Notify::new());
        let processed_symbols = Arc::new(Mutex::new(Vec::<String>::new()));

        let started_for_runner = Arc::clone(&batch1_started);
        let release_for_runner = Arc::clone(&allow_batch1_finish);
        let symbols_for_runner = Arc::clone(&processed_symbols);

        let reader_task = tokio::spawn(ws_read_loop(
            mpsc_ws_stream(rx),
            Arc::clone(&state),
            Arc::clone(&health),
            move |st, hl| {
                let started = Arc::clone(&started_for_runner);
                let release = Arc::clone(&release_for_runner);
                let syms_out = Arc::clone(&symbols_for_runner);
                async move {
                    process_batch_with(st, hl, move |trades| async move {
                        let is_first = trades.iter().any(|t| t.symbol == "AAPL");
                        if is_first {
                            started.notify_one();
                            release.notified().await;
                        }
                        let count = trades.len() as u64;
                        let mut out = syms_out.lock().await;
                        for t in trades {
                            out.push(t.symbol);
                        }
                        BatchRunOutcome::Completed {
                            processed: count,
                            errors: 0,
                            failed_trades: Vec::new(),
                        }
                    })
                    .await;
                }
            },
        ));

        // Queue AAPL and wait for Batch #1 to start and block in-flight.
        tx.send(price_msg("AAPL", 150.0, 100)).unwrap();
        time::timeout(Duration::from_secs(3), batch1_started.notified())
            .await
            .expect("Batch #1 should start once batch timer fires");
        assert!(state.read().await.is_processing_batch);

        // Queue MSFT and GOOG while Batch #1 is still in-flight, then disconnect.
        tx.send(price_msg("MSFT", 400.0, 101)).unwrap();
        tx.send(price_msg("GOOG", 170.0, 102)).unwrap();
        tx.send(Ok(Message::Close(None))).unwrap();

        // Wait until ws_read_loop exits its loop and marks health disconnected
        // while Batch #1 is still blocked in-flight.
        time::timeout(Duration::from_secs(2), async {
            loop {
                if health.lock().await.connection_status == "disconnected" {
                    break;
                }
                time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("ws_read_loop should mark health disconnected after Close frame");
        assert_eq!(health.lock().await.connection_status, "disconnected");

        // Now let Batch #1 finish; ws_read_loop must await it and then drain MSFT & GOOG.
        allow_batch1_finish.notify_one();
        time::timeout(Duration::from_secs(2), reader_task)
            .await
            .expect("ws_read_loop should finish promptly after in-flight batch completes")
            .unwrap();

        let mut processed = processed_symbols.lock().await.clone();
        processed.sort();
        assert_eq!(
            processed,
            vec!["AAPL", "GOOG", "MSFT"],
            "all in-flight and queued-during-batch trades must be drained on disconnect"
        );
        assert!(state.read().await.update_queue.is_empty());
        assert_eq!(state.read().await.stats.total_updates_processed, 3);
        assert_eq!(
            health.lock().await.connection_status,
            "disconnected",
            "health must remain disconnected after in-flight and final drain batches complete"
        );
    }

    #[test]
    fn requeue_failed_trades_respects_timestamp_precedence_and_retry_cap() {
        let mut queue = HashMap::new();
        // Newer tick already queued for AAPL.
        queue.insert("AAPL".to_string(), make_trade("AAPL", 155.0, 200));
        // Equal-timestamp tick already queued for NVDA.
        queue.insert("NVDA".to_string(), make_trade("NVDA", 120.0, 100));

        let mut exhausted = make_trade("BAD", 10.0, 100);
        exhausted.retries = MAX_TRADE_RETRIES;

        let failed = vec![
            make_trade("AAPL", 150.0, 100), // stale vs ts=200
            make_trade("NVDA", 119.0, 100), // equal ts=100
            make_trade("MSFT", 400.0, 100), // absent -> requeue with retries=1
            exhausted,                      // at retry cap -> drop
        ];

        let requeued = requeue_failed_trades(&mut queue, failed);
        assert_eq!(requeued, 1);

        let aapl = queue.get("AAPL").unwrap();
        assert_eq!(aapl.timestamp, 200);
        assert_eq!(aapl.price, 155.0);
        assert_eq!(aapl.retries, 0);

        let nvda = queue.get("NVDA").unwrap();
        assert_eq!(nvda.price, 120.0);
        assert_eq!(nvda.retries, 0);

        let msft = queue.get("MSFT").unwrap();
        assert_eq!(msft.timestamp, 100);
        assert_eq!(msft.retries, 1);

        assert!(!queue.contains_key("BAD"), "trade at MAX_TRADE_RETRIES must be dropped");
    }

    #[tokio::test]
    async fn process_batch_requeues_on_fatal_and_partial_failure_with_backoff_and_retry_cap() {
        let state = Arc::new(RwLock::new(WebSocketState::new()));
        let health = Arc::new(Mutex::new(FinanceHealth::new()));
        health.lock().await.connection_status = String::from("connected");

        // 1. Fatal failure (simulating get_trades DB outage) while a newer tick arrives for AAPL.
        {
            let mut st = state.write().await;
            st.update_queue.insert("AAPL".to_string(), make_trade("AAPL", 150.0, 100));
            st.update_queue.insert("MSFT".to_string(), make_trade("MSFT", 400.0, 100));
        }

        let t_fail1_before = time::Instant::now();
        let state_for_concurrent_tick = Arc::clone(&state);
        process_batch_with(Arc::clone(&state), Arc::clone(&health), move |trades| async move {
            // Newer AAPL tick arrives while batch is running.
            handle_trade_update(make_trade("AAPL", 152.0, 200), &state_for_concurrent_tick).await;
            BatchRunOutcome::Fatal {
                error: anyhow::anyhow!("connection refused"),
                failed_trades: trades,
            }
        })
        .await;
        let t_fail1_after = time::Instant::now();

        let backoff1_deadline = {
            let st = state.read().await;
            let aapl = st.update_queue.get("AAPL").unwrap();
            assert_eq!(aapl.timestamp, 200, "newer queued AAPL must not be overwritten");
            assert_eq!(aapl.retries, 0);

            let msft = st.update_queue.get("MSFT").unwrap();
            assert_eq!(msft.timestamp, 100);
            assert_eq!(msft.retries, 1);

            let deadline = st.batch_timer.as_ref().unwrap().deadline();
            assert!(
                deadline >= t_fail1_before + Duration::from_millis(BATCH_FAILURE_BACKOFF_BASE_MS),
                "failure must schedule backoff delay instead of hot-looping"
            );
            assert!(
                deadline <= t_fail1_after + Duration::from_millis(BATCH_FAILURE_BACKOFF_BASE_MS)
            );
            assert_eq!(st.consecutive_batch_failures, 1);
            deadline
        };

        // An incoming tick during backoff must not shorten the backoff timer below retry_backoff_until.
        time::sleep(Duration::from_millis(50)).await;
        handle_trade_update(make_trade("GOOG", 170.0, 300), &state).await;
        {
            let st = state.read().await;
            assert_eq!(
                st.batch_timer.as_ref().unwrap().deadline(),
                backoff1_deadline,
                "incoming tick during failure backoff must not collapse backoff delay"
            );
        }

        // 2. Partial per-trade failure: AAPL & GOOG succeed, MSFT fails again (retries 1 -> 2).
        let t_fail2_before = time::Instant::now();
        process_batch_with(Arc::clone(&state), Arc::clone(&health), |trades| async move {
            let mut failed = Vec::new();
            let mut ok = 0u64;
            for t in trades {
                if t.symbol == "MSFT" {
                    failed.push(t);
                } else {
                    ok += 1;
                }
            }
            let errs = failed.len() as u64;
            BatchRunOutcome::Completed {
                processed: ok,
                errors: errs,
                failed_trades: failed,
            }
        })
        .await;
        let t_fail2_after = time::Instant::now();

        {
            let st = state.read().await;
            assert!(!st.update_queue.contains_key("AAPL"));
            assert!(!st.update_queue.contains_key("GOOG"));
            let msft = st.update_queue.get("MSFT").unwrap();
            assert_eq!(msft.retries, 2);
            assert_eq!(st.consecutive_batch_failures, 2);
            // Second consecutive failure doubles backoff to 4000ms.
            let deadline = st.batch_timer.as_ref().unwrap().deadline();
            assert!(deadline >= t_fail2_before + Duration::from_millis(BATCH_FAILURE_BACKOFF_BASE_MS * 2));
            assert!(deadline <= t_fail2_after + Duration::from_millis(BATCH_FAILURE_BACKOFF_BASE_MS * 2));
        }

        // 3. Drive MSFT through retry #3 (retries 2 -> 3) and then exceed MAX_TRADE_RETRIES -> dropped.
        for expected_retries in [Some(3u32), None] {
            state.write().await.batch_timer = None;
            process_batch_with(Arc::clone(&state), Arc::clone(&health), |trades| async move {
                let errs = trades.len() as u64;
                BatchRunOutcome::Completed {
                    processed: 0,
                    errors: errs,
                    failed_trades: trades,
                }
            })
            .await;

            let st = state.read().await;
            assert_eq!(st.update_queue.get("MSFT").map(|t| t.retries), expected_retries);
        }
        assert!(state.read().await.update_queue.is_empty());
        assert!(
            state.read().await.batch_timer.is_none(),
            "once exhausted trades are dropped and queue is empty, no timer should remain armed"
        );

        // 4. Subsequent clean batch resets failure backoff state.
        state.write().await.update_queue.insert("AAPL".to_string(), make_trade("AAPL", 155.0, 400));
        process_batch_with(Arc::clone(&state), Arc::clone(&health), |trades| async move {
            BatchRunOutcome::Completed {
                processed: trades.len() as u64,
                errors: 0,
                failed_trades: Vec::new(),
            }
        })
        .await;

        let st = state.read().await;
        assert_eq!(st.consecutive_batch_failures, 0);
        assert!(st.retry_backoff_until.is_none());
    }

    #[tokio::test]
    async fn ws_read_loop_disconnect_drain_terminates_when_db_stays_down() {
        let state = Arc::new(RwLock::new(WebSocketState::new()));
        let health = Arc::new(Mutex::new(FinanceHealth::new()));
        health.lock().await.connection_status = String::from("connected");

        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        tx.send(price_msg("AAPL", 150.0, 100)).unwrap();
        drop(tx);

        let attempts = Arc::new(Mutex::new(0u32));
        let attempts_for_runner = Arc::clone(&attempts);

        ws_read_loop(
            mpsc_ws_stream(rx),
            Arc::clone(&state),
            Arc::clone(&health),
            move |st, hl| {
                let attempts = Arc::clone(&attempts_for_runner);
                async move {
                    process_batch_with(st, hl, move |trades| async move {
                        *attempts.lock().await += 1;
                        BatchRunOutcome::Fatal {
                            error: anyhow::anyhow!("db down"),
                            failed_trades: trades,
                        }
                    })
                    .await;
                }
            },
        )
        .await;

        assert_eq!(
            *attempts.lock().await,
            MAX_TRADE_RETRIES + 1,
            "disconnect drain must retry at most MAX_TRADE_RETRIES times and then terminate"
        );
        assert!(state.read().await.update_queue.is_empty());
        assert_eq!(health.lock().await.connection_status, "disconnected");
    }
}
