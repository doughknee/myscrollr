use std::{collections::HashSet, env, time::Duration, sync::Arc};
use anyhow::{Context, Result};
use sqlx::postgres::PgPoolOptions;
pub use sqlx::PgPool;
use sqlx::{FromRow, query, query_as};
use chrono::Utc;
use serde::Deserialize;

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

// =============================================================================
// League Config — loaded from configs/leagues.json and stored in tracked_leagues
// =============================================================================

#[derive(Deserialize, Clone, Debug, FromRow)]
pub struct LeagueConfig {
    pub name: String,
    pub sport_api: String,
    pub api_host: String,
    pub league_id: i32,
    pub category: String,
    #[serde(default)]
    pub country: Option<String>,
    #[serde(default)]
    pub logo_url: Option<String>,
    #[serde(default)]
    pub season: Option<String>,
    #[serde(default)]
    pub season_format: Option<String>,
    #[serde(default)]
    pub offseason_months: Option<Vec<i32>>,
}

/// Stored league row read back from the database.
#[derive(Debug, Clone, FromRow)]
pub struct TrackedLeague {
    pub name: String,
    pub sport_api: String,
    pub api_host: String,
    pub league_id: i32,
    pub category: String,
    pub country: Option<String>,
    pub logo_url: Option<String>,
    pub season: Option<String>,
    pub season_format: Option<String>,
    pub offseason_months: Option<Vec<i32>>,
}

impl TrackedLeague {
    /// True when `month` (1-12) falls inside this league's configured
    /// off-season window. Leagues without `offseason_months` are treated
    /// as always in season.
    pub fn is_offseason(&self, month: i32) -> bool {
        self.offseason_months
            .as_ref()
            .is_some_and(|months| months.contains(&month))
    }
}

// =============================================================================
// Game data — normalized from all api-sports.io sport APIs
// =============================================================================

#[derive(Debug)]
pub struct CleanedData {
    pub league: String,
    pub sport: String,
    pub external_game_id: String,
    pub link: Option<String>,
    pub home_team: Team,
    pub away_team: Team,
    pub start_time: chrono::DateTime<Utc>,
    pub short_detail: Option<String>,
    pub state: String,
    pub status_short: Option<String>,
    pub status_long: Option<String>,
    pub timer: Option<String>,
    pub venue: Option<String>,
    pub season: Option<String>,
}

#[derive(Debug)]
pub struct Team {
    pub name: String,
    pub logo: Option<String>,
    pub score: Option<i32>,
    pub code: Option<String>,
}

// =============================================================================
// Tracked league queries
// =============================================================================

pub async fn get_tracked_leagues(pool: Arc<PgPool>) -> Vec<TrackedLeague> {
    let statement = "
        SELECT name, sport_api, api_host, league_id, category, country, logo_url, season, season_format, offseason_months
        FROM tracked_leagues
        WHERE is_enabled = TRUE
    ";
    let res: Result<Vec<TrackedLeague>, sqlx::Error> = async {
        let mut connection = pool.acquire().await?;
        let data = query_as(statement).fetch_all(&mut *connection).await?;
        Ok(data)
    }.await;

    match res {
        Ok(data) => data,
        Err(e) => {
            log::error!("Failed to get tracked leagues: {}", e);
            Vec::new()
        }
    }
}

pub async fn seed_tracked_leagues(pool: Arc<PgPool>, leagues: Vec<LeagueConfig>) -> Result<()> {
    let statement = "
        INSERT INTO tracked_leagues (name, sport_api, api_host, league_id, category, country, logo_url, season, season_format, offseason_months)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (name) DO UPDATE SET
            sport_api = EXCLUDED.sport_api,
            api_host = EXCLUDED.api_host,
            league_id = EXCLUDED.league_id,
            category = EXCLUDED.category,
            country = EXCLUDED.country,
            logo_url = EXCLUDED.logo_url,
            season = EXCLUDED.season,
            season_format = EXCLUDED.season_format,
            offseason_months = EXCLUDED.offseason_months
    ";
    let mut connection = pool.acquire().await?;
    for league in leagues {
        query(statement)
            .bind(&league.name)
            .bind(&league.sport_api)
            .bind(&league.api_host)
            .bind(league.league_id)
            .bind(&league.category)
            .bind(&league.country)
            .bind(&league.logo_url)
            .bind(&league.season)
            .bind(&league.season_format)
            .bind(&league.offseason_months)
            .execute(&mut *connection)
            .await?;
    }
    Ok(())
}

/// Return the distinct league names currently referenced by at least one
/// enabled row in `user_widgets` (`config->'leagues'`).
///
/// Used by demand-driven polling (SCROLLR-10) so zero-widget leagues never
/// burn api-sports.io daily quota. Callers must preserve the previous active
/// set on error so a transient DB blip never silences live sports.
pub async fn get_configured_sports_leagues(pool: &Arc<PgPool>) -> Result<HashSet<String>> {
    let mut conn = pool.acquire().await?;
    let rows: Vec<(String,)> = query_as(
        "SELECT DISTINCT elem
         FROM user_widgets,
              jsonb_array_elements_text(
                  CASE WHEN jsonb_typeof(config->'leagues') = 'array'
                       THEN config->'leagues'
                       ELSE '[]'::jsonb
                  END
              ) AS elem
         WHERE enabled = TRUE
           AND (widget_type = 'sports' OR widget_type LIKE 'sports_%')
           AND elem <> ''"
    )
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().map(|(league,)| league).collect())
}

/// Disable any tracked_leagues rows not present in the config file.
/// This cleans up old ESPN-era leagues (e.g. "College Football") that were
/// never overwritten by the ON CONFLICT upsert (different names).
pub async fn disable_stale_leagues(pool: &Arc<PgPool>, active_names: &[String]) -> Result<()> {
    if active_names.is_empty() {
        return Ok(());
    }
    let mut connection = pool.acquire().await?;
    query("UPDATE tracked_leagues SET is_enabled = false WHERE name != ALL($1) AND is_enabled = true")
        .bind(active_names)
        .execute(&mut *connection)
        .await?;
    Ok(())
}

/// Record a successful poll. Updates `last_polled_at` and `last_poll_success_at`
/// to NOW(), and clears any previous error.
///
/// Errors are logged but not returned — polling-health bookkeeping must
/// never block the actual data ingestion. If the bookkeeping update fails,
/// the league will appear stale to the API; on the next successful poll
/// it will recover.
pub async fn record_poll_success(pool: &Arc<PgPool>, league_name: &str) {
    let res = async {
        let mut conn = pool.acquire().await?;
        query(
            "UPDATE tracked_leagues
             SET last_polled_at = NOW(),
                 last_poll_success_at = NOW(),
                 last_poll_error = NULL
             WHERE name = $1"
        )
        .bind(league_name)
        .execute(&mut *conn)
        .await?;
        Ok::<_, sqlx::Error>(())
    }.await;
    if let Err(e) = res {
        log::warn!("Failed to record poll success for {}: {}", league_name, e);
    }
}

/// Record a failed poll. Updates `last_polled_at` and `last_poll_error`,
/// but does NOT touch `last_poll_success_at` — that timestamp must only
/// move forward on actual successes so staleness detection works.
pub async fn record_poll_error(pool: &Arc<PgPool>, league_name: &str, err_msg: &str) {
    // Truncate excessively long error messages to keep the row small.
    // 1 KiB is plenty to see what went wrong; anything longer is noise.
    // Walk char boundaries so we never split a multi-byte UTF-8 sequence —
    // panicking inside error-handling code would lose the original failure.
    let truncated: &str = if err_msg.len() > 1024 {
        let mut end = 1024;
        while end > 0 && !err_msg.is_char_boundary(end) {
            end -= 1;
        }
        &err_msg[..end]
    } else {
        err_msg
    };

    let res = async {
        let mut conn = pool.acquire().await?;
        query(
            "UPDATE tracked_leagues
             SET last_polled_at = NOW(),
                 last_poll_error = $2
             WHERE name = $1"
        )
        .bind(league_name)
        .bind(truncated)
        .execute(&mut *conn)
        .await?;
        Ok::<_, sqlx::Error>(())
    }.await;
    if let Err(e) = res {
        log::warn!("Failed to record poll error for {}: {}", league_name, e);
    }
}

/// Return distinct league names that have live games from yesterday (UTC).
/// Used by poll_live to decide whether to also query yesterday's date.
pub async fn get_live_yesterday_leagues(pool: &Arc<PgPool>) -> Vec<String> {
    let today_start = Utc::now()
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .expect("valid midnight timestamp");
    let today_utc = today_start.and_utc();

    let result: Result<Vec<(String,)>, sqlx::Error> = async {
        let mut conn = pool.acquire().await?;
        let rows = sqlx::query_as(
            "SELECT DISTINCT league FROM games WHERE state = 'in' AND start_time < $1"
        )
        .bind(today_utc)
        .fetch_all(&mut *conn)
        .await?;
        Ok(rows)
    }.await;

    match result {
        Ok(rows) => rows.into_iter().map(|(league,)| league).collect(),
        Err(e) => {
            log::warn!("Failed to query live-yesterday leagues, skipping yesterday poll: {}", e);
            Vec::new()
        }
    }
}

/// A game row that should be moving but is not — see `get_stale_live_games`.
#[derive(Debug, Clone, FromRow, PartialEq, Eq)]
pub struct StaleGame {
    pub league: String,
    pub external_game_id: String,
    pub state: String,
    pub status_short: Option<String>,
    pub updated_mins_ago: i64,
    pub started_mins_ago: i64,
}

/// Rows the stale-live sweep re-fetches by id (REL-230), newest first, at
/// most `limit`:
///
/// - any `in` / `pre` row nobody has written for `stale_after_mins` — its
///   date fell out of the today/yesterday window, so the date polls will
///   never see it again;
/// - an `in` row that started more than 5 h ago — no game runs that long,
///   upstream's date listing is stuck (Sep 6 2026: `IN8` for hours);
/// - a `pre` row whose start is 15 min–5 h behind us — it should have kicked
///   off; after 5 h it is an uncovered fixture and not worth a request.
///
/// Only the last two days: anything older is cleanup's business.
pub async fn get_stale_live_games(pool: &Arc<PgPool>, stale_after_mins: i64, limit: i64) -> Result<Vec<StaleGame>> {
    let mut conn = pool.acquire().await?;
    let rows = query_as(
        "SELECT league, external_game_id, state, status_short,
                (EXTRACT(EPOCH FROM NOW() - updated_at) / 60)::bigint AS updated_mins_ago,
                (EXTRACT(EPOCH FROM NOW() - start_time) / 60)::bigint AS started_mins_ago
         FROM games
         WHERE state IN ('in', 'pre')
           AND start_time BETWEEN NOW() - INTERVAL '2 days' AND NOW() - INTERVAL '15 minutes'
           AND (updated_at < NOW() - make_interval(mins => $1::int)
                OR (state = 'in'  AND start_time < NOW() - INTERVAL '5 hours')
                OR (state = 'pre' AND start_time > NOW() - INTERVAL '5 hours'))
         ORDER BY start_time DESC
         LIMIT $2"
    )
    .bind(stale_after_mins as i32)
    .bind(limit)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows)
}

/// Delete stale games using per-state thresholds.
///
/// - `final` / `postponed`: 7 days past `start_time`. Was 12 hours until
///           v1.1.3 Time Controls: the desktop's per-widget "N days back"
///           window (0..7) needs finals to still EXIST server-side — with
///           the 12h purge, "show me the last 3 days of scores" had no
///           data to show. 7 days matches the pre-game horizon so the
///           window is symmetric.
/// - `pre`:  7 days past `start_time` — survives short polling outages.
///           A `pre` row this old means the API stopped returning the fixture
///           entirely; safe to prune.
/// - `in`:   24 hours since `updated_at`. A legitimately long game (MLB
///           extras, NFL weather delay, F1 red-flag) can exceed 4h, so we
///           prune only after a full day of no updates.
pub async fn cleanup_old_games(pool: &Arc<PgPool>) -> Result<u64> {
    let mut connection = pool.acquire().await?;
    let result = query(
        "DELETE FROM games WHERE
            (state IN ('final', 'postponed') AND start_time < NOW() - INTERVAL '7 days')
            OR (state = 'pre' AND start_time < NOW() - INTERVAL '7 days')
            OR (state = 'in' AND updated_at < NOW() - INTERVAL '24 hours')"
    )
    .execute(&mut *connection)
    .await?;
    // SCROLLR-320: transitions keep 30 days, longer than the games they describe.
    query("DELETE FROM game_transitions WHERE at < NOW() - INTERVAL '30 days'")
        .execute(&mut *connection)
        .await?;
    Ok(result.rows_affected())
}

/// Every column the MLB statsapi fallback (REL-233) needs to preserve on a
/// row it's about to correct — everything api-sports last wrote except the
/// score/state/status fields the fallback itself is replacing. Fetched fresh
/// right before the fallback writes, rather than threaded through from
/// `get_stale_live_games`, so the sweep's common path stays untouched.
#[derive(Debug, Clone, FromRow)]
pub struct GameRow {
    pub league: String,
    pub sport: String,
    pub external_game_id: String,
    pub link: Option<String>,
    pub home_team_name: String,
    pub home_team_logo: Option<String>,
    pub home_team_score: Option<i32>,
    pub home_team_code: Option<String>,
    pub away_team_name: String,
    pub away_team_logo: Option<String>,
    pub away_team_score: Option<i32>,
    pub away_team_code: Option<String>,
    pub start_time: chrono::DateTime<Utc>,
    pub short_detail: Option<String>,
    pub state: String,
    pub status_short: Option<String>,
    pub status_long: Option<String>,
    pub timer: Option<String>,
    pub venue: Option<String>,
    pub season: Option<String>,
}

/// Load one game row exactly as it stands right now.
pub async fn get_game_row(pool: &Arc<PgPool>, league: &str, external_game_id: &str) -> Result<Option<GameRow>> {
    let mut conn = pool.acquire().await?;
    let row = query_as(
        "SELECT league, sport, external_game_id, link,
                home_team_name, home_team_logo, home_team_score, home_team_code,
                away_team_name, away_team_logo, away_team_score, away_team_code,
                start_time, short_detail, state, status_short, status_long, timer, venue, season
         FROM games WHERE league = $1 AND external_game_id = $2"
    )
    .bind(league)
    .bind(external_game_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row)
}

// =============================================================================
// Game upsert
// =============================================================================

pub async fn upsert_game(pool: Arc<PgPool>, game: CleanedData) -> Result<()> {
    // SCROLLR-320: one statement. `prev` is the row as it stood before the
    // write; a game_transitions row lands only for a new game or when score,
    // period (status_short) or status (state) differ from it.
    let statement = "
        WITH prev AS (
            SELECT true AS existed, home_team_score, away_team_score, status_short, state
            FROM games WHERE league = $1 AND external_game_id = $3
        ), up AS (
        INSERT INTO games (
            league, sport, external_game_id, link,
            home_team_name, home_team_logo, home_team_score, home_team_code,
            away_team_name, away_team_logo, away_team_score, away_team_code,
            start_time, short_detail, state,
            status_short, status_long, timer, venue, season
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
        ON CONFLICT (league, external_game_id)
        DO UPDATE SET
            sport = EXCLUDED.sport,
            link = EXCLUDED.link,
            home_team_name = EXCLUDED.home_team_name,
            home_team_logo = EXCLUDED.home_team_logo,
            home_team_score = EXCLUDED.home_team_score,
            home_team_code = EXCLUDED.home_team_code,
            away_team_name = EXCLUDED.away_team_name,
            away_team_logo = EXCLUDED.away_team_logo,
            away_team_score = EXCLUDED.away_team_score,
            away_team_code = EXCLUDED.away_team_code,
            start_time = EXCLUDED.start_time,
            short_detail = EXCLUDED.short_detail,
            state = EXCLUDED.state,
            status_short = EXCLUDED.status_short,
            status_long = EXCLUDED.status_long,
            timer = EXCLUDED.timer,
            venue = EXCLUDED.venue,
            season = EXCLUDED.season,
            updated_at = CURRENT_TIMESTAMP
        RETURNING league, external_game_id, home_team_score, away_team_score, status_short, state
        )
        INSERT INTO game_transitions (league, external_game_id, home_score, away_score, period, status)
        SELECT up.league, up.external_game_id, up.home_team_score, up.away_team_score, up.status_short, up.state
        FROM up LEFT JOIN prev ON true
        WHERE prev.existed IS NULL
           OR prev.home_team_score IS DISTINCT FROM up.home_team_score
           OR prev.away_team_score IS DISTINCT FROM up.away_team_score
           OR prev.status_short IS DISTINCT FROM up.status_short
           OR prev.state IS DISTINCT FROM up.state;
    ";
    let mut connection = pool.acquire().await?;
    query(statement)
        .bind(&game.league)
        .bind(&game.sport)
        .bind(game.external_game_id)
        .bind(game.link)
        .bind(game.home_team.name)
        .bind(game.home_team.logo)
        .bind(game.home_team.score)
        .bind(game.home_team.code)
        .bind(game.away_team.name)
        .bind(game.away_team.logo)
        .bind(game.away_team.score)
        .bind(game.away_team.code)
        .bind(game.start_time)
        .bind(game.short_detail)
        .bind(game.state)
        .bind(game.status_short)
        .bind(game.status_long)
        .bind(game.timer)
        .bind(game.venue)
        .bind(game.season)
        .execute(&mut *connection)
        .await?;
    Ok(())
}

// =============================================================================
// Standings
// =============================================================================

#[derive(Debug)]
pub struct StandingData {
    pub league: String,
    pub team_name: String,
    pub team_code: Option<String>,
    pub team_logo: Option<String>,
    pub rank: Option<i32>,
    pub wins: i32,
    pub losses: i32,
    pub draws: i32,
    pub points: Option<i32>,
    pub games_played: i32,
    pub goal_diff: Option<i32>,
    pub description: Option<String>,
    pub form: Option<String>,
    pub group_name: Option<String>,
    pub season: Option<String>,
    pub sport_api: Option<String>,
    pub pct: Option<String>,
    pub games_behind: Option<String>,
    pub otl: Option<i32>,
    pub goals_for: Option<i32>,
    pub goals_against: Option<i32>,
    pub points_for: Option<i32>,
    pub points_against: Option<i32>,
    pub streak: Option<String>,
}

pub async fn upsert_standing(pool: &Arc<PgPool>, s: StandingData) -> Result<()> {
    let mut conn = pool.acquire().await?;
    query(
        "INSERT INTO standings (league, team_name, team_code, team_logo, rank, wins, losses, draws, points, games_played, goal_diff, description, form, group_name, season, sport_api, pct, games_behind, otl, goals_for, goals_against, points_for, points_against, streak)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)
         ON CONFLICT (league, team_name, season) DO UPDATE SET
             team_code = EXCLUDED.team_code, team_logo = EXCLUDED.team_logo,
             rank = EXCLUDED.rank, wins = EXCLUDED.wins, losses = EXCLUDED.losses,
             draws = EXCLUDED.draws, points = EXCLUDED.points,
             games_played = EXCLUDED.games_played, goal_diff = EXCLUDED.goal_diff,
             description = EXCLUDED.description, form = EXCLUDED.form,
             group_name = EXCLUDED.group_name, sport_api = EXCLUDED.sport_api,
             pct = EXCLUDED.pct, games_behind = EXCLUDED.games_behind,
             otl = EXCLUDED.otl, goals_for = EXCLUDED.goals_for,
             goals_against = EXCLUDED.goals_against, points_for = EXCLUDED.points_for,
             points_against = EXCLUDED.points_against, streak = EXCLUDED.streak,
             updated_at = CURRENT_TIMESTAMP"
    )
    .bind(&s.league).bind(&s.team_name).bind(&s.team_code).bind(&s.team_logo)
    .bind(s.rank).bind(s.wins).bind(s.losses).bind(s.draws).bind(s.points)
    .bind(s.games_played).bind(s.goal_diff).bind(&s.description).bind(&s.form)
    .bind(&s.group_name).bind(&s.season).bind(&s.sport_api).bind(&s.pct)
    .bind(&s.games_behind).bind(s.otl).bind(s.goals_for).bind(s.goals_against)
    .bind(s.points_for).bind(s.points_against).bind(&s.streak)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

// =============================================================================
// Teams
// =============================================================================

#[derive(Debug)]
pub struct TeamData {
    pub league: String,
    pub external_id: i32,
    pub name: String,
    pub code: Option<String>,
    pub logo: Option<String>,
    pub country: Option<String>,
    pub season: Option<String>,
}

pub async fn upsert_team(pool: &Arc<PgPool>, t: TeamData) -> Result<()> {
    let mut conn = pool.acquire().await?;
    query(
        "INSERT INTO teams (league, external_id, name, code, logo, country, season)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (league, external_id, season) DO UPDATE SET
            name = EXCLUDED.name, code = EXCLUDED.code, logo = EXCLUDED.logo,
            country = EXCLUDED.country, updated_at = CURRENT_TIMESTAMP"
    )
    .bind(&t.league).bind(t.external_id).bind(&t.name).bind(&t.code)
    .bind(&t.logo).bind(&t.country).bind(&t.season)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::parse_db_max_conns;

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
}
