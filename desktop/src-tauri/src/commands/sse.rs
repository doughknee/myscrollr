use crate::state::{SseControl, SseHandle};
use rand::Rng;
use std::sync::Arc;
use std::time::Duration;
use tauri::{Emitter, Manager};
use tokio::sync::{watch, Notify};
use tokio::sync::watch::error::RecvError;

/// The server sends a `: ping` comment every 15 s
/// (`api/internal/platform/constants.go`, `SSEHeartbeatInterval`). Three
/// missed pings means the connection is dead even if TCP has not noticed,
/// as after a sleep (D2-5): reconnect instead of saying "live" for hours.
const IDLE_TIMEOUT: Duration = Duration::from_secs(45);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const TCP_KEEPALIVE: Duration = Duration::from_secs(30);
/// A server that accepts TCP/TLS but never sends response headers must not
/// wedge the loop: the connect timeout alone does not cover that.
const HEADER_TIMEOUT: Duration = Duration::from_secs(30);
const RETRY_AFTER_MIN_SECS: u64 = 1;
const RETRY_AFTER_MAX_SECS: u64 = 300;

/// The next chunk of `stream`, or `None` if it ended or sent nothing for
/// `idle` (any bytes reset the wait, pings included).
async fn next_or_idle<S>(stream: &mut S, idle: Duration) -> Option<S::Item>
where
    S: futures_util::Stream + Unpin,
{
    use futures_util::StreamExt;
    match tokio::time::timeout(idle, stream.next()).await {
        Ok(item) => item,
        Err(_) => {
            log::warn!("SSE stream silent for {}s, reconnecting", idle.as_secs());
            None
        }
    }
}

/// How long to wait before the next connection attempt, and the wait after
/// that. Only a connection that delivered bytes resets it (D3-7): one that
/// answered and then stayed silent until the idle timeout (a proxy holding
/// the stream back) is a failure, so those reconnects back off too.
fn reconnect_wait(backoff_secs: u64, delivered: bool) -> (u64, u64) {
    let wait = if delivered { 1 } else { backoff_secs };
    (wait, (wait * 2).min(30))
}

/// Apply ±25% jitter to `base_secs` using a factor in `[0.75, 1.25]`.
fn apply_jitter(base_secs: u64, factor: f64) -> Duration {
    let clamped = factor.clamp(0.75, 1.25);
    let ms = ((base_secs as f64) * 1000.0 * clamped).round().max(100.0) as u64;
    Duration::from_millis(ms)
}

fn jittered_wait(base_secs: u64) -> Duration {
    let factor = rand::thread_rng().gen_range(0.75..=1.25);
    apply_jitter(base_secs, factor)
}

/// Parse HTTP `Retry-After` delta-seconds header, clamped to `[1, 300]` seconds.
pub(crate) fn parse_retry_after(header: Option<&reqwest::header::HeaderValue>) -> Option<u64> {
    let raw = header?.to_str().ok()?.trim();
    let secs = raw.parse::<u64>().ok()?;
    Some(secs.clamp(RETRY_AFTER_MIN_SECS, RETRY_AFTER_MAX_SECS))
}

/// True when a `cancel_rx.changed()` result means "stop": cancel was sent, or
/// the sender was dropped (nobody can cancel us any more, so never spin on it).
fn cancel_requested(changed: Result<(), RecvError>, cancel_rx: &watch::Receiver<bool>) -> bool {
    changed.is_err() || *cancel_rx.borrow()
}

/// Install `new_ctrl` as the active control and cancel the one it replaced, in
/// one critical section, so two concurrent `start_sse` calls can never leave
/// an uncancelled loop behind.
fn install_control(handle: &SseHandle, new_ctrl: SseControl) {
    let old = handle
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .replace(new_ctrl);
    if let Some(old) = old {
        let _ = old.cancel.send(true);
    }
}

/// Notify the active SSE loop to drop its stale half-open stream and reconnect
/// immediately (called from `presence::resumed` after OS wake-from-sleep).
pub fn wake_sse(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<SseHandle>() else {
        return;
    };
    let guard = state.0.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(ctrl) = guard.as_ref() {
        ctrl.wake.notify_one();
    }
}

/// Connect to the SSE endpoint and stream CDC events to the webview.
/// Cancels any existing SSE connection first. Runs in a background
/// tokio task with automatic reconnection and jittered exponential backoff.
#[tauri::command]
pub async fn start_sse(
    app: tauri::AppHandle,
    token: String,
    api_base: String,
) -> Result<(), String> {
    let validated_base = crate::api_origin::validate_api_base(&api_base)?;

    let (cancel_tx, cancel_rx) = watch::channel(false);
    let wake = Arc::new(Notify::new());
    install_control(
        &app.state::<SseHandle>(),
        SseControl {
            cancel: cancel_tx,
            wake: wake.clone(),
        },
    );

    let sse_url = format!("{validated_base}/events");
    tokio::spawn(sse_loop(app, token, sse_url, cancel_rx, wake));
    Ok(())
}

/// Disconnect from the SSE endpoint.
#[tauri::command]
pub async fn stop_sse(app: tauri::AppHandle) -> Result<(), String> {
    stop_sse_internal(&app);
    app.emit(
        "sse-status",
        serde_json::json!({ "status": "disconnected" }),
    )
    .ok();
    Ok(())
}

fn stop_sse_internal(app: &tauri::AppHandle) {
    let state = app.state::<SseHandle>();
    let control = state
        .0
        .lock()
        .unwrap_or_else(|p| {
            log::warn!("SseHandle mutex was poisoned, recovering");
            p.into_inner()
        })
        .take();
    if let Some(ctrl) = control {
        let _ = ctrl.cancel.send(true);
    }
}

/// Main SSE loop: connect → stream → reconnect on error.
async fn sse_loop(
    app: tauri::AppHandle,
    mut token: String,
    sse_url: String,
    mut cancel_rx: watch::Receiver<bool>,
    wake: Arc<Notify>,
) {
    let client = match reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .tcp_keepalive(Some(TCP_KEEPALIVE))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            log::error!("Failed to build SSE HTTP client: {e}");
            app.emit(
                "sse-status",
                serde_json::json!({ "status": "disconnected", "error": e.to_string() }),
            )
            .ok();
            return;
        }
    };

    let mut backoff_secs = 1u64;
    let mut consecutive_overflows = 0u32;
    const MAX_CONSECUTIVE_OVERFLOWS: u32 = 3;

    let mut first_attempt = true;
    loop {
        if *cancel_rx.borrow() {
            break;
        }

        // A reconnect presents the token stored now, not the one the stream
        // was started with: that one may have expired while the stream was
        // up, and a 401 for it would spend a refresh (D3-6).
        if !first_attempt {
            match crate::auth_store::get_internal_session(&app).await {
                Some(session) => {
                    if !session.access_token.is_empty() {
                        token = session.access_token;
                    }
                }
                None => {
                    // Signed out while the stream was up: do not keep presenting
                    // the stale token.
                    log::info!("SSE reconnect with no session, stopping");
                    app.emit("sse-status", serde_json::json!({ "status": "disconnected" }))
                        .ok();
                    break;
                }
            }
        }
        first_attempt = false;
        let mut delivered = false;
        let mut retry_after_secs: Option<u64> = None;
        let mut woken = false;

        let req = client
            .get(&sse_url)
            .header("Accept", "text/event-stream")
            .header("Authorization", format!("Bearer {token}"));

        let response = tokio::select! {
            biased;
            changed = cancel_rx.changed() => {
                if cancel_requested(changed, &cancel_rx) {
                    break;
                }
                continue;
            }
            _ = wake.notified() => {
                log::info!("SSE connect interrupted by OS resume, reconnecting immediately");
                backoff_secs = 1;
                continue;
            }
            res = async {
                match tokio::time::timeout(HEADER_TIMEOUT, req.send()).await {
                    Ok(res) => res.map_err(|e| e.to_string()),
                    Err(_) => Err("timed out waiting for response headers".to_string()),
                }
            } => res,
        };

        match response {
            Ok(res) if res.status().is_success() => {
                app.emit(
                    "sse-status",
                    serde_json::json!({ "status": "connected" }),
                )
                .ok();

                let mut stream = res.bytes_stream();
                let mut buffer: Vec<u8> = Vec::new();
                let mut overflow = false;
                const MAX_BUFFER: usize = 10 * 1024 * 1024; // 10 MB

                loop {
                    tokio::select! {
                        biased;
                        changed = cancel_rx.changed() => {
                            if cancel_requested(changed, &cancel_rx) {
                                break;
                            }
                        }
                        _ = wake.notified() => {
                            log::info!("SSE stream woken after OS resume, reconnecting");
                            woken = true;
                            break;
                        }
                        chunk = next_or_idle(&mut stream, IDLE_TIMEOUT) => {
                            match chunk {
                                Some(Ok(bytes)) => {
                                    delivered |= !bytes.is_empty();
                                    buffer.extend_from_slice(&bytes);
                                    if buffer.len() > MAX_BUFFER {
                                        log::warn!("SSE buffer exceeded {MAX_BUFFER} bytes, reconnecting");
                                        buffer.clear();
                                        overflow = true;
                                        break;
                                    }
                                    // Process complete SSE frames (delimited by \n\n or \r\n\r\n)
                                    for frame in take_frames(&mut buffer) {
                                        process_sse_frame(&app, &frame);
                                    }
                                }
                                Some(Err(_)) => break, // Stream error, reconnect
                                None => break,         // Stream ended or went silent
                            }
                        }
                    }
                }

                if overflow {
                    consecutive_overflows += 1;
                } else {
                    consecutive_overflows = 0;
                }
            }
            Ok(res) if res.status() == reqwest::StatusCode::UNAUTHORIZED => {
                // Token expired — notify JS so it can refresh and restart
                app.emit(
                    "sse-status",
                    serde_json::json!({ "status": "auth-expired" }),
                )
                .ok();
                break; // Don't retry with a bad token
            }
            Ok(res) if res.status() == reqwest::StatusCode::FORBIDDEN => {
                // Forbidden (e.g. suspended account) — stop retrying instead of
                // spinning forever every 30s. Omit `message` so useSharedSSE does
                // not mistake this for an oversized-frame retry.
                log::warn!("SSE endpoint returned 403 Forbidden; stopping reconnect loop");
                app.emit(
                    "sse-status",
                    serde_json::json!({
                        "status": "error",
                        "code": 403
                    }),
                )
                .ok();
                break;
            }
            Ok(res) => {
                let status = res.status();
                if status == reqwest::StatusCode::TOO_MANY_REQUESTS
                    || status == reqwest::StatusCode::SERVICE_UNAVAILABLE
                {
                    retry_after_secs =
                        parse_retry_after(res.headers().get(reqwest::header::RETRY_AFTER));
                }
                app.emit(
                    "sse-status",
                    serde_json::json!({
                        "status": "error",
                        "code": status.as_u16()
                    }),
                )
                .ok();
            }
            Err(e) => {
                app.emit(
                    "sse-status",
                    serde_json::json!({
                        "status": "disconnected",
                        "error": e
                    }),
                )
                .ok();
            }
        }

        // Check cancellation before sleeping
        if *cancel_rx.borrow() {
            break;
        }

        // Abort after repeated buffer overflows (likely a misbehaving server)
        if consecutive_overflows >= MAX_CONSECUTIVE_OVERFLOWS {
            log::error!(
                "SSE connection aborted after {MAX_CONSECUTIVE_OVERFLOWS} consecutive buffer overflows"
            );
            app.emit(
                "sse-status",
                serde_json::json!({
                    "status": "error",
                    "message": "Connection aborted: server sending oversized data"
                }),
            )
            .ok();
            break;
        }

        app.emit(
            "sse-status",
            serde_json::json!({ "status": "reconnecting" }),
        )
        .ok();

        if woken {
            backoff_secs = 1;
            continue;
        }

        // Exponential backoff: 1s, 2s, 4s, 8s, 16s, 30s max (±25% jitter),
        // honoring Retry-After on 429/503 responses.
        let (wait, next) = reconnect_wait(backoff_secs, delivered);
        let sleep_dur = if let Some(ra) = retry_after_secs {
            jittered_wait(ra)
        } else {
            jittered_wait(wait)
        };

        tokio::select! {
            biased;
            changed = cancel_rx.changed() => {
                if cancel_requested(changed, &cancel_rx) {
                    break;
                }
            }
            _ = wake.notified() => {
                log::info!("SSE backoff interrupted by OS resume, reconnecting now");
                backoff_secs = 1;
                continue;
            }
            _ = tokio::time::sleep(sleep_dur) => {}
        }
        backoff_secs = next;
    }
}

/// Find the earliest SSE blank-line delimiter (`\n\n` or `\r\n\r\n`).
fn find_frame_delimiter(buffer: &[u8]) -> Option<(usize, usize)> {
    let lf = buffer.windows(2).position(|w| w == b"\n\n").map(|p| (p, 2));
    let crlf = buffer
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|p| (p, 4));
    match (lf, crlf) {
        (Some((p1, l1)), Some((p2, l2))) => {
            if p2 <= p1 {
                Some((p2, l2))
            } else {
                Some((p1, l1))
            }
        }
        (Some(x), None) | (None, Some(x)) => Some(x),
        (None, None) => None,
    }
}

/// Remove every complete frame (ending in a blank line `\n\n` or `\r\n\r\n`)
/// from `buffer` and return it decoded. The buffer holds raw bytes and is
/// decoded only here, per frame, so a multibyte character split across two
/// network chunks is never cut: neither `\r` nor `\n` can occur inside a
/// multibyte UTF-8 sequence.
fn take_frames(buffer: &mut Vec<u8>) -> Vec<String> {
    let mut frames = Vec::new();
    while let Some((pos, delim_len)) = find_frame_delimiter(buffer) {
        frames.push(String::from_utf8_lossy(&buffer[..pos]).into_owned());
        buffer.drain(..pos + delim_len);
    }
    frames
}

#[cfg(test)]
mod tests {
    use super::{
        apply_jitter, cancel_requested, install_control, jittered_wait, next_or_idle,
        parse_retry_after, reconnect_wait, take_frames,
    };
    use crate::state::{SseControl, SseHandle};
    use std::sync::{Arc, Mutex};
    use tokio::sync::{watch, Notify};
    use reqwest::header::HeaderValue;
    use std::time::Duration;

    #[test]
    fn silent_connections_back_off_and_data_resets_it() {
        // Connected every time, never a byte (the idle timeout each time).
        let mut backoff = 1;
        let mut waits = Vec::new();
        for _ in 0..7 {
            let (wait, next) = reconnect_wait(backoff, false);
            waits.push(wait);
            backoff = next;
        }
        assert_eq!(waits, [1, 2, 4, 8, 16, 30, 30]);
        // A connection that delivered data starts over at 1 s.
        assert_eq!(reconnect_wait(backoff, true), (1, 2));
    }

    #[test]
    fn jitter_stays_within_plus_minus_25_percent() {
        assert_eq!(apply_jitter(10, 0.75), Duration::from_millis(7_500));
        assert_eq!(apply_jitter(10, 1.00), Duration::from_millis(10_000));
        assert_eq!(apply_jitter(10, 1.25), Duration::from_millis(12_500));
        // Out-of-range factors clamp safely.
        assert_eq!(apply_jitter(10, 0.1), Duration::from_millis(7_500));
        assert_eq!(apply_jitter(10, 5.0), Duration::from_millis(12_500));

        for base in [1u64, 4, 16, 30] {
            let min = Duration::from_millis(base * 750);
            let max = Duration::from_millis(base * 1250);
            for _ in 0..64 {
                let d = jittered_wait(base);
                assert!(d >= min && d <= max, "base={base}s produced {d:?}");
            }
        }
    }

    #[test]
    fn retry_after_parses_and_clamps_delta_seconds() {
        let hv = |s: &str| HeaderValue::from_str(s).unwrap();
        assert_eq!(parse_retry_after(None), None);
        assert_eq!(parse_retry_after(Some(&hv("42"))), Some(42));
        assert_eq!(parse_retry_after(Some(&hv("  15  "))), Some(15));
        assert_eq!(parse_retry_after(Some(&hv("0"))), Some(1));
        assert_eq!(parse_retry_after(Some(&hv("9999"))), Some(300));
        assert_eq!(parse_retry_after(Some(&hv("not-a-number"))), None);
        assert_eq!(parse_retry_after(Some(&hv("-5"))), None);
    }

    #[test]
    fn dropped_cancel_sender_ends_the_loop_instead_of_spinning() {
        tauri::async_runtime::block_on(async {
            let (tx, mut rx) = watch::channel(false);
            drop(tx);
            let changed = rx.changed().await;
            assert!(changed.is_err());
            assert!(cancel_requested(changed, &rx));

            // A live sender that has not cancelled is not a stop.
            let (tx, mut rx) = watch::channel(false);
            tx.send(false).unwrap();
            let changed = rx.changed().await;
            assert!(!cancel_requested(changed, &rx));
            tx.send(true).unwrap();
            let changed = rx.changed().await;
            assert!(cancel_requested(changed, &rx));
        });
    }

    #[test]
    fn install_control_cancels_the_replaced_loop_atomically() {
        let handle = SseHandle(Mutex::new(None));
        let ctrl = || {
            let (tx, rx) = watch::channel(false);
            (
                SseControl {
                    cancel: tx,
                    wake: Arc::new(Notify::new()),
                },
                rx,
            )
        };
        let (c1, rx1) = ctrl();
        let (c2, rx2) = ctrl();
        install_control(&handle, c1);
        assert!(!*rx1.borrow());
        install_control(&handle, c2);
        assert!(*rx1.borrow(), "first loop must be cancelled");
        assert!(!*rx2.borrow(), "newest loop stays live");
        assert!(handle.0.lock().unwrap().is_some());
    }

    #[test]
    fn silent_stream_gives_up_and_a_chunk_does_not() {
        tauri::async_runtime::block_on(async {
            let mut silent = futures_util::stream::pending::<u8>();
            assert_eq!(
                next_or_idle(&mut silent, Duration::from_millis(20)).await,
                None
            );

            let mut ping = futures_util::stream::iter([b':']);
            assert_eq!(
                next_or_idle(&mut ping, Duration::from_millis(20)).await,
                Some(b':')
            );
        });
    }

    #[test]
    fn multibyte_character_split_across_chunks_survives() {
        let text = "data: {\"t\":\"€ café 日本\"}";
        let full = format!("{text}\n\n").into_bytes();
        // Split inside the 3-byte euro sign.
        let cut = full.iter().position(|&b| b == 0xE2).unwrap() + 1;
        let mut buf = full[..cut].to_vec();
        assert!(take_frames(&mut buf).is_empty());
        buf.extend_from_slice(&full[cut..]);
        assert_eq!(take_frames(&mut buf), vec![text.to_string()]);
        assert!(buf.is_empty());
    }

    #[test]
    fn keeps_partial_frame_and_splits_several() {
        let mut buf = b"data: 1\n\ndata: 2\n\ndata: 3".to_vec();
        assert_eq!(take_frames(&mut buf), vec!["data: 1", "data: 2"]);
        assert_eq!(buf, b"data: 3");
    }

    #[test]
    fn splits_crlf_and_mixed_frame_delimiters() {
        let mut buf = b"data: a\r\n\r\ndata: b\n\ndata: c\r\n\r\ndata: tail".to_vec();
        assert_eq!(take_frames(&mut buf), vec!["data: a", "data: b", "data: c"]);
        assert_eq!(buf, b"data: tail");

        // Partial CRLF split across two chunks.
        let mut partial = b"data: split\r\n\r".to_vec();
        assert!(take_frames(&mut partial).is_empty());
        partial.extend_from_slice(b"\n");
        assert_eq!(take_frames(&mut partial), vec!["data: split"]);
        assert!(partial.is_empty());
    }
}

/// Parse a single SSE frame and emit data events to the webview.
fn process_sse_frame(app: &tauri::AppHandle, frame: &str) {
    for line in frame.lines() {
        if let Some(data) = line.strip_prefix("data: ") {
            if let Ok(payload) = serde_json::from_str::<serde_json::Value>(data) {
                app.emit("sse-event", payload).ok();
            }
        }
        // Lines starting with ':' are comments (heartbeats) — ignore
        // Lines starting with 'retry:' set reconnect interval — we use our own backoff
    }
}
