package ingestread

// The sports widget source, folded in from channels/sports/api per
// ADR-0002 (REL-15). Route shapes, cache keys, and response bodies are
// identical to the proxied originals. The Rust ingester
// (channels/sports/service) is unchanged — it still polls api-sports
// and writes games/standings/teams/tracked_leagues; INTERNAL_SPORTS_URL
// points at it for health probes.

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"slices"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/gofiber/fiber/v2"
	"github.com/jackc/pgx/v5"
	"golang.org/x/sync/singleflight"
)

var (
	sportsPublicGroup       singleflight.Group
	sportsMetaGroup         singleflight.Group
	sportsStandingsMapGroup singleflight.Group
)

const (
	// CacheKeySports is the Redis key for cached game data (all games, public).
	CacheKeySports = "cache:sports"

	// CacheKeySportsPrefix is the Redis key prefix for per-user game
	// caches. Must stay in sync with widgetUserCacheKeys (redis.go).
	CacheKeySportsPrefix = "cache:sports:"

	// CacheKeySportsDashPrefix is the same, for the DASHBOARD payload.
	//
	// It has to be a separate key. Two producers cache a per-user
	// SportsResponse and they do not agree on what it holds:
	// handleGetSports (the full widget page) asks for DefaultSportsLimit
	// with fair-share OFF -- every game for every selected league --
	// while sportsDashboard asks for DashboardSportsLimit with it ON, a
	// per-league preview. Sharing one key meant whichever ran first won
	// for the next 10 seconds and the other served a payload built to
	// the wrong contract. The widget page, whose entire job is to show
	// everything and let the user filter, was the loser: a Formula 1
	// page would get the dashboard's ~10-per-league slice of a 13-race
	// season. The dashboard lost the other way, silently dropping its
	// fair-share guarantee whenever the widget page had cached first.
	// Must stay in sync with widgetUserCacheKeys (redis.go).
	CacheKeySportsDashPrefix = "cache:sports:dash:"

	// CacheKeySportsCatalog is the Redis key for the cached league catalog.
	CacheKeySportsCatalog = "cache:sports:catalog"

	// CacheKeySportsLeagueMeta is the Redis key for the shared per-league
	// metadata map, avoiding duplicate tracked_leagues + games aggregate queries
	// across per-user cache misses.
	CacheKeySportsLeagueMeta = "cache:sports:league_meta"

	// CacheKeySportsStandingsMapPrefix caches a league's latest-season team ->
	// TeamStanding map so Sequin CDC AttachStandings does not hit Postgres per game.
	CacheKeySportsStandingsMapPrefix = "cache:sports:standings:map:"

	// standingsMapCacheTTL keeps CDC standings fresh within a minute while
	// eliminating N-per-batch Postgres lookups during live games.
	standingsMapCacheTTL = 60 * time.Second

	// SportsCacheTTL is how long game data is cached.
	SportsCacheTTL = 10 * time.Second

	// SportsCatalogCacheTTL is how long the league catalog is cached.
	// 60s because game activity status changes frequently.
	SportsCatalogCacheTTL = 60 * time.Second

	// StandingsCacheTTL is how long standings data is cached.
	StandingsCacheTTL = 1 * time.Hour

	// TeamsCacheTTL is how long teams data is cached.
	TeamsCacheTTL = 24 * time.Hour

	// DefaultSportsLimit caps the number of games returned for /sports
	// (the authenticated full channel page). High enough to fit a week of
	// MLB (~105 rows) plus other leagues with headroom. The full channel
	// page disables per-league fair share at this limit so users see every
	// game for every selected league.
	DefaultSportsLimit = 200

	// PublicSportsPerLeague is each enabled league's share of the public
	// payload (/sports/public, /public/feed): half upcoming (live first,
	// then soonest), half the newest finals (fairShareSideSplit). It was
	// one global LIMIT 200 over every league, which a college-football
	// Saturday (~150 fixtures) filled on its own, so the website's bar had
	// no NFL on a Friday (SCROLLR-313).
	PublicSportsPerLeague = 40

	// DashboardSportsLimit caps the number of games returned in the
	// /dashboard payload — the desktop's only sports data source. Raised
	// 20 → 60 for v1.1.3 Time Controls: finals now survive 7 days
	// server-side and the per-widget day window (up to 7 back + 7 ahead)
	// must find its games in this payload; at 20, a week of finals would
	// have starved the upcoming slate. The fair-share allocator
	// (MinPerLeagueShare) still guarantees every league visibility.
	DashboardSportsLimit = 60

	// SportsPollingStaleThreshold is the maximum acceptable age of the last
	// successful poll before a league is marked polling_healthy: false.
	// Set to 3× the schedule poll cadence (30 min × 3 = 90 min) — enough
	// slack for transient failures without hiding a real outage.
	SportsPollingStaleThreshold = 90 * time.Minute
)

// Game represents a sports game from the api-sports.io ingestion service.
type Game struct {
	ID             int       `json:"id"`
	League         string    `json:"league"`
	Sport          string    `json:"sport"`
	ExternalGameID string    `json:"external_game_id"`
	Link           string    `json:"link"`
	HomeTeamName   string    `json:"home_team_name"`
	HomeTeamLogo   string    `json:"home_team_logo"`
	HomeTeamScore  string    `json:"home_team_score"`
	HomeTeamCode   string    `json:"home_team_code"`
	AwayTeamName   string    `json:"away_team_name"`
	AwayTeamLogo   string    `json:"away_team_logo"`
	AwayTeamScore  string    `json:"away_team_score"`
	AwayTeamCode   string    `json:"away_team_code"`
	StartTime      time.Time `json:"start_time"`
	ShortDetail    string    `json:"short_detail"`
	State          string    `json:"state"`
	StatusShort    string    `json:"status_short,omitempty"`
	StatusLong     string    `json:"status_long,omitempty"`
	Timer          string    `json:"timer,omitempty"`
	Venue          string    `json:"venue,omitempty"`
	Season         string    `json:"season,omitempty"`
	// When the ingester last wrote this row. A live game whose updated_at
	// is minutes old is being polled and upstream is what is stale; one
	// whose updated_at is hours old has fallen out of the ingester's
	// date window (REL-230). Visible on every games read so staleness can
	// be told apart from outside.
	UpdatedAt time.Time `json:"updated_at"`
	// Current-season table row for each side, when the league keeps one.
	// Attached on every games read so the desktop's detailed chip -- rank,
	// record, differential or points under each team -- costs no second
	// request and can never disagree with the score beside it. Nil for
	// UFC and Formula 1, which have no table.
	HomeStanding *TeamStanding `json:"home_standing,omitempty"`
	AwayStanding *TeamStanding `json:"away_standing,omitempty"`
}

// TeamStanding is one side's line in the current-season standings.
type TeamStanding struct {
	Rank          int `json:"rank"`
	Wins          int `json:"wins"`
	Losses        int `json:"losses"`
	Draws         int `json:"draws"`
	Points        int `json:"points"`
	GoalDiff      int `json:"goal_diff"`
	PointsFor     int `json:"points_for"`
	PointsAgainst int `json:"points_against"`
	OTL           int `json:"otl"`
}

// standingsJoin attaches each side's current-season standings row to a
// games query. `g` must be the alias of the games-shaped relation, and the
// enclosing query must define the `latest_standings_season (league, season)`
// CTE so max(season) is computed once per league instead of twice per game row.
//
// LATERAL rather than a plain LEFT JOIN so each team gets at most one row --
// the standings table keeps last season beside this one, and a bare join on
// (league, team_name) doubled every game. The season is the newest one with a
// REAL row in it: an ingester can write a season's first row as a blank team
// with zeros (NCAA Football 2026 was exactly one such row beside 293 real 2025
// rows), and a bare max(season) then picks the empty season and every game in
// that league joins to nothing. Lexical max(season) is exact for every
// league's format (see handleGetStandings).
const standingsJoin = `
		LEFT JOIN latest_standings_season ls ON ls.league = g.league
		LEFT JOIN LATERAL (
			SELECT rank, wins, losses, draws, points, goal_diff, points_for, points_against, otl
			FROM standings s
			WHERE s.league = g.league AND s.team_name = g.home_team_name
			  AND s.season = ls.season
			LIMIT 1
		) hs ON TRUE
		LEFT JOIN LATERAL (
			SELECT rank, wins, losses, draws, points, goal_diff, points_for, points_against, otl
			FROM standings s
			WHERE s.league = g.league AND s.team_name = g.away_team_name
			  AND s.season = ls.season
			LIMIT 1
		) aw ON TRUE`

// standingsColumns is the SELECT tail that pairs with standingsJoin.
const standingsColumns = `,
			hs.rank, hs.wins, hs.losses, hs.draws, hs.points, hs.goal_diff, hs.points_for, hs.points_against, hs.otl,
			aw.rank, aw.wins, aw.losses, aw.draws, aw.points, aw.goal_diff, aw.points_for, aw.points_against, aw.otl`

// TrackedLeague represents a league entry from the catalog, enriched with
// current game activity counts and polling-health for the dashboard league browser.
type TrackedLeague struct {
	Name              string     `json:"name"`
	SportAPI          string     `json:"sport_api"`
	Category          string     `json:"category"`
	Country           string     `json:"country"`
	LogoURL           string     `json:"logo_url"`
	GameCount         int        `json:"game_count"`
	LiveCount         int        `json:"live_count"`
	NextGame          *time.Time `json:"next_game,omitempty"`
	IsOffseason       bool       `json:"is_offseason"`
	LastPolledAt      *time.Time `json:"last_polled_at,omitempty"`
	LastPollSuccessAt *time.Time `json:"last_poll_success_at,omitempty"`
	PollingHealthy    bool       `json:"polling_healthy"`
	OffseasonMonths   []int32    `json:"-"` // internal, not serialized
}

// LeagueMeta is the per-league summary attached to dashboard + public
// sports responses. Lets the desktop empty-state component explain WHY a
// league has no games right now (off-season, next game soon, polling
// stale, or genuinely nothing scheduled).
type LeagueMeta struct {
	Name           string     `json:"name"`
	IsOffseason    bool       `json:"is_offseason"`
	NextGame       *time.Time `json:"next_game,omitempty"`
	PollingHealthy bool       `json:"polling_healthy"`
}

// SportsResponse is the shape returned by /sports and /sports/public.
// Game array stays under "sports" for backwards compatibility; per-league
// context lives under "meta".
type SportsResponse struct {
	Sports []Game     `json:"sports"`
	Meta   SportsMeta `json:"meta"`
}

// SportsMeta wraps per-league context.
type SportsMeta struct {
	Leagues []LeagueMeta `json:"leagues"`
}

// Standing represents a league standing entry.
type Standing struct {
	League        string `json:"league"`
	TeamName      string `json:"team_name"`
	TeamCode      string `json:"team_code"`
	TeamLogo      string `json:"team_logo"`
	Rank          int    `json:"rank"`
	Wins          int    `json:"wins"`
	Losses        int    `json:"losses"`
	Draws         int    `json:"draws"`
	Points        int    `json:"points"`
	GamesPlayed   int    `json:"games_played"`
	GoalDiff      int    `json:"goal_diff"`
	Description   string `json:"description,omitempty"`
	Form          string `json:"form,omitempty"`
	GroupName     string `json:"group_name,omitempty"`
	SportAPI      string `json:"sport_api,omitempty"`
	Pct           string `json:"pct,omitempty"`
	GamesBehind   string `json:"games_behind,omitempty"`
	OTL           int    `json:"otl,omitempty"`
	GoalsFor      int    `json:"goals_for,omitempty"`
	GoalsAgainst  int    `json:"goals_against,omitempty"`
	PointsFor     int    `json:"points_for,omitempty"`
	PointsAgainst int    `json:"points_against,omitempty"`
	Streak        string `json:"streak,omitempty"`
}

// TeamInfo represents a team entry from the teams table.
type TeamInfo struct {
	League     string `json:"league"`
	ExternalID int    `json:"external_id"`
	Name       string `json:"name"`
	Code       string `json:"code"`
	Logo       string `json:"logo"`
	Country    string `json:"country,omitempty"`
}

// FavoriteTeam represents a user's favorite team for a specific league.
type FavoriteTeam struct {
	TeamID   int    `json:"teamId"`
	TeamName string `json:"teamName"`
}

var sportsSource = localSource{
	dashboard:      sportsDashboard,
	health:         sportsHealth,
	invalidateUser: invalidateSportsUserCache,
}

// RegisterSportsRoutes mounts the sports routes natively on core.
func RegisterSportsRoutes(app *fiber.App) {
	app.Get("/sports", platform.LogtoAuth, handleGetSports)
	app.Get("/sports/public", handleGetSportsPublic)
	app.Get("/sports/leagues", handleGetLeagueCatalog)
	app.Get("/sports/standings", platform.LogtoAuth, handleGetStandings)
	app.Get("/sports/teams", platform.LogtoAuth, handleGetTeams)
	app.Get("/sports/health", handleSportsHealth)
}

// handleGetSports returns the authenticated user's filtered games + meta
// for the full channel page. (The proxied original branched on the
// X-User-Sub header the gateway injected; natively the user comes from
// LogtoAuth — never from a client-supplied header.)
func handleGetSports(c *fiber.Ctx) error {
	userSub := platform.GetUserID(c)
	if userSub == "" {
		return handleGetSportsPublic(c)
	}

	cacheKey := CacheKeySportsPrefix + userSub
	ctx := context.Background()
	var resp SportsResponse
	if cacheGetJSON(ctx, cacheKey, &resp) {
		c.Set("X-Cache", "HIT")
		return c.JSON(resp)
	}

	leagues, err := getUserSportsLeagues(ctx, userSub)
	if err != nil {
		log.Printf("[Sports] user leagues unreadable: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Internal server error",
		})
	}
	if len(leagues) == 0 {
		// Even with no leagues, return the shape — empty arrays both sides.
		return c.JSON(SportsResponse{Sports: []Game{}, Meta: SportsMeta{Leagues: []LeagueMeta{}}})
	}

	favoriteTeams, err := getUserFavoriteTeams(ctx, userSub)
	if err != nil {
		log.Printf("[Sports] favorite teams unreadable: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Internal server error",
		})
	}
	// /sports (full channel page) returns every game for every selected
	// league. The page already has league + status filter chips for the
	// user to narrow down — we surface all the data and let them control it.
	games, err := queryGamesByLeagues(ctx, leagues, DefaultSportsLimit, favoriteTeams, false)
	if err != nil {
		log.Printf("[Sports] getUserGames query failed: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Internal server error",
		})
	}
	meta, _ := loadLeagueMeta(ctx, leagues)

	resp = SportsResponse{Sports: games, Meta: SportsMeta{Leagues: meta}}
	cacheSetJSON(ctx, cacheKey, resp, SportsCacheTTL)
	c.Set("X-Cache", "MISS")
	return c.JSON(resp)
}

// handleGetSportsPublic returns all games + meta for every enabled league.
// Serves raw cached JSON bytes directly on a Redis hit to avoid decode+re-encode.
func handleGetSportsPublic(c *fiber.Ctx) error {
	ctx := context.Background()
	if raw, ok := cacheGetRaw(ctx, CacheKeySports); ok {
		c.Set("X-Cache", "HIT")
		return c.Type("json").Send(raw)
	}
	resp, hit, err := PublicSports(ctx)
	if err != nil {
		log.Printf("[Sports] getSports query failed: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Internal server error",
		})
	}
	if hit {
		c.Set("X-Cache", "HIT")
	} else {
		c.Set("X-Cache", "MISS")
	}
	return c.JSON(resp)
}

// PublicSports returns the payload behind GET /sports/public, along with
// whether it came from cache. Exported for the same reason as PublicFinance.
func PublicSports(ctx context.Context) (resp SportsResponse, cacheHit bool, err error) {
	if cacheGetJSON(ctx, CacheKeySports, &resp) {
		return resp, true, nil
	}
	val, err, _ := sportsPublicGroup.Do(CacheKeySports, func() (interface{}, error) {
		var cached SportsResponse
		if cacheGetJSON(ctx, CacheKeySports, &cached) {
			return cached, nil
		}
		leagues := allEnabledLeagueNames(ctx)
		games, qErr := queryGamesByLeagues(ctx, leagues, PublicSportsPerLeague*len(leagues), nil, true)
		if qErr != nil {
			return nil, qErr
		}
		meta, _ := loadLeagueMeta(ctx, leagues)
		built := SportsResponse{Sports: games, Meta: SportsMeta{Leagues: meta}}
		cacheSetJSON(ctx, CacheKeySports, built, SportsCacheTTL)
		return built, nil
	})
	if err != nil {
		return SportsResponse{}, false, err
	}
	return val.(SportsResponse), false, nil
}

// leagueStatus holds the per-league activity computed from the games table.
// Used by both the catalog endpoint and the dashboard meta payload.
type leagueStatus struct {
	GameCount int
	LiveCount int
	NextGame  *time.Time
}

// loadLeagueStatus returns activity counts and the next upcoming game per
// league. If `names` is empty, returns stats for every league that appears
// in the games table. The query is intentionally batched so we run one
// round-trip per call, not one query per league.
func loadLeagueStatus(ctx context.Context, names []string) (map[string]leagueStatus, error) {
	statusMap := make(map[string]leagueStatus)

	var rows pgx.Rows
	var err error
	if len(names) == 0 {
		rows, err = platform.DBPool.Query(ctx, `
			SELECT league,
			       COUNT(*) AS game_count,
			       COUNT(*) FILTER (WHERE state = 'in') AS live_count,
			       MIN(start_time) FILTER (WHERE state = 'pre') AS next_game
			FROM games
			WHERE `+notStaleUpcoming+`
			GROUP BY league`)
	} else {
		rows, err = platform.DBPool.Query(ctx, `
			SELECT league,
			       COUNT(*) AS game_count,
			       COUNT(*) FILTER (WHERE state = 'in') AS live_count,
			       MIN(start_time) FILTER (WHERE state = 'pre') AS next_game
			FROM games
			WHERE league = ANY($1) AND `+notStaleUpcoming+`
			GROUP BY league`, names)
	}
	if err != nil {
		return nil, fmt.Errorf("load league status: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var league string
		var s leagueStatus
		if err := rows.Scan(&league, &s.GameCount, &s.LiveCount, &s.NextGame); err != nil {
			log.Printf("[Sports] loadLeagueStatus scan error: %v", err)
			continue
		}
		statusMap[league] = s
	}
	return statusMap, nil
}

// loadLeagueMeta builds the per-league meta array attached to dashboard +
// public sports responses. Returns an empty slice (never nil) so callers
// can JSON-encode cleanly.
func loadLeagueMeta(ctx context.Context, names []string) ([]LeagueMeta, error) {
	if len(names) == 0 {
		return []LeagueMeta{}, nil
	}

	// Share one cached all-leagues meta map across users when Redis is available
	// so per-user 10s cache misses don't repeat the games GROUP BY aggregate.
	if platform.Rdb != nil {
		if allMeta, err := loadAllLeagueMetaCached(ctx); err == nil {
			out := make([]LeagueMeta, 0, len(names))
			for _, name := range names {
				if m, ok := allMeta[name]; ok {
					out = append(out, m)
				}
			}
			return out, nil
		}
	}

	return queryLeagueMeta(ctx, names)
}

func loadAllLeagueMetaCached(ctx context.Context) (map[string]LeagueMeta, error) {
	var cached map[string]LeagueMeta
	if cacheGetJSON(ctx, CacheKeySportsLeagueMeta, &cached) {
		return cached, nil
	}
	val, err, _ := sportsMetaGroup.Do(CacheKeySportsLeagueMeta, func() (interface{}, error) {
		var hit map[string]LeagueMeta
		if cacheGetJSON(ctx, CacheKeySportsLeagueMeta, &hit) {
			return hit, nil
		}
		list, qErr := queryLeagueMeta(ctx, nil)
		if qErr != nil {
			return nil, qErr
		}
		byName := make(map[string]LeagueMeta, len(list))
		for _, m := range list {
			byName[m.Name] = m
		}
		cacheSetJSON(ctx, CacheKeySportsLeagueMeta, byName, SportsCacheTTL)
		return byName, nil
	})
	if err != nil {
		return nil, err
	}
	return val.(map[string]LeagueMeta), nil
}

func queryLeagueMeta(ctx context.Context, names []string) ([]LeagueMeta, error) {
	currentMonth := int32(time.Now().Month())

	var (
		rows pgx.Rows
		err  error
	)
	if len(names) > 0 {
		rows, err = platform.DBPool.Query(ctx, `
			SELECT name, offseason_months, last_poll_success_at
			FROM tracked_leagues
			WHERE name = ANY($1)`, names)
	} else {
		rows, err = platform.DBPool.Query(ctx, `
			SELECT name, offseason_months, last_poll_success_at
			FROM tracked_leagues`)
	}
	if err != nil {
		log.Printf("[Sports] loadLeagueMeta tracked_leagues query failed: %v", err)
		return []LeagueMeta{}, err
	}
	defer rows.Close()

	type leagueRow struct {
		Name              string
		OffseasonMonths   []int32
		LastPollSuccessAt *time.Time
	}
	leagueRows := make([]leagueRow, 0, len(names))
	for rows.Next() {
		var r leagueRow
		if err := rows.Scan(&r.Name, &r.OffseasonMonths, &r.LastPollSuccessAt); err != nil {
			log.Printf("[Sports] loadLeagueMeta scan error: %v", err)
			continue
		}
		leagueRows = append(leagueRows, r)
	}
	if err := rows.Err(); err != nil {
		return []LeagueMeta{}, err
	}

	// Pull next_game alongside in a single batched query. Log on failure;
	// the function continues with nil statusMap (next_game stays nil).
	statusMap, statusErr := loadLeagueStatus(ctx, names)
	if statusErr != nil {
		log.Printf("[Sports] loadLeagueMeta: next_game enrichment failed: %v", statusErr)
	}

	meta := make([]LeagueMeta, 0, len(leagueRows))
	for _, r := range leagueRows {
		isOffseason := slices.Contains(r.OffseasonMonths, currentMonth)
		var nextGame *time.Time
		if s, ok := statusMap[r.Name]; ok {
			nextGame = s.NextGame
		}
		pollingHealthy := isOffseason ||
			(r.LastPollSuccessAt != nil && time.Since(*r.LastPollSuccessAt) < SportsPollingStaleThreshold)
		meta = append(meta, LeagueMeta{
			Name:           r.Name,
			IsOffseason:    isOffseason,
			NextGame:       nextGame,
			PollingHealthy: pollingHealthy,
		})
	}
	return meta, nil
}

// allEnabledLeagueNames returns the names of every enabled tracked league.
// Errors are logged and a nil slice is returned so the public endpoint
// degrades to an empty meta rather than 500-ing.
func allEnabledLeagueNames(ctx context.Context) []string {
	rows, err := platform.DBPool.Query(ctx,
		`SELECT name FROM tracked_leagues WHERE is_enabled = true ORDER BY name`)
	if err != nil {
		log.Printf("[Sports] allEnabledLeagueNames query failed: %v", err)
		return nil
	}
	defer rows.Close()
	names := make([]string, 0)
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			log.Printf("[Sports] allEnabledLeagueNames scan error: %v", err)
			continue
		}
		names = append(names, n)
	}
	return names
}

// handleGetLeagueCatalog returns all enabled tracked leagues for the
// dashboard league browser, enriched with per-league game counts and
// activity status.
func handleGetLeagueCatalog(c *fiber.Ctx) error {
	ctx := context.Background()
	var catalog []TrackedLeague
	if cacheGetJSON(ctx, CacheKeySportsCatalog, &catalog) {
		c.Set("X-Cache", "HIT")
		return c.JSON(catalog)
	}

	currentMonth := int32(time.Now().Month())

	rows, err := platform.DBPool.Query(ctx,
		`SELECT name, COALESCE(sport_api, ''), COALESCE(category, 'Other'), COALESCE(country, ''), COALESCE(logo_url, ''),
		        offseason_months, last_polled_at, last_poll_success_at
		 FROM tracked_leagues WHERE is_enabled = true ORDER BY category, name`)
	if err != nil {
		log.Printf("[Sports] Catalog query failed: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Failed to fetch league catalog",
		})
	}
	defer rows.Close()

	catalog = make([]TrackedLeague, 0)
	for rows.Next() {
		var l TrackedLeague
		if err := rows.Scan(
			&l.Name, &l.SportAPI, &l.Category, &l.Country, &l.LogoURL,
			&l.OffseasonMonths, &l.LastPolledAt, &l.LastPollSuccessAt,
		); err != nil {
			log.Printf("[Sports] Catalog scan error: %v", err)
			continue
		}
		// Compute is_offseason from offseason_months (default false if nil/empty).
		l.IsOffseason = slices.Contains(l.OffseasonMonths, currentMonth)
		// polling_healthy: last_poll_success_at is non-null AND within threshold.
		// Off-season leagues are exempt — we don't poll them, so they can't be "stale".
		l.PollingHealthy = l.IsOffseason ||
			(l.LastPollSuccessAt != nil && time.Since(*l.LastPollSuccessAt) < SportsPollingStaleThreshold)
		catalog = append(catalog, l)
	}

	// Enrich with per-league game activity counts.
	statusMap, statusErr := loadLeagueStatus(ctx, nil)
	if statusErr != nil {
		log.Printf("[Sports] League status query failed (non-fatal): %v", statusErr)
	}
	for i := range catalog {
		if s, ok := statusMap[catalog[i].Name]; ok {
			catalog[i].GameCount = s.GameCount
			catalog[i].LiveCount = s.LiveCount
			catalog[i].NextGame = s.NextGame
		}
	}

	cacheSetJSON(ctx, CacheKeySportsCatalog, catalog, SportsCatalogCacheTTL)
	c.Set("X-Cache", "MISS")
	return c.JSON(catalog)
}

// handleSportsHealth proxies the Rust sports service's full health
// payload for operators.
func handleSportsHealth(c *fiber.Ctx) error {
	return proxyIngestionHealth(c, os.Getenv("INTERNAL_SPORTS_URL"))
}

// sportsHealth reports the sports ingestion status for /health.
func sportsHealth(ctx context.Context) (string, bool) {
	internalURL := os.Getenv("INTERNAL_SPORTS_URL")
	if internalURL == "" {
		return "healthy", true
	}
	code, pollingDisabled, err := probeIngestion(ctx, internalURL)
	if err != nil || code != http.StatusOK {
		return "down", false
	}
	if pollingDisabled {
		// Keyless local dev (SCROLLR-7): the ingester is intentionally not
		// polling and says so. Healthy, not degraded — just not moving.
		return "idle", true
	}
	return "healthy", true
}

// sportsDashboard returns the "sports" + "sports_meta" dashboard sections
// for a user. Home dashboard uses fair-share so every selected league is
// visible within the 60-row payload, regardless of relative volume.
func sportsDashboard(ctx context.Context, userSub string) (map[string]interface{}, error) {
	empty := map[string]interface{}{
		"sports":      []Game{},
		"sports_meta": SportsMeta{Leagues: []LeagueMeta{}},
	}

	cacheKey := CacheKeySportsDashPrefix + userSub
	var resp SportsResponse
	if cacheGetJSON(ctx, cacheKey, &resp) {
		return map[string]interface{}{
			"sports":      resp.Sports,
			"sports_meta": resp.Meta,
		}, nil
	}

	leagues, err := getUserSportsLeagues(ctx, userSub)
	if err != nil {
		return nil, err
	}
	if len(leagues) == 0 {
		return empty, nil
	}

	favoriteTeams, err := getUserFavoriteTeams(ctx, userSub)
	if err != nil {
		return nil, err
	}
	// Each league's share splits between soonest-upcoming and newest-finals
	// (v1.1.4, fairShareSideSplit) so the day-window always has both sides.
	games, err := queryGamesByLeagues(ctx, leagues, DashboardSportsLimit, favoriteTeams, true)
	if err != nil {
		log.Printf("[Sports] Dashboard query failed: %v", err)
		return nil, err
	}
	meta, err := loadLeagueMeta(ctx, leagues)
	if err != nil {
		return nil, err
	}

	resp = SportsResponse{Sports: games, Meta: SportsMeta{Leagues: meta}}
	cacheSetJSON(ctx, cacheKey, resp, SportsCacheTTL)

	// Dashboard envelope uses sibling key `sports_meta` (not nested `meta`)
	// so multi-channel dashboard responses merge cleanly.
	return map[string]interface{}{
		"sports":      resp.Sports,
		"sports_meta": resp.Meta,
	}, nil
}

// invalidateSportsUserCache drops the per-user games cache after a sports
// widget config change.
func invalidateSportsUserCache(userSub string) {
	// Both keys: the widget-page payload and the dashboard payload are
	// built from the same league set, so whatever staleness one, staleness
	// the other.
	if err := platform.Rdb.Del(context.Background(),
		CacheKeySportsPrefix+userSub,
		CacheKeySportsDashPrefix+userSub,
	).Err(); err != nil {
		log.Printf("[Sports] Failed to invalidate cache for %s: %v", userSub, err)
	}
}

// notStaleUpcoming excludes games still marked 'pre' whose start time has
// already passed -- which is never a real state. It is a fixture that
// finished without anyone fetching the result: poll_schedule only reads
// today..+7, so once a game falls out of that window nothing re-reads it to
// mark it final, and it sits as "upcoming" until cleanup_old_games removes
// it 7 days later.
//
// That matters because every ordering here puts 'pre' ahead of finals and
// sorts it by start_time ASC, so a stale row sorts to the FRONT of upcoming
// -- a finished game presented as the next one to watch. It also poisoned
// LeagueMeta.NextGame (MIN(start_time) FILTER (WHERE state = 'pre')), which
// is what the desktop's empty state reads to say when a league returns: it
// could name a date in the past.
//
// REL-152 fixed the F1 parser that manufactured these permanently. This is
// the read-side guard for the transient kind, which the ingester still
// produces for any league whose fixture drifts out of the 7-day window.
//
// 12 hours matches parse_f1_race's guard, so a game that kicked off an hour
// ago and has not been polled to 'in' yet is left alone.
const notStaleUpcoming = `(state <> 'pre' OR start_time >= NOW() - INTERVAL '12 hours')`

// MinPerLeagueShare is the minimum number of candidate games each selected
// league gets before the global LIMIT applies. Used only in fair-share mode
// (home dashboard). Prevents one high-volume league (e.g. MLB with ~15
// games/day) from monopolizing the response and hiding leagues with fewer
// fixtures (e.g. Premier League, F1).
const MinPerLeagueShare = 2

// fairShareSideSplit divides a league's candidate share between the
// UPCOMING side (live + pre, soonest first) and the PAST side (finals,
// newest first). v1.1.4: ranking every pre row ahead of every final let
// a high-volume league (MLB: ~15 fixtures/day x 8 days ingested) fill
// its whole share with the future slate, starving the desktop's
// "days back" window of finals. Upcoming gets the odd slot (ceil) —
// when in doubt, tonight's game beats last week's score.
//
// No cross-side redistribution: if a side has fewer rows than its
// share (early season, off day), the payload simply comes up short of
// the global limit rather than backfilling — simpler, and the desktop
// only windows what exists anyway.
func fairShareSideSplit(perLeague int) (upcoming, past int) {
	upcoming = (perLeague + 1) / 2
	past = perLeague / 2
	return upcoming, past
}

// queryGamesByLeagues fetches games for specific leagues.
//
// When `fairShare` is true (the dashboard with limit=60, and the public
// payload with limit=PublicSportsPerLeague x N, so exactly 40 each): each
// league gets max(MinPerLeagueShare, ceil(limit/N)) candidate rows via a
// window function — split between soonest-upcoming and newest-finals (see
// fairShareSideSplit), favorites boosted within each side. The global
// LIMIT then trims.
//
// When `fairShare` is false (used by /sports with limit=200 for the full
// channel page): a simple ORDER BY priority LIMIT query, no per-league cap.
func queryGamesByLeagues(ctx context.Context, leagues []string, limit int, favoriteTeams map[string]FavoriteTeam, fairShare bool) ([]Game, error) {
	if len(leagues) == 0 {
		return make([]Game, 0), nil
	}

	favNames := extractFavoriteTeamNames(favoriteTeams)

	var query string
	if fairShare {
		// Per-league candidate share. ceil(limit / N_leagues), floored by
		// MinPerLeagueShare so small leagues are always visible.
		perLeague := (limit + len(leagues) - 1) / len(leagues)
		if perLeague < MinPerLeagueShare {
			perLeague = MinPerLeagueShare
		}
		// v1.1.4: rank within (league, side) where side = upcoming
		// (live+pre) vs past (finals/postponed), then take each side's
		// split of the share. Within the upcoming side live games always
		// lead; the past side is newest-first. Favorites boost inside
		// their side, never across it.
		upShare, downShare := fairShareSideSplit(perLeague)
		query = fmt.Sprintf(`
			WITH ranked AS (
				SELECT id, league, sport, external_game_id, link,
					home_team_name, home_team_logo, home_team_score, home_team_code,
					away_team_name, away_team_logo, away_team_score, away_team_code,
					start_time, short_detail, state, status_short, status_long,
					timer, venue, season, updated_at,
					(state IN ('in', 'pre')) AS upcoming_side,
					ROW_NUMBER() OVER (
						PARTITION BY league, (state IN ('in', 'pre'))
						ORDER BY
							CASE state WHEN 'in' THEN 0 ELSE 1 END,
							CASE WHEN home_team_name = ANY($2) OR away_team_name = ANY($2) THEN 0 ELSE 1 END,
							CASE WHEN state = 'pre' THEN start_time END ASC,
							CASE WHEN state != 'pre' THEN start_time END DESC
					) AS side_rn
				FROM games
				WHERE league = ANY($1) AND %s
			),
			latest_standings_season AS (
				SELECT league, max(season) AS season
				FROM standings
				WHERE league = ANY($1) AND team_name <> ''
				GROUP BY league
			)
			SELECT id, g.league, COALESCE(sport, ''), external_game_id, COALESCE(link, ''),
				home_team_name, COALESCE(home_team_logo, ''), COALESCE(home_team_score::text, ''), COALESCE(home_team_code, ''),
				away_team_name, COALESCE(away_team_logo, ''), COALESCE(away_team_score::text, ''), COALESCE(away_team_code, ''),
				start_time, COALESCE(short_detail, ''), state,
				COALESCE(status_short, ''), COALESCE(status_long, ''),
				COALESCE(timer, ''), COALESCE(venue, ''), COALESCE(g.season, ''), g.updated_at`+standingsColumns+`
			FROM ranked g`+standingsJoin+`
			WHERE (upcoming_side AND side_rn <= %d)
			   OR (NOT upcoming_side AND side_rn <= %d)
			ORDER BY
				CASE state WHEN 'in' THEN 0 WHEN 'pre' THEN 1 ELSE 2 END,
				CASE WHEN home_team_name = ANY($2) OR away_team_name = ANY($2) THEN 0 ELSE 1 END,
				CASE WHEN state = 'pre' THEN start_time END ASC,
				CASE WHEN state != 'pre' THEN start_time END DESC
			LIMIT %d`, notStaleUpcoming, upShare, downShare, limit)
	} else {
		// No per-league cap. Show every game for every selected league.
		query = fmt.Sprintf(`
			WITH latest_standings_season AS (
				SELECT league, max(season) AS season
				FROM standings
				WHERE league = ANY($1) AND team_name <> ''
				GROUP BY league
			)
			SELECT id, g.league, COALESCE(sport, ''), external_game_id, COALESCE(link, ''),
				home_team_name, COALESCE(home_team_logo, ''), COALESCE(home_team_score::text, ''), COALESCE(home_team_code, ''),
				away_team_name, COALESCE(away_team_logo, ''), COALESCE(away_team_score::text, ''), COALESCE(away_team_code, ''),
				start_time, COALESCE(short_detail, ''), state,
				COALESCE(status_short, ''), COALESCE(status_long, ''),
				COALESCE(timer, ''), COALESCE(venue, ''), COALESCE(g.season, ''), g.updated_at`+standingsColumns+`
			FROM games g`+standingsJoin+`
			WHERE g.league = ANY($1) AND %s
			ORDER BY
				CASE state WHEN 'in' THEN 0 WHEN 'pre' THEN 1 ELSE 2 END,
				CASE WHEN home_team_name = ANY($2) OR away_team_name = ANY($2) THEN 0 ELSE 1 END,
				CASE WHEN state = 'pre' THEN start_time END ASC,
				CASE WHEN state != 'pre' THEN start_time END DESC
			LIMIT %d`, notStaleUpcoming, limit)
	}

	rows, err := platform.DBPool.Query(ctx, query, leagues, favNames)
	if err != nil {
		return nil, fmt.Errorf("sports league query failed: %w", err)
	}
	defer rows.Close()

	return scanGames(rows), nil
}

// scanGames scans a games result set into a slice of Game.
func scanGames(rows pgx.Rows) []Game {
	games := make([]Game, 0)
	for rows.Next() {
		var g Game
		// Nullable: a side with no standings row scans as nil pointers.
		var h, a [9]*int
		if err := rows.Scan(
			&g.ID, &g.League, &g.Sport, &g.ExternalGameID, &g.Link,
			&g.HomeTeamName, &g.HomeTeamLogo, &g.HomeTeamScore, &g.HomeTeamCode,
			&g.AwayTeamName, &g.AwayTeamLogo, &g.AwayTeamScore, &g.AwayTeamCode,
			&g.StartTime, &g.ShortDetail, &g.State,
			&g.StatusShort, &g.StatusLong, &g.Timer, &g.Venue, &g.Season, &g.UpdatedAt,
			&h[0], &h[1], &h[2], &h[3], &h[4], &h[5], &h[6], &h[7], &h[8],
			&a[0], &a[1], &a[2], &a[3], &a[4], &a[5], &a[6], &a[7], &a[8],
		); err != nil {
			log.Printf("[Sports] Row scan failed: %v", err)
			continue
		}
		g.HomeStanding = standingFrom(h)
		g.AwayStanding = standingFrom(a)
		games = append(games, g)
	}
	return games
}

// standingFrom builds a TeamStanding from the nine scanned columns, or nil
// when the row had no standings -- rank is the presence test, since every
// real row has one. Other nullable columns default to zero.
func standingFrom(c [9]*int) *TeamStanding {
	if c[0] == nil {
		return nil
	}
	v := func(p *int) int {
		if p == nil {
			return 0
		}
		return *p
	}
	return &TeamStanding{
		Rank: *c[0], Wins: v(c[1]), Losses: v(c[2]), Draws: v(c[3]), Points: v(c[4]),
		GoalDiff: v(c[5]), PointsFor: v(c[6]), PointsAgainst: v(c[7]), OTL: v(c[8]),
	}
}

// AttachStandings adds home_standing / away_standing to a raw games row --
// a Sequin CDC record -- so it carries what every games query above
// carries. The desktop merges a CDC record by REPLACING the game in its
// dashboard cache, so a bare row stripped both sides' standings and the
// chip flapped to "--" every live-poll upsert until the next poll put them
// back (REL-235). Same join, same presence rule as scanGames; a side with
// no row stays absent, as it is in the polled payload. A lookup failure
// leaves the record as it came -- a stale chip beats a dropped event.
func loadLeagueStandingsMap(ctx context.Context, league string) (map[string]TeamStanding, error) {
	cacheKey := CacheKeySportsStandingsMapPrefix + league
	var cached map[string]TeamStanding
	if cacheGetJSON(ctx, cacheKey, &cached) {
		return cached, nil
	}
	val, err, _ := sportsStandingsMapGroup.Do(cacheKey, func() (interface{}, error) {
		var hit map[string]TeamStanding
		if cacheGetJSON(ctx, cacheKey, &hit) {
			return hit, nil
		}
		if platform.DBPool == nil {
			return map[string]TeamStanding{}, nil
		}
		rows, qErr := platform.DBPool.Query(ctx, `
			WITH latest_standings_season AS (
				SELECT max(season) AS season
				FROM standings
				WHERE league = $1 AND team_name <> ''
			)
			SELECT s.team_name, s.rank, s.wins, s.losses, s.draws, s.points,
			       s.goal_diff, s.points_for, s.points_against, s.otl
			FROM standings s
			JOIN latest_standings_season ls ON s.season = ls.season
			WHERE s.league = $1 AND s.team_name <> ''`, league)
		if qErr != nil {
			return nil, qErr
		}
		defer rows.Close()

		byTeam := make(map[string]TeamStanding)
		for rows.Next() {
			var team string
			var cols [9]*int
			if err := rows.Scan(&team, &cols[0], &cols[1], &cols[2], &cols[3], &cols[4], &cols[5], &cols[6], &cols[7], &cols[8]); err != nil {
				return nil, fmt.Errorf("scan standings map for %s: %w", league, err)
			}
			if st := standingFrom(cols); st != nil {
				if _, exists := byTeam[team]; !exists {
					byTeam[team] = *st
				}
			}
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
		cacheSetJSON(ctx, cacheKey, byTeam, standingsMapCacheTTL)
		return byTeam, nil
	})
	if err != nil {
		return nil, err
	}
	return val.(map[string]TeamStanding), nil
}

func AttachStandings(ctx context.Context, record map[string]interface{}) {
	league, _ := record["league"].(string)
	home, _ := record["home_team_name"].(string)
	away, _ := record["away_team_name"].(string)
	if league == "" || home == "" || away == "" {
		return
	}
	// Fast path: resolve standings from the per-league Redis cache (1h TTL) so
	// a Sequin CDC batch of N games never triggers N Postgres queries.
	if platform.Rdb != nil {
		if byTeam, err := loadLeagueStandingsMap(ctx, league); err == nil {
			delete(record, "home_standing")
			delete(record, "away_standing")
			if s, ok := byTeam[home]; ok {
				copyS := s
				record["home_standing"] = &copyS
			}
			if s, ok := byTeam[away]; ok {
				copyS := s
				record["away_standing"] = &copyS
			}
			return
		} else {
			log.Printf("[Sports] cached standings lookup for CDC game %v failed: %v", record["id"], err)
		}
	}
	if platform.DBPool == nil {
		return
	}
	var h, a [9]*int
	// standingsColumns opens with the comma that follows a games SELECT
	// list; here it is the whole list.
	err := platform.DBPool.QueryRow(ctx, `
		WITH latest_standings_season AS (
			SELECT $1::text AS league, max(season) AS season
			FROM standings
			WHERE league = $1 AND team_name <> ''
		)
		SELECT`+standingsColumns[1:]+`
		FROM (SELECT $1::text AS league, $2::text AS home_team_name, $3::text AS away_team_name) g`+standingsJoin,
		league, home, away).Scan(
		&h[0], &h[1], &h[2], &h[3], &h[4], &h[5], &h[6], &h[7], &h[8],
		&a[0], &a[1], &a[2], &a[3], &a[4], &a[5], &a[6], &a[7], &a[8],
	)
	if err != nil {
		log.Printf("[Sports] standings lookup for CDC game %v failed: %v", record["id"], err)
		return
	}
	delete(record, "home_standing")
	delete(record, "away_standing")
	if s := standingFrom(h); s != nil {
		record["home_standing"] = s
	}
	if s := standingFrom(a); s != nil {
		record["away_standing"] = s
	}
}

// getUserSportsLeagues extracts the league list across a user's sports
// widget channels. Post-widget-split (migration 000014) a user has one row
// per league (widget_type = 'sports_nfl', …) rather than a single
// 'sports' row, so we gather every sports_* channel (plus any legacy
// coarse 'sports' row) and union their leagues.
func getUserSportsLeagues(ctx context.Context, logtoSub string) ([]string, error) {
	rows, err := platform.DBPool.Query(ctx, `
		SELECT config FROM user_widgets
		WHERE logto_sub = $1
		  AND widget_type LIKE 'sports\_%'
	`, logtoSub)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	seen := make(map[string]bool)
	var leagues []string
	for rows.Next() {
		var configJSON []byte
		if err := rows.Scan(&configJSON); err != nil {
			continue
		}
		var config map[string]interface{}
		if err := json.Unmarshal(configJSON, &config); err != nil {
			continue
		}
		for _, l := range platform.ExtractStringArray(config, "leagues") {
			if !seen[l] {
				seen[l] = true
				leagues = append(leagues, l)
			}
		}
	}
	return leagues, rows.Err()
}

// getUserFavoriteTeams merges favorite teams across a user's sports widget
// channels (keyed by league, so per-widget entries don't collide).
func getUserFavoriteTeams(ctx context.Context, logtoSub string) (map[string]FavoriteTeam, error) {
	rows, err := platform.DBPool.Query(ctx, `
		SELECT config FROM user_widgets
		WHERE logto_sub = $1
		  AND widget_type LIKE 'sports\_%'
	`, logtoSub)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	merged := make(map[string]FavoriteTeam)
	for rows.Next() {
		var configJSON []byte
		if err := rows.Scan(&configJSON); err != nil {
			continue
		}
		for k, v := range extractFavoriteTeamsFromConfig(configJSON) {
			merged[k] = v
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(merged) == 0 {
		return nil, nil
	}
	return merged, nil
}

// handleGetStandings returns league standings filtered by league query param.
func handleGetStandings(c *fiber.Ctx) error {
	league := c.Query("league")
	if league == "" {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "league query parameter is required",
		})
	}

	ctx := context.Background()
	cacheKey := "cache:sports:standings:" + league
	var standings []Standing
	if cacheGetJSON(ctx, cacheKey, &standings) {
		return c.JSON(fiber.Map{"standings": standings})
	}

	rows, err := platform.DBPool.Query(c.Context(), `
		SELECT league, team_name, COALESCE(team_code, ''), COALESCE(team_logo, ''),
			COALESCE(rank, 0), wins, losses, draws, COALESCE(points, 0),
			games_played, COALESCE(goal_diff, 0),
			COALESCE(description, ''), COALESCE(form, ''), COALESCE(group_name, ''),
			COALESCE(sport_api, ''), COALESCE(pct, ''), COALESCE(games_behind, ''),
			COALESCE(otl, 0), COALESCE(goals_for, 0), COALESCE(goals_against, 0),
			COALESCE(points_for, 0), COALESCE(points_against, 0), COALESCE(streak, '')
		FROM standings
		-- Latest season only. The unique key is (league, team_name, season), so
		-- the table deliberately keeps last season alongside this one -- and
		-- without this filter every team came back TWICE, its finished 38-game
		-- record interleaved with its 3-game one and both claiming the same
		-- rank. La Liga returned 40 rows for 23 teams.
		--
		-- Lexical max is exact here rather than lucky: no league mixes season
		-- formats (plain years, or "2025-2026" where a league spans the new
		-- year) and none is null, so the greatest string is the current season
		-- in every case.
		WHERE league = $1
		  AND season = (SELECT max(season) FROM standings s2 WHERE s2.league = $1 AND s2.team_name <> '')
		ORDER BY COALESCE(rank, 9999) ASC`, league)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "failed to query standings",
		})
	}
	defer rows.Close()

	standings = make([]Standing, 0)
	for rows.Next() {
		var s Standing
		if err := rows.Scan(
			&s.League, &s.TeamName, &s.TeamCode, &s.TeamLogo,
			&s.Rank, &s.Wins, &s.Losses, &s.Draws, &s.Points,
			&s.GamesPlayed, &s.GoalDiff, &s.Description, &s.Form, &s.GroupName,
			&s.SportAPI, &s.Pct, &s.GamesBehind, &s.OTL,
			&s.GoalsFor, &s.GoalsAgainst, &s.PointsFor, &s.PointsAgainst, &s.Streak,
		); err != nil {
			log.Printf("[Sports] Standing row scan failed: %v", err)
			continue
		}
		standings = append(standings, s)
	}

	cacheSetJSON(ctx, cacheKey, standings, StandingsCacheTTL)
	return c.JSON(fiber.Map{"standings": standings})
}

// handleGetTeams returns teams for a given league.
func handleGetTeams(c *fiber.Ctx) error {
	league := c.Query("league")
	if league == "" {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error", Error: "league query parameter is required",
		})
	}

	ctx := context.Background()
	cacheKey := "cache:sports:teams:" + league
	var teams []TeamInfo
	if cacheGetJSON(ctx, cacheKey, &teams) {
		return c.JSON(fiber.Map{"teams": teams})
	}

	rows, err := platform.DBPool.Query(c.Context(), `
		SELECT league, external_id, name, COALESCE(code, ''), COALESCE(logo, ''),
			COALESCE(country, '')
		FROM teams
		WHERE league = $1
		ORDER BY name ASC`, league)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error", Error: "failed to query teams",
		})
	}
	defer rows.Close()

	teams = make([]TeamInfo, 0)
	for rows.Next() {
		var t TeamInfo
		if err := rows.Scan(&t.League, &t.ExternalID, &t.Name, &t.Code, &t.Logo, &t.Country); err != nil {
			log.Printf("[Sports] Team row scan failed: %v", err)
			continue
		}
		teams = append(teams, t)
	}

	cacheSetJSON(ctx, cacheKey, teams, TeamsCacheTTL)
	return c.JSON(fiber.Map{"teams": teams})
}

// extractFavoriteTeamsFromConfig parses config JSON and returns favorite
// teams per league.
func extractFavoriteTeamsFromConfig(configJSON []byte) map[string]FavoriteTeam {
	if len(configJSON) == 0 {
		return nil
	}
	var config struct {
		FavoriteTeams map[string]FavoriteTeam `json:"favoriteTeams"`
	}
	if err := json.Unmarshal(configJSON, &config); err != nil {
		return nil
	}
	return config.FavoriteTeams
}

// extractFavoriteTeamNames extracts just the team names from a
// favoriteTeams map.
func extractFavoriteTeamNames(favs map[string]FavoriteTeam) []string {
	if len(favs) == 0 {
		return []string{}
	}
	names := make([]string, 0, len(favs))
	for _, f := range favs {
		if f.TeamName != "" {
			names = append(names, f.TeamName)
		}
	}
	return names
}
