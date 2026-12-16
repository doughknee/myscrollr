import type {
  StudioGame,
  StudioSportLeague,
  StudioState,
  StudioStock,
} from '@/lib/studio/types'
import { crestToDataUrl } from '@/lib/studio/crests'

const sports: Record<StudioSportLeague, string> = {
  NFL: 'football',
  NBA: 'basketball',
  MLB: 'baseball',
  NHL: 'hockey',
  MLS: 'soccer',
}
function standing(record: string, league: StudioSportLeague) {
  const match = /^\s*(\d+)\s*[-–]\s*(\d+)(?:\s*[-–]\s*(\d+))?\s*$/.exec(record)
  if (!match) return undefined
  const wins = Number(match[1]),
    losses = Number(match[2]),
    third = Number(match[3]) || 0
  return {
    rank: 0,
    wins,
    losses,
    draws: league === 'NHL' ? 0 : third,
    otl: league === 'NHL' ? third : 0,
    points:
      league === 'MLS'
        ? wins * 3 + third
        : league === 'NHL'
          ? wins * 2 + third
          : 0,
    goal_diff: 0,
    points_for: 0,
    points_against: 0,
  }
}

function gameRow(game: StudioGame, now: number) {
  const minutes = { in: -90, pre: 45, final: -180 }[game.status]
  return {
    id: game.id,
    external_game_id: game.id,
    league: game.league,
    sport: sports[game.league],
    link: '',
    home_team_name: game.homeName,
    home_team_code: game.homeCode,
    home_team_score: game.homeScore,
    home_team_logo: crestToDataUrl(game.homeCrest),
    home_standing: standing(game.homeRecord, game.league),
    away_team_name: game.awayName,
    away_team_code: game.awayCode,
    away_team_score: game.awayScore,
    away_team_logo: crestToDataUrl(game.awayCrest),
    away_standing: standing(game.awayRecord, game.league),
    state: game.status,
    status_short:
      game.status === 'in'
        ? game.statusShort
        : game.status === 'pre'
          ? 'NS'
          : 'FT',
    short_detail: game.shortDetail,
    timer:
      game.status === 'in'
        ? game.shortDetail.match(/\d+:\d{2}/)?.[0]
        : undefined,
    start_time: new Date(now + minutes * 60_000).toISOString(),
    updated_at: new Date(now).toISOString(),
  }
}

// A deterministic intraday path pinned to the previous close and current price.
// Taper the swings at both ends so tiny changes keep their requested direction.
export function tradeSeries(stock: StudioStock) {
  const { price, symbol, percentageChange } = stock
  const previous = price / (1 + percentageChange / 100)
  let seed = 17
  for (const char of symbol)
    seed = (Math.imul(seed, 31) + char.charCodeAt(0)) >>> 0
  const sparkline = Array.from({ length: 24 }, (_, i) => {
    if (i === 0) return previous
    if (i === 23) return price
    const t = i / 23
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const wave =
      Math.sin(t * 16 + symbol.length) * 0.6 + (seed / 4294967296 - 0.5)
    return (
      previous +
      (price - previous) * t +
      Math.min(previous, price) * 0.008 * wave * Math.sin(Math.PI * t)
    )
  })
  return {
    sparkline,
    previous_close: previous,
    price_change: price - previous,
    day_low: Math.min(...sparkline) * 0.999,
    day_high: Math.max(...sparkline) * 1.001,
  }
}

// The chip prints the ordinal even when a record has no supplied seed.
// Rank the fictional field within each league by points or win fraction.
function gameRows(games: Array<StudioGame>, now: number) {
  const rows = games.map((g) => gameRow(g, now))
  for (const league of new Set(games.map((g) => g.league))) {
    const standings = rows
      .filter((g) => g.league === league)
      .flatMap((g) => [g.home_standing, g.away_standing])
      .filter((s) => s !== undefined)
    const value = (s: (typeof standings)[number]) =>
      league === 'MLS' || league === 'NHL'
        ? s.points
        : (s.wins + s.draws / 2) / Math.max(1, s.wins + s.losses + s.draws)
    standings
      .sort((a, b) => value(b) - value(a))
      .forEach((s, i) => {
        s.rank = i + 1
      })
  }
  return rows
}

function celsius(f: number) {
  return ((f - 32) * 5) / 9
}

export function buildStudioSyncMessage(state: StudioState, now = Date.now()) {
  const { games, headlines, stocks, look } = state
  const stamp = new Date(now).toISOString()
  const leagues = Array.from(new Set(games.map((g) => g.league)))
  const feeds = Array.from(
    new Set(headlines.map((h) => h.source)),
    (name, i) => ({ name, url: `https://studio.invalid/feed/${i + 1}` }),
  )
  const urls = new Map(feeds.map((feed) => [feed.name, feed.url]))
  const widgets: Array<{
    id: number
    widget_type: string
    enabled: boolean
    ticker_enabled: boolean
    config: Record<string, unknown>
    created_at: string
    updated_at: string
  }> = []
  function widget(widgetType: string, config: Record<string, unknown>) {
    widgets.push({
      id: widgets.length + 1,
      widget_type: widgetType,
      enabled: true,
      ticker_enabled: true,
      config,
      created_at: stamp,
      updated_at: stamp,
    })
  }
  for (const league of leagues)
    widget('sports_' + league.toLowerCase(), { leagues: [league] })
  if (stocks.length)
    widget('finance_stocks', {
      asset_class: 'stock',
      symbols: stocks.map((s) => s.symbol),
    })
  if (feeds.length) widget('news_npr', { feeds })

  const utilities = [
    ...(look.showClock ? ['clock'] : []),
    ...(look.showWeather ? ['weather'] : []),
  ]
  return {
    type: 'scrollr-studio:sync' as const,
    dashboard: {
      data: {
        sports: gameRows(games, now),
        sports_meta: { leagues: [] },
        finance: stocks.map((stock, i) => ({
          id: i + 1,
          symbol: stock.symbol,
          price: stock.price,
          percentage_change: stock.percentageChange,
          direction:
            stock.percentageChange < 0 ? ('down' as const) : ('up' as const),
          last_updated: stamp,
          ...tradeSeries(stock),
        })),
        rss: headlines.map((h, i) => ({
          id: i + 1,
          guid: h.id,
          feed_url: urls.get(h.source)!,
          source_name: h.source,
          title: h.title,
          description: h.description,
          link: '',
          published_at: new Date(
            now - Math.min(359, Math.max(0, h.minutesAgo)) * 60_000,
          ).toISOString(),
          created_at: stamp,
          updated_at: stamp,
        })),
      },
      widgets,
      preferences: {
        feed_mode: 'compact',
        feed_position: 'bottom',
        feed_behavior: 'overlay',
        feed_enabled: true,
        enabled_sites: [],
        disabled_sites: [],
        subscription_tier: 'free',
        default_widgets_applied: true,
        updated_at: stamp,
      },
    },
    settings: {
      appearance: {
        themeFamily: look.themeFamily,
        themeMode: look.themeMode,
        highContrast: look.highContrast,
        units: { temperature: look.temperature, timeFormat: look.timeFormat },
      },
      ticker: {
        showTicker: true,
        scrollMode: look.scrollMode,
        tickerSpeed: look.tickerSpeed,
        pageControls: look.pageControls,
        onHover: look.onHover,
      },
      widgets: {
        enabledWidgets: utilities,
        widgetsOnTicker: utilities,
        pins: [],
      },
    },
    weatherCities: state.weatherCities.map((city) => ({
      location: {
        name: city.name,
        lat: city.lat,
        lon: city.lon,
        country: city.country,
      },
      lastFetched: now,
      weather: {
        temperature: celsius(city.temperatureF),
        feelsLike: celsius(city.temperatureF),
        tempMax: celsius(city.highF),
        tempMin: celsius(city.lowF),
        humidity: 48,
        windSpeed: 10,
        windDirection: 180,
        weatherCode: city.weatherCode,
        isDay: city.isDay,
        ...(city.alert?.trim() ? { alert: city.alert.trim() } : {}),
      },
    })),
    clockTimezones: [...state.clockTimezones],
  }
}
