import type { StudioState } from '@/lib/studio/types'
import { CREST_SHAPES, safeLogoUrl } from '@/lib/studio/crests'
import { DEFAULT_STUDIO_STATE } from '@/lib/studio/presets'
import { LEAGUE_COLORS, THEME_PALETTES } from '@/lib/studio/themes'

const key = 'scrollr:studio:v1'
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Project onto the known keys. Only configuration sections may omit fields.
// Arrays replace their defaults, including deliberately empty tracks.
function project(template: unknown, value: unknown, partial = false): unknown {
  if (record(template) && record(value)) {
    const out: Record<string, unknown> = {}
    for (const [field, example] of Object.entries(template)) {
      out[field] =
        partial && !Object.hasOwn(value, field)
          ? example
          : project(example, value[field])
    }
    if ('monogram' in template && typeof value.customLogoUrl === 'string') {
      const url = safeLogoUrl(value.customLogoUrl)
      if (url) out.customLogoUrl = url
    }
    if ('weatherCode' in template && typeof value.alert === 'string')
      out.alert = value.alert
    return out
  }
  if (typeof template === 'string' && typeof value === 'string') return value
  if (
    typeof template === 'number' &&
    typeof value === 'number' &&
    Number.isFinite(value)
  )
    return value
  if (typeof template === 'boolean' && typeof value === 'boolean') return value
  throw new Error('Invalid Studio field')
}

export function parsePresetJson(raw: string): StudioState | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!record(parsed)) return null
    const defaults = DEFAULT_STUDIO_STATE
    const fields = Object.keys(defaults) as Array<keyof StudioState>
    if (!fields.some((field) => Object.hasOwn(parsed, field))) return null
    const result = structuredClone(defaults)
    for (const field of fields) {
      if (!Object.hasOwn(parsed, field)) continue
      const value = parsed[field]
      if (field === 'look' || field === 'stage') {
        Object.assign(result[field], project(defaults[field], value, true))
      } else {
        if (!Array.isArray(value)) return null
        const example = field === 'clockTimezones' ? '' : defaults[field][0]
        Object.assign(result, {
          [field]: value.map((row) => project(example, row)),
        })
      }
    }
    const { look, stage, games, headlines, stocks } = result
    if (
      !THEME_PALETTES.some(
        (p) => p.family === look.themeFamily && p.mode === look.themeMode,
      ) ||
      !['continuous', 'pages'].includes(look.scrollMode) ||
      !['keep', 'pause', 'slow'].includes(look.onHover) ||
      !['12h', '24h'].includes(look.timeFormat) ||
      !['celsius', 'fahrenheit'].includes(look.temperature) ||
      ![
        'theme',
        'black',
        'white',
        'chroma-green',
        'chroma-magenta',
        'checker',
      ].includes(stage.backdrop) ||
      !Number.isInteger(stage.width) ||
      stage.width < 1 ||
      stage.width > 32768 ||
      stage.scale <= 0 ||
      stage.scale > 8 ||
      stage.width * stage.scale > 32768 ||
      look.tickerSpeed <= 0 ||
      look.tickerSpeed > 80
    )
      return null
    for (const rows of [games, headlines, stocks]) {
      const ids = new Set<string>()
      for (const row of rows) {
        if (!row.id.trim() || ids.has(row.id)) return null
        ids.add(row.id)
      }
    }
    for (const game of games) {
      if (
        !Object.hasOwn(LEAGUE_COLORS, game.league) ||
        !['in', 'final', 'pre'].includes(game.status)
      )
        return null
      for (const crest of [game.homeCrest, game.awayCrest]) {
        if (!CREST_SHAPES.some((shape) => shape.id === crest.shape)) return null
      }
    }
    if (
      stocks.some(
        (s) =>
          !s.symbol.trim() ||
          s.price <= 0 ||
          s.percentageChange <= -100 ||
          !Number.isFinite(
            (s.price / (1 + s.percentageChange / 100)) * 1.001,
          ) ||
          !Number.isFinite(s.price * 1.001),
      )
    )
      return null
    for (const city of result.weatherCities) {
      if (
        Math.abs(city.lat) > 90 ||
        Math.abs(city.lon) > 180 ||
        !Number.isInteger(city.weatherCode) ||
        city.weatherCode < 0 ||
        city.weatherCode > 99
      )
        return null
    }
    for (const timeZone of result.clockTimezones)
      new Intl.DateTimeFormat('en', { timeZone }).format(0)
    return result
  } catch {
    return null
  }
}

export function serializePresetJson(state: StudioState): string {
  return JSON.stringify(state, null, 2)
}

export function loadStudioState(): StudioState {
  try {
    if (typeof window !== 'undefined') {
      const stored = window.localStorage.getItem(key)
      if (stored)
        return parsePresetJson(stored) ?? structuredClone(DEFAULT_STUDIO_STATE)
    }
  } catch {
    /* Storage may be disabled in a capture window. */
  }
  return structuredClone(DEFAULT_STUDIO_STATE)
}

export function saveStudioState(state: StudioState): void {
  try {
    if (typeof window !== 'undefined')
      window.localStorage.setItem(key, serializePresetJson(state))
  } catch {
    /* The editor still works when storage is full or disabled. */
  }
}

export function encodeStateToHash(state: StudioState): string {
  const bytes = new TextEncoder().encode(JSON.stringify(state))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

export function decodeStateFromHash(hash: string): StudioState | null {
  try {
    const body = hash.replace(/^#/, '')
    if (!/^[\w-]+$/.test(body)) return null
    const bytes = Uint8Array.from(
      atob(body.replaceAll('-', '+').replaceAll('_', '/')),
      (c) => c.charCodeAt(0),
    )
    return parsePresetJson(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    )
  } catch {
    return null
  }
}
