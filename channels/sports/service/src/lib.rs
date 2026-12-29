use std::{collections::{BTreeMap, HashMap, HashSet, VecDeque}, env, fs, sync::Arc};
use anyhow::{Context, Result};
use reqwest::{Client, header, StatusCode};
use tokio::sync::{Mutex, RwLock};
use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, Utc};
use crate::log::{error, info, warn};
use crate::database::{
    PgPool,
    get_tracked_leagues, get_configured_sports_leagues, seed_tracked_leagues, disable_stale_leagues,
    cleanup_old_games, get_live_yesterday_leagues, get_stale_live_games,
    LeagueConfig, TrackedLeague, upsert_game, CleanedData, Team,
    StandingData, upsert_standing, TeamData, upsert_team,
    GameRow, get_game_row, StaleGame,
};
pub use crate::types::{live_poll_interval_secs, HostMinute, HostQuota, MinuteBudget, RateLimiter, SportsHealth, DEFAULT_DAILY_QUOTA};

pub mod log;
pub mod database;
pub mod init;
pub mod types;

/// Number of days ahead to poll in the schedule task. 7 days covers a full
/// week of fixtures — Premier League Saturday matches show up Monday morning.
///
/// Rate-budget impact: only in-season leagues are polled (off-season leagues
/// are skipped in both poll_live and poll_schedule). Worst case on the
/// football host is 4 simultaneous in-season leagues (Aug–Nov, Mar–May):
/// 4 leagues × 8 dates × 48 polls/day = 1,536 schedule calls/day, leaving
/// ~6,000 of the 7,500/day quota for live polling.
const SCHEDULE_DAYS_AHEAD: i64 = 7;

/// Upper bound on a single api-sports.io JSON response body (16 MiB).
/// Prevents an oversized or malformed upstream response from exhausting pod
/// memory when buffered for JSON deserialization.
pub const MAX_RESPONSE_BODY_BYTES: usize = 16 * 1024 * 1024;

/// Upper bound on non-2xx error bodies logged from api-sports.io.
const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;

/// Why a poll produced no data. `Throttled` is api-sports' per-minute limit
/// answering — HTTP 200 with `errors.rateLimit` and an empty `response`, or a
/// 429 — and is deliberately not an error: the limiter has already backed the
/// host off, the poll is not counted, and no game row is touched (REL-229).
#[derive(Debug)]
pub enum PollError {
    Throttled(std::time::Duration),
    Other(anyhow::Error),
}

impl std::fmt::Display for PollError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PollError::Throttled(backoff) => {
                write!(f, "throttled by api-sports (per-minute limit), backing off {}s", backoff.as_secs())
            }
            PollError::Other(e) => write!(f, "{e}"),
        }
    }
}

impl From<anyhow::Error> for PollError {
    fn from(e: anyhow::Error) -> Self { PollError::Other(e) }
}

impl From<reqwest::Error> for PollError {
    fn from(e: reqwest::Error) -> Self { PollError::Other(e.into()) }
}

// =============================================================================
// Service initialization (runs once on startup)
// =============================================================================

/// Outcome of `init_sports_service`. The failure variants name the exact
/// condition so `main.rs` can surface a useful reason via the readiness
/// gate before the process exits.
#[derive(Debug)]
pub enum InitError {
    /// The `tracked_leagues` table has no enabled rows and `configs/leagues.json`
    /// did not supply any either. There is no work to do and nothing to poll.
    NoLeaguesConfigured,
    /// `API_SPORTS_KEY` is missing or empty. The service literally cannot make
    /// a single request.
    MissingApiKey,
    /// HTTP client construction failed — either the TLS stack is broken or the
    /// API key contains bytes that aren't valid in an HTTP header. Both are
    /// unrecoverable config/env problems.
    ClientBuild(String),
}

impl std::fmt::Display for InitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            InitError::NoLeaguesConfigured => {
                write!(f, "No leagues to track: tracked_leagues is empty and configs/leagues.json yielded no entries")
            }
            InitError::MissingApiKey => {
                write!(f, "API_SPORTS_KEY is not set or empty")
            }
            InitError::ClientBuild(msg) => {
                write!(f, "Failed to build HTTP client: {msg}")
            }
        }
    }
}

/// Initialize the sports service: seed tracked leagues from the config file,
/// then load the active set from the database. Returns the API client and
/// tracked leagues on success, or an explicit [`InitError`] so the caller
/// can surface the exact cause via the readiness gate before exiting.
///
/// Note: this function no longer inspects the `games` table for "old ESPN
/// data" and truncates it. That startup-side effect existed during the
/// ESPN → api-sports.io migration (early 2026). It is now an active
/// foot-gun: anything that accidentally leaves a row with an empty `sport`
/// field would wipe the whole table on the next pod restart. All production
/// data has been in the new format for months.
pub async fn init_sports_service(
    pool: &Arc<PgPool>,
) -> Result<(Client, Vec<TrackedLeague>), InitError> {
    info!("Starting sports service...");

    // Seed from JSON config — always upsert to pick up new leagues
    if let Ok(file_contents) = fs::read_to_string("./configs/leagues.json") {
        match serde_json::from_str::<Vec<LeagueConfig>>(&file_contents) {
            Ok(config) => {
                info!("Seeding/updating {} leagues from config", config.len());
                let active_names: Vec<String> = config.iter().map(|l| l.name.clone()).collect();
                if let Err(e) = seed_tracked_leagues(pool.clone(), config).await {
                    error!("Failed to seed tracked leagues: {}", e);
                }
                // Disable any old leagues not in the current config (e.g. ESPN-era names)
                if let Err(e) = disable_stale_leagues(pool, &active_names).await {
                    warn!("Failed to disable stale leagues: {}", e);
                }
            }
            Err(e) => error!("Failed to parse leagues.json: {}", e),
        }
    } else {
        warn!("Could not read ./configs/leagues.json");
    }

    let leagues = get_tracked_leagues(pool.clone()).await;
    if leagues.is_empty() {
        error!("No leagues to track.");
        return Err(InitError::NoLeaguesConfigured);
    }

    // Trim the API key so a trailing newline (common when pasted from a web
    // UI or interpolated via `echo`) doesn't cause `HeaderValue::from_str`
    // to fail deeper in `build_client` with a cryptic error.
    let api_key = env::var("API_SPORTS_KEY").unwrap_or_default().trim().to_string();
    if api_key.is_empty() {
        error!("API_SPORTS_KEY not set. Cannot poll api-sports.io.");
        return Err(InitError::MissingApiKey);
    }

    let client = build_client(&api_key).map_err(|e| InitError::ClientBuild(format!("{e:#}")))?;
    info!("Initialized with {} leagues", leagues.len());
    Ok((client, leagues))
}

// =============================================================================
// Demand-driven league filtering (SCROLLR-10)
// =============================================================================

/// Filter `tracked` down to leagues currently configured by at least one
/// enabled user widget. When `active_demand` is `None` (demand-driven polling
/// disabled or not yet loaded), every tracked league is returned.
pub fn filter_active_leagues(
    tracked: &[TrackedLeague],
    active_demand: Option<&HashSet<String>>,
) -> Vec<TrackedLeague> {
    match active_demand {
        None => tracked.to_vec(),
        Some(active) => tracked
            .iter()
            .filter(|l| active.contains(&l.name))
            .cloned()
            .collect(),
    }
}

/// Return the names of tracked leagues with zero active demand.
pub fn inactive_league_names(
    tracked: &[TrackedLeague],
    active_demand: Option<&HashSet<String>>,
) -> HashSet<String> {
    match active_demand {
        None => HashSet::new(),
        Some(active) => tracked
            .iter()
            .filter(|l| !active.contains(&l.name))
            .map(|l| l.name.clone())
            .collect(),
    }
}

/// Refresh the cached active-demand league set from `user_widgets` and update
/// `rate_limiter`'s inactive set so zero-demand leagues donate their reserved
/// budget to active leagues on the same host.
///
/// Returns `(active_leagues, newly_activated_leagues)`. `newly_activated_leagues`
/// is non-empty only when the cache was already initialized and one or more
/// previously dormant tracked leagues gained an enabled widget, so the caller
/// can backfill schedule/standings/teams right away instead of waiting up to
/// 24h/7d.
///
/// Fail-open on DB errors: preserves the previous cached set (or `None` -> all
/// leagues on startup) so a transient DB blip never silences live sports.
pub async fn refresh_active_demand(
    pool: &Arc<PgPool>,
    tracked: &[TrackedLeague],
    rate_limiter: &RateLimiter,
    cache: &RwLock<Option<HashSet<String>>>,
) -> (Vec<TrackedLeague>, Vec<TrackedLeague>) {
    match get_configured_sports_leagues(pool).await {
        Ok(configured) => {
            let mut guard = cache.write().await;
            let mut newly_activated = Vec::new();
            let changed = guard.as_ref() != Some(&configured);
            if changed {
                if let Some(prev) = guard.as_ref() {
                    newly_activated = tracked
                        .iter()
                        .filter(|l| configured.contains(&l.name) && !prev.contains(&l.name))
                        .cloned()
                        .collect();
                }
                let inactive = inactive_league_names(tracked, Some(&configured));
                let active_count = tracked.len().saturating_sub(inactive.len());
                info!(
                    "[Demand] Active configured sports leagues updated: {}/{} tracked leagues polled ({} dormant skipped, {} newly activated)",
                    active_count,
                    tracked.len(),
                    inactive.len(),
                    newly_activated.len()
                );
                rate_limiter.set_inactive_leagues(inactive);
                *guard = Some(configured);
            }
            (filter_active_leagues(tracked, guard.as_ref()), newly_activated)
        }
        Err(e) => {
            warn!("[Demand] Failed to query user_widgets; keeping previous active league set: {e}");
            let guard = cache.read().await;
            (filter_active_leagues(tracked, guard.as_ref()), Vec::new())
        }
    }
}

/// Read the cached active-demand league list without hitting Postgres.
pub async fn cached_active_leagues(
    tracked: &[TrackedLeague],
    cache: &RwLock<Option<HashSet<String>>>,
) -> Vec<TrackedLeague> {
    let guard = cache.read().await;
    filter_active_leagues(tracked, guard.as_ref())
}

// =============================================================================
// Live polling (fast — today + yesterday when needed, every 30s-1min)
/// Feed a response's rate headers into the limiter for one host.
///
/// Daily: `x-ratelimit-requests-limit` is the plan's daily allocation
/// (adopted in both directions), `x-ratelimit-requests-remaining` what is
/// left today. Apply both together using the request's dispatch order.
///
/// Per minute: the capitalised `X-RateLimit-Limit` / `X-RateLimit-Remaining`
/// pair (header names are case-insensitive) sizes the shared token bucket
/// (REL-229). Distinct names, distinct windows — do not conflate them.
fn adopt_rate_headers(
    headers: &header::HeaderMap,
    host: &str,
    rate_limiter: &RateLimiter,
    req_seq: u64,
) {
    let read = |name: &str| headers.get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u32>().ok());
    const LIMIT: &str = "x-ratelimit-requests-limit";
    const REMAINING: &str = "x-ratelimit-requests-remaining";
    let limit = read(LIMIT);
    let remaining = read(REMAINING);
    // A malformed member invalidates the pair. A missing member is fine.
    if (limit.is_some() || !headers.contains_key(LIMIT))
        && (remaining.is_some() || !headers.contains_key(REMAINING))
    {
        rate_limiter.adopt_daily_headers(host, limit, remaining, req_seq);
    }
    rate_limiter.note_minute_headers(host, read("x-ratelimit-limit"), read("x-ratelimit-remaining"));
}

/// What the `errors` member of an api-sports envelope says.
#[derive(Debug, PartialEq)]
pub enum InBandErrors {
    None,
    RateLimit,
    Other(String),
}

/// api-sports reports problems as HTTP 200 plus `errors`: an object when
/// something is wrong, but an empty array (`[]`) or empty object on success.
pub fn classify_errors(body: &serde_json::Value) -> InBandErrors {
    match body.get("errors") {
        Some(serde_json::Value::Object(m)) if !m.is_empty() => {
            if m.contains_key("rateLimit") {
                InBandErrors::RateLimit
            } else {
                InBandErrors::Other(body["errors"].to_string())
            }
        }
        Some(serde_json::Value::Array(a)) if !a.is_empty() => InBandErrors::Other(body["errors"].to_string()),
        _ => InBandErrors::None,
    }
}

/// Stream an HTTP response body into a buffer up to `max_bytes`, failing as
/// soon as either `Content-Length` or the received byte count exceeds the cap.
async fn read_bounded_body(
    mut resp: reqwest::Response,
    max_bytes: usize,
    label: &str,
) -> Result<Vec<u8>, PollError> {
    if let Some(len) = resp.content_length()
        && len > max_bytes as u64
    {
        return Err(anyhow::anyhow!(
            "[{}] API response exceeded {} byte cap (Content-Length: {})",
            label,
            max_bytes,
            len
        )
        .into());
    }

    let initial_cap = resp
        .content_length()
        .and_then(|n| usize::try_from(n).ok())
        .map(|n| n.min(max_bytes).min(64 * 1024))
        .unwrap_or(0);
    let mut buf = Vec::with_capacity(initial_cap);
    while let Some(chunk) = resp.chunk().await? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(anyhow::anyhow!(
                "[{}] API response exceeded {} byte cap",
                label,
                max_bytes
            )
            .into());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

/// Read at most `max_bytes` of an error response body for logging, without
/// letting a huge upstream error page consume unbounded memory.
async fn read_truncated_error_body(mut resp: reqwest::Response, max_bytes: usize) -> String {
    let mut buf = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        let remaining = max_bytes.saturating_sub(buf.len());
        if remaining == 0 {
            break;
        }
        let take = chunk.len().min(remaining);
        buf.extend_from_slice(&chunk[..take]);
        if take < chunk.len() {
            break;
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

/// One api-sports request, gated by the per-minute bucket.
///
/// Waits for a token, sends, feeds the rate headers back, and unwraps the
/// `{"response": [...], "errors": {...}}` envelope. An in-band
/// `errors.rateLimit` or a 429 backs the host off and returns
/// [`PollError::Throttled`] — the caller must treat that as "no poll
/// happened", never as an empty result.
pub async fn fetch_response(
    client: &Client,
    host: &str,
    label: &str,
    url: &str,
    rate_limiter: &RateLimiter,
) -> Result<Vec<serde_json::Value>, PollError> {
    fetch_response_with_limit(client, host, label, url, rate_limiter, MAX_RESPONSE_BODY_BYTES).await
}

async fn fetch_response_with_limit(
    client: &Client,
    host: &str,
    label: &str,
    url: &str,
    rate_limiter: &RateLimiter,
    max_body_bytes: usize,
) -> Result<Vec<serde_json::Value>, PollError> {
    rate_limiter.acquire_minute().await;
    let req_seq = rate_limiter.begin_request();
    let resp = client.get(url).send().await?;
    adopt_rate_headers(resp.headers(), host, rate_limiter, req_seq);

    let status = resp.status();
    if status == StatusCode::TOO_MANY_REQUESTS {
        return Err(PollError::Throttled(rate_limiter.note_throttled(host)));
    }
    if !status.is_success() {
        let body = read_truncated_error_body(resp, MAX_ERROR_BODY_BYTES).await;
        return Err(anyhow::anyhow!("[{}] API returned {}: {}", label, status, body).into());
    }

    let raw = read_bounded_body(resp, max_body_bytes, label).await?;
    let body: serde_json::Value = serde_json::from_slice(&raw)
        .with_context(|| format!("[{}] invalid JSON response", label))?;
    match classify_errors(&body) {
        InBandErrors::None => {}
        InBandErrors::RateLimit => {
            return Err(PollError::Throttled(rate_limiter.note_throttled(host)));
        }
        // Bad or expired key, exhausted daily quota, plan restriction: HTTP 200
        // with a body that says so. That is a failed poll, not an empty result.
        InBandErrors::Other(detail) => {
            return Err(anyhow::anyhow!("[{}] API returned errors: {}", label, detail).into());
        }
    }
    rate_limiter.note_minute_ok();

    Ok(body.get("response")
        .and_then(|r| r.as_array())
        .cloned()
        .unwrap_or_default())
}

/// Decide whether a `poll_live` cycle succeeded for readiness purposes.
///
/// A cycle counts as healthy only when at least one poll actually succeeded OR
/// zero in-season leagues needed polling (e.g., every tracked league is
/// off-season). When in-season leagues needed polling and 100% of them failed,
/// were throttled (`429` / `errors.rateLimit`), or were skipped for exhausted
/// daily quota, `polls_ok` is 0 and `last_poll` must NOT advance so
/// `/health/ready` degrades once stale (SCROLLR-502).
pub fn live_cycle_succeeded(polls_ok: u32, in_season_attempted: u32) -> bool {
    polls_ok > 0 || in_season_attempted == 0
}

// =============================================================================

/// Poll today's games for live score updates. Called on the fast interval.
/// Also polls yesterday's date for leagues that still have live games from
/// yesterday (handles UTC midnight boundary — US evening games that started
/// on the previous UTC date).
pub async fn poll_live(
    pool: &Arc<PgPool>,
    client: &Client,
    leagues: &[TrackedLeague],
    health_state: &Arc<Mutex<SportsHealth>>,
    rate_limiter: &Arc<RateLimiter>,
) {
    poll_live_with_base(pool, client, leagues, health_state, rate_limiter, None).await;
}

async fn poll_live_with_base(
    pool: &Arc<PgPool>,
    client: &Client,
    leagues: &[TrackedLeague],
    health_state: &Arc<Mutex<SportsHealth>>,
    rate_limiter: &Arc<RateLimiter>,
    base_url_override: Option<&str>,
) {
    let now = Utc::now();
    let today = now.format("%Y-%m-%d").to_string();
    let yesterday = (now - Duration::days(1)).format("%Y-%m-%d").to_string();

    // Check which leagues still have live games from yesterday's UTC date.
    // On DB error this returns empty — we only poll today (fail safe).
    let yesterday_leagues = get_live_yesterday_leagues(pool).await;
    let has_yesterday = !yesterday_leagues.is_empty();
    let yesterday_set: std::collections::HashSet<&str> =
        yesterday_leagues.iter().map(|s| s.as_str()).collect();

    if has_yesterday {
        info!("Yesterday live games detected for {} league(s): {}",
            yesterday_leagues.len(), yesterday_leagues.join(", "));
    }

    let mut total_upserted = 0u32;
    let mut total_failed = 0u32;
    let mut leagues_with_live = 0u32;
    let mut in_season_attempted = 0u32;
    let mut polls_ok = 0u32;
    let mut polls_failed = 0u32;
    let mut polls_throttled = 0u32;
    let mut polls_skipped = 0u32;

    let current_month = now.month() as i32;

    // Consecutive requests go to different hosts: whichever way api-sports
    // scopes its per-minute window, no single host sees a burst from us.
    for league in interleave_by_host(leagues) {
        // Off-season leagues have no fixtures — polling them burns the shared
        // budget pool on requests that return empty. Skip silently (this loop
        // runs every 30-60s; logging would flood).
        if league.is_offseason(current_month) {
            continue;
        }

        // Today always; yesterday too while this league still has live
        // games from yesterday's UTC date.
        let mut dates = vec![(&today, "Live poll")];
        if yesterday_set.contains(league.name.as_str()) {
            dates.push((&yesterday, "Yesterday poll"));
        }
        for (date, what) in dates {
            in_season_attempted += 1;
            if !rate_limiter.try_consume(&league.name) {
                polls_skipped += 1;
                warn!("[{}] Skipping {} — per-league budget exhausted (reserved={}, shared={})",
                    league.name, what.to_lowercase(),
                    rate_limiter.reserved(&league.name),
                    rate_limiter.shared_remaining(&league.sport_api));
                break;
            }
            let poll_res = match base_url_override {
                Some(base) => {
                    let url = format!(
                        "{}{}?league={}&date={}",
                        base.trim_end_matches('/'),
                        games_endpoint(league),
                        league.league_id,
                        date
                    );
                    fetch_games(client, league, &url, rate_limiter).await
                }
                None => poll_league(client, league, date, rate_limiter).await,
            };
            match poll_res {
                Ok(games) => {
                    let (upserted, failed, has_live) = upsert_games(pool, league, games).await;
                    if has_live {
                        leagues_with_live += 1;
                    }
                    total_upserted += upserted;
                    total_failed += failed;
                    polls_ok += 1;
                    crate::database::record_poll_success(pool, &league.name).await;
                }
                Err(PollError::Throttled(backoff)) => {
                    // Not a poll: no success, no error, no row touched. The
                    // host is backing off; the next cycle simply tries again.
                    polls_throttled += 1;
                    warn!("[{}] {} throttled — per-minute limit; backing off {}s", league.name, what, backoff.as_secs());
                    health_state.lock().await.record_throttle();
                }
                Err(PollError::Other(e)) => {
                    error!("[{}] {} error: {}", league.name, what, e);
                    polls_failed += 1;
                    health_state.lock().await.record_error(e.to_string());
                    crate::database::record_poll_error(pool, &league.name, &e.to_string()).await;
                }
            }
        }
    }

    let mut health = health_state.lock().await;
    // A cycle where in-season leagues needed polling and zero succeeded (all
    // failed, throttled, or budget-exhausted) is not a success: leave last_poll
    // alone so /health/ready goes stale by its usual rule (SCROLLR-502).
    if live_cycle_succeeded(polls_ok, in_season_attempted) {
        health.record_success(leagues.len() as u32, leagues_with_live);
    } else {
        warn!(
            "Live poll cycle had 0 successes across {} in-season attempts ({} failed, {} throttled, {} budget-skipped); leaving last_poll unchanged",
            in_season_attempted, polls_failed, polls_throttled, polls_skipped
        );
    }
    health.set_rate_limits(rate_limiter.all_remaining());

    if total_failed > 0 {
        info!("Live poll complete: {} upserted, {} failed across {} leagues", total_upserted, total_failed, leagues.len());
    }
}

// =============================================================================
// Schedule polling (slow — today + 7 days ahead, every 30 min)
// =============================================================================

/// Poll today + SCHEDULE_DAYS_AHEAD upcoming dates to populate the schedule.
/// Each polled league records `last_polled_at` / `last_poll_success_at` so
/// the API can surface a `polling_healthy` indicator. Cleanup of stale games
/// runs at the end of every cycle (per-state thresholds in cleanup_old_games).
pub async fn poll_schedule(
    pool: &Arc<PgPool>,
    client: &Client,
    leagues: &[TrackedLeague],
    rate_limiter: &Arc<RateLimiter>,
) {
    let now = Utc::now();

    // Build list of dates: today, +1 ... +SCHEDULE_DAYS_AHEAD
    let mut dates = Vec::with_capacity((SCHEDULE_DAYS_AHEAD + 1) as usize);
    for offset in 0..=SCHEDULE_DAYS_AHEAD {
        dates.push((now + Duration::days(offset)).format("%Y-%m-%d").to_string());
    }

    // Defensive guard: the loop above always pushes at least one date when
    // `SCHEDULE_DAYS_AHEAD >= 0`, but if the constant were ever changed to a
    // negative value the `.first().unwrap() / .last().unwrap()` below would
    // panic. Bail out with a warning instead.
    if dates.is_empty() {
        warn!("[Sports] poll_schedule invoked with no dates to query");
        return;
    }

    info!("Schedule poll: fetching {} days ({} to {}) for {} leagues",
        dates.len(), dates.first().unwrap(), dates.last().unwrap(), leagues.len());

    let mut total_upserted = 0u32;
    let mut total_failed = 0u32;

    let current_month = now.month() as i32;

    for league in leagues {
        // Formula 1 fetches the whole season (no date param), skip per-date polling
        if league.sport_api == "formula-1" {
            continue;
        }

        // Off-season leagues have no upcoming fixtures inside the 8-date
        // window. Skipping saves 8 requests × 48 cycles/day per dormant
        // league — with three off-season soccer leagues that's ~1,150
        // football-host requests/day spent on empty schedules.
        if league.is_offseason(current_month) {
            info!("[{}] Skipping schedule poll — off-season in month {}", league.name, current_month);
            continue;
        }

        // Every date answered, and none had a fixture: the league is between
        // rounds (an international break is 2-3 weeks, the window is 8 days).
        let mut all_answered = true;
        let mut fixtures_seen = 0usize;

        for date in &dates {
            if !rate_limiter.try_consume(&league.name) {
                warn!("[{}] Skipping schedule poll — per-league budget exhausted (reserved={}, shared={})",
                    league.name,
                    rate_limiter.reserved(&league.name),
                    rate_limiter.shared_remaining(&league.sport_api));
                all_answered = false;
                break;
            }

            // Bookkeeping is called once per (league, date). The "latest call
            // wins" semantics in `record_poll_success` / `record_poll_error`
            // are intentional: across an 8-date cycle, the final tracked_leagues
            // state reflects the most-recent poll outcome. Do not deduplicate
            // to once-per-league or `last_poll_error` will lag a recovered poll.
            match poll_league(client, league, date, rate_limiter).await {
                Ok(games) => {
                    fixtures_seen += games.len();
                    let (upserted, failed, _) = upsert_games(pool, league, games).await;
                    total_upserted += upserted;
                    total_failed += failed;
                    crate::database::record_poll_success(pool, &league.name).await;
                }
                Err(PollError::Throttled(backoff)) => {
                    // The next 30-min cycle covers the same dates; nothing to record.
                    all_answered = false;
                    warn!("[{}] Schedule poll for {} throttled — per-minute limit; backing off {}s",
                        league.name, date, backoff.as_secs());
                }
                Err(PollError::Other(e)) => {
                    all_answered = false;
                    error!("[{}] Schedule poll error for {}: {}", league.name, date, e);
                    crate::database::record_poll_error(pool, &league.name, &e.to_string()).await;
                }
            }
        }

        // SCROLLR-260: an empty window is not an empty league. Ask the one
        // question the window cannot: what is next? One request per empty
        // league per cycle (football only: the other hosts have no `next`).
        if all_answered && fixtures_seen == 0 && league.sport_api == "football"
            && rate_limiter.try_consume(&league.name)
        {
            match fetch_games(client, league, &build_next_url(league, NEXT_FIXTURES), rate_limiter).await {
                Ok(games) => {
                    let (upserted, failed, _) = upsert_games(pool, league, games).await;
                    total_upserted += upserted;
                    total_failed += failed;
                }
                Err(PollError::Throttled(backoff)) => {
                    warn!("[{}] Next-fixtures poll throttled; backing off {}s", league.name, backoff.as_secs());
                }
                Err(PollError::Other(e)) => {
                    error!("[{}] Next-fixtures poll error: {}", league.name, e);
                    crate::database::record_poll_error(pool, &league.name, &e.to_string()).await;
                }
            }
        }
    }

    info!("Schedule poll complete: {} upserted, {} failed", total_upserted, total_failed);

    // Clean up stale games
    match cleanup_old_games(pool).await {
        Ok(count) => {
            if count > 0 {
                info!("Cleaned up {} stale games", count);
            }
        }
        Err(e) => warn!("Failed to clean up old games: {}", e),
    }
}

// =============================================================================
// Standings polling (daily — every 24 hours)
// =============================================================================

/// Poll standings for all enabled leagues. Runs daily.
pub async fn poll_standings(
    pool: &Arc<PgPool>,
    client: &Client,
    leagues: &[TrackedLeague],
    rate_limiter: &Arc<RateLimiter>,
) {
    info!("Starting standings poll for {} leagues", leagues.len());
    for league in leagues {
        // F1 and MMA don't have traditional standings
        if league.sport_api == "formula-1" || league.sport_api == "mma" {
            continue;
        }
        if !rate_limiter.has_budget(&league.sport_api) {
            warn!("[{}] Skipping standings poll — budget low", league.name);
            continue;
        }

        let format_str = league.season_format.as_deref().unwrap_or("calendar");
        let default_season = compute_current_season(format_str);
        let season = league.season.as_deref().unwrap_or(&default_season).to_string();

        let url = api_url(league, &format!("/standings?league={}&season={}", league.league_id, season));
        match fetch_response(client, &league.sport_api, &league.name, &url, rate_limiter).await {
            Ok(response) => {
                parse_and_upsert_standings(pool, &league.name, &season, &league.sport_api, &response).await;
            }
            Err(e) => warn!("[{}] Standings poll skipped: {}", league.name, e),
        }
    }
    info!("Standings poll complete");
}

async fn parse_and_upsert_standings(
    pool: &Arc<PgPool>,
    league_name: &str,
    season: &str,
    sport_api: &str,
    response: &[serde_json::Value],
) {
    // Route to the appropriate parser based on sport API
    match sport_api {
        "football" => parse_football_standings(pool, league_name, season, sport_api, response).await,
        "american-football" => parse_v1_standings(pool, league_name, season, sport_api, response).await,
        "basketball" => parse_basketball_standings(pool, league_name, season, sport_api, response).await,
        "hockey" => parse_hockey_standings(pool, league_name, season, sport_api, response).await,
        "baseball" => parse_basketball_standings(pool, league_name, season, sport_api, response).await, // Same as basketball format
        "rugby" | "afl" => parse_v1_standings(pool, league_name, season, sport_api, response).await,
        "handball" | "volleyball" => parse_basketball_standings(pool, league_name, season, sport_api, response).await,
        _ => {
            // Default to football-style parser
            parse_football_standings(pool, league_name, season, sport_api, response).await;
        }
    }
}

/// Parse soccer/football standings (v3 API, nested league.standings structure)
async fn parse_football_standings(
    pool: &Arc<PgPool>,
    league_name: &str,
    season: &str,
    sport_api: &str,
    response: &[serde_json::Value],
) {
    for entry in response {
        // Football: nested response[].league.standings arrays
        let standings_arrays = if let Some(league_obj) = entry.get("league") {
            league_obj.get("standings").and_then(|s| s.as_array()).cloned().unwrap_or_default()
        } else {
            vec![entry.clone()]
        };

        for group in &standings_arrays {
            let items = if group.is_array() {
                group.as_array().cloned().unwrap_or_default()
            } else {
                vec![group.clone()]
            };

            for item in &items {
                let team = match item.get("team") {
                    Some(t) => t,
                    None => continue,
                };
                let all = item.get("all").or_else(|| item.get("games"));
                let standing = StandingData {
                    league: league_name.to_string(),
                    team_name: team.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string(),
                    team_code: team.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
                    team_logo: team.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
                    rank: item.get("rank").and_then(|r| r.as_i64()).map(|r| r as i32),
                    wins: all.and_then(|a| a.get("win")).and_then(|w| w.as_i64()).unwrap_or(0) as i32,
                    losses: all.and_then(|a| a.get("lose")).and_then(|l| l.as_i64()).unwrap_or(0) as i32,
                    draws: all.and_then(|a| a.get("draw")).and_then(|d| d.as_i64()).unwrap_or(0) as i32,
                    points: item.get("points").and_then(|p| p.as_i64()).map(|p| p as i32),
                    games_played: all.and_then(|a| a.get("played")).and_then(|p| p.as_i64()).unwrap_or(0) as i32,
                    goal_diff: item.get("goalsDiff").and_then(|g| g.as_i64()).map(|g| g as i32),
                    description: item.get("description").and_then(|d| d.as_str()).map(|s| s.to_string()),
                    form: item.get("form").and_then(|f| f.as_str()).map(|s| s.to_string()),
                    group_name: item.get("group").and_then(|g| g.as_str()).map(|s| s.to_string()),
                    season: Some(season.to_string()),
                    sport_api: Some(sport_api.to_string()),
                    pct: None,
                    games_behind: None,
                    otl: None,
                    goals_for: None,
                    goals_against: None,
                    points_for: None,
                    points_against: None,
                    streak: None,
                };
                if let Err(e) = upsert_standing(pool, standing).await {
                    error!("[{}] Failed to upsert standing: {}", league_name, e);
                }
            }
        }
    }
}

/// Parse NFL, Rugby, AFL standings (v1 API, flat structure with won/lost/ties at top level)
async fn parse_v1_standings(
    pool: &Arc<PgPool>,
    league_name: &str,
    season: &str,
    sport_api: &str,
    response: &[serde_json::Value],
) {
    for entry in response {
        // V1 sports: flat response array, each entry is a standing record
        // May have a "league" metadata key but standings are at top level
        // Skip entries that are arrays (these are group containers)
        if entry.is_array() {
            // This is a group array, iterate through items
            for item in entry.as_array().unwrap_or(&vec![]) {
                parse_v1_standing_item(pool, league_name, season, sport_api, item).await;
            }
        } else if entry.is_object() {
            // Check if this is a nested league.standings structure (some responses have this)
            if let Some(nested) = entry.get("league").and_then(|l| l.get("standings")) {
                if let Some(groups) = nested.as_array() {
                    for group in groups {
                        if let Some(items) = group.as_array() {
                            for item in items {
                                parse_v1_standing_item(pool, league_name, season, sport_api, item).await;
                            }
                        }
                    }
                }
            } else {
                // Direct standing item
                parse_v1_standing_item(pool, league_name, season, sport_api, entry).await;
            }
        }
    }
}

async fn parse_v1_standing_item(
    pool: &Arc<PgPool>,
    league_name: &str,
    season: &str,
    sport_api: &str,
    item: &serde_json::Value,
) {
    let team = match item.get("team") {
        Some(t) => t,
        None => return,
    };

    // Extract wins/losses/ties from top-level fields
    let wins = item.get("won").and_then(|w| w.as_i64()).unwrap_or(0) as i32;
    let losses = item.get("lost").and_then(|l| l.as_i64()).unwrap_or(0) as i32;
    let ties = item.get("ties").and_then(|t| t.as_i64()).unwrap_or(0) as i32;
    let games_played = wins + losses + ties;

    // Extract points - can be integer (NHL) or object {for, against} (NFL)
    let (points, points_for, points_against) = if let Some(p) = item.get("points") {
        if let Some(p_int) = p.as_i64() {
            (Some(p_int as i32), None, None)
        } else if let Some(p_obj) = p.as_object() {
            let pf = p_obj.get("for").and_then(|v| v.as_i64()).map(|v| v as i32);
            let pa = p_obj.get("against").and_then(|v| v.as_i64()).map(|v| v as i32);
            (None, pf, pa)
        } else {
            (None, None, None)
        }
    } else {
        (None, None, None)
    };

    // Extract streak
    let streak = item.get("streak").and_then(|s| s.as_str()).map(|s| s.to_string());

    // Group name - can be string (NFL) or object {name} (some v1 responses)
    let group_name = if let Some(g) = item.get("group") {
        if let Some(g_str) = g.as_str() {
            Some(g_str.to_string())
        } else if let Some(g_obj) = g.as_object() {
            g_obj.get("name").and_then(|n| n.as_str()).map(|s| s.to_string())
        } else {
            None
        }
    } else {
        None
    };

    // Calculate PCT using standard sports-notation formatting (.{3}).
    // The old `format!(".{:03}", (pct_val * 1000.0).round() as i32)` path
    // emitted `.1000` for a perfect 1.000 record because `:03` only pads
    // to three *minimum* digits; `{:.3}` naturally yields `1.000`, `0.500`,
    // `0.750`, matching what operators expect to see in an NFL standing.
    let pct = if games_played > 0 {
        let pct_val = (wins as f64) / (games_played as f64);
        Some(format!("{:.3}", pct_val))
    } else {
        None
    };

    let standing = StandingData {
        league: league_name.to_string(),
        team_name: team.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string(),
        team_code: team.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        team_logo: team.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
        rank: item.get("position").or_else(|| item.get("rank")).and_then(|r| r.as_i64()).map(|r| r as i32),
        wins,
        losses,
        draws: ties,
        points,
        games_played,
        goal_diff: None, // Not available in v1 format
        description: item.get("description").and_then(|d| d.as_str()).map(|s| s.to_string()),
        form: item.get("form").and_then(|f| f.as_str()).map(|s| s.to_string()),
        group_name,
        season: Some(season.to_string()),
        sport_api: Some(sport_api.to_string()),
        pct,
        games_behind: None,
        otl: None,
        goals_for: None,
        goals_against: None,
        points_for,
        points_against,
        streak,
    };

    if let Err(e) = upsert_standing(pool, standing).await {
        error!("[{}] Failed to upsert standing: {}", league_name, e);
    }
}

/// Parse NBA, MLB, Handball, Volleyball standings (v1 API with nested games object)
async fn parse_basketball_standings(
    pool: &Arc<PgPool>,
    league_name: &str,
    season: &str,
    sport_api: &str,
    response: &[serde_json::Value],
) {
    for entry in response {
        // V1 sports with games object: flat response array
        if entry.is_array() {
            for item in entry.as_array().unwrap_or(&vec![]) {
                parse_basketball_standing_item(pool, league_name, season, sport_api, item).await;
            }
        } else if entry.is_object() {
            // Check for nested structure
            if let Some(nested) = entry.get("league").and_then(|l| l.get("standings")) {
                if let Some(groups) = nested.as_array() {
                    for group in groups {
                        if let Some(items) = group.as_array() {
                            for item in items {
                                parse_basketball_standing_item(pool, league_name, season, sport_api, item).await;
                            }
                        }
                    }
                }
            } else {
                parse_basketball_standing_item(pool, league_name, season, sport_api, entry).await;
            }
        }
    }
}

async fn parse_basketball_standing_item(
    pool: &Arc<PgPool>,
    league_name: &str,
    season: &str,
    sport_api: &str,
    item: &serde_json::Value,
) {
    let team = match item.get("team") {
        Some(t) => t,
        None => return,
    };

    // Resolve a wins / losses count from a `games.win` or `games.lose`
    // object. The api-sports.io response typically looks like:
    //   {"total": 50}   (NBA) or
    //   {"home": 25, "road": 25, "all": 50}  (MLB)
    // The previous implementation fell back to `.values().next()` which
    // picked an arbitrary field — breaking determinism (the map iteration
    // order is unspecified) and occasionally returning a home-only number
    // as if it were the full season total. Explicitly prefer `total`, then
    // fall back to `home + road` when `total` isn't in the payload.
    fn resolve_wl(node: Option<&serde_json::Value>) -> i64 {
        let Some(n) = node else { return 0 };
        if let Some(total) = n.get("total").and_then(|v| v.as_i64()) {
            return total;
        }
        let home = n.get("home").and_then(|v| v.as_i64()).unwrap_or(0);
        let road = n.get("road").and_then(|v| v.as_i64()).unwrap_or(0);
        home + road
    }

    // NBA/MLB: games object has nested win/lose with {total, percentage}
    let games = item.get("games");
    let (wins, losses, games_played, pct) = if let Some(g) = games {
        let w = resolve_wl(g.get("win")) as i32;
        let l = resolve_wl(g.get("lose")) as i32;
        let gp = g.get("played").and_then(|p| p.as_i64()).unwrap_or(0) as i32;

        // Extract percentage from win.percentage. The feed may send it as
        // a string (already formatted) or a raw float — normalize both to
        // the `.NNN` convention used elsewhere.
        let pct_str = g.get("win").and_then(|w| w.get("percentage")).and_then(|p| {
            if let Some(pct_str) = p.as_str() {
                Some(pct_str.to_string())
            } else {
                p.as_f64().map(|pct_f| format!("{:.3}", pct_f))
            }
        });

        (w, l, gp, pct_str)
    } else {
        (0, 0, 0, None)
    };

    // Points for/against (available in some responses)
    let (points_for, points_against) = if let Some(p) = item.get("points") {
        if let Some(p_obj) = p.as_object() {
            (p_obj.get("for").and_then(|v| v.as_i64()).map(|v| v as i32),
             p_obj.get("against").and_then(|v| v.as_i64()).map(|v| v as i32))
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };

    // Games behind (for MLB)
    let games_behind = item.get("games_behind").and_then(|gb| {
        if let Some(gb_str) = gb.as_str() {
            Some(gb_str.to_string())
        } else {
            gb.as_f64().map(|gb_f| format!("{:.1}", gb_f))
        }
    });

    // Group - can be object {name} or string
    let group_name = if let Some(g) = item.get("group") {
        if let Some(g_str) = g.as_str() {
            Some(g_str.to_string())
        } else if let Some(g_obj) = g.as_object() {
            g_obj.get("name").and_then(|n| n.as_str()).map(|s| s.to_string())
        } else {
            None
        }
    } else {
        None
    };

    let standing = StandingData {
        league: league_name.to_string(),
        team_name: team.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string(),
        team_code: team.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        team_logo: team.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
        rank: item.get("position").or_else(|| item.get("rank")).and_then(|r| r.as_i64()).map(|r| r as i32),
        wins,
        losses,
        draws: 0, // Basketball/Baseball don't have draws
        points: None, // Basketball/MLB don't use points
        games_played,
        goal_diff: None,
        description: item.get("description").and_then(|d| d.as_str()).map(|s| s.to_string()),
        form: item.get("form").and_then(|f| f.as_str()).map(|s| s.to_string()),
        group_name,
        season: Some(season.to_string()),
        sport_api: Some(sport_api.to_string()),
        pct,
        games_behind,
        otl: None,
        goals_for: None,
        goals_against: None,
        points_for,
        points_against,
        streak: item.get("streak").and_then(|s| s.as_str()).map(|s| s.to_string()),
    };

    if let Err(e) = upsert_standing(pool, standing).await {
        error!("[{}] Failed to upsert standing: {}", league_name, e);
    }
}

/// Parse NHL standings (similar to v1 but with overtime losses)
async fn parse_hockey_standings(
    pool: &Arc<PgPool>,
    league_name: &str,
    season: &str,
    sport_api: &str,
    response: &[serde_json::Value],
) {
    for entry in response {
        if entry.is_array() {
            for item in entry.as_array().unwrap_or(&vec![]) {
                parse_hockey_standing_item(pool, league_name, season, sport_api, item).await;
            }
        } else if entry.is_object() {
            if let Some(nested) = entry.get("league").and_then(|l| l.get("standings")) {
                if let Some(groups) = nested.as_array() {
                    for group in groups {
                        if let Some(items) = group.as_array() {
                            for item in items {
                                parse_hockey_standing_item(pool, league_name, season, sport_api, item).await;
                            }
                        }
                    }
                }
            } else {
                parse_hockey_standing_item(pool, league_name, season, sport_api, entry).await;
            }
        }
    }
}

async fn parse_hockey_standing_item(
    pool: &Arc<PgPool>,
    league_name: &str,
    season: &str,
    sport_api: &str,
    item: &serde_json::Value,
) {
    let team = match item.get("team") {
        Some(t) => t,
        None => return,
    };

    // NHL: won, lost, lost_overtime at top level, points is integer
    let wins = item.get("won").and_then(|w| w.as_i64()).unwrap_or(0) as i32;
    let losses = item.get("lost").and_then(|l| l.as_i64()).unwrap_or(0) as i32;
    let otl = item.get("lost_overtime").and_then(|l| l.as_i64()).unwrap_or(0) as i32;
    let games_played = item.get("games").and_then(|g| g.get("played")).and_then(|p| p.as_i64()).unwrap_or(0) as i32;
    
    // Points is directly available as integer in NHL
    let points = item.get("points").and_then(|p| p.as_i64()).map(|p| p as i32);

    // Goals for/against
    let goals_for = item.get("goals_for").and_then(|g| g.as_i64()).map(|g| g as i32);
    let goals_against = item.get("goals_against").and_then(|g| g.as_i64()).map(|g| g as i32);

    // Calculate goal diff
    let goal_diff = match (goals_for, goals_against) {
        (Some(gf), Some(ga)) => Some(gf - ga),
        _ => None,
    };

    // Group name
    let group_name = if let Some(g) = item.get("group") {
        if let Some(g_str) = g.as_str() {
            Some(g_str.to_string())
        } else if let Some(g_obj) = g.as_object() {
            g_obj.get("name").and_then(|n| n.as_str()).map(|s| s.to_string())
        } else {
            None
        }
    } else {
        None
    };

    // Calculate PCT using standard sports-notation formatting — see the
    // equivalent comment in parse_v1_standing_item for why `{:.3}` instead
    // of `.{:03}`.
    let pct = if games_played > 0 {
        let pct_val = (wins as f64) / (games_played as f64);
        Some(format!("{:.3}", pct_val))
    } else {
        None
    };

    let standing = StandingData {
        league: league_name.to_string(),
        team_name: team.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string(),
        team_code: team.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        team_logo: team.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
        rank: item.get("position").or_else(|| item.get("rank")).and_then(|r| r.as_i64()).map(|r| r as i32),
        wins,
        losses,
        draws: 0, // NHL doesn't have draws
        points,
        games_played,
        goal_diff,
        description: item.get("description").and_then(|d| d.as_str()).map(|s| s.to_string()),
        form: item.get("form").and_then(|f| f.as_str()).map(|s| s.to_string()),
        group_name,
        season: Some(season.to_string()),
        sport_api: Some(sport_api.to_string()),
        pct,
        games_behind: None,
        otl: Some(otl),
        goals_for,
        goals_against,
        points_for: None,
        points_against: None,
        streak: item.get("streak").and_then(|s| s.as_str()).map(|s| s.to_string()),
    };

    if let Err(e) = upsert_standing(pool, standing).await {
        error!("[{}] Failed to upsert standing: {}", league_name, e);
    }
}

// =============================================================================
// Teams polling (weekly — every 7 days)
// =============================================================================

/// Poll teams for all enabled leagues. Runs weekly.
pub async fn poll_teams(
    pool: &Arc<PgPool>,
    client: &Client,
    leagues: &[TrackedLeague],
    rate_limiter: &Arc<RateLimiter>,
) {
    info!("Starting teams poll for {} leagues", leagues.len());
    for league in leagues {
        if league.sport_api == "formula-1" || league.sport_api == "mma" {
            continue;
        }
        if !rate_limiter.has_budget(&league.sport_api) {
            warn!("[{}] Skipping teams poll — budget low", league.name);
            continue;
        }

        let format_str = league.season_format.as_deref().unwrap_or("calendar");
        let default_season = compute_current_season(format_str);
        let season = league.season.as_deref().unwrap_or(&default_season).to_string();

        let url = api_url(league, &format!("/teams?league={}&season={}", league.league_id, season));
        match fetch_response(client, &league.sport_api, &league.name, &url, rate_limiter).await {
            Ok(response) => {
                for item in &response {
                    let team = item.get("team").or(Some(item));
                    if let Some(t) = team {
                        let ext_id = t.get("id").and_then(|i| i.as_i64()).unwrap_or(0) as i32;
                        if ext_id == 0 { continue; }
                        let data = TeamData {
                            league: league.name.clone(),
                            external_id: ext_id,
                            name: t.get("name").and_then(|n| n.as_str()).unwrap_or("").to_string(),
                            code: t.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
                            logo: t.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
                            country: t.get("country").and_then(|c| c.as_str()).map(|s| s.to_string()),
                            season: Some(season.clone()),
                        };
                        if let Err(e) = upsert_team(pool, data).await {
                            error!("[{}] Failed to upsert team: {}", league.name, e);
                        }
                    }
                }
            }
            Err(e) => warn!("[{}] Teams poll skipped: {}", league.name, e),
        }
    }
    info!("Teams poll complete");
}

// =============================================================================
// Shared upsert helper
// =============================================================================

/// Upsert a batch of games and return (upserted, failed, has_live).
async fn upsert_games(
    pool: &Arc<PgPool>,
    league: &TrackedLeague,
    games: Vec<CleanedData>,
) -> (u32, u32, bool) {
    let total = games.len();
    let has_live = games.iter().any(|g| g.state == "in");

    let mut upserted = 0u32;
    let mut failed = 0u32;
    for game in games {
        let game_id = game.external_game_id.clone();
        match upsert_game(pool.clone(), game).await {
            Ok(_) => upserted += 1,
            Err(e) => {
                error!("[{}] Failed to upsert game {}: {}", league.name, game_id, e);
                failed += 1;
            }
        }
    }

    if total > 0 {
        info!("[{}] {} games found, {} upserted, {} failed", league.name, total, upserted, failed);
    }

    (upserted, failed, has_live)
}

/// Round-robin the leagues across their hosts: consecutive requests hit
/// different api-sports hosts, so a per-minute wait on one host is never
/// immediately followed by another request to it.
fn interleave_by_host(leagues: &[TrackedLeague]) -> Vec<&TrackedLeague> {
    let mut by_host: BTreeMap<&str, VecDeque<&TrackedLeague>> = BTreeMap::new();
    for l in leagues {
        by_host.entry(l.sport_api.as_str()).or_default().push_back(l);
    }
    let mut out = Vec::with_capacity(leagues.len());
    while out.len() < leagues.len() {
        for queue in by_host.values_mut() {
            if let Some(l) = queue.pop_front() {
                out.push(l);
            }
        }
    }
    out
}

// =============================================================================
// Stale-live sweep (every few minutes)
// =============================================================================

/// Most rows one sweep re-fetches. Each is one request on the game's host,
/// budgeted like any poll; the cap keeps a Saturday of uncovered FCS
/// fixtures from spending the day's quota on games nobody scores.
const STALE_SWEEP_MAX_ROWS: i64 = 20;

/// Re-fetch BY ID every game that should be moving but is not (REL-230).
///
/// The date-window polls only ever see today and, while something is still
/// live, yesterday. A game that is still `in` (or `pre` past its start) once
/// its date has fallen out of that window is never asked about again — it
/// sits frozen until the 24 h cleanup deletes it. This sweep asks upstream
/// about the row itself. It also re-asks about rows whose date poll keeps
/// returning a stale status (the Sep 6 2026 MLB stall: `IN8` for hours while
/// the game was final) — a second endpoint is a second chance, and the log
/// line records when upstream still says the same thing, so a stale row can
/// be told apart from a stale ingester.
pub async fn sweep_stale_live(
    pool: &Arc<PgPool>,
    client: &Client,
    leagues: &[TrackedLeague],
    health_state: &Arc<Mutex<SportsHealth>>,
    rate_limiter: &Arc<RateLimiter>,
    stale_after_mins: i64,
) {
    let rows = match get_stale_live_games(pool, stale_after_mins, STALE_SWEEP_MAX_ROWS).await {
        Ok(rows) => rows,
        Err(e) => {
            warn!("Stale-live sweep skipped — query failed: {}", e);
            return;
        }
    };
    if rows.is_empty() {
        return;
    }
    info!("Stale-live sweep: {} row(s) to re-fetch by id", rows.len());

    let by_name: HashMap<&str, &TrackedLeague> =
        leagues.iter().map(|l| (l.name.as_str(), l)).collect();
    let (mut refreshed, mut unchanged) = (0u32, 0u32);
    // One statsapi request per date per sweep, not per row (REL-233).
    let mut statsapi_cache: HashMap<String, serde_json::Value> = HashMap::new();
    for row in rows {
        // A league that is no longer tracked keeps its rows until cleanup.
        let Some(league) = by_name.get(row.league.as_str()) else { continue };
        if !rate_limiter.try_consume(&league.name) {
            warn!("[{}] Stale-live sweep skipped — per-league budget exhausted", league.name);
            continue;
        }
        let url = build_api_url_by_id(league, &row.external_game_id);
        match fetch_games(client, league, &url, rate_limiter).await {
            Ok(games) => {
                let Some(game) = games.into_iter().find(|g| g.external_game_id == row.external_game_id) else {
                    warn!("[{}] Stale-live {}: upstream returned nothing for this id (was {} {}, started {} min ago)",
                        league.name, row.external_game_id, row.state,
                        row.status_short.as_deref().unwrap_or("?"), row.started_mins_ago);
                    if league.name == "MLB" {
                        mlb_statsapi_fallback(pool, client, &row, &mut statsapi_cache).await;
                    }
                    continue;
                };
                let same = game.status_short == row.status_short;
                info!("[{}] Stale-live {}: {} {} → {} {} (row updated {} min ago, started {} min ago){}",
                    league.name, row.external_game_id,
                    row.state, row.status_short.as_deref().unwrap_or("?"),
                    game.state, game.status_short.as_deref().unwrap_or("?"),
                    row.updated_mins_ago, row.started_mins_ago,
                    if same { " — unchanged upstream, api-sports lag" } else { "" });
                if same { unchanged += 1 } else { refreshed += 1 }
                // Still stale upstream too — MLB gets a second opinion from
                // statsapi before falling back to writing the same data.
                let fixed_via_statsapi = same
                    && league.name == "MLB"
                    && mlb_statsapi_fallback(pool, client, &row, &mut statsapi_cache).await;
                if !fixed_via_statsapi {
                    if let Err(e) = upsert_game(pool.clone(), game).await {
                        error!("[{}] Stale-live {}: upsert failed: {}", league.name, row.external_game_id, e);
                    }
                }
            }
            Err(PollError::Throttled(backoff)) => {
                warn!("[{}] Stale-live sweep throttled — per-minute limit; backing off {}s and stopping this round",
                    league.name, backoff.as_secs());
                health_state.lock().await.record_throttle();
                break;
            }
            Err(PollError::Other(e)) => {
                error!("[{}] Stale-live {}: {}", league.name, row.external_game_id, e);
            }
        }
    }
    info!("Stale-live sweep complete: {} moved, {} unchanged upstream", refreshed, unchanged);
}

// =============================================================================
// MLB statsapi fallback for stuck stale-live rows (REL-233)
// =============================================================================
//
// api-sports occasionally keeps re-serving the same live status by id for
// hours (the Sep 6 2026 MLB stall this ticket follows up on). MLB alone has a
// free, keyless second source — statsapi.mlb.com — so when the by-id re-fetch
// above comes back unchanged or empty for an MLB row, this checks statsapi's
// schedule for the row's game date before giving up. Never primary, never
// through the api-sports rate limiter (different host, different budget),
// and MLB only: other baseball leagues (NPB) have no statsapi to fall back to.

/// One game's relevant fields out of a statsapi `/schedule?hydrate=linescore`
/// response.
#[derive(Debug, Clone, PartialEq)]
pub struct StatsApiGame {
    pub detailed_state: String,
    pub home_name: String,
    pub away_name: String,
    pub home_score: Option<i32>,
    pub away_score: Option<i32>,
    pub inning: Option<i64>,
}

/// Pull every game out of a statsapi schedule response (one date, possibly
/// several games). A game missing a field this needs is dropped rather than
/// guessed at.
pub fn parse_statsapi_schedule(body: &serde_json::Value) -> Vec<StatsApiGame> {
    body.get("dates")
        .and_then(|d| d.as_array())
        .into_iter()
        .flatten()
        .filter_map(|d| d.get("games")?.as_array())
        .flatten()
        .filter_map(|g| {
            let status = g.get("status")?;
            let detailed_state = status.get("detailedState")?.as_str()?.to_string();
            let teams = g.get("teams")?;
            let home = teams.get("home")?;
            let away = teams.get("away")?;
            let home_name = home.get("team")?.get("name")?.as_str()?.to_string();
            let away_name = away.get("team")?.get("name")?.as_str()?.to_string();
            let home_score = home.get("score").and_then(|s| s.as_i64()).map(|s| s as i32);
            let away_score = away.get("score").and_then(|s| s.as_i64()).map(|s| s as i32);
            let inning = g.get("linescore").and_then(|l| l.get("currentInning")).and_then(|i| i.as_i64());
            Some(StatsApiGame { detailed_state, home_name, away_name, home_score, away_score, inning })
        })
        .collect()
}

/// Map statsapi's `detailedState` onto the api-sports short/long status
/// vocabulary `map_status_to_state` and `build_detail` already render —
/// exactly the vocabulary this ticket named, nothing guessed for the rest.
pub fn statsapi_status_to_api_sports(detailed_state: &str, inning: Option<i64>) -> Option<(String, String)> {
    match detailed_state {
        "Final" | "Game Over" | "Completed Early" => Some(("FT".to_string(), detailed_state.to_string())),
        "In Progress" => Some((format!("IN{}", inning.unwrap_or(0)), detailed_state.to_string())),
        "Postponed" => Some(("PST".to_string(), detailed_state.to_string())),
        "Suspended" => Some(("SUSP".to_string(), detailed_state.to_string())),
        "Cancelled" => Some(("CANC".to_string(), detailed_state.to_string())),
        _ => None,
    }
}

/// Turn a statsapi match into the same `CleanedData` shape `parse_baseball_game`
/// produces, so `upsert_game` and the chip formatter can't tell the
/// difference. Everything statsapi doesn't know (logos, codes, venue, link,
/// season, start_time) is carried forward from the row already in the
/// database rather than nulled out.
pub fn statsapi_game_to_cleaned_data(existing: &GameRow, game: &StatsApiGame, mapped: (String, String)) -> CleanedData {
    let (status_short, status_long) = mapped;
    let state = map_status_to_state(&status_short).to_string();
    let timer = if state == "in" { game.inning.map(|i| format!("Inn {}", i)) } else { None };
    let detail = build_detail(&status_short, Some(status_long.as_str()), timer.as_deref());
    CleanedData {
        league: existing.league.clone(),
        sport: existing.sport.clone(),
        external_game_id: existing.external_game_id.clone(),
        link: existing.link.clone(),
        home_team: Team {
            name: existing.home_team_name.clone(),
            logo: existing.home_team_logo.clone(),
            score: game.home_score.or(existing.home_team_score),
            code: existing.home_team_code.clone(),
        },
        away_team: Team {
            name: existing.away_team_name.clone(),
            logo: existing.away_team_logo.clone(),
            score: game.away_score.or(existing.away_team_score),
            code: existing.away_team_code.clone(),
        },
        start_time: existing.start_time,
        short_detail: detail,
        state,
        status_short: Some(status_short),
        status_long: Some(status_long),
        timer,
        venue: existing.venue.clone(),
        season: existing.season.clone(),
    }
}

/// `statsapi.mlb.com`'s schedule URL for one date. `STATSAPI_BASE_URL`
/// redirects to a mock the same way `API_SPORTS_BASE_URL` does for
/// api-sports, so tests never hit the real host.
fn statsapi_schedule_url(date: &str) -> String {
    let base = env::var("STATSAPI_BASE_URL").unwrap_or_else(|_| "https://statsapi.mlb.com".to_string());
    format!("{}/api/v1/schedule?sportId=1&date={}&hydrate=linescore", base.trim_end_matches('/'), date)
}

/// One request, cached by the caller so a sweep never asks statsapi about
/// the same date twice. Not routed through `RateLimiter` — a different host
/// with its own (much looser) limits, not api-sports' per-minute budget.
async fn fetch_statsapi_schedule(client: &Client, date: &str) -> Result<serde_json::Value> {
    let url = statsapi_schedule_url(date);
    let resp = client.get(&url).send().await.context("statsapi request failed")?;
    if !resp.status().is_success() {
        anyhow::bail!("statsapi returned HTTP {}", resp.status());
    }
    resp.json::<serde_json::Value>().await.context("statsapi response wasn't JSON")
}

/// Check statsapi for one stuck MLB row: today's (row's local date)
/// schedule, then yesterday's if no match. Returns true when it found and
/// wrote a match, so the caller can skip re-writing the still-stale
/// api-sports data.
async fn mlb_statsapi_fallback(
    pool: &Arc<PgPool>,
    client: &Client,
    row: &StaleGame,
    cache: &mut HashMap<String, serde_json::Value>,
) -> bool {
    let existing = match get_game_row(pool, &row.league, &row.external_game_id).await {
        Ok(Some(r)) => r,
        Ok(None) => return false, // row vanished between the sweep query and now
        Err(e) => {
            warn!("[MLB] Stale-live {}: couldn't reload row for statsapi fallback: {}", row.external_game_id, e);
            return false;
        }
    };

    let ny_date = existing.start_time.with_timezone(&chrono_tz::America::New_York).date_naive();
    let candidate_dates = [ny_date, ny_date - Duration::days(1)];
    for date in candidate_dates {
        let date_str = date.format("%Y-%m-%d").to_string();
        let body = match cache.get(&date_str) {
            Some(cached) => cached.clone(),
            None => match fetch_statsapi_schedule(client, &date_str).await {
                Ok(b) => {
                    cache.insert(date_str.clone(), b.clone());
                    b
                }
                Err(e) => {
                    warn!("[MLB] statsapi schedule fetch for {} failed: {}", date_str, e);
                    continue;
                }
            },
        };
        let games = parse_statsapi_schedule(&body);
        let Some(g) = games.iter().find(|g| {
            g.home_name == existing.home_team_name && g.away_name == existing.away_team_name
        }) else {
            continue;
        };
        let Some(mapped) = statsapi_status_to_api_sports(&g.detailed_state, g.inning) else {
            warn!("[MLB] Stale-live {}: statsapi says '{}' — unrecognized, leaving row alone",
                row.external_game_id, g.detailed_state);
            return false;
        };
        let old_short = existing.status_short.as_deref().unwrap_or("?");
        let (old_home, old_away) = (existing.home_team_score.unwrap_or(0), existing.away_team_score.unwrap_or(0));
        let cleaned = statsapi_game_to_cleaned_data(&existing, g, mapped);
        info!("[MLB] Stale-live {}: {} {}-{} → {} {}-{} via statsapi",
            row.external_game_id, old_short, old_home, old_away,
            cleaned.state, cleaned.home_team.score.unwrap_or(0), cleaned.away_team.score.unwrap_or(0));
        return match upsert_game(pool.clone(), cleaned).await {
            Ok(_) => true,
            Err(e) => {
                error!("[MLB] Stale-live {}: statsapi upsert failed: {}", row.external_game_id, e);
                false
            }
        };
    }
    warn!("[MLB] Stale-live {}: no statsapi match for '{}' @ '{}' on {} or {} — leaving row alone",
        row.external_game_id, existing.away_team_name, existing.home_team_name,
        candidate_dates[0], candidate_dates[1]);
    false
}

// =============================================================================
// HTTP client
// =============================================================================

/// Build the HTTP client used for all api-sports.io requests. Fails with
/// context rather than panicking so `init_sports_service` can surface the
/// error through the readiness gate instead of taking the process down via
/// an uncaught `.expect()`.
fn build_client(api_key: &str) -> Result<Client> {
    let mut headers = header::HeaderMap::new();
    let header_value = header::HeaderValue::from_str(api_key)
        .context("API_SPORTS_KEY contains bytes that aren't valid in an HTTP header value")?;
    headers.insert("x-apisports-key", header_value);

    Client::builder()
        .default_headers(headers)
        .connect_timeout(std::time::Duration::from_secs(5))
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .context("reqwest client build failed (TLS stack? DNS resolver?)")
}

// =============================================================================
// League polling
// =============================================================================

async fn poll_league(
    client: &Client,
    league: &TrackedLeague,
    date: &str,
    rate_limiter: &RateLimiter,
) -> Result<Vec<CleanedData>, PollError> {
    fetch_games(client, league, &build_api_url(league, date), rate_limiter).await
}

/// Fetch one games URL for a league and parse every item the sport's
/// parser accepts. The URL is the caller's so tests can point it at a mock.
pub async fn fetch_games(
    client: &Client,
    league: &TrackedLeague,
    url: &str,
    rate_limiter: &RateLimiter,
) -> Result<Vec<CleanedData>, PollError> {
    let response = fetch_response(client, &league.sport_api, &league.name, url, rate_limiter).await?;
    Ok(response.iter().filter_map(|item| parse_game(item, league)).collect())
}

/// Compute the current season string dynamically based on the league's
/// `season_format` and today's date. This eliminates the need to manually
/// update season values in `leagues.json` every year.
///
/// Supported formats:
///   - `"cross-year"`    — YYYY-YYYY, new season starts October (NBA, NCAA Basketball)
///   - `"fall-october"`  — YYYY (start year), new season starts October (NHL)
///   - `"fall-august"`   — YYYY (start year), new season starts August (NFL, NCAA Football, Soccer)
///   - `"calendar"`      — YYYY, always the current calendar year (MLB, MLS, F1)
fn compute_current_season(season_format: &str) -> String {
    let now = Utc::now();
    season_for(season_format, now.year(), now.month())
}

/// [`compute_current_season`] for a given date, so the rollover is testable.
///
/// A league's `season` in `leagues.json` must NOT pin a year (SCROLLR-260):
/// five pins of `"2025"` went stale in August 2026 and api-sports answered
/// every date with an empty list for a season that had ended. Only a
/// one-off tournament (FIFA World Cup) may pin.
fn season_for(season_format: &str, year: i32, month: u32) -> String {
    match season_format {
        "cross-year" => {
            if month >= 10 { format!("{}-{}", year, year + 1) }
            else { format!("{}-{}", year - 1, year) }
        }
        "fall-october" => {
            if month >= 10 { format!("{}", year) }
            else { format!("{}", year - 1) }
        }
        "fall-august" => {
            if month >= 8 { format!("{}", year) }
            else { format!("{}", year - 1) }
        }
        "calendar" => format!("{}", year),
        other => {
            warn!("Unknown season_format '{}', falling back to calendar year", other);
            format!("{}", year)
        }
    }
}

/// Absolute URL for `path_and_query` on the league's api-sports host.
///
/// When `API_SPORTS_BASE_URL` is set (e.g. `http://localhost:9090`), all
/// requests are redirected to that host instead of the real api-sports.io
/// endpoints. The original `sport_api` is sent as a query parameter so the
/// mock server can distinguish between sports.
fn api_url(league: &TrackedLeague, path_and_query: &str) -> String {
    match std::env::var("API_SPORTS_BASE_URL") {
        Ok(mock) => format!("{}{}&sport={}", mock.trim_end_matches('/'), path_and_query, league.sport_api),
        Err(_) => format!("https://{}{}", league.api_host, path_and_query),
    }
}

/// The endpoint that lists a league's games: football is `/fixtures`,
/// Formula 1 `/races`, MMA `/fights`, every other host `/games`.
fn games_endpoint(league: &TrackedLeague) -> &'static str {
    match league.sport_api.as_str() {
        "football" => "/fixtures",
        "formula-1" => "/races",
        "mma" => "/fights",
        other => {
            if !matches!(other,
                "basketball" | "hockey" | "baseball" | "american-football" |
                "rugby" | "handball" | "volleyball" | "afl"
            ) {
                warn!("Unknown sport_api '{}', falling back to /games", other);
            }
            "/games"
        }
    }
}

/// How many upcoming fixtures the empty-window fallback asks for: one full
/// round of the biggest league (20 clubs, 10 matches).
const NEXT_FIXTURES: u32 = 10;

/// The football host's `?next=N`: a league's next N fixtures, whenever they
/// are. `poll_schedule` uses it when its date window is empty.
fn build_next_url(league: &TrackedLeague, n: u32) -> String {
    let default_season = compute_current_season(league.season_format.as_deref().unwrap_or("calendar"));
    let season = league.season.as_deref().unwrap_or(&default_season);
    api_url(league, &format!("{}?league={}&season={}&next={}", games_endpoint(league), league.league_id, season, n))
}

/// Build the correct API URL for one league on one date.
fn build_api_url(league: &TrackedLeague, date: &str) -> String {
    let format_str = league.season_format.as_deref().unwrap_or("calendar");
    let default_season = compute_current_season(format_str);
    let season = league.season.as_deref().unwrap_or(&default_season);

    let endpoint = games_endpoint(league);
    let query = match league.sport_api.as_str() {
        "formula-1" => format!("?season={}", season),
        "mma" => format!("?date={}", date),
        _ => format!("?league={}&season={}&date={}", league.league_id, season, date),
    };
    api_url(league, &format!("{endpoint}{query}"))
}

/// The same endpoint asked about one game by its api-sports id — every host
/// supports `?id=` on its games listing (`/fixtures?id=` on football,
/// `/races?id=` on Formula 1, `/fights?id=` on MMA, `/games?id=` elsewhere).
fn build_api_url_by_id(league: &TrackedLeague, id: &str) -> String {
    api_url(league, &format!("{}?id={}", games_endpoint(league), id))
}

// =============================================================================
// Response parsing — dispatches to sport-specific parsers
// =============================================================================

fn parse_game(item: &serde_json::Value, league: &TrackedLeague) -> Option<CleanedData> {
    match league.sport_api.as_str() {
        "football" => parse_football_fixture(item, league),
        "american-football" => parse_american_football_game(item, league),
        "basketball" => parse_basketball_game(item, league),
        "hockey" => parse_hockey_game(item, league),
        "baseball" => parse_baseball_game(item, league),
        "formula-1" => parse_f1_race(item, league),
        "rugby" => parse_rugby_game(item, league),
        "handball" => parse_handball_game(item, league),
        "volleyball" => parse_volleyball_game(item, league),
        "afl" => parse_afl_game(item, league),
        "mma" => parse_mma_fight(item, league),
        _ => {
            warn!("[{}] No parser for sport_api '{}'", league.name, league.sport_api);
            None
        }
    }
}

// =============================================================================
// Status mapping — consistent across all sports
// =============================================================================

/// Map api-sports.io status short codes to our state enum: "pre", "in", "final", "postponed"
fn map_status_to_state(status_short: &str) -> &'static str {
    match status_short {
        // Not started
        "NS" | "TBD" | "CANC" | "WO" => "pre",
        // Finished
        "FT" | "AET" | "PEN" | "AOT" | "AP" | "ABD" | "AWD" | "INT" => "final",
        // Postponed / suspended
        "PST" | "SUSP" => "postponed",
        // Everything else is live / in progress
        // Q1, Q2, Q3, Q4, HT, OT, P1, P2, P3, BT, 1H, 2H, ET, IN1-IN9, etc.
        _ => "in",
    }
}

// =============================================================================
// Football (Soccer) — v3.football.api-sports.io
// =============================================================================

fn parse_football_fixture(item: &serde_json::Value, league: &TrackedLeague) -> Option<CleanedData> {
    let fixture = item.get("fixture")?;
    let teams = item.get("teams")?;
    let goals = item.get("goals")?;

    let game_id = fixture.get("id")?.as_i64()?.to_string();
    let timestamp = fixture.get("timestamp").and_then(|t| t.as_i64());
    let date_str = fixture.get("date").and_then(|d| d.as_str());

    let start_time = parse_api_date(timestamp, date_str)?;

    let status = fixture.get("status")?;
    let status_short = status.get("short").and_then(|s| s.as_str()).unwrap_or("NS");
    let status_long = status.get("long").and_then(|s| s.as_str());
    let elapsed = status.get("elapsed").and_then(|e| e.as_i64());

    let home = teams.get("home")?;
    let away = teams.get("away")?;

    let venue_obj = fixture.get("venue");
    let venue = venue_obj
        .and_then(|v| v.get("name"))
        .and_then(|n| n.as_str())
        .map(|s| s.to_string());

    let timer = elapsed.map(|e| format!("{}′", e));
    let detail = build_detail(status_short, status_long, timer.as_deref());

    Some(CleanedData {
        league: league.name.clone(),
        sport: league.sport_api.clone(),
        external_game_id: game_id,
        link: None,
        home_team: Team {
            name: home.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: home.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: goals.get("home").and_then(|s| s.as_i64()).map(|s| s as i32),
            code: home.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        away_team: Team {
            name: away.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: away.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: goals.get("away").and_then(|s| s.as_i64()).map(|s| s as i32),
            code: away.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        start_time,
        short_detail: detail,
        state: map_status_to_state(status_short).to_string(),
        status_short: Some(status_short.to_string()),
        status_long: status_long.map(|s| s.to_string()),
        timer,
        venue,
        season: league.season.clone(),
    })
}

// =============================================================================
// American Football (NFL / NCAA) — v1.american-football.api-sports.io
// =============================================================================

fn parse_american_football_game(item: &serde_json::Value, league: &TrackedLeague) -> Option<CleanedData> {
    let game = item.get("game")?;
    let teams = item.get("teams")?;
    let scores = item.get("scores")?;

    let game_id = game.get("id")?.as_i64()?.to_string();
    let date_obj = game.get("date")?;
    let timestamp = date_obj.get("timestamp").and_then(|t| t.as_i64());
    let date_str = date_obj.get("date").and_then(|d| d.as_str())
        .or_else(|| date_obj.get("start").and_then(|d| d.as_str()));

    let start_time = parse_api_date(timestamp, date_str)?;

    let status = game.get("status")?;
    let status_short = status.get("short").and_then(|s| s.as_str()).unwrap_or("NS");
    let status_long = status.get("long").and_then(|s| s.as_str());
    let timer_str = status.get("timer").and_then(|t| t.as_str()).map(|s| s.to_string());

    let home = teams.get("home")?;
    let away = teams.get("away")?;

    let home_score = scores.get("home").and_then(|s| s.get("total")).and_then(|t| t.as_i64()).map(|s| s as i32);
    let away_score = scores.get("away").and_then(|s| s.get("total")).and_then(|t| t.as_i64()).map(|s| s as i32);

    let venue = game.get("venue")
        .and_then(|v| v.get("name"))
        .and_then(|n| n.as_str())
        .map(|s| s.to_string());

    let detail = build_detail(status_short, status_long, timer_str.as_deref());

    Some(CleanedData {
        league: league.name.clone(),
        sport: league.sport_api.clone(),
        external_game_id: game_id,
        link: None,
        home_team: Team {
            name: home.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: home.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: home_score,
            code: home.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        away_team: Team {
            name: away.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: away.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: away_score,
            code: away.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        start_time,
        short_detail: detail,
        state: map_status_to_state(status_short).to_string(),
        status_short: Some(status_short.to_string()),
        status_long: status_long.map(|s| s.to_string()),
        timer: timer_str,
        venue,
        season: league.season.clone(),
    })
}

// =============================================================================
// Basketball (NBA / NCAA Basketball) — v1.basketball.api-sports.io
// =============================================================================

fn parse_basketball_game(item: &serde_json::Value, league: &TrackedLeague) -> Option<CleanedData> {
    let game_id = item.get("id")?.as_i64()?.to_string();

    let timestamp = item.get("timestamp").and_then(|t| t.as_i64());
    let date_str = item.get("date").and_then(|d| d.as_str());
    let start_time = parse_api_date(timestamp, date_str)?;

    let status = item.get("status")?;
    let status_short = status.get("short").and_then(|s| s.as_str()).unwrap_or("NS");
    let status_long = status.get("long").and_then(|s| s.as_str());
    let timer_str = status.get("timer").and_then(|t| t.as_str()).map(|s| s.to_string());

    let teams = item.get("teams")?;
    let scores = item.get("scores")?;

    let home = teams.get("home")?;
    let away = teams.get("away")?;

    let home_score = scores.get("home").and_then(|s| s.get("total")).and_then(|t| t.as_i64()).map(|s| s as i32);
    let away_score = scores.get("away").and_then(|s| s.get("total")).and_then(|t| t.as_i64()).map(|s| s as i32);

    let detail = build_detail(status_short, status_long, timer_str.as_deref());

    Some(CleanedData {
        league: league.name.clone(),
        sport: league.sport_api.clone(),
        external_game_id: game_id,
        link: None,
        home_team: Team {
            name: home.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: home.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: home_score,
            code: home.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        away_team: Team {
            name: away.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: away.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: away_score,
            code: away.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        start_time,
        short_detail: detail,
        state: map_status_to_state(status_short).to_string(),
        status_short: Some(status_short.to_string()),
        status_long: status_long.map(|s| s.to_string()),
        timer: timer_str,
        venue: None,
        season: league.season.clone(),
    })
}

// =============================================================================
// Hockey (NHL) — v1.hockey.api-sports.io
// =============================================================================

fn parse_hockey_game(item: &serde_json::Value, league: &TrackedLeague) -> Option<CleanedData> {
    let game_id = item.get("id")?.as_i64()?.to_string();

    let timestamp = item.get("timestamp").and_then(|t| t.as_i64());
    let date_str = item.get("date").and_then(|d| d.as_str());
    let start_time = parse_api_date(timestamp, date_str)?;

    let status = item.get("status")?;
    let status_short = status.get("short").and_then(|s| s.as_str()).unwrap_or("NS");
    let status_long = status.get("long").and_then(|s| s.as_str());
    let timer_str = status.get("timer").and_then(|t| t.as_str()).map(|s| s.to_string());

    let teams = item.get("teams")?;
    let scores = item.get("scores")?;

    let home = teams.get("home")?;
    let away = teams.get("away")?;

    // Hockey scores can be at top level of scores.home/scores.away as integers
    let home_score = scores.get("home").and_then(|s| s.as_i64()).map(|s| s as i32);
    let away_score = scores.get("away").and_then(|s| s.as_i64()).map(|s| s as i32);

    let detail = build_detail(status_short, status_long, timer_str.as_deref());

    Some(CleanedData {
        league: league.name.clone(),
        sport: league.sport_api.clone(),
        external_game_id: game_id,
        link: None,
        home_team: Team {
            name: home.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: home.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: home_score,
            code: home.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        away_team: Team {
            name: away.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: away.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: away_score,
            code: away.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        start_time,
        short_detail: detail,
        state: map_status_to_state(status_short).to_string(),
        status_short: Some(status_short.to_string()),
        status_long: status_long.map(|s| s.to_string()),
        timer: timer_str,
        venue: None,
        season: league.season.clone(),
    })
}

// =============================================================================
// Baseball (MLB) — v1.baseball.api-sports.io
// =============================================================================

fn parse_baseball_game(item: &serde_json::Value, league: &TrackedLeague) -> Option<CleanedData> {
    let game_id = item.get("id")?.as_i64()?.to_string();

    let timestamp = item.get("timestamp").and_then(|t| t.as_i64());
    let date_str = item.get("date").and_then(|d| d.as_str());
    let start_time = parse_api_date(timestamp, date_str)?;

    let status = item.get("status")?;
    let status_short = status.get("short").and_then(|s| s.as_str()).unwrap_or("NS");
    let status_long = status.get("long").and_then(|s| s.as_str());

    let teams = item.get("teams")?;
    let scores = item.get("scores")?;

    let home = teams.get("home")?;
    let away = teams.get("away")?;

    // Baseball scores: sum per-inning runs for real-time accuracy (total lags behind)
    let home_score = scores.get("home")
        .and_then(|s| s.get("innings"))
        .and_then(|inn| inn.as_object())
        .map(|obj| obj.values().filter_map(|v| v.as_i64()).sum::<i64>() as i32);
    let away_score = scores.get("away")
        .and_then(|s| s.get("innings"))
        .and_then(|inn| inn.as_object())
        .map(|obj| obj.values().filter_map(|v| v.as_i64()).sum::<i64>() as i32);

    // Baseball uses inning info in status
    let inning = status.get("inning").and_then(|i| i.as_i64());
    let timer_str = inning.map(|i| format!("Inn {}", i));

    let detail = build_detail(status_short, status_long, timer_str.as_deref());

    Some(CleanedData {
        league: league.name.clone(),
        sport: league.sport_api.clone(),
        external_game_id: game_id,
        link: None,
        home_team: Team {
            name: home.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: home.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: home_score,
            code: home.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        away_team: Team {
            name: away.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: away.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: away_score,
            code: away.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        start_time,
        short_detail: detail,
        state: map_status_to_state(status_short).to_string(),
        status_short: Some(status_short.to_string()),
        status_long: status_long.map(|s| s.to_string()),
        timer: timer_str,
        venue: None,
        season: league.season.clone(),
    })
}

// =============================================================================
// Formula 1 — v1.formula-1.api-sports.io
// =============================================================================

fn parse_f1_race(item: &serde_json::Value, league: &TrackedLeague) -> Option<CleanedData> {
    // Only ingest actual Race sessions — skip practice, qualifying, sprint
    let race_type = item.get("type").and_then(|t| t.as_str()).unwrap_or("");
    if race_type != "Race" {
        return None;
    }

    let race_id = item.get("id")?.as_i64()?.to_string();

    let date_str = item.get("date").and_then(|d| d.as_str());
    let start_time = parse_api_date(None, date_str)?;

    let status = item.get("status").and_then(|s| s.as_str()).unwrap_or("Scheduled");

    // F1 doesn't have a traditional home/away structure.
    // We use the race name as "home" and circuit as "away" for display.
    let state = match status {
        "Completed" => "final",
        "Live" | "In Progress" => "in",
        _ => "pre",
    };

    // Anything that started more than 12 hours ago is history, whatever the
    // API calls it.
    //
    // This used to be gated on `state == "final"`, which let exactly the wrong
    // record through. F1 is polled from `races?season=YYYY`, which returns the
    // WHOLE season including past races, and the live poll runs every ~60s. A
    // past race whose status is anything but the literal "Completed" —
    // cancelled, postponed, or a vocabulary this mapper does not know — falls
    // through the match above to "pre" and so escaped the old guard. It was
    // then re-inserted as an UPCOMING race on every poll: cleanup_old_games
    // deleted it, the next poll recreated it, forever. Production ended up
    // advertising a race 142 days in the past as the next one up, because the
    // ticker sorts "pre" by start_time ascending (REL-152).
    //
    // A live session is exempt: "in" means it is happening now, whatever the
    // scheduled start says.
    if state != "in" && start_time < Utc::now() - Duration::hours(12) {
        return None;
    }

    let competition = item.get("competition")?;
    let race_name = competition.get("name").and_then(|n| n.as_str()).unwrap_or("Race");
    let circuit = item.get("circuit");
    let circuit_name = circuit
        .and_then(|c| c.get("name"))
        .and_then(|n| n.as_str())
        .map(|s| s.to_string());

    Some(CleanedData {
        league: league.name.clone(),
        sport: league.sport_api.clone(),
        external_game_id: race_id,
        link: None,
        home_team: Team {
            name: race_name.to_string(),
            logo: None,
            score: None,
            code: None,
        },
        away_team: Team {
            name: circuit_name.clone().unwrap_or_else(|| "TBD".to_string()),
            logo: None,
            score: None,
            code: None,
        },
        start_time,
        short_detail: Some(status.to_string()),
        state: state.to_string(),
        status_short: Some(status.to_string()),
        status_long: Some(status.to_string()),
        timer: None,
        venue: circuit_name,
        season: league.season.clone(),
    })
}

// =============================================================================
// Rugby — v1.rugby.api-sports.io
// =============================================================================

fn parse_rugby_game(item: &serde_json::Value, league: &TrackedLeague) -> Option<CleanedData> {
    let game_id = item.get("id")?.as_i64()?.to_string();

    let timestamp = item.get("timestamp").and_then(|t| t.as_i64());
    let date_str = item.get("date").and_then(|d| d.as_str());
    let start_time = parse_api_date(timestamp, date_str)?;

    let status = item.get("status")?;
    let status_short = status.get("short").and_then(|s| s.as_str()).unwrap_or("NS");
    let status_long = status.get("long").and_then(|s| s.as_str());
    let timer_str = status.get("timer").and_then(|t| t.as_str()).map(|s| s.to_string());

    let teams = item.get("teams")?;
    let scores = item.get("scores")?;

    let home = teams.get("home")?;
    let away = teams.get("away")?;

    let home_score = scores.get("home").and_then(|s| s.as_i64()).map(|s| s as i32);
    let away_score = scores.get("away").and_then(|s| s.as_i64()).map(|s| s as i32);

    let detail = build_detail(status_short, status_long, timer_str.as_deref());

    Some(CleanedData {
        league: league.name.clone(),
        sport: league.sport_api.clone(),
        external_game_id: game_id,
        link: None,
        home_team: Team {
            name: home.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: home.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: home_score,
            code: home.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        away_team: Team {
            name: away.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: away.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: away_score,
            code: away.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        start_time,
        short_detail: detail,
        state: map_status_to_state(status_short).to_string(),
        status_short: Some(status_short.to_string()),
        status_long: status_long.map(|s| s.to_string()),
        timer: timer_str,
        venue: None,
        season: league.season.clone(),
    })
}

// =============================================================================
// Handball — v1.handball.api-sports.io
// =============================================================================

fn parse_handball_game(item: &serde_json::Value, league: &TrackedLeague) -> Option<CleanedData> {
    let game_id = item.get("id")?.as_i64()?.to_string();

    let timestamp = item.get("timestamp").and_then(|t| t.as_i64());
    let date_str = item.get("date").and_then(|d| d.as_str());
    let start_time = parse_api_date(timestamp, date_str)?;

    let status = item.get("status")?;
    let status_short = status.get("short").and_then(|s| s.as_str()).unwrap_or("NS");
    let status_long = status.get("long").and_then(|s| s.as_str());
    let timer_str = status.get("timer").and_then(|t| t.as_str()).map(|s| s.to_string());

    let teams = item.get("teams")?;
    let scores = item.get("scores")?;

    let home = teams.get("home")?;
    let away = teams.get("away")?;

    let home_score = scores.get("home").and_then(|s| s.as_i64()).map(|s| s as i32);
    let away_score = scores.get("away").and_then(|s| s.as_i64()).map(|s| s as i32);

    let detail = build_detail(status_short, status_long, timer_str.as_deref());

    Some(CleanedData {
        league: league.name.clone(),
        sport: league.sport_api.clone(),
        external_game_id: game_id,
        link: None,
        home_team: Team {
            name: home.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: home.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: home_score,
            code: home.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        away_team: Team {
            name: away.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: away.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: away_score,
            code: away.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        start_time,
        short_detail: detail,
        state: map_status_to_state(status_short).to_string(),
        status_short: Some(status_short.to_string()),
        status_long: status_long.map(|s| s.to_string()),
        timer: timer_str,
        venue: None,
        season: league.season.clone(),
    })
}

// =============================================================================
// Volleyball — v1.volleyball.api-sports.io
// =============================================================================

fn parse_volleyball_game(item: &serde_json::Value, league: &TrackedLeague) -> Option<CleanedData> {
    let game_id = item.get("id")?.as_i64()?.to_string();

    let timestamp = item.get("timestamp").and_then(|t| t.as_i64());
    let date_str = item.get("date").and_then(|d| d.as_str());
    let start_time = parse_api_date(timestamp, date_str)?;

    let status = item.get("status")?;
    let status_short = status.get("short").and_then(|s| s.as_str()).unwrap_or("NS");
    let status_long = status.get("long").and_then(|s| s.as_str());
    let timer_str = status.get("timer").and_then(|t| t.as_str()).map(|s| s.to_string());

    let teams = item.get("teams")?;
    let scores = item.get("scores")?;

    let home = teams.get("home")?;
    let away = teams.get("away")?;

    // Volleyball scores represent sets won
    let home_score = scores.get("home").and_then(|s| s.as_i64()).map(|s| s as i32);
    let away_score = scores.get("away").and_then(|s| s.as_i64()).map(|s| s as i32);

    let detail = build_detail(status_short, status_long, timer_str.as_deref());

    Some(CleanedData {
        league: league.name.clone(),
        sport: league.sport_api.clone(),
        external_game_id: game_id,
        link: None,
        home_team: Team {
            name: home.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: home.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: home_score,
            code: home.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        away_team: Team {
            name: away.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: away.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: away_score,
            code: away.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        start_time,
        short_detail: detail,
        state: map_status_to_state(status_short).to_string(),
        status_short: Some(status_short.to_string()),
        status_long: status_long.map(|s| s.to_string()),
        timer: timer_str,
        venue: None,
        season: league.season.clone(),
    })
}

// =============================================================================
// AFL (Australian Football League) — v1.afl.api-sports.io
// =============================================================================

fn parse_afl_game(item: &serde_json::Value, league: &TrackedLeague) -> Option<CleanedData> {
    let game = item.get("game")?;
    let game_id = game.get("id")?.as_i64()?.to_string();

    // AFL returns timestamp as a string
    let timestamp = item.get("timestamp")
        .and_then(|t| t.as_i64().or_else(|| t.as_str().and_then(|s| s.parse::<i64>().ok())));
    let date_str = item.get("date").and_then(|d| d.as_str());
    let start_time = parse_api_date(timestamp, date_str)?;

    let status = item.get("status")?;
    let status_short = status.get("short").and_then(|s| s.as_str()).unwrap_or("NS");
    let status_long = status.get("long").and_then(|s| s.as_str());
    let timer_str = status.get("timer").and_then(|t| t.as_str()).map(|s| s.to_string());

    let teams = item.get("teams")?;
    let scores = item.get("scores")?;

    let home = teams.get("home")?;
    let away = teams.get("away")?;

    // AFL scores: nested under scores.home.score / scores.away.score (total points)
    let home_score = scores.get("home")
        .and_then(|s| s.get("score"))
        .and_then(|t| t.as_i64())
        .map(|s| s as i32);
    let away_score = scores.get("away")
        .and_then(|s| s.get("score"))
        .and_then(|t| t.as_i64())
        .map(|s| s as i32);

    let venue = item.get("venue")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let detail = build_detail(status_short, status_long, timer_str.as_deref());

    Some(CleanedData {
        league: league.name.clone(),
        sport: league.sport_api.clone(),
        external_game_id: game_id,
        link: None,
        home_team: Team {
            name: home.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: home.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: home_score,
            code: home.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        away_team: Team {
            name: away.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: away.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: away_score,
            code: away.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()),
        },
        start_time,
        short_detail: detail,
        state: map_status_to_state(status_short).to_string(),
        status_short: Some(status_short.to_string()),
        status_long: status_long.map(|s| s.to_string()),
        timer: timer_str,
        venue,
        season: league.season.clone(),
    })
}

// =============================================================================
// MMA (Mixed Martial Arts) — v1.mma.api-sports.io
// =============================================================================

fn parse_mma_fight(item: &serde_json::Value, league: &TrackedLeague) -> Option<CleanedData> {
    let fight_id = item.get("id")?.as_i64()?.to_string();

    let timestamp = item.get("timestamp").and_then(|t| t.as_i64());
    let date_str = item.get("date").and_then(|d| d.as_str());
    let start_time = parse_api_date(timestamp, date_str)?;

    let status = item.get("status")?;
    let status_short = status.get("short").and_then(|s| s.as_str()).unwrap_or("NS");
    let status_long = status.get("long").and_then(|s| s.as_str());

    let fighters = item.get("fighters")?;
    let first = fighters.get("first")?;
    let second = fighters.get("second")?;

    // Weight class as category context, event name as venue
    let category = item.get("category").and_then(|c| c.as_str());
    let event_name = item.get("slug").and_then(|s| s.as_str()).map(|s| s.to_string());

    // Build a detail string: weight class for pre-fight, status for finished
    let detail = match map_status_to_state(status_short) {
        "final" => status_long.map(|s| s.to_string()),
        "in" => Some("Live".to_string()),
        _ => category.map(|c| c.to_string()),
    };

    Some(CleanedData {
        league: league.name.clone(),
        sport: league.sport_api.clone(),
        external_game_id: fight_id,
        link: None,
        home_team: Team {
            name: first.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: first.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: None,
            code: None,
        },
        away_team: Team {
            name: second.get("name").and_then(|n| n.as_str())?.to_string(),
            logo: second.get("logo").and_then(|l| l.as_str()).map(|s| s.to_string()),
            score: None,
            code: None,
        },
        start_time,
        short_detail: detail,
        state: map_status_to_state(status_short).to_string(),
        status_short: Some(status_short.to_string()),
        status_long: status_long.map(|s| s.to_string()),
        timer: category.map(|c| c.to_string()),
        venue: event_name,
        season: league.season.clone(),
    })
}

// =============================================================================
// Date parsing helpers
// =============================================================================

/// Parse dates from api-sports.io. They provide either a UNIX timestamp,
/// an ISO 8601 date string, or both.
fn parse_api_date(timestamp: Option<i64>, date_str: Option<&str>) -> Option<DateTime<Utc>> {
    // Prefer timestamp if available
    if let Some(ts) = timestamp {
        return DateTime::from_timestamp(ts, 0);
    }

    // Fall back to date string
    if let Some(s) = date_str {
        // Try full ISO 8601 / RFC 3339
        if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
            return Some(dt.with_timezone(&Utc));
        }

        // Try without timezone: "2025-03-09T19:00:00"
        if let Ok(dt) = NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S") {
            return Some(dt.and_utc());
        }

        // Try date-only: "2025-03-09"
        if let Ok(d) = NaiveDate::parse_from_str(s, "%Y-%m-%d") {
            return d.and_hms_opt(0, 0, 0).map(|dt| dt.and_utc());
        }

        // Try with timezone offset without colon: "2025-03-09T19:00:00+0000"
        if let Ok(dt) = DateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%z") {
            return Some(dt.with_timezone(&Utc));
        }
    }

    None
}

/// Build a human-readable detail string from status fields.
fn build_detail(status_short: &str, status_long: Option<&str>, timer: Option<&str>) -> Option<String> {
    match (status_short, status_long, timer) {
        // Live with timer: "Q3 · 4:32"
        (_, _, Some(t)) if map_status_to_state(status_short) == "in" => {
            Some(format!("{} · {}", status_short, t))
        }
        // Live without timer: use long status
        (_, Some(long), _) if map_status_to_state(status_short) == "in" => {
            Some(long.to_string())
        }
        // Finished
        (_, Some(long), _) if map_status_to_state(status_short) == "final" => {
            Some(long.to_string())
        }
        // Not started / other
        (_, Some(long), _) => Some(long.to_string()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_map_status_to_state_pre() {
        assert_eq!(map_status_to_state("NS"), "pre");
        assert_eq!(map_status_to_state("TBD"), "pre");
        assert_eq!(map_status_to_state("CANC"), "pre");
        assert_eq!(map_status_to_state("WO"), "pre");
    }

    #[test]
    fn test_map_status_to_state_final() {
        assert_eq!(map_status_to_state("FT"), "final");
        assert_eq!(map_status_to_state("AET"), "final");
        assert_eq!(map_status_to_state("PEN"), "final");
        assert_eq!(map_status_to_state("AOT"), "final");
        assert_eq!(map_status_to_state("AP"), "final");
        assert_eq!(map_status_to_state("ABD"), "final");
        assert_eq!(map_status_to_state("AWD"), "final");
        assert_eq!(map_status_to_state("INT"), "final");
    }

    #[test]
    fn test_map_status_to_state_postponed() {
        assert_eq!(map_status_to_state("PST"), "postponed");
        assert_eq!(map_status_to_state("SUSP"), "postponed");
    }

    #[test]
    fn test_map_status_to_state_in_progress() {
        // Live game status codes
        assert_eq!(map_status_to_state("1H"), "in");
        assert_eq!(map_status_to_state("2H"), "in");
        assert_eq!(map_status_to_state("HT"), "in");
        assert_eq!(map_status_to_state("OT"), "in");
        assert_eq!(map_status_to_state("Q1"), "in");
        assert_eq!(map_status_to_state("Q4"), "in");
        assert_eq!(map_status_to_state("BT"), "in");
        assert_eq!(map_status_to_state("P1"), "in");
        assert_eq!(map_status_to_state("P3"), "in");
        assert_eq!(map_status_to_state("ET"), "in");
        assert_eq!(map_status_to_state("IN1"), "in");
        assert_eq!(map_status_to_state("IN9"), "in");
        assert_eq!(map_status_to_state(""), "in"); // empty → falls through to "in"
        assert_eq!(map_status_to_state("LIVE"), "in"); // unknown → "in"
    }

    // ── F1 stale-race guard (REL-152) ───────────────────────────────
    //
    // Production served a race 142 days old as the NEXT upcoming one. F1 is
    // polled from the whole-season endpoint every ~60s, so any past race the
    // parser hands back is re-inserted forever — cleanup deletes it, the next
    // poll recreates it. These pin the rule that decides what gets handed back.

    fn f1_league() -> TrackedLeague {
        TrackedLeague {
            name: "Formula 1".to_string(),
            sport_api: "formula-1".to_string(),
            api_host: "v1.formula-1.api-sports.io".to_string(),
            league_id: 1,
            category: "Motorsport".to_string(),
            country: None,
            logo_url: None,
            season: Some("2026".to_string()),
            season_format: Some("calendar".to_string()),
            offseason_months: None,
        }
    }

    fn f1_race(status: &str, start: DateTime<Utc>) -> serde_json::Value {
        serde_json::json!({
            "id": 42,
            "type": "Race",
            "date": start.to_rfc3339(),
            "status": status,
            "competition": { "name": "Test Grand Prix" },
            "circuit": { "name": "Test Circuit" }
        })
    }

    #[test]
    fn f1_past_race_with_unrecognised_status_is_dropped() {
        // THE BUG. "Cancelled" is not "Completed", so the match fell through
        // to "pre" and the old guard — which only skipped "final" — let it
        // straight back into the database as an upcoming race.
        let old = Utc::now() - Duration::days(142);
        for status in ["Cancelled", "Postponed", "", "Some Future Vocabulary"] {
            assert!(
                parse_f1_race(&f1_race(status, old), &f1_league()).is_none(),
                "a race {status:?} that started 142 days ago must not be ingested"
            );
        }
    }

    #[test]
    fn f1_past_completed_race_is_still_dropped() {
        // The behaviour the original guard did get right; keep it.
        let old = Utc::now() - Duration::days(3);
        assert!(parse_f1_race(&f1_race("Completed", old), &f1_league()).is_none());
    }

    #[test]
    fn f1_upcoming_race_is_kept_as_pre() {
        let soon = Utc::now() + Duration::days(5);
        let got = parse_f1_race(&f1_race("Scheduled", soon), &f1_league())
            .expect("an upcoming race must be ingested");
        assert_eq!(got.state, "pre");
    }

    #[test]
    fn f1_recently_finished_race_is_kept() {
        // Inside the 12h window results are still worth showing.
        let just_now = Utc::now() - Duration::hours(2);
        let got = parse_f1_race(&f1_race("Completed", just_now), &f1_league())
            .expect("a race that finished 2h ago must still be ingested");
        assert_eq!(got.state, "final");
    }

    #[test]
    fn f1_live_race_is_kept_however_old_the_clock_says_it_is() {
        // The exemption: "in" means it is happening now. A long-delayed race
        // must not be dropped just because its scheduled start has aged out.
        let stale_start = Utc::now() - Duration::hours(30);
        let got = parse_f1_race(&f1_race("Live", stale_start), &f1_league())
            .expect("a live race must be ingested regardless of scheduled start");
        assert_eq!(got.state, "in");
    }

    #[test]
    fn f1_non_race_sessions_are_ignored() {
        // Practice and qualifying are not races; unchanged, pinned here
        // because the guard above sits right next to this check.
        let mut practice = f1_race("Scheduled", Utc::now() + Duration::days(2));
        practice["type"] = serde_json::json!("Practice");
        assert!(parse_f1_race(&practice, &f1_league()).is_none());
    }

    fn league(name: &str, sport_api: &str) -> TrackedLeague {
        TrackedLeague {
            name: name.to_string(),
            sport_api: sport_api.to_string(),
            api_host: format!("v1.{sport_api}.api-sports.io"),
            league_id: 7,
            category: "Test".to_string(),
            country: None,
            logo_url: None,
            season: Some("2026".to_string()),
            season_format: None,
            offseason_months: None,
        }
    }

    #[test]
    fn by_id_urls_use_each_hosts_games_endpoint() {
        assert_eq!(build_api_url_by_id(&league("MLB", "baseball"), "184965"),
            "https://v1.baseball.api-sports.io/games?id=184965");
        assert_eq!(build_api_url_by_id(&league("Serie A", "football"), "99"),
            "https://v1.football.api-sports.io/fixtures?id=99");
        assert_eq!(build_api_url_by_id(&league("Formula 1", "formula-1"), "5"),
            "https://v1.formula-1.api-sports.io/races?id=5");
        assert_eq!(build_api_url_by_id(&league("UFC", "mma"), "12"),
            "https://v1.mma.api-sports.io/fights?id=12");
        // The date URL still carries league + season.
        assert_eq!(build_api_url(&league("MLB", "baseball"), "2026-09-07"),
            "https://v1.baseball.api-sports.io/games?league=7&season=2026&date=2026-09-07");
    }

    #[test]
    fn live_polls_alternate_hosts() {
        let leagues = vec![
            league("MLB", "baseball"), league("NPB", "baseball"),
            league("NFL", "american-football"), league("NCAA Football", "american-football"),
            league("KHL", "hockey"),
        ];
        let order: Vec<&str> = interleave_by_host(&leagues).iter().map(|l| l.name.as_str()).collect();
        assert_eq!(order, ["NFL", "MLB", "KHL", "NCAA Football", "NPB"]);
        assert_eq!(interleave_by_host(&[]).len(), 0);
    }

    #[test]
    fn season_rolls_over_when_the_league_says_it_does() {
        // SCROLLR-260: handball on a pinned "2025" got 0 games all of Sept 2026.
        assert_eq!(season_for("fall-august", 2026, 9), "2026");
        assert_eq!(season_for("fall-august", 2027, 3), "2026");
        assert_eq!(season_for("fall-august", 2026, 7), "2025");
        assert_eq!(season_for("fall-october", 2026, 10), "2026");
        assert_eq!(season_for("fall-october", 2026, 9), "2025");
        assert_eq!(season_for("cross-year", 2026, 10), "2026-2027");
        assert_eq!(season_for("cross-year", 2026, 9), "2025-2026");
        assert_eq!(season_for("calendar", 2026, 1), "2026");
    }

    #[test]
    fn no_shipped_league_pins_a_season_except_the_one_off_tournament() {
        let leagues: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../configs/leagues.json")).expect("leagues.json parses");
        let pinned: Vec<&str> = leagues.iter()
            .filter(|l| l.get("season").is_some())
            .filter_map(|l| l["name"].as_str())
            .collect();
        assert_eq!(pinned, ["FIFA World Cup"], "a pinned season goes stale silently");
        // api-sports wants a bare start year on every host but basketball.
        for l in &leagues {
            if l["sport_api"] != "basketball" {
                assert_ne!(l["season_format"], "cross-year", "{} would send YYYY-YYYY", l["name"]);
            }
        }
    }

    #[test]
    fn next_fixtures_url_asks_the_football_host_for_the_next_round() {
        let mut pl = league("Premier League", "football");
        pl.season = None;
        pl.season_format = Some("fall-august".to_string());
        pl.league_id = 39;
        let url = build_next_url(&pl, NEXT_FIXTURES);
        assert!(url.starts_with("https://v1.football.api-sports.io/fixtures?league=39&season="), "{url}");
        assert!(url.ends_with("&next=10"), "{url}");
    }

    #[test]
    fn test_compute_current_season_format() {
        // Test the function doesn't panic and returns a 4-digit year string
        for fmt in &["cross-year", "fall-october", "fall-august", "calendar", "unknown"] {
            let result = compute_current_season(fmt);
            assert!(!result.is_empty(), "compute_current_season({}) returned empty", fmt);
            // Result should be either a 4-digit year or YYYY-YYYY format
            assert!(
                result.len() == 4 || (result.len() == 9 && result.contains("-")),
                "compute_current_season({}) = {:?}, expected YYYY or YYYY-YYYY",
                fmt, result
            );
        }
    }

    #[test]
    fn test_parse_api_date_timestamp() {
        // UNIX timestamp → UTC
        let dt = parse_api_date(Some(1709337600), None);
        assert!(dt.is_some());
        let dt = dt.unwrap();
        assert_eq!(dt.timestamp(), 1709337600);
    }

    #[test]
    fn test_parse_api_date_rfc3339() {
        let dt = parse_api_date(None, Some("2025-03-09T19:00:00Z"));
        assert!(dt.is_some());
        assert_eq!(dt.unwrap().format("%Y-%m-%d").to_string(), "2025-03-09");
    }

    #[test]
    fn test_parse_api_date_naive_datetime() {
        let dt = parse_api_date(None, Some("2025-03-09T19:00:00"));
        assert!(dt.is_some());
        assert_eq!(dt.unwrap().format("%Y-%m-%d").to_string(), "2025-03-09");
    }

    #[test]
    fn test_parse_api_date_date_only() {
        let dt = parse_api_date(None, Some("2025-03-09"));
        assert!(dt.is_some());
        assert_eq!(dt.unwrap().format("%Y-%m-%d").to_string(), "2025-03-09");
        assert_eq!(dt.unwrap().format("%H:%M:%S").to_string(), "00:00:00");
    }

    #[test]
    fn test_parse_api_date_with_offset() {
        let dt = parse_api_date(None, Some("2025-03-09T19:00:00+0000"));
        assert!(dt.is_some());
        assert_eq!(dt.unwrap().format("%Y-%m-%d").to_string(), "2025-03-09");
    }

    #[test]
    fn test_parse_api_date_prefers_timestamp() {
        let dt = parse_api_date(Some(1709337600), Some("2020-01-01T00:00:00Z"));
        assert!(dt.is_some());
        // Should use timestamp, not date string
        assert_eq!(dt.unwrap().format("%Y").to_string(), "2024"); // 1709337600 = March 2024
    }

    #[test]
    fn test_parse_api_date_invalid_returns_none() {
        assert!(parse_api_date(None, Some("not-a-date")).is_none());
        assert!(parse_api_date(None, Some("")).is_none());
        assert!(parse_api_date(None, None).is_none());
    }

    #[test]
    fn test_build_detail_live_with_timer() {
        // Live in progress with timer
        let detail = build_detail("Q3", Some("3rd Quarter"), Some("4:32"));
        assert!(detail.is_some());
        assert_eq!(detail.unwrap(), "Q3 · 4:32");
    }

    #[test]
    fn test_build_detail_live_no_timer() {
        // Live but no timer → use long status
        let detail = build_detail("HT", Some("Halftime"), None);
        assert!(detail.is_some());
        assert_eq!(detail.unwrap(), "Halftime");
    }

    #[test]
    fn test_build_detail_finished() {
        let detail = build_detail("FT", Some("Full Time"), None);
        assert!(detail.is_some());
        assert_eq!(detail.unwrap(), "Full Time");
    }

    #[test]
    fn test_build_detail_not_started() {
        // NS → not live or final → falls to last match
        let detail = build_detail("NS", Some("Not Started"), None);
        assert!(detail.is_some());
        assert_eq!(detail.unwrap(), "Not Started");
    }

    #[test]
    fn test_build_detail_nil_long() {
        let detail = build_detail("Q3", None, Some("2:00"));
        // Timer exists but no long status — since map_status_to_state("Q3") == "in" and
        // timer exists, it should still format with timer
        assert!(detail.is_some());
        // The match is: (_, _, Some(t)) if map == "in" → format
        assert_eq!(detail.unwrap(), "Q3 · 2:00");
    }

    #[test]
    fn test_build_detail_no_info() {
        let detail = build_detail("???", None, None);
        assert!(detail.is_none());
    }
}

/// Whether a missing `API_SPORTS_KEY` is survivable.
///
/// Extracted from `main` so it can be tested. Local dev runs with a blank
/// key on purpose: the service stays up, skips polling, and serves whatever
/// `make seed` loaded into Postgres — the promise made by the generated
/// `channels/sports/.env` and by docs/LOCAL_SETUP.md. It has been broken
/// before; the service exited on a missing key and took every fresh checkout
/// down with it (67c8d68e).
///
/// Outside development a missing key must stay fatal. A production sports
/// service that quietly stops polling still answers its readiness probe, so
/// nothing else would notice.
pub fn tolerate_missing_key(environment: Option<&str>) -> bool {
    environment == Some("development")
}

#[cfg(test)]
mod keyless_tests {
    use super::tolerate_missing_key;

    #[test]
    fn development_tolerates_a_missing_key() {
        assert!(tolerate_missing_key(Some("development")));
    }

    #[test]
    fn production_does_not() {
        assert!(!tolerate_missing_key(Some("production")));
        assert!(!tolerate_missing_key(Some("staging")));
    }

    #[test]
    fn unset_environment_fails_closed() {
        // compose sets ENVIRONMENT=development explicitly; anything that has
        // not said so is treated as a real deployment.
        assert!(!tolerate_missing_key(None));
    }
}

#[cfg(test)]
mod readiness_and_cap_tests {
    use super::*;
    use axum::{Router, http::StatusCode, routing::get};
    use sqlx::postgres::PgPoolOptions;

    fn dead_pool() -> Arc<PgPool> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);
        let url = format!("postgres://postgres@127.0.0.1:{}/unused", addr.port());
        Arc::new(
            PgPoolOptions::new()
                .acquire_timeout(std::time::Duration::from_millis(200))
                .connect_lazy(&url)
                .unwrap(),
        )
    }

    fn make_league(name: &str, sport_api: &str, offseason_months: Option<Vec<i32>>) -> TrackedLeague {
        TrackedLeague {
            name: name.to_string(),
            sport_api: sport_api.to_string(),
            api_host: format!("v1.{sport_api}.api-sports.io"),
            league_id: 1,
            category: "Test".to_string(),
            country: None,
            logo_url: None,
            season: Some("2026".to_string()),
            season_format: Some("calendar".to_string()),
            offseason_months,
        }
    }

    #[test]
    fn live_cycle_succeeded_requires_success_when_in_season_attempted() {
        assert!(!live_cycle_succeeded(0, 1));
        assert!(!live_cycle_succeeded(0, 12));
        assert!(live_cycle_succeeded(1, 12));
        assert!(live_cycle_succeeded(12, 12));
        assert!(live_cycle_succeeded(0, 0));
    }

    #[tokio::test]
    async fn poll_live_100_percent_throttled_does_not_mark_healthy() {
        let app = Router::new().route(
            "/games",
            get(|| async { (StatusCode::TOO_MANY_REQUESTS, "rate limited") }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let leagues = vec![make_league("MLB", "baseball", None)];
        let rl = Arc::new(RateLimiter::new_per_league(&leagues, 100));
        let health = Arc::new(Mutex::new(SportsHealth::new()));
        let client = reqwest::Client::new();
        let pool = dead_pool();

        poll_live_with_base(&pool, &client, &leagues, &health, &rl, Some(&base)).await;

        let snap = health.lock().await.get_health();
        assert!(snap.last_poll.is_none(), "throttled cycle must not advance last_poll");
        assert_ne!(snap.status, "healthy");
        assert_eq!(snap.throttled_polls, 1);
    }

    #[tokio::test]
    async fn poll_live_100_percent_budget_exhausted_does_not_mark_healthy() {
        let leagues = vec![make_league("MLB", "baseball", None)];
        let rl = Arc::new(RateLimiter::new_per_league(&leagues, 0));
        let health = Arc::new(Mutex::new(SportsHealth::new()));
        let client = reqwest::Client::new();
        let pool = dead_pool();

        poll_live_with_base(&pool, &client, &leagues, &health, &rl, None).await;

        let snap = health.lock().await.get_health();
        assert!(snap.last_poll.is_none(), "budget-exhausted cycle must not advance last_poll");
        assert_ne!(snap.status, "healthy");
    }

    #[tokio::test]
    async fn poll_live_offseason_only_still_marks_healthy() {
        let current_month = Utc::now().month() as i32;
        let leagues = vec![make_league("NFL", "american-football", Some(vec![current_month]))];
        let rl = Arc::new(RateLimiter::new_per_league(&leagues, 100));
        let health = Arc::new(Mutex::new(SportsHealth::new()));
        let client = reqwest::Client::new();
        let pool = dead_pool();

        poll_live_with_base(&pool, &client, &leagues, &health, &rl, None).await;

        let snap = health.lock().await.get_health();
        assert!(snap.last_poll.is_some(), "off-season-only cycle must advance last_poll");
        assert_eq!(snap.status, "healthy");
    }

    #[tokio::test]
    async fn fetch_response_rejects_oversized_json_body() {
        // Test both Content-Length rejection and chunked streaming rejection.
        let oversized = format!(r#"{{"errors":[],"response":["{}"]}}"#, "x".repeat(2048));
        let oversized_chunked = oversized.clone();
        let app = Router::new()
            .route("/fixed", get(move || {
                let body = oversized.clone();
                async move { (StatusCode::OK, body) }
            }))
            .route("/chunked", get(move || {
                let body = oversized_chunked.clone();
                async move {
                    let chunks: Vec<Result<String, std::io::Error>> = body
                        .as_bytes()
                        .chunks(256)
                        .map(|c| Ok(String::from_utf8_lossy(c).into_owned()))
                        .collect();
                    axum::body::Body::from_stream(futures_util::stream::iter(chunks))
                }
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let rl = RateLimiter::new(&["baseball".to_string()], 100);
        let client = reqwest::Client::new();

        for path in ["/fixed", "/chunked"] {
            let err = fetch_response_with_limit(
                &client,
                "baseball",
                "MLB",
                &format!("{base}{path}"),
                &rl,
                1024,
            )
            .await
            .expect_err("oversized body must be rejected");
            match err {
                PollError::Other(e) => {
                    assert!(e.to_string().contains("byte cap"), "unexpected error for {path}: {e}");
                }
                other => panic!("expected PollError::Other for {path}, got {other:?}"),
            }
        }
    }

    #[test]
    fn demand_driven_filter_skips_zero_widget_leagues() {
        let mk = |name: &str, sport_api: &str| TrackedLeague {
            name: name.to_string(),
            sport_api: sport_api.to_string(),
            api_host: format!("v1.{sport_api}.api-sports.io"),
            league_id: 1,
            category: sport_api.to_string(),
            country: None,
            logo_url: None,
            season: None,
            season_format: None,
            offseason_months: None,
        };
        let tracked = vec![
            mk("NFL", "american-football"),
            mk("Handball Bundesliga", "handball"),
            mk("Premiership Rugby", "rugby"),
        ];

        // Demand-driven disabled (None) returns every tracked league.
        assert_eq!(filter_active_leagues(&tracked, None).len(), 3);
        assert!(inactive_league_names(&tracked, None).is_empty());

        // Only NFL configured -> Handball and Rugby are filtered out and marked inactive.
        let active: HashSet<String> = ["NFL".to_string()].into_iter().collect();
        let polled = filter_active_leagues(&tracked, Some(&active));
        assert_eq!(polled.len(), 1);
        assert_eq!(polled[0].name, "NFL");
        let inactive = inactive_league_names(&tracked, Some(&active));
        assert_eq!(inactive.len(), 2);
        assert!(inactive.contains("Handball Bundesliga"));
        assert!(inactive.contains("Premiership Rugby"));

        // Empty demand set filters out everything cleanly.
        let empty: HashSet<String> = HashSet::new();
        assert!(filter_active_leagues(&tracked, Some(&empty)).is_empty());
        assert_eq!(inactive_league_names(&tracked, Some(&empty)).len(), 3);
    }
}
