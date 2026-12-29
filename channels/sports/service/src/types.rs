use chrono::{DateTime, Datelike, Timelike, Utc};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// api-sports.io Pro plan: 7,500 requests/day per sport host. The fallback
/// daily quota until a response carries `x-ratelimit-requests-limit`, and the
/// baseline the live-poll cadence is scaled from.
pub const DEFAULT_DAILY_QUOTA: u32 = 7500;

/// Live-poll interval for the effective daily quota, in seconds.
///
/// Pro (7,500/day) polls live games every `max_secs`; a bigger plan earns a
/// proportionally shorter interval, floored at `min_secs`. Ultra (75,000/day)
/// lands on the floor. The idle interval is always `max_secs`.
pub fn live_poll_interval_secs(daily_quota: u32, min_secs: u64, max_secs: u64) -> u64 {
    let pro = u64::from(DEFAULT_DAILY_QUOTA);
    let quota = u64::from(daily_quota).max(1);
    (max_secs * pro / quota).clamp(min_secs.min(max_secs), max_secs)
}

/// One host's effective daily quota as `/health/ready` reports it (REL-222):
/// the number the limiter is actually budgeting from and where it came from.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct HostQuota {
    pub daily_quota: u32,
    pub remaining: u32,
    /// "header" once `x-ratelimit-requests-limit` has been adopted, else "config".
    pub source: &'static str,
}

/// What one api-sports host advertises about the per-minute window, as
/// `/health/ready` reports it (REL-229): the capitalised `X-RateLimit-Limit`
/// / `X-RateLimit-Remaining` pair from its last response, and how often it
/// has answered with the in-band throttle (HTTP 200, `errors.rateLimit`,
/// empty `response` — not a 429).
#[derive(Serialize, Clone, Debug, PartialEq, Eq, Default)]
pub struct HostMinute {
    pub limit: Option<u32>,
    pub remaining: Option<u32>,
    pub throttle_events: u32,
}

/// The per-minute budget this process paces itself to. It is ONE bucket for
/// the whole key, not one per host: on 2026-09-07 a fresh pod was throttled
/// on the rugby host after ~10 requests/min to it while the account as a
/// whole was bursting at startup, so api-sports counts the minute across
/// the subscription. The limit is the smallest any host has advertised.
///
/// It is also a RATE, not a 60 s counter: every host advertised 450/min and
/// the same pod was throttled 3 s after start, ~45 requests in. So sends are
/// spaced `60 s / limit` apart (133 ms at 450) as well as capped per window.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, Default)]
pub struct MinuteBudget {
    pub limit: Option<u32>,
    /// Requests this process sent, to any host, in the last 60 s.
    pub sent_last_minute: u32,
    /// Seconds until the next request may go out; 0 when not backing off.
    pub backoff_secs: u64,
}

/// First in-band throttle backs off this long; each consecutive one doubles
/// it up to [`THROTTLE_BACKOFF_MAX`]. The window is a minute, so a longer
/// wait than that would only leave tokens unused.
pub const THROTTLE_BACKOFF_BASE: Duration = Duration::from_secs(10);
pub const THROTTLE_BACKOFF_MAX: Duration = Duration::from_secs(120);
const MINUTE: Duration = Duration::from_secs(60);

/// Pacing before the first response has told us the real limit: 300/min,
/// the 200 ms the schedule loop always spread its startup burst with.
pub const UNKNOWN_LIMIT_PER_MINUTE: u32 = 300;

#[derive(Default)]
struct MinuteState {
    hosts: HashMap<String, HostMinute>,
    sent: VecDeque<Instant>,
    blocked_until: Option<Instant>,
    streak: u32,
}

impl MinuteState {
    fn prune(&mut self, now: Instant) {
        while self.sent.front().is_some_and(|t| now.duration_since(*t) >= MINUTE) {
            self.sent.pop_front();
        }
    }

    fn limit(&self) -> Option<u32> {
        self.hosts.values().filter_map(|h| h.limit).min()
    }

    /// Minimum gap between two sends: the advertised rate spread evenly.
    fn gap(&self) -> Duration {
        MINUTE / self.limit().unwrap_or(UNKNOWN_LIMIT_PER_MINUTE).max(1)
    }

    fn block_until(&mut self, until: Instant) {
        self.blocked_until = Some(self.blocked_until.map_or(until, |b| b.max(until)));
    }

    /// How long the next request must wait, or `None` when it may go now.
    fn wait(&mut self, now: Instant) -> Option<Duration> {
        self.prune(now);
        let mut until: Option<Instant> = self.blocked_until.filter(|b| *b > now);
        let mut hold = |at: Instant| {
            if at > now {
                until = Some(until.map_or(at, |u| u.max(at)));
            }
        };
        if let Some(limit) = self.limit()
            && self.sent.len() as u32 >= limit.max(1)
            && let Some(oldest) = self.sent.front()
        {
            hold(*oldest + MINUTE);
        }
        if let Some(last) = self.sent.back() {
            hold(*last + self.gap());
        }
        until.map(|u| u.duration_since(now))
    }

    /// Take a token now if one is free (recording the send), else say how
    /// long to wait. One critical section, so two loops racing for the same
    /// instant cannot both go.
    fn try_take(&mut self, now: Instant) -> Option<Duration> {
        let wait = self.wait(now);
        if wait.is_none() {
            self.sent.push_back(now);
        }
        wait
    }

    fn budget(&mut self, now: Instant) -> MinuteBudget {
        self.prune(now);
        MinuteBudget {
            limit: self.limit(),
            sent_last_minute: self.sent.len() as u32,
            backoff_secs: self.blocked_until
                .filter(|b| *b > now)
                .map_or(0, |b| b.duration_since(now).as_secs()),
        }
    }
}

#[derive(Serialize, Clone)]
pub struct SportsHealth {
    pub status: String,
    pub last_poll: Option<DateTime<Utc>>,
    pub leagues_active: u32,
    pub leagues_tracked: u32,
    pub demand_driven: bool,
    pub leagues_live: u32,
    pub rate_limits: Option<HashMap<String, u32>>,
    /// Effective daily quota per host; empty until the limiter exists.
    pub quota: BTreeMap<String, HostQuota>,
    /// What live games poll at right now, derived from the effective quota.
    pub live_poll_secs: Option<u64>,
    /// Per host: the per-minute limit upstream advertises and how often it
    /// has throttled us.
    pub minute: BTreeMap<String, HostMinute>,
    /// The one per-minute bucket the process paces itself to.
    pub minute_budget: MinuteBudget,
    /// Polls that came back throttled (in-band `errors.rateLimit` or 429).
    /// They are not counted as polls and never touch a game row.
    pub throttled_polls: u64,
    pub error_count: u64,
    pub last_error: Option<String>,
}

impl Default for SportsHealth {
    fn default() -> Self {
        Self::new()
    }
}

impl SportsHealth {
    pub fn new() -> Self {
        Self {
            status: String::from("starting"),
            last_poll: None,
            leagues_active: 0,
            leagues_tracked: 0,
            demand_driven: false,
            leagues_live: 0,
            rate_limits: None,
            quota: BTreeMap::new(),
            live_poll_secs: None,
            minute: BTreeMap::new(),
            minute_budget: MinuteBudget::default(),
            throttled_polls: 0,
            error_count: 0,
            last_error: None,
        }
    }

    pub fn record_success(&mut self, leagues_active: u32, leagues_live: u32) {
        self.last_poll = Some(Utc::now());
        self.status = String::from("healthy");
        self.leagues_active = leagues_active;
        self.leagues_live = leagues_live;
    }

    pub fn record_error(&mut self, error: String) {
        self.error_count += 1;
        self.last_error = Some(error);
        self.status = String::from("degraded");
    }

    pub fn set_demand_mode(&mut self, demand_driven: bool, leagues_tracked: u32) {
        self.demand_driven = demand_driven;
        self.leagues_tracked = leagues_tracked;
    }

    pub fn set_rate_limits(&mut self, limits: HashMap<String, u32>) {
        self.rate_limits = Some(limits);
    }

    /// Publish the limiter's effective quota and the live cadence it earns.
    pub fn set_quota(&mut self, quota: BTreeMap<String, HostQuota>, live_poll_secs: u64) {
        self.quota = quota;
        self.live_poll_secs = Some(live_poll_secs);
    }

    /// Publish the per-minute picture: what each host advertises and the
    /// bucket the process is pacing itself to.
    pub fn set_minute(&mut self, hosts: BTreeMap<String, HostMinute>, budget: MinuteBudget) {
        self.minute = hosts;
        self.minute_budget = budget;
    }

    /// A poll was refused by the per-minute throttle. Not an error — the
    /// limiter is already backing off — but worth counting.
    pub fn record_throttle(&mut self) {
        self.throttled_polls += 1;
    }

    pub fn get_health(&self) -> Self {
        self.clone()
    }
}

const MIDNIGHT_SKEW_SECS: u32 = 10 * 60;
const MAX_ROLLOVER_PROBES: u8 = 15;
const STANDINGS_TEAMS_BUFFER: u32 = 100;

#[derive(Default)]
struct PendingRollover {
    next_probe: Option<DateTime<Utc>>,
    probes_sent: u8,
}

/// Serialize daily bucket changes so a poll or a demand change cannot spend
/// or donate a partial refill. The atomic counters also serve health readers.
#[derive(Default)]
struct DailyState {
    offseason_leagues: HashSet<String>,
    inactive_leagues: HashSet<String>,
    header_seen: HashSet<String>,
    awaiting_rollover: HashMap<String, PendingRollover>,
    /// First request eligible for this day, and newest accepted response per host.
    reset_seq: u64,
    last_applied_seq: HashMap<String, u64>,
}

impl DailyState {
    fn is_dormant(&self, league: &str) -> bool {
        self.offseason_leagues.contains(league) || self.inactive_leagues.contains(league)
    }
}

/// Per-sport-host rate limit tracker with per-league fair-share allocation.
///
/// api-sports.io enforces budgets per `sport_api` host (basketball, football,
/// hockey, etc.). Within a host, multiple leagues can share the budget — e.g.
/// the football host serves Premier League, La Liga, MLS, and Champions League.
///
/// To prevent one league (typically Champions League on knockout nights) from
/// starving the others, each in-season league gets a reserved share of
/// `total / N_on_host`. Off-season leagues contribute their share entirely
/// to a per-host shared pool. When a league exhausts its reserved budget, it
/// falls back to the shared pool before being skipped.
pub struct RateLimiter {
    /// Effective daily quota per host: the config value until a response
    /// carries `x-ratelimit-requests-limit`, then whatever upstream last said
    /// (up or down). Buckets are reseeded from it at UTC midnight and whenever
    /// it changes.
    host_limit: HashMap<String, AtomicU32>,
    /// Last valid daily balance for health, standings/teams and rollover
    /// detection. Local consumption only debits reserved and shared buckets.
    host_remaining: HashMap<String, AtomicU32>,
    /// Per-league reserved buckets, keyed by league name.
    league_reserved: HashMap<String, AtomicU32>,
    /// Map league_name → host so we know which shared pool to fall back to.
    league_to_host: HashMap<String, String>,
    /// Per-host shared pool — fed by off-season leagues' donated shares.
    host_shared: HashMap<String, AtomicU32>,
    next_request_seq: AtomicU64,
    daily: Mutex<DailyState>,
    /// The per-minute window (REL-229). Never held across an await.
    minute: Mutex<MinuteState>,
}

impl RateLimiter {
    /// Legacy constructor: one bucket per sport host, no per-league split.
    /// Kept for tests that don't exercise the per-league logic.
    pub fn new(sports: &[String], initial: u32) -> Self {
        let mut host_remaining = HashMap::new();
        for s in sports {
            host_remaining.insert(s.clone(), AtomicU32::new(initial));
        }
        Self {
            host_limit: HashMap::new(),
            host_remaining,
            league_reserved: HashMap::new(),
            league_to_host: HashMap::new(),
            host_shared: HashMap::new(),
            next_request_seq: AtomicU64::new(1),
            daily: Mutex::new(DailyState::default()),
            minute: Mutex::new(MinuteState::default()),
        }
    }

    /// Build a rate limiter with per-league reserved shares.
    ///
    /// Algorithm:
    ///   - Group leagues by sport_api host.
    ///   - Within each host, total daily budget = `daily_total`.
    ///   - Each league's share = `daily_total / N_leagues_on_host`.
    ///   - In-season leagues get their share as `reserved`.
    ///   - Off-season leagues (current UTC month is in offseason_months) get
    ///     `reserved = 0` and donate their share to the host's shared pool.
    pub fn new_per_league(leagues: &[crate::database::TrackedLeague], daily_total: u32) -> Self {
        Self::new_per_league_at(leagues, daily_total, Utc::now())
    }

    fn new_per_league_at(
        leagues: &[crate::database::TrackedLeague],
        daily_total: u32,
        now: DateTime<Utc>,
    ) -> Self {
        let mut league_reserved = HashMap::new();
        let mut league_to_host = HashMap::new();
        let mut host_shared = HashMap::new();
        let mut host_remaining = HashMap::new();
        let mut host_limit = HashMap::new();
        for l in leagues {
            league_reserved.insert(l.name.clone(), AtomicU32::new(0));
            league_to_host.insert(l.name.clone(), l.sport_api.clone());
            host_shared.entry(l.sport_api.clone()).or_insert_with(|| AtomicU32::new(0));
            host_remaining.entry(l.sport_api.clone()).or_insert_with(|| AtomicU32::new(daily_total));
            host_limit.entry(l.sport_api.clone()).or_insert_with(|| AtomicU32::new(daily_total));
        }
        let rl = Self {
            host_limit,
            host_remaining,
            league_reserved,
            league_to_host,
            host_shared,
            next_request_seq: AtomicU64::new(1),
            daily: Mutex::new(DailyState::default()),
            minute: Mutex::new(MinuteState::default()),
        };
        // Only a restart close to midnight can see yesterday's balance.
        rl.start_day(leagues, now, now.num_seconds_from_midnight() < MIDNIGHT_SKEW_SECS);
        rl
    }

    fn daily(&self) -> MutexGuard<'_, DailyState> {
        self.daily.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Update the set of zero-demand leagues mid-day without inflating daily
    /// quota. Newly inactive leagues immediately donate their remaining
    /// reserved budget into their host's shared pool; newly reactivated
    /// leagues reclaim up to `min(share, shared)` from `host_shared` into
    /// their own `reserved` bucket so busy sibling leagues cannot starve them
    /// before UTC midnight.
    pub fn set_inactive_leagues(&self, inactive: HashSet<String>) {
        let mut daily = self.daily();
        let prev = std::mem::replace(&mut daily.inactive_leagues, inactive);
        let inactive = &daily.inactive_leagues;

        // Donate remaining reserved quota from every inactive league to host_shared.
        for league_name in inactive {
            if let Some(reserved) = self.league_reserved.get(league_name) {
                let remaining = reserved.swap(0, Ordering::Relaxed);
                if remaining > 0
                    && let Some(host) = self.league_to_host.get(league_name)
                    && let Some(shared) = self.host_shared.get(host)
                {
                    shared.fetch_add(remaining, Ordering::Relaxed);
                }
            }
        }

        // For leagues that just transitioned from inactive -> active, reclaim up
        // to one fair share from host_shared (conserving total host budget).
        for league_name in prev.difference(inactive) {
            if daily.is_dormant(league_name) {
                continue;
            }
            let Some(host) = self.league_to_host.get(league_name) else { continue };
            let Some(shared) = self.host_shared.get(host) else { continue };
            let Some(reserved) = self.league_reserved.get(league_name) else { continue };
            let n_on_host = self.league_to_host.values()
                .filter(|h| h.as_str() == host.as_str())
                .count()
                .max(1) as u32;
            let share = self.daily_quota(host) / n_on_host;
            if share == 0 {
                continue;
            }
            let take = shared.load(Ordering::Relaxed).min(share);
            shared.fetch_sub(take, Ordering::Relaxed);
            reserved.fetch_add(take, Ordering::Relaxed);
        }
    }

    /// Split a fresh day equally, capping the total before division so a
    /// delayed rollover never exposes the full plan to concurrent consumers.
    /// Dormant shares and any integer remainder go to the shared pool.
    fn seed_host(&self, daily: &DailyState, host: &str, remaining: u32) {
        let budget = self.daily_quota(host).min(remaining);
        let leagues: Vec<&String> = self.league_to_host.iter()
            .filter(|(_, h)| h.as_str() == host)
            .map(|(l, _)| l)
            .collect();
        let share = budget / leagues.len().max(1) as u32;
        let mut shared = budget;
        for l in leagues {
            let reserved = if daily.is_dormant(l) { 0 } else { share };
            shared -= reserved;
            self.league_reserved[l].store(reserved, Ordering::Relaxed);
        }
        self.host_shared[host].store(shared, Ordering::Relaxed);
        self.host_remaining[host].store(budget, Ordering::Relaxed);
    }

    /// Spend reserved first, then shared. Only an active league can make
    /// the occasional midnight probe after the whole host has run dry.
    pub fn try_consume(&self, league_name: &str) -> bool {
        self.try_consume_at(league_name, Utc::now())
    }

    fn try_consume_at(&self, league_name: &str, now: DateTime<Utc>) -> bool {
        let mut daily = self.daily();
        if daily.is_dormant(league_name) {
            return false;
        }
        let Some(host) = self.league_to_host.get(league_name) else {
            return false;
        };
        for bucket in [&self.league_reserved[league_name], &self.host_shared[host]] {
            if bucket.load(Ordering::Relaxed) > 0 {
                bucket.fetch_sub(1, Ordering::Relaxed);
                return true;
            }
        }

        // A stale zero blocks even standings/teams. Count probes, not idle
        // minutes, so a league activated later can still discover rollover.
        let Some(pending) = daily.awaiting_rollover.get_mut(host) else {
            return false;
        };
        let Some(next) = pending.next_probe else { return false };
        if now < next
            || self.league_to_host.iter().any(|(l, h)| h == host && self.reserved(l) > 0)
        {
            return false;
        }
        pending.probes_sent += 1;
        // Stop sending after the last probe, but allow its reply to refill.
        pending.next_probe = (pending.probes_sent < MAX_ROLLOVER_PROBES)
            .then(|| now + chrono::Duration::minutes(1));
        true
    }

    /// Snapshot of the per-league reserved budget. Used only by tests + logs.
    pub fn reserved(&self, league_name: &str) -> u32 {
        self.league_reserved.get(league_name)
            .map(|c| c.load(Ordering::Relaxed))
            .unwrap_or(0)
    }

    /// Snapshot of a host's shared pool.
    pub fn shared_remaining(&self, host: &str) -> u32 {
        self.host_shared.get(host)
            .map(|c| c.load(Ordering::Relaxed))
            .unwrap_or(0)
    }

    /// Reset all per-league reserved + per-host shared pools from each host's
    /// effective daily quota. Called at UTC midnight by the daily reset task
    /// in main.rs.
    pub fn reset_daily(&self, leagues: &[crate::database::TrackedLeague]) {
        self.start_day(leagues, Utc::now(), true);
    }

    fn start_day(
        &self,
        leagues: &[crate::database::TrackedLeague],
        now: DateTime<Utc>,
        await_rollover: bool,
    ) {
        // Re-derive the off-season set first — the month may have rolled
        // over, moving leagues into or out of their off-season window.
        let current_month = now.month() as i32;
        let offseason: HashSet<String> = leagues.iter()
            .filter(|l| l.is_offseason(current_month))
            .map(|l| l.name.clone())
            .collect();
        let mut daily = self.daily();
        // A response already in flight belongs to the previous day, even
        // if it arrives before the first response of the new day.
        daily.reset_seq = self.next_request_seq.load(Ordering::SeqCst);
        daily.last_applied_seq.clear();
        daily.offseason_leagues = offseason;
        daily.awaiting_rollover.clear();
        for (host, limit) in &self.host_limit {
            if await_rollover {
                daily.awaiting_rollover.insert(host.clone(), PendingRollover::default());
            }
            self.seed_host(&daily, host, limit.load(Ordering::Relaxed));
        }
    }

    /// Allocate in dispatch order, after waiting for the minute budget.
    pub fn begin_request(&self) -> u64 {
        self.next_request_seq.fetch_add(1, Ordering::SeqCst)
    }

    /// Compatibility entry point for callers with just a plan limit.
    pub fn set_daily_quota(&self, host: &str, limit: u32) {
        self.adopt_daily_headers(host, Some(limit), None, self.begin_request());
    }

    /// Effective daily quota for a host (config until a header has been seen).
    pub fn daily_quota(&self, host: &str) -> u32 {
        self.host_limit.get(host)
            .map(|c| c.load(Ordering::Relaxed))
            .unwrap_or(DEFAULT_DAILY_QUOTA)
    }

    /// Plan-wide quota for cadence decisions: the largest any host has
    /// reported. One key, one plan — a host that never gets polled (all its
    /// leagues off-season) never sees a header and would otherwise pin the
    /// cadence at the config fallback.
    pub fn max_daily_quota(&self) -> u32 {
        self.host_limit.values()
            .map(|c| c.load(Ordering::Relaxed))
            .max()
            .unwrap_or(DEFAULT_DAILY_QUOTA)
    }

    /// Hosts known to the limiter, sorted, for startup logging.
    pub fn hosts(&self) -> Vec<String> {
        let mut v: Vec<String> = self.host_limit.keys().cloned().collect();
        v.sort();
        v
    }

    /// Per-host effective quota for `/health/ready`: what is being budgeted
    /// from, what is left, and whether the number came from the plan header
    /// or the config fallback.
    pub fn quota_snapshot(&self) -> BTreeMap<String, HostQuota> {
        let daily = self.daily();
        self.hosts().into_iter().map(|host| {
            let from_header = daily.header_seen.contains(&host);
            let q = HostQuota {
                daily_quota: self.daily_quota(&host),
                remaining: self.remaining(&host),
                source: if from_header { "header" } else { "config" },
            };
            (host, q)
        }).collect()
    }

    // ── Per-minute window (REL-229) ─────────────────────────────────────────

    fn with_minute<T>(&self, f: impl FnOnce(&mut MinuteState, Instant) -> T) -> T {
        let now = Instant::now();
        let mut m = self.minute.lock().unwrap_or_else(|e| e.into_inner());
        f(&mut m, now)
    }

    /// How long the next request has to wait for a per-minute token, or
    /// `None` when it may go out now. Does not record the send.
    pub fn minute_wait(&self) -> Option<Duration> {
        self.with_minute(|m, now| m.wait(now))
    }

    /// Record that a request is going out now.
    pub fn minute_sent(&self) {
        self.with_minute(|m, now| {
            m.prune(now);
            m.sent.push_back(now);
        });
    }

    /// Wait for a per-minute token, then take it. Sleeps outside the lock;
    /// the loop re-checks because a throttle may land meanwhile.
    pub async fn acquire_minute(&self) {
        loop {
            match self.with_minute(|m, now| m.try_take(now)) {
                Some(wait) => tokio::time::sleep(wait).await,
                None => return,
            }
        }
    }

    /// Feed the capitalised per-minute pair from one host's response.
    /// `remaining == 0` blocks for a minute: the window edge is not
    /// reported, so a full minute is the only wait guaranteed to cross it.
    pub fn note_minute_headers(&self, host: &str, limit: Option<u32>, remaining: Option<u32>) {
        self.with_minute(|m, now| {
            let h = m.hosts.entry(host.to_string()).or_default();
            if limit.is_some() {
                h.limit = limit;
            }
            if remaining.is_some() {
                h.remaining = remaining;
            }
            if remaining == Some(0) {
                m.block_until(now + MINUTE);
            }
        });
    }

    /// An in-band `errors.rateLimit` (or a 429) came back from `host`.
    /// Backs everything off exponentially from [`THROTTLE_BACKOFF_BASE`],
    /// capped at [`THROTTLE_BACKOFF_MAX`], and returns the backoff applied.
    pub fn note_throttled(&self, host: &str) -> Duration {
        self.with_minute(|m, now| {
            m.hosts.entry(host.to_string()).or_default().throttle_events += 1;
            let backoff = THROTTLE_BACKOFF_BASE
                .checked_mul(1u32 << m.streak.min(10))
                .unwrap_or(THROTTLE_BACKOFF_MAX)
                .min(THROTTLE_BACKOFF_MAX);
            m.streak += 1;
            m.block_until(now + backoff);
            backoff
        })
    }

    /// A response carried data: the throttle streak is over.
    pub fn note_minute_ok(&self) {
        self.with_minute(|m, _| m.streak = 0);
    }

    /// Per-host advertised limits and the shared bucket, for `/health/ready`.
    pub fn minute_snapshot(&self) -> (BTreeMap<String, HostMinute>, MinuteBudget) {
        self.with_minute(|m, now| {
            let mut hosts: BTreeMap<String, HostMinute> = self.hosts().into_iter()
                .map(|h| (h, HostMinute::default()))
                .collect();
            for (host, h) in &m.hosts {
                hosts.insert(host.clone(), h.clone());
            }
            (hosts, m.budget(now))
        })
    }

    // ── Legacy methods (preserved for the health endpoint + standings/teams polls) ──

    pub fn update(&self, sport: &str, remaining: u32) {
        self.update_at(sport, remaining, Utc::now());
    }

    fn update_at(&self, host: &str, remaining: u32, now: DateTime<Utc>) {
        self.adopt_daily_headers_at(host, None, Some(remaining), self.begin_request(), now);
    }

    /// Apply a response's plan and balance together, in dispatch order per host.
    pub fn adopt_daily_headers(
        &self,
        host: &str,
        limit: Option<u32>,
        remaining: Option<u32>,
        req_seq: u64,
    ) {
        self.adopt_daily_headers_at(host, limit, remaining, req_seq, Utc::now());
    }

    fn adopt_daily_headers_at(
        &self,
        host: &str,
        limit: Option<u32>,
        remaining: Option<u32>,
        req_seq: u64,
        now: DateTime<Utc>,
    ) {
        let Some(counter) = self.host_remaining.get(host) else { return };
        let mut daily = self.daily();
        if req_seq < daily.reset_seq
            || req_seq <= daily.last_applied_seq.get(host).copied().unwrap_or(0)
        {
            return;
        }

        // Validate the entire pair before changing the plan or advancing
        // the watermark. A bad reply must not suppress an older valid one.
        let slot = self.host_limit.get(host);
        let effective = limit.or_else(|| slot.map(|s| s.load(Ordering::Relaxed)));
        if limit == Some(0)
            || (remaining.is_none() && (limit.is_none() || slot.is_none()))
            || remaining.zip(effective).is_some_and(|(left, max)| left > max)
        {
            return;
        }
        daily.last_applied_seq.insert(host.to_owned(), req_seq);
        let Some(slot) = slot else {
            // Legacy limiter only records the balance.
            if let Some(left) = remaining {
                counter.store(left, Ordering::Relaxed);
            }
            return;
        };
        if let Some(limit) = limit {
            daily.header_seen.insert(host.to_owned());
            let prev = slot.swap(limit, Ordering::Relaxed);
            if prev != limit {
                crate::log::info!("[Rate Budget] {host}: daily quota {prev} → {limit} (x-ratelimit-requests-limit)");
                self.seed_host(&daily, host, remaining.unwrap_or(limit));
            }
        }
        let Some(remaining) = remaining else { return };
        let limit = slot.load(Ordering::Relaxed);

        // SCROLLR-517: only the first fresh-day header after midnight
        // can undo a stale clamp. Once observed, upward jitter and even
        // large in-range spikes cannot replenish this host again today.
        if let Some(pending) = daily.awaiting_rollover.get_mut(host) {
            if remaining >= limit - limit / 10 {
                daily.awaiting_rollover.remove(host);
                let previous = counter.load(Ordering::Relaxed);
                if remaining.saturating_sub(previous) > 5 {
                    self.seed_host(&daily, host, remaining);
                    return;
                }
            } else if pending.probes_sent >= MAX_ROLLOVER_PROBES {
                daily.awaiting_rollover.remove(host);
            } else {
                // A small nonzero balance can also round down to zero when
                // divided across leagues. Repeated zeros never reset the cap.
                pending.next_probe = (remaining <= STANDINGS_TEAMS_BUFFER)
                    .then(|| now + chrono::Duration::minutes(1));
            }
        }
        counter.store(remaining, Ordering::Relaxed);
        self.clamp_to_host_remaining(host, remaining);
    }

    /// Shrink a host's per-league buckets so they never promise more requests
    /// than upstream says are left.
    ///
    /// The buckets are seeded to a full `daily_total` at construction, but the
    /// api-sports.io counter only rolls at UTC midnight. A pod restart at noon
    /// therefore handed the limiter a fresh 7,500/day while upstream had a few
    /// hundred left — the service would happily blow straight through the
    /// quota (root-cause family of the June 11 soccer outage; #211 fixed the
    /// off-season half of it).
    ///
    /// `x-ratelimit-requests-remaining` is upstream's own count and arrives on
    /// every response, so it is the authoritative number. Every bucket on the
    /// host is scaled by `remaining / sum` (integer floor, so the post-clamp
    /// sum is ≤ remaining), which preserves the fair-share ratios rather than
    /// letting whichever league polls first drain what is left.
    ///
    /// Within the same upstream day this only ever shrinks.
    ///
    /// It also closes a gap that predates restarts: the standings and teams
    /// polls gate on `has_budget` and spend upstream quota without touching
    /// any per-league bucket. Their spend now pulls the live-poll budget down
    /// too, instead of being invisible to it.
    fn clamp_to_host_remaining(&self, host: &str, remaining: u32) {
        let leagues: Vec<&String> = self.league_to_host.iter()
            .filter(|(_, h)| h.as_str() == host)
            .map(|(l, _)| l)
            .collect();
        let shared = self.host_shared.get(host);
        let sum: u64 = leagues.iter()
            .filter_map(|l| self.league_reserved.get(*l))
            .map(|c| c.load(Ordering::Relaxed) as u64)
            .sum::<u64>()
            + shared.map(|c| c.load(Ordering::Relaxed) as u64).unwrap_or(0);

        // Already within what upstream reports (also covers sum == 0, which
        // would divide by zero below).
        if sum <= remaining as u64 {
            return;
        }

        let scale = |cur: u32| -> u32 { (cur as u64 * remaining as u64 / sum) as u32 };
        for l in &leagues {
            if let Some(c) = self.league_reserved.get(*l) {
                c.store(scale(c.load(Ordering::Relaxed)), Ordering::Relaxed);
            }
        }
        if let Some(c) = shared {
            c.store(scale(c.load(Ordering::Relaxed)), Ordering::Relaxed);
        }
    }

    pub fn remaining(&self, sport: &str) -> u32 {
        self.host_remaining.get(sport)
            .map(|c| c.load(Ordering::Relaxed))
            .unwrap_or(0)
    }

    /// Returns true if the given sport host has enough budget for at least
    /// one more request (legacy API used by the standings + teams polls
    /// which don't go through per-league `try_consume`).
    pub fn has_budget(&self, sport: &str) -> bool {
        self.remaining(sport) > STANDINGS_TEAMS_BUFFER
    }

    pub fn all_remaining(&self) -> HashMap<String, u32> {
        self.host_remaining.iter()
            .map(|(k, v)| (k.clone(), v.load(Ordering::Relaxed)))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rate_limiter_new() {
        let sports = vec!["basketball".to_string(), "football".to_string()];
        let rl = RateLimiter::new(&sports, 100);
        assert_eq!(rl.remaining("basketball"), 100);
        assert_eq!(rl.remaining("football"), 100);
        assert_eq!(rl.remaining("hockey"), 0); // unknown sport
    }

    #[test]
    fn test_rate_limiter_update() {
        let sports = vec!["basketball".to_string()];
        let rl = RateLimiter::new(&sports, 1000);
        rl.update("basketball", 750);
        assert_eq!(rl.remaining("basketball"), 750);
    }

    #[test]
    fn test_rate_limiter_has_budget() {
        let sports = vec!["basketball".to_string()];
        let rl = RateLimiter::new(&sports, 1000);
        assert!(rl.has_budget("basketball")); // 1000 > 100 buffer
        rl.update("basketball", 50);
        assert!(!rl.has_budget("basketball")); // 50 <= 100 buffer
        assert!(!rl.has_budget("unknown_sport")); // 0 <= 100
    }

    #[test]
    fn test_rate_limiter_all_remaining() {
        let sports = vec![
            "basketball".to_string(),
            "football".to_string(),
            "hockey".to_string(),
        ];
        let rl = RateLimiter::new(&sports, 500);
        rl.update("basketball", 400);
        rl.update("football", 300);

        let snapshot = rl.all_remaining();
        assert_eq!(snapshot.get("basketball"), Some(&400));
        assert_eq!(snapshot.get("football"), Some(&300));
        assert_eq!(snapshot.get("hockey"), Some(&500)); // unchanged
    }

    #[test]
    fn test_rate_limiter_concurrent_updates() {
        use std::sync::Arc;

        let sports = vec!["basketball".to_string()];
        let rl = Arc::new(RateLimiter::new(&sports, 1000));
        let rl2 = rl.clone();

        // Simulate concurrent updates by multiple tasks
        for _ in 0..10 {
            let r = rl.clone();
            // AtomicU32 updates are thread-safe
            r.update("basketball", 500);
        }
        assert_eq!(rl2.remaining("basketball"), 500);
    }

    use crate::database::TrackedLeague;

    fn make_league(name: &str, sport_api: &str, offseason: Option<Vec<i32>>) -> TrackedLeague {
        TrackedLeague {
            name: name.to_string(),
            sport_api: sport_api.to_string(),
            api_host: format!("v3.{}.api-sports.io", sport_api),
            league_id: 1,
            category: "Test".to_string(),
            country: None,
            logo_url: None,
            season: None,
            season_format: None,
            offseason_months: offseason,
        }
    }

    #[test]
    fn test_league_budget_reserved_share() {
        // 4 in-season football leagues sharing 7500/day → 1875 each reserved
        let leagues = vec![
            make_league("Premier League", "football", None),
            make_league("La Liga", "football", None),
            make_league("MLS", "football", None),
            make_league("Champions League", "football", None),
        ];
        let rl = RateLimiter::new_per_league(&leagues, 7500);

        // Each in-season league has 1875 reserved
        assert_eq!(rl.reserved("Premier League"), 1875);
        assert_eq!(rl.reserved("Champions League"), 1875);
        // Shared pool is 0 (no off-season leagues contributing)
        assert_eq!(rl.shared_remaining("football"), 0);
    }

    #[test]
    fn test_league_budget_offseason_donates_to_shared_pool() {
        use chrono::Datelike;
        // 3 in-season + 1 off-season (current month) football leagues
        let current_month = chrono::Utc::now().month() as i32;
        let leagues = vec![
            make_league("Premier League", "football", None),
            make_league("La Liga", "football", None),
            make_league("MLS", "football", None),
            make_league("Off Season League", "football", Some(vec![current_month])),
        ];
        let rl = RateLimiter::new_per_league(&leagues, 7500);

        // 7500 / 4 = 1875 each. Off-season league donates its 1875 to the pool.
        assert_eq!(rl.reserved("Premier League"), 1875);
        assert_eq!(rl.reserved("Off Season League"), 0);
        assert_eq!(rl.shared_remaining("football"), 1875);
    }

    #[test]
    fn test_league_budget_try_consume_uses_reserved_first() {
        let leagues = vec![
            make_league("Premier League", "football", None),
            make_league("La Liga", "football", None),
        ];
        let rl = RateLimiter::new_per_league(&leagues, 1000);
        // 500 reserved each, 0 shared
        for _ in 0..400 {
            assert!(rl.try_consume("Premier League"));
        }
        assert_eq!(rl.reserved("Premier League"), 100);
        assert_eq!(rl.reserved("La Liga"), 500);
    }

    #[test]
    fn test_league_budget_falls_back_to_shared_pool() {
        use chrono::Datelike;
        // 1 in-season + 1 off-season → all of off-season's share goes to pool
        let current_month = chrono::Utc::now().month() as i32;
        let leagues = vec![
            make_league("Premier League", "football", None),
            make_league("Off", "football", Some(vec![current_month])),
        ];
        let rl = RateLimiter::new_per_league(&leagues, 1000);
        // Premier League reserved = 500, shared pool = 500
        // Exhaust reserved
        for _ in 0..500 {
            assert!(rl.try_consume("Premier League"));
        }
        assert_eq!(rl.reserved("Premier League"), 0);
        // Next 500 come from shared pool
        for _ in 0..500 {
            assert!(rl.try_consume("Premier League"));
        }
        assert_eq!(rl.shared_remaining("football"), 0);
        // Now exhausted
        assert!(!rl.try_consume("Premier League"));
    }

    #[test]
    fn test_offseason_league_cannot_drain_shared_pool() {
        use chrono::Datelike;
        // Regression test for the June 2026 quota exhaustion: an off-season
        // league has reserved=0, and try_consume must NOT let it fall through
        // to the shared pool — that pool exists for in-season leagues.
        let current_month = chrono::Utc::now().month() as i32;
        let leagues = vec![
            make_league("Premier League", "football", None),
            make_league("Off", "football", Some(vec![current_month])),
        ];
        let rl = RateLimiter::new_per_league(&leagues, 1000);

        // Off-season league is denied outright; shared pool untouched.
        assert!(!rl.try_consume("Off"));
        assert_eq!(rl.shared_remaining("football"), 500);

        // In-season league can still spend its reserved share AND borrow
        // the donated share from the pool.
        for _ in 0..1000 {
            assert!(rl.try_consume("Premier League"));
        }
        assert!(!rl.try_consume("Premier League"));
    }

    #[test]
    fn test_league_budget_daily_reset() {
        let leagues = vec![make_league("Premier League", "football", None)];
        let rl = RateLimiter::new_per_league(&leagues, 100);
        // Burn through it
        for _ in 0..100 {
            assert!(rl.try_consume("Premier League"));
        }
        assert!(!rl.try_consume("Premier League"));
        // Reset
        rl.reset_daily(&leagues);
        assert_eq!(rl.reserved("Premier League"), 100);
    }

    // ── Header clamp: the restart-overshoot guard (REL-52) ──────────────────

    #[test]
    fn test_clamp_stops_restart_overshoot() {
        // The actual bug. A pod restarts at noon; the limiter rebuilds with a
        // full day's budget, but upstream has only 400 requests left.
        let leagues = vec![
            make_league("Premier League", "football", None),
            make_league("La Liga", "football", None),
        ];
        let rl = RateLimiter::new_per_league(&leagues, 7500);
        assert_eq!(rl.reserved("Premier League"), 3750);

        // First response of the new pod carries the authoritative header.
        rl.update("football", 400);

        // Buckets now sum to at most what upstream will actually serve,
        // and the fair-share ratio survives.
        let total = rl.reserved("Premier League")
            + rl.reserved("La Liga")
            + rl.shared_remaining("football");
        assert!(total <= 400, "post-clamp sum {} exceeds upstream 400", total);
        assert_eq!(rl.reserved("Premier League"), 200);
        assert_eq!(rl.reserved("La Liga"), 200);

        // And the limiter actually stops there — pre-fix this ran to 7500.
        let mut served = 0;
        while rl.try_consume("Premier League") || rl.try_consume("La Liga") {
            served += 1;
            assert!(served <= 400, "consumed past the clamped budget");
        }
        assert_eq!(served, 400);
    }

    #[test]
    fn test_pre_reset_response_ignored_before_or_after_first_fresh_reply() {
        let leagues = vec![make_league("Premier League", "football", None)];
        for late_first in [true, false] {
            let rl = RateLimiter::new_per_league(&leagues, 7500);
            let yesterday = rl.begin_request();
            assert_eq!(yesterday, 1);
            rl.reset_daily(&leagues);
            if late_first {
                rl.adopt_daily_headers("football", Some(1000), Some(0), yesterday);
                assert_eq!(rl.daily_quota("football"), 7500);
                assert_eq!(rl.remaining("football"), 7500);
                assert_eq!(rl.reserved("Premier League"), 7500);
                assert!(rl.daily().awaiting_rollover.contains_key("football"));
            }
            let first = rl.begin_request();
            rl.adopt_daily_headers("football", Some(7500), Some(7499), first);
            if !late_first {
                rl.adopt_daily_headers("football", Some(7500), Some(0), yesterday);
            }
            assert_eq!(rl.remaining("football"), 7499);
            assert_eq!(rl.reserved("Premier League"), 7499);
            assert!(!rl.daily().awaiting_rollover.contains_key("football"));
            rl.adopt_daily_headers("football", None, Some(7498), rl.begin_request());
            assert_eq!(rl.reserved("Premier League"), 7498);
        }
    }

    #[test]
    fn test_out_of_order_and_duplicate_responses_cannot_reclamp_after_rollover() {
        let leagues = vec![make_league("Premier League", "football", None)];
        let rl = RateLimiter::new_per_league(&leagues, 7500);
        rl.reset_daily(&leagues);
        rl.adopt_daily_headers("football", Some(7500), Some(1715), rl.begin_request());
        let stale = rl.begin_request();
        let fresh = rl.begin_request();
        assert_eq!((stale, fresh), (2, 3));
        rl.adopt_daily_headers("football", Some(7500), Some(7499), fresh);
        rl.adopt_daily_headers("football", Some(7500), Some(0), stale);
        rl.adopt_daily_headers("football", Some(1000), Some(0), fresh);
        assert_eq!(rl.daily_quota("football"), 7500);
        assert_eq!(rl.remaining("football"), 7499);
        assert_eq!(rl.reserved("Premier League"), 7499);
        rl.adopt_daily_headers("football", Some(7500), Some(7498), rl.begin_request());
        assert_eq!(rl.remaining("football"), 7498);
        assert_eq!(rl.reserved("Premier League"), 7498);
    }

    #[test]
    fn test_invalid_daily_pairs_do_not_advance_host_watermark_or_change_plan() {
        let leagues = vec![
            make_league("Premier League", "football", None),
            make_league("NBA", "basketball", None),
        ];
        let rl = RateLimiter::new_per_league(&leagues, 7500);
        let valid = rl.begin_request();
        rl.adopt_daily_headers("basketball", Some(7500), Some(400), rl.begin_request());
        for (limit, remaining) in [
            (Some(7500), Some(9000)),
            (Some(1000), Some(1200)),
            (Some(0), Some(0)),
            (None, Some(9000)),
            (None, None),
        ] {
            rl.adopt_daily_headers("football", limit, remaining, rl.begin_request());
        }
        assert_eq!(rl.quota_snapshot()["football"].source, "config");
        assert_eq!(rl.daily_quota("football"), 7500);
        assert_eq!(rl.reserved("Premier League"), 7500);
        rl.adopt_daily_headers("football", Some(75_000), Some(74_999), valid);
        assert_eq!(rl.daily_quota("football"), 75_000);
        assert_eq!(rl.remaining("football"), 74_999);
        assert_eq!(rl.reserved("Premier League"), 74_999);
        assert_eq!(rl.reserved("NBA"), 400);
    }

    #[test]
    fn test_delayed_rollover_restores_full_host_balance_and_donations() {
        let leagues = vec![
            make_league("Premier League", "football", None),
            make_league("La Liga", "football", None),
            make_league("Ligue 1", "football", None),
            make_league("Inactive", "football", None),
            make_league("Off", "football", Some((1..=12).collect())),
            make_league("NBA", "basketball", None),
        ];
        let rl = RateLimiter::new_per_league(&leagues, 7500);
        rl.set_inactive_leagues(HashSet::from(["Inactive".to_owned()]));
        rl.reset_daily(&leagues);
        rl.update("basketball", 400);
        assert!(rl.try_consume("Premier League"));
        rl.update("football", 1715); // Yesterday's balance at 00:00:08 UTC.
        assert_eq!(rl.reserved("Premier League"), 342);
        assert_eq!(rl.shared_remaining("football"), 686);

        assert!(rl.try_consume("La Liga"));
        rl.update("football", 7499);
        assert_eq!(rl.remaining("football"), 7499);
        assert_eq!(rl.reserved("NBA"), 400);
        for league in ["Inactive", "Off"] {
            assert_eq!(rl.reserved(league), 0);
            assert!(!rl.try_consume(league));
        }
        let active = ["Premier League", "La Liga", "Ligue 1"];
        for league in active {
            assert_eq!(rl.reserved(league), 1499);
        }
        // Two donated shares plus the four requests left after division.
        assert_eq!(rl.shared_remaining("football"), 3002);
        for i in 0..7499 {
            assert!(rl.try_consume(active[i % active.len()]), "stopped at {i}");
        }
        assert!(active.iter().all(|league| !rl.try_consume(league)));
    }

    #[test]
    fn test_midnight_zero_allows_only_a_paced_active_host_probe() {
        let leagues = vec![
            make_league("Premier League", "football", None),
            make_league("La Liga", "football", None),
            make_league("Inactive", "football", None),
        ];
        let rl = RateLimiter::new_per_league(&leagues, 7500);
        rl.set_inactive_leagues(HashSet::from(["Inactive".to_owned()]));
        rl.update("football", 0);
        rl.reset_daily(&leagues);
        let at = |seconds| DateTime::from_timestamp(seconds, 0).unwrap();
        assert!(rl.try_consume_at("La Liga", at(8)));
        rl.update_at("football", 0, at(8));
        assert!(!rl.has_budget("football"));
        assert!(!rl.try_consume_at("La Liga", at(67)));
        assert!(!rl.try_consume_at("Inactive", at(68)));
        assert!(rl.try_consume_at("Premier League", at(68)));
        assert!(!rl.try_consume_at("La Liga", at(68)));
        assert_eq!(rl.reserved("Premier League"), 0);
        assert_eq!(rl.shared_remaining("football"), 0);

        rl.update_at("football", 0, at(69));
        assert!(!rl.try_consume_at("La Liga", at(128)));
        assert!(rl.try_consume_at("La Liga", at(129)));
        rl.update_at("football", 7499, at(130));
        assert_eq!(rl.reserved("La Liga"), 2499);
        assert_eq!(rl.shared_remaining("football"), 2501);
        assert!(rl.try_consume_at("Premier League", at(130)));
    }

    #[test]
    fn test_delayed_activation_can_probe_but_repeated_zeros_exhaust_the_cap() {
        let leagues = vec![make_league("Premier League", "football", None)];
        let at = |seconds| DateTime::from_timestamp(seconds, 0).unwrap();
        let rl = RateLimiter::new_per_league_at(&leagues, 7500, at(5));
        rl.update_at("football", 0, at(8));
        rl.set_inactive_leagues(HashSet::from(["Premier League".to_owned()]));
        assert!(!rl.try_consume_at("Premier League", at(14 * 60)));
        rl.set_inactive_leagues(HashSet::new());

        for minute in 15..30 {
            let now = at(minute * 60);
            assert!(rl.try_consume_at("Premier League", now));
            rl.update_at("football", 0, now);
            assert!(!rl.try_consume_at("Premier League", at(minute * 60 + 59)));
        }
        assert!(!rl.try_consume_at("Premier League", at(30 * 60)));
        assert!(!rl.try_consume_at("Premier League", at(12 * 3600)));
        assert_eq!(rl.reserved("Premier League"), 0);
    }

    #[test]
    fn test_midday_restart_neither_refills_nor_probes() {
        let leagues = vec![make_league("Premier League", "football", None)];
        let noon = DateTime::from_timestamp(12 * 3600, 0).unwrap();
        let rl = RateLimiter::new_per_league_at(&leagues, 7500, noon);
        rl.update_at("football", 400, noon);
        rl.update_at("football", 7499, noon);
        assert_eq!(rl.reserved("Premier League"), 400);
        rl.update_at("football", 0, noon);
        assert!(!rl.try_consume_at("Premier League", noon + chrono::Duration::minutes(2)));
    }

    #[test]
    fn test_zero_limit_header_cannot_erase_plan_or_buckets() {
        let leagues = vec![make_league("Premier League", "football", None)];
        let rl = RateLimiter::new_per_league(&leagues, 7500);
        rl.update("football", 400);
        rl.set_daily_quota("football", 0);
        assert_eq!(rl.daily_quota("football"), 7500);
        assert_eq!(rl.quota_snapshot()["football"].source, "config");
        assert_eq!(rl.reserved("Premier League"), 400);
        rl.reset_daily(&leagues);
        assert_eq!(rl.reserved("Premier League"), 7500);
    }

    #[test]
    fn test_jitter_and_invalid_headers_cannot_refill_or_mask_rollover() {
        let leagues = vec![make_league("Premier League", "football", None)];
        let rl = RateLimiter::new_per_league(&leagues, 5000);
        rl.reset_daily(&leagues);
        // The first fresh header disarms rollover even without a stale clamp.
        for balance in [4999, 4995] {
            rl.update("football", balance);
            assert!(rl.try_consume("Premier League"));
            rl.update("football", 5000);
            assert_eq!(rl.reserved("Premier League"), balance - 1);
        }
        rl.update("football", 400);
        rl.update("football", 2000); // Large rise, still far from a fresh day.
        rl.update("football", 9000);
        assert_eq!(rl.reserved("Premier League"), 400);
        assert_eq!(rl.remaining("football"), 2000);
        rl.update("football", 4999);
        assert_eq!(rl.reserved("Premier League"), 400);

        rl.reset_daily(&leagues);
        rl.update("football", 400);
        rl.update("football", 9000); // Invalid header cannot disarm the pending reset.
        rl.update("football", 4999);
        assert_eq!(rl.reserved("Premier League"), 4999);
        rl.update("football", 400);
        rl.update("football", 4999);
        assert_eq!(rl.reserved("Premier League"), 400);
    }

    #[test]
    fn test_clamp_scales_shared_pool_and_never_grows() {
        use chrono::Datelike;
        let current_month = chrono::Utc::now().month() as i32;
        let leagues = vec![
            make_league("Premier League", "football", None),
            make_league("Off", "football", Some(vec![current_month])),
        ];
        let rl = RateLimiter::new_per_league(&leagues, 1000);
        assert_eq!(rl.reserved("Premier League"), 500);
        assert_eq!(rl.shared_remaining("football"), 500); // donated

        rl.update("football", 100); // sum 1000 → 100, each halved share
        assert_eq!(rl.reserved("Premier League"), 50);
        assert_eq!(rl.shared_remaining("football"), 50);

        // A larger header must not hand back budget the day has already spent.
        rl.update("football", 9000);
        assert_eq!(rl.reserved("Premier League"), 50);
        assert_eq!(rl.shared_remaining("football"), 50);

        // The scheduled daily reset still refills.
        rl.reset_daily(&leagues);
        assert_eq!(rl.reserved("Premier League"), 500);
    }

    #[test]
    fn test_clamp_is_noop_for_legacy_limiter() {
        // The legacy constructor has no per-league buckets; `update` must stay
        // the plain header store the health endpoint expects.
        let rl = RateLimiter::new(&["basketball".to_string()], 1000);
        rl.update("basketball", 42);
        assert_eq!(rl.remaining("basketball"), 42);
        assert_eq!(rl.reserved("basketball"), 0);
    }

    #[test]
    fn test_clamp_to_zero_denies_everything() {
        let leagues = vec![make_league("Premier League", "football", None)];
        let rl = RateLimiter::new_per_league(&leagues, 1000);
        rl.update("football", 0);
        assert_eq!(rl.reserved("Premier League"), 0);
        assert!(!rl.try_consume("Premier League"));
    }

    #[test]
    fn test_clamp_leaves_other_hosts_alone() {
        let leagues = vec![
            make_league("Premier League", "football", None),
            make_league("NBA", "basketball", None),
        ];
        let rl = RateLimiter::new_per_league(&leagues, 1000);
        rl.update("football", 10);
        assert_eq!(rl.reserved("Premier League"), 10);
        assert_eq!(rl.reserved("NBA"), 1000); // untouched
    }

    // ── Effective quota from the plan header (REL-219) ──────────────────────

    #[test]
    fn test_plan_header_pro_to_ultra_and_back() {
        let leagues = vec![
            make_league("Premier League", "football", None),
            make_league("La Liga", "football", None),
        ];
        // Config fallback until a header has been seen.
        let rl = RateLimiter::new_per_league(&leagues, DEFAULT_DAILY_QUOTA);
        assert_eq!(rl.daily_quota("football"), 7500);
        assert_eq!(rl.reserved("Premier League"), 3750);

        // Pro header: same number, nothing moves.
        rl.set_daily_quota("football", 7500);
        rl.update("football", 7000);
        assert_eq!(rl.daily_quota("football"), 7500);
        assert_eq!(rl.reserved("Premier League"), 3500); // clamped to 7000/2

        // Ultra header: buckets reseeded UP, then clamped to what is left.
        rl.set_daily_quota("football", 75_000);
        rl.update("football", 70_000);
        assert_eq!(rl.daily_quota("football"), 75_000);
        assert_eq!(rl.max_daily_quota(), 75_000);
        assert_eq!(rl.reserved("Premier League"), 35_000);
        assert_eq!(rl.remaining("football"), 70_000);

        // Back to Pro: reseeded DOWN, clamp still applies.
        rl.set_daily_quota("football", 7500);
        rl.update("football", 400);
        assert_eq!(rl.daily_quota("football"), 7500);
        assert_eq!(rl.reserved("Premier League"), 200);

        // Midnight refills from the last header, not the config.
        rl.set_daily_quota("football", 75_000);
        rl.update("football", 10);
        rl.reset_daily(&leagues);
        assert_eq!(rl.reserved("Premier League"), 37_500);
        assert_eq!(rl.remaining("football"), 75_000);

        // Unknown host: ignored, config fallback reported.
        rl.set_daily_quota("hockey", 75_000);
        assert_eq!(rl.daily_quota("hockey"), DEFAULT_DAILY_QUOTA);
    }

    #[test]
    fn test_max_daily_quota_ignores_unpolled_hosts() {
        let leagues = vec![
            make_league("NHL", "hockey", None),
            make_league("Premier League", "football", None),
        ];
        let rl = RateLimiter::new_per_league(&leagues, 7500);
        assert_eq!(rl.max_daily_quota(), 7500);
        rl.set_daily_quota("football", 75_000);
        assert_eq!(rl.max_daily_quota(), 75_000); // hockey never saw a header
        assert_eq!(rl.hosts(), vec!["football".to_string(), "hockey".to_string()]);
    }

    #[test]
    fn test_quota_snapshot_names_its_source() {
        let leagues = vec![
            make_league("NHL", "hockey", None),
            make_league("Premier League", "football", None),
        ];
        let rl = RateLimiter::new_per_league(&leagues, 7500);
        let config = HostQuota { daily_quota: 7500, remaining: 7500, source: "config" };
        assert_eq!(rl.quota_snapshot()["football"], config);
        assert_eq!(rl.quota_snapshot()["hockey"], config);

        // Ultra header on football only: it flips to "header", hockey stays config.
        rl.set_daily_quota("football", 75_000);
        rl.update("football", 74_980);
        let snap = rl.quota_snapshot();
        assert_eq!(snap["football"], HostQuota { daily_quota: 75_000, remaining: 74_980, source: "header" });
        assert_eq!(snap["hockey"], config);
        assert_eq!(snap.keys().collect::<Vec<_>>(), vec!["football", "hockey"]); // stable order
    }

    // ── Per-minute window (REL-229) ─────────────────────────────────────────

    #[test]
    fn test_minute_headers_gate_our_own_send_rate_across_hosts() {
        let rl = RateLimiter::new(&["baseball".to_string(), "hockey".to_string()], 1000);
        // Nothing known yet: no per-minute gating, only the daily budget.
        assert_eq!(rl.minute_wait(), None);
        rl.minute_sent();
        rl.note_minute_headers("baseball", Some(300), Some(299));
        rl.note_minute_headers("hockey", Some(3), Some(2));
        rl.minute_sent();
        rl.minute_sent();
        // The bucket is shared and sized by the smallest advertised limit:
        // three sent inside the window against hockey's 3 → wait ≤ 60 s,
        // whichever host the next request is for.
        let wait = rl.minute_wait().expect("must wait at the limit");
        assert!(wait <= MINUTE && wait > Duration::from_secs(55), "wait {wait:?}");
        let (hosts, budget) = rl.minute_snapshot();
        assert_eq!(hosts["baseball"], HostMinute { limit: Some(300), remaining: Some(299), throttle_events: 0 });
        assert_eq!(hosts["hockey"], HostMinute { limit: Some(3), remaining: Some(2), throttle_events: 0 });
        assert_eq!(budget, MinuteBudget { limit: Some(3), sent_last_minute: 3, backoff_secs: 0 });
    }

    #[test]
    fn test_remaining_zero_blocks_for_a_minute() {
        let rl = RateLimiter::new(&["baseball".to_string()], 1000);
        rl.note_minute_headers("baseball", Some(300), Some(0));
        let wait = rl.minute_wait().expect("remaining 0 must block");
        assert!(wait > Duration::from_secs(55) && wait <= MINUTE, "wait {wait:?}");
        assert_eq!(rl.minute_snapshot().1.backoff_secs, 59);
    }

    #[test]
    fn test_throttle_backoff_doubles_and_caps() {
        let rl = RateLimiter::new(&["hockey".to_string()], 1000);
        assert_eq!(rl.note_throttled("hockey"), Duration::from_secs(10));
        assert_eq!(rl.note_throttled("hockey"), Duration::from_secs(20));
        assert_eq!(rl.note_throttled("rugby"), Duration::from_secs(40));
        assert_eq!(rl.note_throttled("hockey"), Duration::from_secs(80));
        assert_eq!(rl.note_throttled("hockey"), THROTTLE_BACKOFF_MAX);
        assert_eq!(rl.note_throttled("hockey"), THROTTLE_BACKOFF_MAX);
        let wait = rl.minute_wait().expect("throttled account must wait");
        assert!(wait > Duration::from_secs(115) && wait <= THROTTLE_BACKOFF_MAX);
        let (hosts, budget) = rl.minute_snapshot();
        assert_eq!(hosts["hockey"].throttle_events, 5);
        assert_eq!(hosts["rugby"].throttle_events, 1);
        assert_eq!(budget.backoff_secs, 119);

        // A real response ends the streak; the next throttle starts small
        // again, but the backoff already in force is not shortened.
        rl.note_minute_ok();
        assert_eq!(rl.note_throttled("hockey"), Duration::from_secs(10));
        assert!(rl.minute_wait().unwrap() > Duration::from_secs(115));
    }

    #[test]
    fn test_sends_are_spaced_to_the_advertised_rate() {
        let rl = RateLimiter::new(&["afl".to_string()], 1000);
        // No header yet: 300/min pacing, i.e. 200 ms between sends.
        rl.minute_sent();
        let wait = rl.minute_wait().expect("second send right away must wait");
        assert!(wait > Duration::from_millis(150) && wait <= Duration::from_millis(200), "{wait:?}");

        // 450/min advertised: 133 ms apart. A 45-request burst in 3 s is
        // exactly what got a fresh pod throttled on 2026-09-07.
        let rl = RateLimiter::new(&["afl".to_string()], 1000);
        rl.note_minute_headers("afl", Some(450), Some(449));
        rl.minute_sent();
        let wait = rl.minute_wait().expect("must space");
        assert!(wait > Duration::from_millis(100) && wait <= Duration::from_millis(134), "{wait:?}");
    }

    #[tokio::test]
    async fn test_acquire_minute_paces_and_records_each_send() {
        let rl = RateLimiter::new(&["afl".to_string()], 1000);
        rl.note_minute_headers("afl", Some(600), Some(600)); // 100 ms apart
        let started = Instant::now();
        for _ in 0..5 {
            rl.acquire_minute().await;
        }
        let took = started.elapsed();
        assert!(took >= Duration::from_millis(380) && took < Duration::from_secs(3), "{took:?}");
        assert_eq!(rl.minute_snapshot().1.sent_last_minute, 5);
        assert!(rl.minute_wait().is_some(), "6th send right away must wait");
    }

    #[test]
    fn test_live_poll_interval_tracks_quota() {
        assert_eq!(live_poll_interval_secs(7500, 15, 60), 60);   // Pro
        assert_eq!(live_poll_interval_secs(75_000, 15, 60), 15); // Ultra -> floor
        assert_eq!(live_poll_interval_secs(75_000, 20, 60), 20); // floor is config
        assert_eq!(live_poll_interval_secs(15_000, 15, 60), 30); // in between
        assert_eq!(live_poll_interval_secs(3000, 15, 60), 60);   // smaller plan -> ceiling
        assert_eq!(live_poll_interval_secs(0, 15, 60), 60);      // never divide by zero
        assert_eq!(live_poll_interval_secs(75_000, 90, 60), 60); // min > max -> max wins
    }

    #[test]
    fn test_inactive_league_donates_and_conserves_budget() {
        let leagues = vec![
            make_league("Premier League", "football", None),
            make_league("Ligue 1", "football", None),
        ];
        let rl = RateLimiter::new_per_league(&leagues, 100);
        assert_eq!(rl.reserved("Premier League"), 50);
        assert_eq!(rl.reserved("Ligue 1"), 50);
        assert_eq!(rl.shared_remaining("football"), 0);

        // Spend 10 from Premier League, then mark Ligue 1 zero-demand mid-day.
        for _ in 0..10 {
            assert!(rl.try_consume("Premier League"));
        }
        let inactive: HashSet<String> = ["Ligue 1".to_string()].into_iter().collect();
        rl.set_inactive_leagues(inactive);

        // Ligue 1 donated its 50 to shared pool; total remaining is conserved (40 + 50 = 90).
        assert_eq!(rl.reserved("Premier League"), 40);
        assert_eq!(rl.reserved("Ligue 1"), 0);
        assert_eq!(rl.shared_remaining("football"), 50);
        assert!(!rl.try_consume("Ligue 1"), "inactive league must not consume shared pool");

        // Premier League can now borrow all 50 donated tokens (90 more total).
        for _ in 0..90 {
            assert!(rl.try_consume("Premier League"));
        }
        assert!(!rl.try_consume("Premier League"));

        // Across daily reset, Ligue 1 stays inactive and donates fresh share.
        rl.reset_daily(&leagues);
        assert_eq!(rl.reserved("Premier League"), 50);
        assert_eq!(rl.reserved("Ligue 1"), 0);
        assert_eq!(rl.shared_remaining("football"), 50);

        // User adds Ligue 1 mid-day: it reclaims up to its fair share (50) from
        // host_shared into reserved without inflating total budget.
        rl.set_inactive_leagues(HashSet::new());
        assert_eq!(rl.reserved("Ligue 1"), 50);
        assert_eq!(rl.shared_remaining("football"), 0);
        assert!(rl.try_consume("Ligue 1"));
        assert_eq!(rl.reserved("Ligue 1"), 49);
    }
}
