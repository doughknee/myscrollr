// @vitest-environment jsdom

import { act, useCallback } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it } from 'vitest'
import { Bars, Loaded, useReport } from './ui'
import { AdminApiError } from '@/api/adminRequest'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function setup(scoped = false, cacheTime = 0, retainSnapshot = false) {
  const calls: Array<ReturnType<typeof deferred<string>>> = []
  let controls: { retry: () => void; cancel: () => void }
  function Probe({ period }: { period: number }) {
    const load = useCallback(() => {
      const d = deferred<string>()
      calls.push(d)
      return d.promise
    }, [period])
    const report = useReport(
      load,
      scoped ? String(period) : undefined,
      cacheTime,
      retainSnapshot,
    )
    controls = report
    return (
      <Loaded report={report} label="things">
        {(data) => <p>{data}</p>}
      </Loaded>
    )
  }
  const container = document.createElement('div')
  const root = createRoot(container)
  const render = (period: number) =>
    act(() => root.render(<Probe period={period} />))
  return {
    calls,
    container,
    render,
    retry: () => act(() => controls.retry()),
    cancel: () => act(() => controls.cancel()),
    /** The controls as this render handed them out, for a callback kept too long. */
    capture: () => controls,
  }
}

describe('useReport', () => {
  it('retains only a matching read-only snapshot after refresh failure and recovers on retry', async () => {
    const { calls, container, render, retry } = setup(true, 60_000, true)
    await render(1)
    await act(async () => calls[0].resolve('Windows users'))
    const snapshot = container.querySelector('p')
    await retry()
    expect(calls).toHaveLength(2)
    expect(container.querySelector('p')).toBe(snapshot)
    expect(container.querySelector('.opacity-50')).toBeNull()
    await act(async () => calls[1].reject(new Error('Connection lost')))
    expect(container.textContent).toContain('Windows users')
    expect(container.textContent).toContain('Showing the last loaded things')
    await retry()
    await act(async () => calls[2].resolve('Updated Windows users'))
    expect(container.textContent).toBe('Updated Windows users')
    await render(2)
    await act(async () => calls[3].reject(new Error('Unavailable')))
    expect(container.textContent).not.toContain('Windows users')
    expect(container.textContent).not.toContain('Showing the last loaded')
  })

  it('keeps the snapshot when a refresh is canceled and ignores its late result', async () => {
    const { calls, container, render, retry, cancel } = setup(
      true,
      60_000,
      true,
    )
    await render(1)
    await act(async () => calls[0].resolve('Saved'))
    await retry()
    await cancel()
    await act(async () => calls[1].resolve('Late result'))
    expect(container.textContent).toContain('Saved')
    expect(container.textContent).toContain('Loading canceled')
    expect(container.textContent).not.toContain('Late result')
  })

  it.each([401, 403])(
    'clears all snapshots after an access failure (%s)',
    async (status) => {
      const { calls, container, render, retry } = setup(true, 60_000, true)
      await render(1)
      await act(async () => calls[0].resolve('Windows users'))
      await render(2)
      await act(async () => calls[1].resolve('Mac users'))
      await retry()
      await act(async () =>
        calls[2].reject(new AdminApiError('Access denied', status)),
      )
      expect(container.textContent).not.toContain('Mac users')
      await render(1)
      expect(container.textContent).not.toContain('Windows users')
      expect(calls).toHaveLength(4)
    },
  )

  it('keeps the snapshot through repeated failures and drops the notice the moment a retry starts', async () => {
    const { calls, container, render, retry } = setup(true, 0, true)
    await render(1)
    await act(() => calls[0].resolve('Saved'))
    // The notice's live region is mounted before it has anything to say.
    const region = container.querySelector('[role="status"]:not(.sr-only)')!
    expect(region.textContent).toBe('')

    await retry()
    await act(() => calls[1].reject(new Error('Down')))
    expect(container.querySelector('p')?.textContent).toBe('Saved')
    expect(region.textContent).toContain('Showing the last loaded things')
    expect(region.textContent).toContain('Down')

    await retry()
    expect(container.querySelector('p')?.textContent).toBe('Saved')
    expect(region.textContent).toBe('')
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
    await act(() => calls[2].reject(new Error('Still down')))
    expect(container.querySelector('p')?.textContent).toBe('Saved')
    expect(region.textContent).toContain('Still down')
    expect(container.querySelector('[role="status"]:not(.sr-only)')).toBe(
      region,
    )

    await act(() => region.querySelector('button')!.click())
    await act(() => calls[3].resolve('Fresh'))
    expect(container.textContent).toBe('Fresh')
  })

  it('never lets a superseded refresh mark, fill or fail a newer population', async () => {
    const { calls, container, render, retry } = setup(true, 0, true)
    await render(1)
    await act(() => calls[0].resolve('Windows users'))
    await retry()
    // Population 1 is mid-refresh when the reader switches away.
    await render(2)
    expect(container.textContent).not.toContain('Windows users')
    expect(container.textContent).toContain('Loading things')
    await act(() => calls[1].reject(new Error('Old refresh failed')))
    expect(container.textContent).not.toContain('Old refresh failed')
    expect(container.textContent).not.toContain('Showing the last loaded')
    expect(container.textContent).toContain('Loading things')
    await act(() => calls[2].resolve('Mac users'))
    expect(container.textContent).toBe('Mac users')

    // Two switches before either answers: only the last request may land.
    await render(1)
    await render(2)
    expect(calls).toHaveLength(5)
    await act(() => calls[3].resolve('Late Windows users'))
    expect(container.textContent).not.toContain('Late Windows users')
    expect(container.textContent).not.toContain('Mac users')
    await act(() => calls[4].reject(new Error('Mac refresh failed')))
    // Leaving a population gives up its snapshot, so this is a plain failure.
    expect(container.textContent).toContain('Mac refresh failed')
    expect(container.textContent).toContain('Couldn’t load things')
    expect(container.textContent).not.toContain('Showing the last loaded')
    expect(container.textContent).not.toContain('users')
  })

  it('does not bring a stale snapshot back when its population is reopened', async () => {
    const { calls, container, render, retry } = setup(true, 60_000, true)
    await render(1)
    await act(() => calls[0].resolve('Windows users'))
    await retry()
    await act(() => calls[1].reject(new Error('Down')))
    expect(container.textContent).toContain('Windows users')
    await render(2)
    await act(() => calls[2].resolve('Mac users'))
    await render(1)
    // The failed refresh evicted population 1: it loads again, from nothing.
    expect(container.textContent).not.toContain('Windows users')
    expect(container.textContent).not.toContain('Mac users')
    expect(container.textContent).not.toContain('Showing the last loaded')
    expect(container.textContent).toContain('Loading things')
    expect(calls).toHaveLength(4)
  })

  it('does not serve a canceled refresh from cache when its population is reopened', async () => {
    const { calls, container, render, retry, cancel } = setup(
      true,
      60_000,
      true,
    )
    await render(1)
    await act(() => calls[0].resolve('Windows users'))
    await retry()
    await cancel()
    expect(container.textContent).toContain('Windows users')
    expect(container.textContent).toContain('Loading canceled')
    await render(2)
    await act(() => calls[2].resolve('Mac users'))
    await render(1)
    // Still inside the cache window, but the reader asked for a newer read.
    expect(container.textContent).not.toContain('Windows users')
    expect(container.textContent).toContain('Loading things')
    expect(calls).toHaveLength(4)
  })

  it('ignores a cancel kept from an earlier population: the newer request still lands', async () => {
    const { calls, container, render, capture } = setup(true, 0, true)
    await render(1)
    const stale = capture()
    await render(2)
    await act(() => stale.cancel())
    expect(container.textContent).not.toContain('Loading canceled')
    expect(container.textContent).toContain('Loading things')
    await act(() => calls[1].resolve('Mac users'))
    expect(container.textContent).toBe('Mac users')
  })

  it('ignores a cancel kept from an earlier refresh of the same population', async () => {
    const { calls, container, render, retry, capture } = setup(
      true,
      60_000,
      true,
    )
    await render(1)
    await act(() => calls[0].resolve('Windows users'))
    await retry()
    // Refresh A is in flight; its Cancel is still in someone's hand.
    const stale = capture()
    await retry()
    expect(calls).toHaveLength(3)
    await act(() => stale.cancel())
    expect(container.textContent).not.toContain('Loading canceled')
    expect(container.textContent).toContain('Updating things')
    // Refresh B was not aborted: its answer is the one on screen.
    await act(() => calls[2].resolve('Fresh Windows users'))
    expect(container.textContent).toBe('Fresh Windows users')
    await act(() => calls[1].resolve('Refresh A, too late'))
    expect(container.textContent).toBe('Fresh Windows users')
  })

  it('ignores a cancel kept across a switch away and back (A, B, A)', async () => {
    const { calls, container, render, capture } = setup(true, 0, true)
    await render(1)
    const stale = capture()
    await render(2)
    await render(1)
    expect(calls).toHaveLength(3)
    // Same population as the cancel was offered for, but a newer load.
    await act(() => stale.cancel())
    expect(container.textContent).not.toContain('Loading canceled')
    expect(container.textContent).toContain('Loading things')
    await act(() => calls[2].resolve('Windows users'))
    expect(container.textContent).toBe('Windows users')
  })

  it('still cancels the load a fresh cancel was offered for after a retry', async () => {
    const { calls, container, render, retry, cancel } = setup(
      true,
      60_000,
      true,
    )
    await render(1)
    await act(() => calls[0].resolve('Windows users'))
    await retry()
    await retry()
    await cancel()
    expect(container.textContent).toContain('Loading canceled')
    expect(container.textContent).toContain('Windows users')
    await act(() => calls[2].resolve('Arrived after the cancel'))
    expect(container.textContent).not.toContain('Arrived after the cancel')
  })

  it('offers a working cancel for a first load and for a load after a switch', async () => {
    const { calls, container, render, cancel } = setup(true, 0, true)
    await render(1)
    await cancel()
    expect(container.textContent).toContain('Loading canceled')
    await act(() => calls[0].resolve('Arrived after the cancel'))
    expect(container.textContent).not.toContain('Arrived after the cancel')
    await render(2)
    await cancel()
    expect(container.textContent).toContain('Loading canceled')
    await act(() => calls[1].resolve('Mac users, after the cancel'))
    expect(container.textContent).not.toContain('Mac users')
  })

  it('ignores a cancel that arrives after the answer', async () => {
    const { calls, container, render, retry, cancel } = setup(
      true,
      60_000,
      true,
    )
    await render(1)
    await act(() => calls[0].resolve('Windows users'))
    await retry()
    await act(() => calls[1].resolve('Fresh Windows users'))
    await cancel()
    expect(container.textContent).toBe('Fresh Windows users')
    // The fresh answer is still the cached one: reopening needs no request.
    await render(2)
    await act(() => calls[2].resolve('Mac users'))
    await render(1)
    expect(container.textContent).toBe('Fresh Windows users')
    expect(calls).toHaveLength(3)
  })

  it('reuses only the matching fresh population without another request', async () => {
    const { calls, container, render } = setup(true, 60_000)
    await render(1)
    await act(async () => calls[0].resolve('Windows users'))
    await render(2)
    expect(container.textContent).not.toContain('Windows users')
    await act(async () => calls[1].resolve('Mac users'))
    await render(1)
    expect(container.textContent).toContain('Windows users')
    expect(container.textContent).not.toContain('Mac users')
    expect(container.textContent).not.toContain('Updating things')
    expect(calls).toHaveLength(2)
  })
  it('clears data for a different population while ignoring a superseded result', async () => {
    const { calls, container, render } = setup(true)
    await render(1)
    await act(async () => calls[0].resolve('Windows users'))
    await render(2)
    expect(container.textContent).not.toContain('Windows users')
    expect(container.textContent).toContain('Loading things')
    await render(3)
    await act(async () => calls[1].resolve('Mac users'))
    expect(container.textContent).not.toContain('Mac users')
    await act(async () => calls[2].resolve('Linux users'))
    expect(container.textContent).toBe('Linux users')
  })
  it('keeps the previous data dimmed during a reload, then replaces it', async () => {
    const { calls, container, render } = setup()
    await render(1)
    expect(container.textContent).toContain('Loading things')
    await act(async () => calls[0].resolve('old'))
    expect(container.textContent).toBe('old')

    await render(2)
    expect(container.textContent).toContain('old')
    expect(container.textContent).toContain('Updating things')
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
    expect(container.querySelector('.opacity-50')?.textContent).toBe('old')

    await act(async () => calls[1].resolve('new'))
    expect(container.textContent).toBe('new')
    expect(container.querySelector('[aria-busy]')).toBeNull()
  })

  it('replaces the view with the error and Retry when a reload fails', async () => {
    const { calls, container, render } = setup()
    await render(1)
    await act(async () => calls[0].resolve('old'))
    await render(2)
    await act(async () => calls[1].reject(new Error('boom')))
    expect(container.textContent).toContain('boom')
    expect(container.textContent).not.toContain('old')
    const retry = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent.includes('Retry'),
    )!
    await act(() => {
      retry.click()
    })
    expect(calls).toHaveLength(3)
    await act(async () => calls[2].resolve('again'))
    expect(container.textContent).toBe('again')
  })
})

/**
 * Every admin page that can act on what it shows (Admins, Settings, System,
 * Overview) calls `useReport` without the opt-in. For them a figure that could
 * not be re-read must leave the screen: staff act on these numbers.
 */
describe('useReport without snapshot retention (the default)', () => {
  it('reports that it does not retain, so Loaded renders no stale state', async () => {
    const { calls, container, render } = setup(true, 60_000)
    await render(1)
    await act(() => calls[0].resolve('Windows users'))
    expect(container.querySelector('[role="status"]')).toBeNull()
    expect(container.textContent).toBe('Windows users')
  })

  it.each([0, 60_000])(
    'fails closed on a failed refresh and never brings the figures back (cache %s ms)',
    async (cacheTime) => {
      const { calls, container, render, retry } = setup(true, cacheTime)
      await render(1)
      await act(() => calls[0].resolve('Windows users'))
      await retry()
      expect(container.textContent).toContain('Updating things')
      await act(() => calls[1].reject(new Error('Connection lost')))
      expect(container.textContent).not.toContain('Windows users')
      expect(container.textContent).not.toContain('Showing the last loaded')
      expect(container.textContent).toContain('Couldn’t load things')
      expect(container.textContent).toContain('Connection lost')
      expect(container.querySelector('[role="alert"]')).not.toBeNull()
      // Leaving and reopening the population reads it again, from nothing.
      await render(2)
      await act(() => calls[2].resolve('Mac users'))
      await render(1)
      expect(container.textContent).not.toContain('Windows users')
      expect(container.textContent).toContain('Loading things')
      expect(calls).toHaveLength(4)
    },
  )

  it('fails closed when a refresh is canceled and ignores its late result', async () => {
    const { calls, container, render, retry, cancel } = setup()
    await render(1)
    await act(() => calls[0].resolve('old'))
    await retry()
    expect(container.textContent).toContain('old')
    await cancel()
    expect(container.textContent).not.toContain('old')
    expect(container.textContent).toContain('Loading canceled')
    await act(() => calls[1].resolve('late'))
    expect(container.textContent).not.toContain('late')
    const again = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent.includes('Retry'),
    )!
    await act(() => again.click())
    await act(() => calls[2].resolve('fresh'))
    expect(container.textContent).toBe('fresh')
  })
})

describe('Bars', () => {
  it('never gives a bar a negative width, however many buckets arrive', async () => {
    const buckets = Array.from({ length: 300 }, (_, i) => ({
      start: new Date(Date.UTC(2026, 0, 1, i)).toISOString(),
      end: new Date(Date.UTC(2026, 0, 1, i + 1)).toISOString(),
      value: i % 7,
    }))
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(() =>
      root.render(<Bars buckets={buckets} step="hour" label="Requests" />),
    )
    const widths = Array.from(container.querySelectorAll('rect'), (r) =>
      Number(r.getAttribute('width')),
    )
    expect(widths).toHaveLength(300)
    expect(Math.min(...widths)).toBeGreaterThan(0)
    await act(() => root.unmount())
  })
})
