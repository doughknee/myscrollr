use anyhow::{Context, Result};
use axum::{extract::State, http::StatusCode, routing::get, Json, Router};
use dotenvy::dotenv;
use serde::Serialize;
use std::{collections::HashSet, sync::Arc, time::Duration};
use tokio::sync::{Mutex, RwLock};
use tokio_util::sync::CancellationToken;
use sports_service::{
    cached_active_leagues,
    database::{get_tracked_leagues, initialize_pool},
    init::{fatal, spawn_supervised, ReadinessGate, ReadinessSnapshot},
    init_sports_service,
    log::init_async_logger,
    live_poll_interval_secs, poll_live, poll_schedule, poll_standings, poll_teams,
    refresh_active_demand, sweep_stale_live,
    InitError, RateLimiter, SportsHealth, DEFAULT_DAILY_QUOTA,
};

#[derive(Clone)]
struct AppState {
    health: Arc<Mutex<SportsHealth>>,
    readiness: Arc<ReadinessGate>,
}

#[derive(Serialize)]
struct ReadyPayload {
    #[serde(flatten)]
    readiness: ReadinessSnapshot,
    health: SportsHealth,
}

/// Interval for the schedule poll (upcoming games + cleanup).
const SCHEDULE_POLL_SECS: u64 = 30 * 60; // 30 minutes

/// Interval for the stale-live sweep (re-fetch frozen live rows by id).
const STALE_SWEEP_SECS: u64 = 5 * 60;

/// A live (or overdue) row nobody has written for this long has fallen out
/// of the date-window polls; the sweep re-fetches it by id. Overridable via
/// `SPORTS_STALE_LIVE_MINS`.
const STALE_LIVE_MINS: i64 = 10;

/// Live poll interval bounds (seconds), overridable via
/// `SPORTS_LIVE_POLL_MIN_SECS` / `SPORTS_LIVE_POLL_MAX_SECS`. Idle polls run
/// at MAX; live games run at an interval scaled from the effective daily
/// quota: MAX on Pro, MIN on Ultra (see `live_poll_interval_secs`).
const LIVE_POLL_MIN_INTERVAL_SECS: u64 = 15;
const LIVE_POLL_MAX_INTERVAL_SECS: u64 = 60;

/// Config knobs read once at startup. Every value has a compiled default;
/// an unparsable env var logs and falls back to it.
#[derive(Clone)]
struct PollConfig {
    /// Daily request budget per api-sports.io sport host. The fallback until
    /// a response carries `x-ratelimit-requests-limit`; then the header wins.
    daily_quota: u32,
    live_min_secs: u64,
    live_max_secs: u64,
    idle_poll_secs: u64,
    schedule_poll_secs: u64,
    stale_live_mins: i64,
    demand_driven: bool,
}

impl PollConfig {
    fn from_env() -> Self {
        let live_max_secs = env_or("SPORTS_LIVE_POLL_MAX_SECS", LIVE_POLL_MAX_INTERVAL_SECS).max(1);
        Self {
            daily_quota: env_or("SPORTS_DAILY_QUOTA", DEFAULT_DAILY_QUOTA),
            live_min_secs: env_or("SPORTS_LIVE_POLL_MIN_SECS", LIVE_POLL_MIN_INTERVAL_SECS).max(1),
            live_max_secs,
            idle_poll_secs: env_or("SPORTS_IDLE_POLL_SECS", live_max_secs).max(1),
            schedule_poll_secs: env_or("SPORTS_SCHEDULE_POLL_SECS", SCHEDULE_POLL_SECS).max(60),
            stale_live_mins: env_or("SPORTS_STALE_LIVE_MINS", STALE_LIVE_MINS).max(1),
            demand_driven: env_bool("SPORTS_DEMAND_DRIVEN", false),
        }
    }

    /// Maximum acceptable staleness before `/health/ready` returns 503:
    /// deliberately 2x the widest expected gap between successful polls, so
    /// transient rate-limits or a slow external API don't flap readiness.
    fn max_poll_staleness_secs(&self) -> u64 {
        self.live_max_secs.max(self.idle_poll_secs) * 2
    }
}

fn env_bool(key: &str, default: bool) -> bool {
    match std::env::var(key) {
        Ok(v) => match v.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" => true,
            "0" | "false" | "no" | "off" => false,
            _ => {
                eprintln!("[Config] {key}={v:?} is not a valid bool; using {default}");
                default
            }
        },
        Err(_) => default,
    }
}

fn env_or<T: std::str::FromStr + std::fmt::Display>(key: &str, default: T) -> T {
    match std::env::var(key) {
        Ok(v) => v.trim().parse().unwrap_or_else(|_| {
            eprintln!("[Config] {key}={v:?} is not a valid number; using {default}");
            default
        }),
        Err(_) => default,
    }
}

/// How often the bridge loop checks `SportsHealth.last_poll` and forwards
/// it to the readiness gate. Cheap, runs on a tight interval.
const READINESS_BRIDGE_INTERVAL: Duration = Duration::from_secs(10);

/// Initialize Sentry. The returned guard MUST live for the lifetime of
/// the process — Drop flushes pending events on shutdown. Sentry MUST
/// initialize before the Tokio runtime starts (the crate's docs forbid
/// `#[tokio::main]` for this reason).
///
/// Privacy posture (see AGENTS.md "Error Monitoring — Sentry"):
/// - traces_sample_rate=0.0: no performance transactions leave the ingester
/// - send_default_pii=false & max_breadcrumbs=0: no IPs, no breadcrumbs
/// - before_send drops user, request, and breadcrumbs; scrubs $HOME to ~
fn scrub_sentry_event(
    mut event: sentry::protocol::Event<'static>,
) -> Option<sentry::protocol::Event<'static>> {
    event.user = None;
    event.request = None;
    event.breadcrumbs = Default::default();
    let home = dirs::home_dir()
        .map(|h| h.to_string_lossy().into_owned())
        .unwrap_or_default();
    if !home.is_empty() {
        for exc in event.exception.iter_mut() {
            if let Some(st) = exc.stacktrace.as_mut() {
                for frame in st.frames.iter_mut() {
                    if let Some(filename) = frame.filename.as_mut() {
                        *filename = filename.replace(&home, "~");
                    }
                    if let Some(abs_path) = frame.abs_path.as_mut() {
                        *abs_path = abs_path.replace(&home, "~");
                    }
                }
            }
        }
    }
    Some(event)
}

fn init_sentry() -> sentry::ClientInitGuard {
    sentry::init((
        std::env::var("SENTRY_DSN").ok(),
        sentry::ClientOptions {
            release: Some(
                format!("scrollr-sports-svc@{}", env!("CARGO_PKG_VERSION")).into(),
            ),
            environment: Some(
                std::env::var("ENVIRONMENT")
                    .unwrap_or_else(|_| "development".to_string())
                    .into(),
            ),
            traces_sample_rate: 0.0,
            attach_stacktrace: true,
            send_default_pii: false,
            max_breadcrumbs: 0,
            before_breadcrumb: Some(std::sync::Arc::new(|_| None)),
            before_send: Some(std::sync::Arc::new(scrub_sentry_event)),
            ..Default::default()
        },
    ))
}

fn main() -> Result<()> {
    dotenv().ok();

    // Sentry init — MUST happen before the Tokio runtime starts. Guard's
    // Drop flushes events on shutdown.
    //
    // init_async_logger is intentionally NOT called here — it uses
    // tokio::spawn internally and panics with "there is no reactor running"
    // if called outside a Tokio runtime. It runs at the top of run_service().
    let _sentry_guard = init_sentry();
    sentry::configure_scope(|scope| {
        scope.set_tag("service", "scrollr-sports-svc");
        if let Ok(sha) = std::env::var("GIT_SHA") {
            scope.set_tag("git_sha", sha);
        }
    });

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("build tokio runtime")?;

    runtime.block_on(run_service())
}

async fn run_service() -> Result<()> {
    // Logger init MUST be inside the Tokio runtime — init_async_logger
    // spawns background tasks. Calling it from sync main() panics with
    // "there is no reactor running, must be called from the context of
    // a Tokio 1.x runtime".
    let _ = init_async_logger("./logs");

    let config = PollConfig::from_env();
    let health = Arc::new(Mutex::new(SportsHealth::new()));
    let readiness = Arc::new(ReadinessGate::new(Some(Duration::from_secs(
        config.max_poll_staleness_secs(),
    ))));

    // Cancellation token for coordinated shutdown
    let cancel = CancellationToken::new();

    // Start HTTP server immediately so the k8s liveness probe has something
    // to talk to, but the readiness probe at /health/ready will return 503
    // until the init task calls `readiness.mark_ready()` AND the first
    // poll cycle completes.
    let state = AppState {
        health: health.clone(),
        readiness: readiness.clone(),
    };
    let app = Router::new()
        .route("/health", get(health_ready_handler))
        .route("/health/live", get(health_live_handler))
        .route("/health/ready", get(health_ready_handler))
        .with_state(state);

    let port = std::env::var("PORT").unwrap_or_else(|_| "3002".to_string());
    let addr = format!("0.0.0.0:{}", port);
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .context("bind health server")?;
    println!("Sports Service listening on {} (connecting to DB...)", addr);

    // Spawn background init. `spawn_supervised` catches panics so a bug
    // inside init takes the process down instead of leaving a zombie pod.
    let health_bg = health.clone();
    let readiness_bg = readiness.clone();
    let cancel_bg = cancel.clone();
    spawn_supervised("sports-init", async move {
        const RETRIES: u32 = 5;
        let mut remaining = RETRIES;
        let pool = loop {
            match initialize_pool().await {
                Ok(p) => break Arc::new(p),
                Err(e) if remaining == 0 => {
                    sentry_anyhow::capture_anyhow(&e);
                    fatal(
                        &readiness_bg,
                        format!("DB init failed after {RETRIES} retries: {e:#}"),
                    )
                    .await;
                }
                Err(e) => {
                    eprintln!(
                        "[DB] Connection attempt failed ({} remaining): {e:#}",
                        remaining
                    );
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    remaining -= 1;
                }
            }
        };

        // ── Initialize service (tables, migrations, seeding) ─────────────
        let (client, leagues) = match init_sports_service(&pool).await {
            Ok(result) => result,
            // Local dev has no api-sports.io key by default, and `make setup`
            // documents exactly that: "without a key the sports ingester
            // serves whatever is already in the database and logs that it is
            // not polling". Exiting here broke that promise and took the
            // service down on every fresh checkout. Stay up and skip polling
            // — core keeps reading the rows already in Postgres.
            Err(InitError::MissingApiKey)
                if sports_service::tolerate_missing_key(
                    std::env::var("ENVIRONMENT").ok().as_deref(),
                ) =>
            {
                println!(
                    "[Sports] API_SPORTS_KEY not set; not polling. \
                     Existing database rows are still served."
                );
                // Still report the config quota per host so /health/ready
                // shows the same shape keyless as it does in production.
                let leagues = get_tracked_leagues(pool.clone()).await;
                let rl = RateLimiter::new_per_league(&leagues, config.daily_quota);
                publish_quota(&health_bg, &rl, &config).await;
                readiness_bg.mark_ready().await;
                // Tell the readiness gate this is by design (SCROLLR-7) so
                // /health/ready reports 200/idle instead of 503 forever —
                // no poll is ever coming down this path.
                readiness_bg.mark_polling_disabled().await;
                return;
            }
            Err(e) => {
                sentry::capture_message(
                    &format!("Sports init failed: {e}"),
                    sentry::Level::Fatal,
                );
                // Misconfiguration: no leagues or missing API key. Exit so
                // Kubernetes surfaces the error and operator attention is
                // forced; the old behavior silently served /health as 200.
                fatal(&readiness_bg, format!("Sports init failed: {e}")).await;
            }
        };

        // Each league on a host gets a reserved share of
        // host_budget / N_leagues_on_host. Off-season leagues donate their
        // share to a per-host shared pool that any in-season league can
        // borrow from when its reserved budget is exhausted. Prevents
        // Champions League knockout nights from starving Premier League
        // polls. The host budget starts at the config quota and follows
        // `x-ratelimit-requests-limit` once responses arrive.
        let rate_limiter = Arc::new(RateLimiter::new_per_league(&leagues, config.daily_quota));
        for host in rate_limiter.hosts() {
            println!(
                "[Rate Budget] {host}: daily quota {}/day (config; header overrides)",
                rate_limiter.daily_quota(&host)
            );
        }
        publish_quota(&health_bg, &rate_limiter, &config).await;

        let client = Arc::new(client);
        let leagues = Arc::new(leagues);
        let active_demand: Arc<RwLock<Option<HashSet<String>>>> = Arc::new(RwLock::new(None));

        health_bg
            .lock()
            .await
            .set_demand_mode(config.demand_driven, leagues.len() as u32);
        if config.demand_driven {
            let (initial_active, _) =
                refresh_active_demand(&pool, &leagues, &rate_limiter, &active_demand).await;
            println!(
                "[Demand] Demand-driven polling enabled: {}/{} tracked leagues have enabled widgets",
                initial_active.len(),
                leagues.len()
            );
        }

        // Init finished. Mark ready — but /health/ready stays 503 until the
        // first poll records a timestamp via the bridge loop below.
        readiness_bg.mark_ready().await;

        // Bridge: watch SportsHealth.last_poll and forward to readiness
        // gate. Cheap + keeps the poll functions untouched.
        let bridge_health = health_bg.clone();
        let bridge_readiness = readiness_bg.clone();
        let bridge_cancel = cancel_bg.clone();
        tokio::spawn(async move {
            let mut last_seen = None;
            loop {
                tokio::select! {
                    _ = bridge_cancel.cancelled() => break,
                    _ = tokio::time::sleep(READINESS_BRIDGE_INTERVAL) => {
                        let snap = bridge_health.lock().await.get_health();
                        if let Some(ts) = snap.last_poll
                            && last_seen != Some(ts)
                        {
                            bridge_readiness.record_poll().await;
                            last_seen = Some(ts);
                        }
                    }
                }
            }
        });

        // ── Fast poll: live scores (today only, quota-scaled live / idle_poll_secs idle) ─
        let pool_live = pool.clone();
        let client_live = client.clone();
        let leagues_live = leagues.clone();
        let health_live = health_bg.clone();
        let rl_live = rate_limiter.clone();
        let demand_live = active_demand.clone();
        let cancel_live = cancel_bg.clone();
        let (live_min, live_max, idle_secs) =
            (config.live_min_secs, config.live_max_secs, config.idle_poll_secs);
        let config_live = config.clone();
        spawn_supervised("sports-live-poll", async move {
            println!(
                "Starting live poll loop (live {live_min}-{live_max}s by quota, idle {idle_secs}s, demand_driven={})...",
                config_live.demand_driven
            );
            loop {
                tokio::select! {
                    _ = cancel_live.cancelled() => {
                        println!("Live poll loop shutting down...");
                        break;
                    }
                    _ = async {
                        let polled = if config_live.demand_driven {
                            let (active, newly_activated) =
                                refresh_active_demand(&pool_live, &leagues_live, &rl_live, &demand_live).await;
                            if !newly_activated.is_empty() {
                                let bf_pool = pool_live.clone();
                                let bf_client = client_live.clone();
                                let bf_rl = rl_live.clone();
                                tokio::spawn(async move {
                                    poll_schedule(&bf_pool, &bf_client, &newly_activated, &bf_rl).await;
                                    poll_standings(&bf_pool, &bf_client, &newly_activated, &bf_rl).await;
                                    poll_teams(&bf_pool, &bf_client, &newly_activated, &bf_rl).await;
                                });
                            }
                            active
                        } else {
                            (*leagues_live).clone()
                        };
                        poll_live(&pool_live, &client_live, &polled, &health_live, &rl_live).await;

                        // Adaptive interval: live games poll at a cadence the
                        // plan can afford (Ultra -> MIN, Pro -> MAX); idle at idle_secs.
                        // The header may have moved the quota this cycle, so
                        // republish before choosing.
                        let live_secs = publish_quota(&health_live, &rl_live, &config_live).await;
                        let interval = if health_live.lock().await.leagues_live > 0 {
                            live_secs
                        } else {
                            idle_secs
                        };

                        tokio::time::sleep(std::time::Duration::from_secs(interval)).await;
                    } => {}
                }
            }
        });

        // ── Stale-live sweep: frozen live rows re-fetched by id (every 5 min) ─
        let pool_sweep = pool.clone();
        let client_sweep = client.clone();
        let leagues_sweep = leagues.clone();
        let health_sweep = health_bg.clone();
        let rl_sweep = rate_limiter.clone();
        let demand_sweep = active_demand.clone();
        let demand_driven_sweep = config.demand_driven;
        let cancel_sweep = cancel_bg.clone();
        let stale_live_mins = config.stale_live_mins;
        spawn_supervised("sports-stale-sweep", async move {
            println!("Starting stale-live sweep loop (every {} min, rows idle > {} min)...", STALE_SWEEP_SECS / 60, stale_live_mins);
            loop {
                tokio::select! {
                    _ = cancel_sweep.cancelled() => {
                        println!("Stale-live sweep loop shutting down...");
                        break;
                    }
                    _ = async {
                        tokio::time::sleep(std::time::Duration::from_secs(STALE_SWEEP_SECS)).await;
                        let polled = if demand_driven_sweep {
                            cached_active_leagues(&leagues_sweep, &demand_sweep).await
                        } else {
                            (*leagues_sweep).clone()
                        };
                        sweep_stale_live(&pool_sweep, &client_sweep, &polled, &health_sweep, &rl_sweep, stale_live_mins).await;
                    } => {}
                }
            }
        });

        // ── Slow poll: schedule + cleanup (today + 7 days) ──
        let pool_sched = pool.clone();
        let client_sched = client.clone();
        let leagues_sched = leagues.clone();
        let rl_sched = rate_limiter.clone();
        let demand_sched = active_demand.clone();
        let demand_driven_sched = config.demand_driven;
        let schedule_poll_secs = config.schedule_poll_secs;
        let cancel_sched = cancel_bg.clone();
        spawn_supervised("sports-schedule-poll", async move {
            println!("Starting schedule poll loop (every {} min)...", schedule_poll_secs / 60);
            // Run immediately on startup to populate the schedule
            let initial_polled = if demand_driven_sched {
                cached_active_leagues(&leagues_sched, &demand_sched).await
            } else {
                (*leagues_sched).clone()
            };
            poll_schedule(&pool_sched, &client_sched, &initial_polled, &rl_sched).await;
            loop {
                tokio::select! {
                    _ = cancel_sched.cancelled() => {
                        println!("Schedule poll loop shutting down...");
                        break;
                    }
                    _ = async {
                        tokio::time::sleep(std::time::Duration::from_secs(schedule_poll_secs)).await;
                        let polled = if demand_driven_sched {
                            let (active, newly_activated) =
                                refresh_active_demand(&pool_sched, &leagues_sched, &rl_sched, &demand_sched).await;
                            if !newly_activated.is_empty() {
                                let bf_pool = pool_sched.clone();
                                let bf_client = client_sched.clone();
                                let bf_rl = rl_sched.clone();
                                tokio::spawn(async move {
                                    poll_standings(&bf_pool, &bf_client, &newly_activated, &bf_rl).await;
                                    poll_teams(&bf_pool, &bf_client, &newly_activated, &bf_rl).await;
                                });
                            }
                            active
                        } else {
                            (*leagues_sched).clone()
                        };
                        poll_schedule(&pool_sched, &client_sched, &polled, &rl_sched).await;
                    } => {}
                }
            }
        });

        // ── Daily poll: standings (every 24 hours) ───────────────────────
        let pool_standings = pool.clone();
        let client_standings = client.clone();
        let leagues_standings = leagues.clone();
        let rl_standings = rate_limiter.clone();
        let demand_standings = active_demand.clone();
        let demand_driven_standings = config.demand_driven;
        let cancel_standings = cancel_bg.clone();
        spawn_supervised("sports-standings-poll", async move {
            println!("Starting standings poll loop (daily)...");
            let initial_polled = if demand_driven_standings {
                cached_active_leagues(&leagues_standings, &demand_standings).await
            } else {
                (*leagues_standings).clone()
            };
            poll_standings(&pool_standings, &client_standings, &initial_polled, &rl_standings).await;
            loop {
                tokio::select! {
                    _ = cancel_standings.cancelled() => {
                        println!("Standings poll loop shutting down...");
                        break;
                    }
                    _ = async {
                        tokio::time::sleep(std::time::Duration::from_secs(86400)).await;
                        let polled = if demand_driven_standings {
                            cached_active_leagues(&leagues_standings, &demand_standings).await
                        } else {
                            (*leagues_standings).clone()
                        };
                        poll_standings(&pool_standings, &client_standings, &polled, &rl_standings).await;
                    } => {}
                }
            }
        });

        // ── Weekly poll: teams (every 7 days) ────────────────────────────
        let pool_teams = pool.clone();
        let client_teams = client.clone();
        let leagues_teams = leagues.clone();
        let rl_teams = rate_limiter.clone();
        let demand_teams = active_demand.clone();
        let demand_driven_teams = config.demand_driven;
        let cancel_teams = cancel_bg.clone();
        spawn_supervised("sports-teams-poll", async move {
            println!("Starting teams poll loop (weekly)...");
            let initial_polled = if demand_driven_teams {
                cached_active_leagues(&leagues_teams, &demand_teams).await
            } else {
                (*leagues_teams).clone()
            };
            poll_teams(&pool_teams, &client_teams, &initial_polled, &rl_teams).await;
            loop {
                tokio::select! {
                    _ = cancel_teams.cancelled() => {
                        println!("Teams poll loop shutting down...");
                        break;
                    }
                    _ = async {
                        tokio::time::sleep(std::time::Duration::from_secs(604800)).await;
                        let polled = if demand_driven_teams {
                            cached_active_leagues(&leagues_teams, &demand_teams).await
                        } else {
                            (*leagues_teams).clone()
                        };
                        poll_teams(&pool_teams, &client_teams, &polled, &rl_teams).await;
                    } => {}
                }
            }
        });

        // ── Daily reset: rate budgets at UTC midnight ─────────────────────
        let leagues_reset = leagues.clone();
        let rl_reset = rate_limiter.clone();
        let cancel_reset = cancel_bg.clone();
        spawn_supervised("sports-budget-reset", async move {
            println!("Starting daily rate-budget reset loop (UTC midnight)...");
            loop {
                // Sleep until next UTC midnight
                let now = chrono::Utc::now();
                let tomorrow = (now + chrono::Duration::days(1))
                    .date_naive()
                    .and_hms_opt(0, 0, 0)
                    .expect("midnight is a valid time")
                    .and_utc();
                let wait_secs = (tomorrow - now).num_seconds().max(60) as u64;

                tokio::select! {
                    _ = cancel_reset.cancelled() => {
                        println!("Budget reset loop shutting down...");
                        break;
                    }
                    _ = tokio::time::sleep(std::time::Duration::from_secs(wait_secs)) => {
                        rl_reset.reset_daily(&leagues_reset);
                        for host in rl_reset.hosts() {
                            println!("[Rate Budget] {host}: daily reset to {}/day at UTC midnight", rl_reset.daily_quota(&host));
                        }
                    }
                }
            }
        });
    });

    let cancel_for_shutdown = cancel.clone();
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            shutdown_signal().await;
            println!("Sports Service received shutdown signal");
            cancel_for_shutdown.cancel();
        })
        .await
        .context("serve health endpoints")?;

    println!("Sports Service shut down gracefully");
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c().await.expect("failed to install Ctrl+C handler");
    };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install SIGTERM handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

/// Copy the limiter's effective quota and per-minute state per host, and the
/// live cadence the quota earns, into the health snapshot `/health/ready`
/// serves. Returns that cadence.
async fn publish_quota(
    health: &Mutex<SportsHealth>,
    rl: &RateLimiter,
    config: &PollConfig,
) -> u64 {
    let live_secs =
        live_poll_interval_secs(rl.max_daily_quota(), config.live_min_secs, config.live_max_secs);
    let (hosts, budget) = rl.minute_snapshot();
    let mut h = health.lock().await;
    h.set_quota(rl.quota_snapshot(), live_secs);
    h.set_minute(hosts, budget);
    live_secs
}

/// Liveness probe: 200 as long as the process is up.
async fn health_live_handler() -> (StatusCode, Json<serde_json::Value>) {
    (StatusCode::OK, Json(serde_json::json!({"status": "alive"})))
}

/// Readiness probe: 200 only when DB init succeeded AND the first poll
/// cycle completed within `MAX_POLL_STALENESS_SECS`.
async fn health_ready_handler(
    State(state): State<AppState>,
) -> (StatusCode, Json<ReadyPayload>) {
    let readiness = state.readiness.snapshot().await;
    let code = state.readiness.http_status().await;
    let health = state.health.lock().await.get_health();
    (code, Json(ReadyPayload { readiness, health }))
}
