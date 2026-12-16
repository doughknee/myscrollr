import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildStudioSyncMessage } from '@/lib/studio/dashboardAdapter'
import { DEFAULT_STUDIO_STATE, STUDIO_PRESETS } from '@/lib/studio/presets'
import {
  decodeStateFromHash,
  encodeStateToHash,
  loadStudioState,
  parsePresetJson,
  saveStudioState,
  serializePresetJson,
} from '@/lib/studio/storage'
import {
  LEAGUE_COLORS,
  THEME_PALETTES,
  exportTokensCss,
  exportTokensJson,
  getThemePalette,
} from '@/lib/studio/themes'

const now = Date.UTC(2026, 11, 16, 23)
describe('Studio to desktop', () => {
  it.each(STUDIO_PRESETS)('keeps every $id item in scope', ({ state }) => {
    const message = buildStudioSyncMessage(state, now)
    const { data, widgets } = message.dashboard
    expect(message.type).toBe('scrollr-studio:sync')
    expect(message.settings.ticker.scrollMode).toBe(state.look.scrollMode)
    const config = (id: string) =>
      widgets.find((w) => w.widget_type === id && w.enabled && w.ticker_enabled)
        ?.config
    expect(data.sports).toHaveLength(state.games.length)
    for (const g of data.sports) {
      expect(config('sports_' + g.league.toLowerCase())?.leagues).toContain(
        g.league,
      )
      expect(g.home_team_logo).toMatch(/^data:image\/svg/)
      expect(g.away_standing?.rank).toBeGreaterThan(0)
      expect(Math.abs(Date.parse(g.start_time) - now)).toBeLessThan(
        6 * 3600_000,
      )
    }
    expect(data.rss).toHaveLength(state.headlines.length)
    for (const item of data.rss) {
      expect(config('news_npr')?.feeds).toContainEqual({
        url: item.feed_url,
        name: item.source_name,
      })
      expect(Date.parse(item.published_at)).toBeGreaterThan(now - 6 * 3600_000)
    }
    expect(data.finance).toHaveLength(state.stocks.length)
    for (const trade of data.finance) {
      expect(config('finance_stocks')?.symbols).toContain(trade.symbol)
      expect(trade.sparkline).toHaveLength(24)
      expect(trade.sparkline.at(-1)).toBe(trade.price)
      expect(Math.sign(trade.price - trade.sparkline[0])).toBe(
        Math.sign(trade.percentage_change),
      )
      expect(trade.day_low).toBeLessThanOrEqual(Math.min(...trade.sparkline))
      expect(trade.day_high).toBeGreaterThanOrEqual(
        Math.max(...trade.sparkline),
      )
    }
    expect(buildStudioSyncMessage(state, now)).toEqual(message)
  })
  it('covers all five leagues, preserves score identity and uses Celsius internally', () => {
    const state = structuredClone(DEFAULT_STUDIO_STATE)
    state.games = Object.keys(LEAGUE_COLORS).map((league, i) => ({
      ...state.games[0],
      id: String(i),
      league: league as keyof typeof LEAGUE_COLORS,
    }))
    state.games[1].status = 'final'
    state.games[2].status = 'pre'
    state.headlines[0].minutesAgo = 999
    const first = buildStudioSyncMessage(state, now)
    const { data, widgets } = first.dashboard
    expect(widgets.map((w) => w.widget_type)).toEqual(
      expect.arrayContaining([
        'sports_nfl',
        'sports_nba',
        'sports_nhl',
        'sports_mls',
        'sports_mlb',
      ]),
    )
    expect(data.sports[0].away_standing).toMatchObject({ wins: 11, losses: 3 })
    expect(Date.parse(data.sports[1].start_time)).toBeLessThan(now)
    expect(Date.parse(data.sports[2].start_time)).toBeGreaterThan(now)
    expect(Date.parse(data.rss[0].published_at)).toBeGreaterThan(
      now - 6 * 3600_000,
    )
    const { temperature } = first.weatherCities[0].weather
    expect(Math.round(temperature)).toBe(22)
    expect(Math.round((temperature * 9) / 5 + 32)).toBe(72)
    state.games[0].homeScore++
    state.look.temperature = 'celsius'
    const next = buildStudioSyncMessage(state, now + 1000)
    expect(next.dashboard.data.sports[0].id).toBe(data.sports[0].id)
    expect(next.weatherCities[0].weather.temperature).toBe(temperature)
    expect(next.settings.appearance.units.temperature).toBe('celsius')
  })
})

describe('theme parity', () => {
  it('resolves every color from the desktop theme and its overrides', () => {
    const css = readFileSync('../desktop/src/style.css', 'utf8')
    const colors = (block: string) =>
      Object.fromEntries(
        Array.from(
          block.matchAll(/--color-([\w-]+):\s*(#[\da-f]+);/gi),
          (match) => [match[1], match[2]],
        ),
      )
    const base = colors(
      css.split('.theme-swatch[data-theme="scrollr-dark"]')[0],
    )
    expect(new Set(THEME_PALETTES.map((p) => p.id)).size).toBe(20)
    expect(JSON.parse(exportTokensJson())).toEqual(THEME_PALETTES)
    for (const p of THEME_PALETTES) {
      expect(getThemePalette(p.family, p.mode)).toBe(p)
      const block = css
        .split(`.theme-swatch[data-theme="${p.id}"] {`)[1]
        .split('}')[0]
      const tokens = colors(exportTokensCss(p))
      expect(Object.keys(tokens)).toHaveLength(18)
      expect({ ...base, ...colors(block) }).toMatchObject(tokens)
    }
  })
})

describe('preset interchange', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('round trips Unicode in JSON, local storage and a URL fragment', () => {
    const state = loadStudioState()
    state.headlines[0].title = '雪が降る 🎙️ · Zürich'
    state.games[0].homeCrest.customLogoUrl = 'https://studio.test/logo.png'
    const hash = encodeStateToHash(state)
    expect(hash).toMatch(/^[\w-]+$/)
    expect(decodeStateFromHash('#' + hash)).toEqual(state)
    expect(parsePresetJson(serializePresetJson(state))).toEqual(state)
    const saved = new Map<string, string>()
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (k: string) => saved.get(k),
        setItem: (k: string, v: string) => saved.set(k, v),
      },
    })
    saveStudioState(state)
    expect(loadStudioState()).toEqual(state)
  })
  it('merges older configuration and retains empty arrays', () => {
    const state = parsePresetJson('{"games":[],"look":{"themeMode":"light"}}')
    expect(state?.games).toEqual([])
    expect(state?.look).toEqual({
      ...DEFAULT_STUDIO_STATE.look,
      themeMode: 'light',
    })
  })
  it('rejects malformed presets, invalid timezones and corrupt hashes', () => {
    for (const raw of [
      '{',
      'null',
      '[]',
      '{}',
      '{"look":{"themeMode":"blue"}}',
      '{"stage":{"scale":1e300}}',
      '{"look":{"tickerSpeed":1e300}}',
      '{"games":[{}]}',
      '{"stocks":"no"}',
      '{"clockTimezones":["bad/tz"]}',
    ])
      expect(parsePresetJson(raw)).toBeNull()
    expect(decodeStateFromHash('#!!!!')).toBeNull()
    vi.stubGlobal('window', {
      get localStorage() {
        throw new Error('disabled')
      },
    })
    expect(loadStudioState()).toEqual(DEFAULT_STUDIO_STATE)
    expect(() => saveStudioState(DEFAULT_STUDIO_STATE)).not.toThrow()
  })
})
