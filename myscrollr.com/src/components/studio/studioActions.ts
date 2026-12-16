/** Pure edits to a Studio state: list handling, score cues, market ticks. */

import type {
  CrestShape,
  StudioGame,
  StudioHeadline,
  StudioSportLeague,
  StudioState,
  StudioStock,
} from '@/lib/studio/types'
import { CREST_SWATCHES } from '@/lib/studio/crests'
import { parsePresetJson, serializePresetJson } from '@/lib/studio/storage'

export type StudioUpdate = (recipe: (state: StudioState) => StudioState) => void
/** One line of feedback. Pass the state from before a change to offer Undo. */
export type StudioNotify = (text: string, undo?: StudioState) => void
/** Run a change now, or after the 3 second countdown when the delay is on. */
export type StudioCue = (
  label: string,
  recipe: (state: StudioState) => StudioState,
) => void
export type Side = 'home' | 'away'

/** A state the engine can reopen. Saving or sharing anything else loses it. */
export function isReopenable(state: StudioState): boolean {
  return parsePresetJson(serializePresetJson(state)) !== null
}

export function newId(rows: ReadonlyArray<{ id: string }>): string {
  for (;;) {
    const id = Math.random().toString(36).slice(2, 10)
    if (id && !rows.some((row) => row.id === id)) return id
  }
}

type ListKey = 'games' | 'headlines' | 'stocks'

/** Add, edit, reorder, duplicate and delete for one of the state's lists. */
export function listEditor<TKey extends ListKey>(
  update: StudioUpdate,
  key: TKey,
) {
  type Row = StudioState[TKey][number]
  const set = (recipe: (rows: Array<Row>) => Array<Row>) =>
    update((state) => ({ ...state, [key]: recipe(state[key] as Array<Row>) }))
  return {
    add: (make: (rows: Array<Row>) => Row) =>
      set((rows) => [...rows, make(rows)]),
    patch: (id: string, change: Partial<Row>) =>
      set((rows) =>
        rows.map((row) => (row.id === id ? { ...row, ...change } : row)),
      ),
    move: (index: number, by: -1 | 1) =>
      set((rows) => {
        const to = index + by
        if (to < 0 || to >= rows.length) return rows
        const next = [...rows]
        ;[next[index], next[to]] = [next[to], next[index]]
        return next
      }),
    duplicate: (index: number) =>
      set((rows) => [
        ...rows.slice(0, index + 1),
        { ...structuredClone(rows[index]), id: newId(rows) },
        ...rows.slice(index + 1),
      ]),
    remove: (id: string) => set((rows) => rows.filter((row) => row.id !== id)),
  }
}

// ── Scores ─────────────────────────────────────────────────────────

/** What the bar's clock box reads for a live game in each league. */
export const LIVE_CLOCKS: Record<StudioSportLeague, string> = {
  NFL: 'Q4 2:14',
  NBA: 'Q4 1:12',
  MLB: 'IN7',
  NHL: 'P3 5:20',
  MLS: "78'",
}

/** The bar shows the period and the running clock as two separate lines. */
export function clockFields(label: string) {
  return {
    shortDetail: label,
    statusShort: label.trim().split(/\s+/)[0] ?? '',
  }
}

export function teamCode(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  const letters =
    words.length >= 3 ? words.map((word) => word[0]).join('') : words.join('')
  return letters.slice(0, 3).toUpperCase()
}

const TEAMS = [
  'Coastal Comets',
  'Iron Valley Forge',
  'Lakeside Lancers',
  'Prairie Storm',
  'Granite Peaks',
  'Delta Foxes',
  'Midtown Arrows',
  'Harborview Owls',
]
const SHAPES: Array<CrestShape> = [
  'shield',
  'star',
  'bolt',
  'crown',
  'diamond',
  'stripes',
  'hex',
  'ring',
]

export function newGame(games: ReadonlyArray<StudioGame>): StudioGame {
  const slot = games.length * 2
  const team = (offset: number) => {
    const name = TEAMS[(slot + offset) % TEAMS.length]
    return {
      name,
      crest: {
        ...CREST_SWATCHES[(slot + offset) % CREST_SWATCHES.length],
        shape: SHAPES[(slot + offset) % SHAPES.length],
        monogram: name[0],
      },
    }
  }
  const away = team(0)
  const home = team(1)
  return {
    id: newId(games),
    league: 'NFL',
    status: 'in',
    ...clockFields(LIVE_CLOCKS.NFL),
    awayName: away.name,
    awayCode: teamCode(away.name),
    awayScore: 17,
    awayRecord: '8-6',
    awayCrest: away.crest,
    homeName: home.name,
    homeCode: teamCode(home.name),
    homeScore: 20,
    homeRecord: '9-5',
    homeCrest: home.crest,
  }
}

export function bumpScore(
  state: StudioState,
  gameId: string,
  side: Side,
  by: number,
): StudioState {
  const key = side === 'home' ? 'homeScore' : 'awayScore'
  return {
    ...state,
    games: state.games.map((game) =>
      game.id === gameId ? { ...game, [key]: game[key] + by } : game,
    ),
  }
}

/** The quick cue: the first live game, and the team that needs the points. */
export function quickFlashTarget(state: StudioState) {
  const game = state.games.find((g) => g.status === 'in')
  if (!game) return null
  const side: Side = game.awayScore < game.homeScore ? 'away' : 'home'
  return {
    game,
    side,
    team: side === 'home' ? game.homeName : game.awayName,
  }
}

// ── News ───────────────────────────────────────────────────────────

const STORIES: Array<[string, string, string]> = [
  [
    'Civic Wire',
    'Night market returns to the waterfront',
    'Sixty stalls open every Friday through the season.',
  ],
  [
    'Tech Dispatch',
    'Stadium lights switch to solar after sunset',
    'Batteries charged by day now carry the full game.',
  ],
  [
    'Horizon Press',
    'Ferry adds a late crossing for match days',
    'The last boat now leaves forty minutes after the final whistle.',
  ],
  [
    'Market Wire',
    'Local roasters ship a record holiday order',
    'Weekend demand doubled from the same week last year.',
  ],
]

export function newHeadline(
  headlines: ReadonlyArray<StudioHeadline>,
): StudioHeadline {
  const [source, title, description] =
    STORIES[headlines.length % STORIES.length]
  return { id: newId(headlines), source, title, description, minutesAgo: 0 }
}

// ── Markets ────────────────────────────────────────────────────────

const SYMBOLS = ['HELIX', 'QNTM', 'EMBER', 'DRIFT', 'ZENO/USD', 'PYRA']

export function newStock(stocks: ReadonlyArray<StudioStock>): StudioStock {
  const symbol =
    SYMBOLS.find((s) => !stocks.some((stock) => stock.symbol === s)) ??
    'NEW' + (stocks.length + 1)
  return { id: newId(stocks), symbol, price: 64.2, percentageChange: 1.18 }
}

/** Move every price a fraction of a percent. Yesterday's close stays put. */
export function tickMarkets(
  state: StudioState,
  random: () => number = Math.random,
): StudioState {
  return {
    ...state,
    stocks: state.stocks.map((stock) => {
      const close = stock.price / (1 + stock.percentageChange / 100)
      const price = Math.max(
        0.01,
        Math.round(stock.price * (1 + (random() - 0.5) * 0.006) * 100) / 100,
      )
      const change = Math.round((price / close - 1) * 10000) / 100
      return Number.isFinite(change) && change > -100
        ? { ...stock, price, percentageChange: change }
        : stock
    }),
  }
}
