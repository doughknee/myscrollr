// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import StudioApp from './StudioApp'
import { quickFlashTarget, tickMarkets } from './studioActions'
import type { Root } from 'react-dom/client'
import { buildStudioSyncMessage } from '@/lib/studio/dashboardAdapter'
import { DEFAULT_STUDIO_STATE, STUDIO_PRESETS } from '@/lib/studio/presets'
import {
  encodeStateToHash,
  loadStudioState,
  parsePresetJson,
  serializePresetJson,
} from '@/lib/studio/storage'
import { usesSiteChrome } from '@/lib/siteChrome'
import { Route } from '@/routes/studio'

/**
 * The studio's shell: it opens, it shows the right window for the URL, and a
 * cue reaches the bar. The engine has its own tests beside it in lib/studio.
 */

let root: Root | null = null
let host: HTMLElement

/** Run something, then let React flush its effects. */
function run(work: () => void) {
  return act(async () => {
    work()
    await Promise.resolve()
  })
}

async function open(url = '/studio') {
  window.history.replaceState(null, '', url)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await run(() => root?.render(<StudioApp />))
}

function button(name: string) {
  const found = Array.from(host.querySelectorAll('button')).find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent.trim()) === name,
  )
  if (!found) throw new Error(`No button named "${name}"`)
  return found
}

function click(name: string) {
  return run(() => button(name).click())
}

function bar() {
  return host.querySelector('iframe')!
}

/** Every message the studio posts to its bar, newest last. */
function watchBar() {
  const post = vi.fn()
  Object.defineProperty(bar(), 'contentWindow', {
    configurable: true,
    value: { postMessage: post },
  })
  return () =>
    post.mock.calls.at(-1)?.[0] as ReturnType<typeof buildStudioSyncMessage>
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  window.localStorage.clear()
  window.sessionStorage.clear()
})

afterEach(async () => {
  await run(() => root?.unmount())
  root = null
  document.body.replaceChildren()
  vi.useRealTimers()
})

describe('/studio', () => {
  it('is unlisted, unindexed and free of the site chrome', () => {
    const head = Route.options.head?.({} as never) as {
      meta: Array<Record<string, string>>
    }
    expect(head.meta).toContainEqual({
      name: 'robots',
      content: 'noindex, nofollow',
    })
    expect(usesSiteChrome('/studio')).toBe(false)
  })

  it('renders on the server without touching the browser', () => {
    expect(renderToString(<StudioApp />)).toContain('studio-root')
  })

  it('opens the workstation around the real bar', async () => {
    await open()
    expect(host.querySelector('h1')?.textContent).toBe('Commercial Studio')
    expect(
      Array.from(host.querySelectorAll('[role=tab]'), (t) => t.textContent),
    ).toEqual([
      'Scores',
      'News',
      'Markets',
      'Clock & Weather',
      'Look',
      'Export',
    ])
    const src = new URL(bar().src)
    expect(src.pathname).toBe('/bar/')
    expect(Object.fromEntries(src.searchParams)).toMatchObject({
      custom: '1',
      theme: 'scrollr-dark',
      mode: 'continuous',
      keypad: '0',
    })
    expect(src.searchParams.get('channel')).toMatch(/^[a-z0-9]{1,64}$/)
    expect(host.querySelectorAll('article')).toHaveLength(
      DEFAULT_STUDIO_STATE.games.length,
    )
  })

  it('shows every editor without crashing', async () => {
    await open()
    for (const tab of host.querySelectorAll<HTMLElement>('[role=tab]')) {
      await run(() => tab.click())
      expect(tab.getAttribute('aria-selected')).toBe('true')
      expect(host.querySelector('[role=tabpanel]')?.children).not.toHaveLength(
        0,
      )
    }
    // The export tab draws a chip for every item on the bar, plus the edge.
    const { games, headlines, stocks } = DEFAULT_STUDIO_STATE
    expect(host.querySelectorAll('[aria-label="Chips"] figure')).toHaveLength(
      games.length + headlines.length + stocks.length + 1,
    )
  })

  it('is only the stage when popped out', async () => {
    await open('/studio?stage=1&channel=shot-2')
    expect(host.querySelector('header')).toBeNull()
    expect(host.querySelector('[role=tab]')).toBeNull()
    expect(host.querySelector('button')).toBeNull()
    expect(host.querySelector('[data-stage=clean]')).not.toBeNull()
    expect(new URL(bar().src).searchParams.get('channel')).toBe('shot-2')
  })

  it('opens a shared link and keeps the saved setup until an edit', async () => {
    const shared = STUDIO_PRESETS[1].state
    await open('/studio#s=' + encodeStateToHash(shared))
    expect(new URL(bar().src).searchParams.get('theme')).toBe(
      'tokyo-night-dark',
    )
    expect(host.querySelectorAll('article')).toHaveLength(0)
    expect(window.localStorage.getItem('scrollr:studio:v1')).toBeNull()
    expect(window.location.hash).not.toBe('')
  })

  it('sends a score cue to the bar and saves it', async () => {
    vi.useFakeTimers()
    await open()
    const sent = watchBar()
    const [game] = DEFAULT_STUDIO_STATE.games
    await click(`${game.homeName} plus 7`)
    expect(sent().type).toBe('scrollr-studio:sync')
    expect(sent().dashboard.data.sports[0].home_team_score).toBe(
      game.homeScore + 7,
    )
    await run(() => vi.advanceTimersByTime(300))
    expect(loadStudioState().games[0].homeScore).toBe(game.homeScore + 7)
  })

  it('holds a delayed cue for three seconds', async () => {
    vi.useFakeTimers()
    await open()
    const [game] = DEFAULT_STUDIO_STATE.games
    const away = () =>
      host.querySelector<HTMLInputElement>('[aria-label="Away score"]')?.value
    await click('3s delay')
    // Away trails 27 to 28, so the quick cue scores for them.
    await click('Quick Score Flash')
    await run(() => vi.advanceTimersByTime(2900))
    expect(away()).toBe(String(game.awayScore))
    await run(() => vi.advanceTimersByTime(200))
    expect(away()).toBe(String(game.awayScore + 3))
  })

  it('enters and leaves Clean Stage from the keyboard', async () => {
    await open()
    const key = (name: string, target: EventTarget = document.body) =>
      run(() =>
        target.dispatchEvent(
          new KeyboardEvent('keydown', { key: name, bubbles: true }),
        ),
      )
    const frame = bar()
    await key('f', host.querySelector('input')!)
    expect(host.querySelector('[data-stage=clean]')).toBeNull()
    await key('f')
    expect(host.querySelector('[data-stage=clean]')).not.toBeNull()
    // The bar is the same element, so the ticker never restarts.
    expect(bar()).toBe(frame)
    await key('Escape')
    expect(host.querySelector('[data-stage=clean]')).toBeNull()
  })

  it('loads a preset without changing the shot, and can undo it', async () => {
    await open()
    await click('Chroma green')
    await click('Market Open')
    expect(host.querySelectorAll('article')).toHaveLength(0)
    expect(
      host.querySelector('[data-backdrop]')?.getAttribute('data-backdrop'),
    ).toBe('chroma-green')
    await click('Undo')
    expect(host.querySelectorAll('article')).toHaveLength(
      DEFAULT_STUDIO_STATE.games.length,
    )
  })
})

describe('studio actions', () => {
  it('ticks prices into states the engine can still reopen', () => {
    let state = STUDIO_PRESETS[1].state
    for (let i = 0; i < 200; i++) state = tickMarkets(state)
    expect(parsePresetJson(serializePresetJson(state))).toEqual(state)
    expect(state.stocks.map((s) => s.price)).not.toEqual(
      STUDIO_PRESETS[1].state.stocks.map((s) => s.price),
    )
  })

  it('has no quick cue without a live game', () => {
    expect(quickFlashTarget({ ...DEFAULT_STUDIO_STATE, games: [] })).toBeNull()
  })

  it('carries a weather alert through a save and onto the bar', () => {
    const state = structuredClone(DEFAULT_STUDIO_STATE)
    state.weatherCities[0].alert = 'Storm watch'
    const reopened = parsePresetJson(serializePresetJson(state))
    expect(reopened?.weatherCities[0].alert).toBe('Storm watch')
    expect(
      buildStudioSyncMessage(reopened!).weatherCities[0].weather,
    ).toMatchObject({ alert: 'Storm watch' })
    expect(
      buildStudioSyncMessage(DEFAULT_STUDIO_STATE).weatherCities[0].weather,
    ).not.toHaveProperty('alert')
  })
})
