// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import FoundingCounterPill from './FoundingCounterPill'
import type {
  FoundingCounterPillProps,
  FoundingSlotsStatus,
} from './FoundingCounterPill'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const OPEN: FoundingSlotsStatus = {
  claimed: 700,
  cap: 1000,
  remaining: 300,
  open: true,
  cutoff_at: '2027-02-01T00:00:00Z',
}
const FULL: FoundingSlotsStatus = {
  ...OPEN,
  claimed: 1000,
  remaining: 0,
  open: false,
}
const PAST_CUTOFF: FoundingSlotsStatus = { ...OPEN, open: false }

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  }
}

/** Mount with a stubbed fetch and wait for the request to settle. */
async function mountWithFetch(
  fetchMock: ReturnType<typeof vi.fn>,
  props: Parameters<typeof FoundingCounterPill>[0] = {},
) {
  vi.stubGlobal('fetch', fetchMock)
  const container = document.createElement('div')
  const root = createRoot(container)
  await act(() => {
    root.render(<FoundingCounterPill apiUrl="https://api.test" {...props} />)
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return { container, root }
}

/** Mount once, then re-render with new props as often as needed. */
function mountPill() {
  const container = document.createElement('div')
  const root = createRoot(container)
  return {
    container,
    render: (props: FoundingCounterPillProps) =>
      act(() => {
        root.render(<FoundingCounterPill {...props} />)
      }),
    unmount: () =>
      act(() => {
        root.unmount()
      }),
  }
}

/** A fetch whose answers the test hands out, per URL, when it chooses. */
function deferredFetch() {
  const waiting = new Map<string, (response: unknown) => void>()
  const fetchMock = vi.fn(
    (url: string, _init?: { signal?: AbortSignal }) =>
      new Promise((resolve) => {
        waiting.set(url, resolve)
      }),
  )
  vi.stubGlobal('fetch', fetchMock)
  const answer = (url: string, body: unknown) =>
    act(async () => {
      waiting.get(url)?.(jsonResponse(body))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  return { fetchMock, answer }
}

const BEFORE_CUTOFF = new Date('2026-12-17T12:00:00Z')
const AFTER_CUTOFF = new Date('2027-02-01T00:00:05Z')
const A_URL = 'https://a.test/founding-slots'
const B_URL = 'https://b.test/founding-slots'
const LATER: FoundingSlotsStatus = { ...OPEN, claimed: 800, remaining: 200 }

describe('FoundingCounterPill', () => {
  // Only the date is frozen here (well before the cutoff); timers stay real.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(BEFORE_CUTOFF)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('shows claimed, cap and spots left while founding is open', () => {
    const html = renderToStaticMarkup(
      <FoundingCounterPill initialStatus={OPEN} />,
    )
    expect(html).toContain('700 / 1,000 Founding Spots Claimed')
    expect(html).toContain('300 left')
    expect(html).toContain('data-state="open"')
  })

  it('formats large counts with thousands separators', () => {
    const html = renderToStaticMarkup(
      <FoundingCounterPill
        initialStatus={{ ...OPEN, claimed: 1250, cap: 5000, remaining: 3750 }}
      />,
    )
    expect(html).toContain('1,250 / 5,000 Founding Spots Claimed')
    expect(html).toContain('3,750 left')
  })

  it('does not fetch when a status is passed in', async () => {
    const fetchMock = vi.fn()
    const { container, root } = await mountWithFetch(fetchMock, {
      initialStatus: OPEN,
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(container.textContent).toContain('300 left')
    await act(() => root.unmount())
  })

  it('treats an explicit null status as unavailable: no pill, no fetch', async () => {
    const fetchMock = vi.fn()
    const { container, root } = await mountWithFetch(fetchMock, {
      initialStatus: null,
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(container.innerHTML).toBe('')
    await act(() => root.unmount())
  })

  it('fetches the public counter and renders what it returns', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(OPEN))
    const { container, root } = await mountWithFetch(fetchMock, {
      apiUrl: 'https://api.test/',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.test/founding-slots')
    expect(container.textContent).toContain(
      '700 / 1,000 Founding Spots Claimed',
    )
    expect(container.textContent).toContain('300 left')
    await act(() => root.unmount())
  })

  it('shows no numbers before the count has loaded', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    )
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(() => {
      root.render(<FoundingCounterPill apiUrl="https://api.test" />)
    })
    expect(container.textContent).toBe('')
    expect(container.querySelector('[aria-hidden="true"]')).not.toBeNull()
    await act(() => root.unmount())
  })

  it('renders nothing when the network request fails', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValue(new TypeError('Failed to fetch'))
    const { container, root } = await mountWithFetch(fetchMock)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(container.innerHTML).toBe('')
    await act(() => root.unmount())
  })

  it('renders nothing on a 503 and ignores the error body', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        jsonResponse({ error: 'founding slots unavailable' }, 503),
      )
    const { container, root } = await mountWithFetch(fetchMock)
    expect(container.innerHTML).toBe('')
    await act(() => root.unmount())
  })

  it('renders nothing when the body is not the promised shape', async () => {
    for (const body of [
      null,
      {},
      [],
      { ...OPEN, claimed: '700' },
      { ...OPEN, remaining: -1 },
      { ...OPEN, open: 'true' },
      { ...OPEN, cap: 0 },
      // Counts must be whole numbers a browser can hold exactly.
      { ...OPEN, claimed: 700.5, remaining: 299.5 },
      { ...OPEN, cap: 2 ** 53, remaining: 2 ** 53 - 700 },
      // remaining must be max(0, cap - claimed).
      { ...OPEN, remaining: 299 },
      { ...OPEN, remaining: 301 },
      { ...OPEN, claimed: 1200, remaining: 300, open: false },
      { ...OPEN, claimed: 1200, remaining: -200, open: false },
      // cutoff_at must be a real timestamp.
      { claimed: 700, cap: 1000, remaining: 300, open: true },
      { ...OPEN, cutoff_at: 'soon' },
      { ...OPEN, cutoff_at: '' },
      { ...OPEN, cutoff_at: 1801440000 },
      { ...OPEN, cutoff_at: null },
    ]) {
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse(body))
      const { container, root } = await mountWithFetch(fetchMock)
      expect(container.innerHTML).toBe('')
      await act(() => root.unmount())
    }
  })

  it('accepts an over-claimed count as full, with nothing left', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        ...OPEN,
        claimed: 1003,
        remaining: 0,
        open: false,
      }),
    )
    const { container, root } = await mountWithFetch(fetchMock)
    expect(container.querySelector('[data-state="closed"]')).not.toBeNull()
    expect(container.textContent).toBe('All 1,000 Founding Spots Claimed')
    await act(() => root.unmount())
  })

  it('shows a closed pill, with no "left" count, when every spot is claimed', () => {
    const html = renderToStaticMarkup(
      <FoundingCounterPill initialStatus={FULL} />,
    )
    expect(html).toContain('data-state="closed"')
    expect(html).toContain('All 1,000 Founding Spots Claimed')
    expect(html).not.toContain('left')
  })

  it('shows a closed pill when the cutoff has passed with spots unclaimed', () => {
    const html = renderToStaticMarkup(
      <FoundingCounterPill initialStatus={PAST_CUTOFF} />,
    )
    expect(html).toContain('data-state="closed"')
    expect(html).toContain('Founding Spots Closed')
    expect(html).not.toContain('left')
    expect(html).not.toContain('700 / 1,000')
  })

  it('treats open with zero remaining as closed', () => {
    const html = renderToStaticMarkup(
      <FoundingCounterPill
        initialStatus={{ ...OPEN, claimed: 1000, remaining: 0 }}
      />,
    )
    expect(html).toContain('data-state="closed"')
    expect(html).not.toContain('left')
  })

  it('hides cleanly once closed when hideWhenClosed is set', () => {
    for (const status of [FULL, PAST_CUTOFF]) {
      expect(
        renderToStaticMarkup(
          <FoundingCounterPill initialStatus={status} hideWhenClosed />,
        ),
      ).toBe('')
    }
    expect(
      renderToStaticMarkup(
        <FoundingCounterPill initialStatus={OPEN} hideWhenClosed />,
      ),
    ).toContain('300 left')
  })

  it('never runs a countdown: no ticking interval, no time-left copy', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(OPEN))
    const { container, root } = await mountWithFetch(fetchMock)
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(container.textContent).not.toMatch(
      /\b(days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|ends in|hurry)\b/i,
    )
    await act(() => root.unmount())
  })

  it('passes className through to the pill', () => {
    const html = renderToStaticMarkup(
      <FoundingCounterPill initialStatus={OPEN} className="mt-6" />,
    )
    expect(html).toMatch(/class="[^"]*\bmt-6\b[^"]*"/)
  })

  it('does not update after unmounting mid-request', async () => {
    let resolveFetch: (value: unknown) => void = () => {}
    const fetchMock = vi.fn(
      (_url: string, _init?: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          resolveFetch = resolve
        }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(() => {
      root.render(<FoundingCounterPill apiUrl="https://api.test" />)
    })
    const signal = fetchMock.mock.calls[0][1]?.signal
    await act(() => root.unmount())
    expect(signal?.aborted).toBe(true)
    await act(async () => {
      resolveFetch(jsonResponse(OPEN))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(container.innerHTML).toBe('')
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('drops the old count at once when apiUrl changes', async () => {
    const { fetchMock, answer } = deferredFetch()
    const view = mountPill()
    await view.render({ apiUrl: 'https://a.test' })
    await answer(A_URL, OPEN)
    expect(view.container.textContent).toContain('700 / 1,000')

    await view.render({ apiUrl: 'https://b.test' })
    // Before b.test has answered: a.test's numbers are already gone.
    expect(view.container.textContent).toBe('')
    expect(
      view.container.querySelector('[data-state="loading"]'),
    ).not.toBeNull()
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([A_URL, B_URL])

    await answer(B_URL, LATER)
    expect(view.container.textContent).toContain(
      '800 / 1,000 Founding Spots Claimed',
    )
    expect(view.container.textContent).toContain('200 left')
    expect(view.container.textContent).not.toContain('700')
    await view.unmount()
  })

  it('ignores a late answer from the previous apiUrl', async () => {
    const { fetchMock, answer } = deferredFetch()
    const view = mountPill()
    await view.render({ apiUrl: 'https://a.test' })
    await view.render({ apiUrl: 'https://b.test' })
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(false)

    await answer(B_URL, LATER)
    await answer(A_URL, OPEN)
    expect(view.container.textContent).toContain('800 / 1,000')
    expect(view.container.textContent).not.toContain('700')
    await view.unmount()
  })

  it('holds its space, with no numbers, when a passed-in status is withdrawn', async () => {
    const { fetchMock, answer } = deferredFetch()
    const view = mountPill()
    await view.render({ apiUrl: 'https://a.test', initialStatus: OPEN })
    expect(view.container.textContent).toContain('700 / 1,000')
    expect(fetchMock).not.toHaveBeenCalled()

    await view.render({ apiUrl: 'https://a.test' })
    expect(view.container.textContent).toBe('')
    expect(
      view.container.querySelector('[data-state="loading"]'),
    ).not.toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await answer(A_URL, LATER)
    expect(view.container.textContent).toContain('800 / 1,000')
    await view.unmount()
  })

  it('does not bring back an earlier fetched count after a passed-in status', async () => {
    const { fetchMock, answer } = deferredFetch()
    const view = mountPill()
    await view.render({ apiUrl: 'https://a.test' })
    await answer(A_URL, OPEN)
    expect(view.container.textContent).toContain('700 / 1,000')

    await view.render({ apiUrl: 'https://a.test', initialStatus: FULL })
    expect(view.container.textContent).toBe('All 1,000 Founding Spots Claimed')

    // Same URL as the first fetch, but that answer is not reused.
    await view.render({ apiUrl: 'https://a.test' })
    expect(view.container.textContent).toBe('')
    expect(fetchMock).toHaveBeenCalledTimes(2)

    await answer(A_URL, LATER)
    expect(view.container.textContent).toContain('800 / 1,000')
    await view.unmount()
  })

  it('closes a fetched count on return to the tab after the cutoff', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(OPEN))
    const { container, root } = await mountWithFetch(fetchMock)
    expect(container.querySelector('[data-state="open"]')).not.toBeNull()

    vi.setSystemTime(AFTER_CUTOFF)
    await act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(container.querySelector('[data-state="closed"]')).not.toBeNull()
    expect(container.textContent).toBe('Founding Spots Closed')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(() => root.unmount())
  })
})

// Every timer is under the test's control here, so nothing is awaited:
// renders and clock moves are flushed synchronously.
describe('FoundingCounterPill at the cutoff', () => {
  const DAY = 86_400_000
  const state = (container: HTMLElement) =>
    container.firstElementChild?.getAttribute('data-state') ?? null
  const advance = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms)
    })

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('closes the moment cutoff_at passes, with no reload', () => {
    vi.setSystemTime(new Date('2027-01-31T23:59:00Z'))
    const view = mountPill()
    view.render({ initialStatus: OPEN })
    expect(state(view.container)).toBe('open')
    expect(view.container.textContent).toContain('300 left')

    advance(59_000)
    expect(state(view.container)).toBe('open')

    advance(1_000)
    expect(state(view.container)).toBe('closed')
    expect(view.container.textContent).toBe('Founding Spots Closed')
    expect(vi.getTimerCount()).toBe(0)
    view.unmount()
  })

  it('hides at the cutoff instead when hideWhenClosed is set', () => {
    vi.setSystemTime(new Date('2027-01-31T23:59:00Z'))
    const view = mountPill()
    view.render({ initialStatus: OPEN, hideWhenClosed: true })
    expect(state(view.container)).toBe('open')

    advance(60_000)
    expect(view.container.innerHTML).toBe('')
    view.unmount()
  })

  it('waits out a cutoff further away than one timer can hold', () => {
    // 45.5 days to go; a single timer covers about 23.
    vi.setSystemTime(BEFORE_CUTOFF)
    const view = mountPill()
    view.render({ initialStatus: OPEN })
    expect(vi.getTimerCount()).toBe(1)

    advance(25 * DAY)
    expect(state(view.container)).toBe('open')
    expect(vi.getTimerCount()).toBe(1)

    advance(20 * DAY)
    expect(state(view.container)).toBe('open')

    advance(DAY)
    expect(state(view.container)).toBe('closed')
    expect(vi.getTimerCount()).toBe(0)
    view.unmount()
  })

  it('closes on return to the tab when the timer slept through the cutoff', () => {
    vi.setSystemTime(new Date('2027-01-31T23:59:00Z'))
    const view = mountPill()
    view.render({ initialStatus: OPEN })
    expect(state(view.container)).toBe('open')

    // The clock moves on but the timer never fires, as in a suspended tab.
    vi.setSystemTime(AFTER_CUTOFF)
    expect(state(view.container)).toBe('open')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(state(view.container)).toBe('closed')
    expect(vi.getTimerCount()).toBe(0)
    view.unmount()
  })

  it('stays open on return to the tab before the cutoff', () => {
    vi.setSystemTime(new Date('2027-01-31T23:59:00Z'))
    const view = mountPill()
    view.render({ initialStatus: OPEN })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(state(view.container)).toBe('open')
    expect(vi.getTimerCount()).toBe(1)
    view.unmount()
  })

  it('shows closed straight after mounting when the cutoff is already behind', () => {
    vi.setSystemTime(AFTER_CUTOFF)
    const view = mountPill()
    view.render({ initialStatus: OPEN })
    expect(state(view.container)).toBe('closed')
    expect(view.container.textContent).not.toContain('left')
    expect(vi.getTimerCount()).toBe(0)
    view.unmount()
  })

  it('waits with one silent timer: no interval, no time shown, gone on unmount', () => {
    vi.setSystemTime(new Date('2027-01-31T23:00:00Z'))
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const view = mountPill()
    view.render({ initialStatus: OPEN })

    advance(30 * 60_000)
    expect(view.container.textContent).toBe(
      '700 / 1,000 Founding Spots Claimed300 left',
    )
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(1)

    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('arms no timer once founding is already closed', () => {
    vi.setSystemTime(BEFORE_CUTOFF)
    for (const status of [FULL, PAST_CUTOFF]) {
      const view = mountPill()
      view.render({ initialStatus: status })
      expect(state(view.container)).toBe('closed')
      expect(vi.getTimerCount()).toBe(0)
      view.unmount()
    }
  })
})
