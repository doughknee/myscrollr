// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AnalyticsRefreshStatus,
  refreshStateOf,
} from './AnalyticsRefreshStatus'
import { REPORT_CANCELED } from './ui'
import type { TrackedReport } from './AnalyticsRefreshStatus'
import type { Report } from './ui'
import type { Root } from 'react-dom/client'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const settled: Report<unknown> = { data: {}, error: null, loading: false }
const tracked = (
  label: string,
  patch: Partial<Report<unknown>> = {},
): TrackedReport => ({
  label,
  report: { ...settled, retry: vi.fn(), cancel: vi.fn(), ...patch },
})
const refreshing = { loading: true, refreshing: true }

let root: Root | undefined
afterEach(async () => {
  await act(() => root?.unmount())
  root = undefined
  document.body.innerHTML = ''
})

async function mount(reports: Array<TrackedReport>, restoreFocus = vi.fn()) {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const render = (next: Array<TrackedReport>) =>
    act(() =>
      root!.render(
        <AnalyticsRefreshStatus reports={next} restoreFocus={restoreFocus} />,
      ),
    )
  await render(reports)
  const status = host.querySelector<HTMLElement>('.analytics-refresh-status')!
  return {
    status,
    live: status.querySelector('[role="status"]')!,
    button: () => status.querySelector('button'),
    render,
    restoreFocus,
  }
}

describe('refreshStateOf', () => {
  it('is idle when every report on screen is settled', () => {
    expect(refreshStateOf([tracked('Accounts'), tracked('Website')])).toEqual({
      kind: 'idle',
    })
  })

  it('ignores a report with nothing on screen: it has its own loading and error panel', () => {
    expect(
      refreshStateOf([
        tracked('Accounts', { data: null, loading: true }),
        tracked('Website', { data: null, error: 'Unavailable' }),
      ]),
    ).toEqual({ kind: 'idle' })
  })

  it('reports a refresh, and a slow one once any report is slow', () => {
    const quick = tracked('Accounts', refreshing)
    expect(refreshStateOf([quick, tracked('Website')])).toEqual({
      kind: 'refreshing',
      slow: false,
      reports: [quick],
    })
    const slow = tracked('Website', { ...refreshing, slow: true })
    expect(refreshStateOf([quick, slow])).toMatchObject({
      kind: 'refreshing',
      slow: true,
      reports: [quick, slow],
    })
  })

  it('waits for every refresh to finish before calling the view stale', () => {
    expect(
      refreshStateOf([
        tracked('Accounts', { error: 'Connection lost' }),
        tracked('Website', refreshing),
      ]),
    ).toMatchObject({ kind: 'refreshing' })
  })

  it('names each failed report with its reason, grouping a shared one', () => {
    expect(
      refreshStateOf([
        tracked('Accounts', { error: 'Connection lost' }),
        tracked('Website', { error: 'Connection lost' }),
        tracked('Return visits', { error: 'Timed out' }),
        tracked('Untouched'),
      ]),
    ).toMatchObject({
      kind: 'stale',
      canceled: false,
      detail: 'Accounts, Website: Connection lost · Return visits: Timed out',
    })
  })

  it('leaves the name off when the view has one report', () => {
    expect(
      refreshStateOf([tracked('Revenue', { error: 'Service unavailable' })]),
    ).toMatchObject({ kind: 'stale', detail: 'Service unavailable' })
  })

  it('tells a cancel from a failure, and a mix of the two is a failure', () => {
    const canceled = tracked('Accounts', { error: REPORT_CANCELED })
    expect(refreshStateOf([canceled])).toMatchObject({
      kind: 'stale',
      canceled: true,
      detail: '',
    })
    expect(
      refreshStateOf([canceled, tracked('Website', { error: 'Timed out' })]),
    ).toMatchObject({ kind: 'stale', canceled: false })
  })

  it('names the reports a cancel stopped when the view has others it did not', () => {
    const accounts = tracked('Accounts', { error: REPORT_CANCELED })
    const visits = tracked('Return visits', { error: REPORT_CANCELED })
    expect(
      refreshStateOf([accounts, tracked('Website'), visits]),
    ).toMatchObject({
      kind: 'stale',
      canceled: true,
      detail: 'Accounts, Return visits',
    })
    // Every report on the view was stopped: nothing to single out.
    expect(refreshStateOf([accounts, visits])).toMatchObject({
      kind: 'stale',
      canceled: true,
      detail: '',
    })
  })

  it('never shows the cancel sentinel beside a real failure reason', () => {
    expect(
      refreshStateOf([
        tracked('Accounts', { error: 'Timed out' }),
        tracked('Website', { error: REPORT_CANCELED }),
        tracked('Return visits', { error: REPORT_CANCELED }),
      ]),
    ).toMatchObject({
      kind: 'stale',
      canceled: false,
      detail: 'Accounts: Timed out · Website, Return visits: canceled',
    })
  })
})

describe('AnalyticsRefreshStatus', () => {
  it('keeps one live region mounted through every state, empty while idle', async () => {
    const { status, live, button, render } = await mount([tracked('Revenue')])
    expect(status.dataset.state).toBe('idle')
    expect(live.textContent).toBe('')
    expect(button()).toBeNull()

    await render([tracked('Revenue', refreshing)])
    expect(status.dataset.state).toBe('refreshing')
    expect(live.textContent).toBe('Refreshing…')
    expect(button()).toBeNull()

    await render([tracked('Revenue', { error: 'Service unavailable' })])
    expect(status.dataset.state).toBe('stale')
    expect(live.textContent).toBe(
      'Refresh failed. Showing saved results. Service unavailable',
    )

    await render([tracked('Revenue')])
    expect(status.dataset.state).toBe('idle')
    expect(live.textContent).toBe('')
    // Same nodes throughout: a region swapped in with its text is not announced.
    expect(document.querySelector('.analytics-refresh-status')).toBe(status)
    expect(status.querySelector('[role="status"]')).toBe(live)
  })

  it('keeps the action beside the live region, not inside it', async () => {
    const { live, button } = await mount([
      tracked('Revenue', { error: 'Service unavailable' }),
    ])
    expect(button()!.textContent).toBe('Retry')
    expect(live.contains(button())).toBe(false)
  })

  it('retries only the reports that failed', async () => {
    const failed = tracked('Accounts', { error: 'Connection lost' })
    const fine = tracked('Website')
    const { button, restoreFocus } = await mount([failed, fine])
    await act(() => button()!.click())
    expect(failed.report.retry).toHaveBeenCalledTimes(1)
    expect(fine.report.retry).not.toHaveBeenCalled()
    expect(restoreFocus).toHaveBeenCalledTimes(1)
  })

  it('offers Cancel only once a refresh is slow, and cancels what is in flight', async () => {
    const quick = tracked('Accounts', refreshing)
    const fine = tracked('Website')
    const { live, button, render, restoreFocus } = await mount([quick, fine])
    expect(button()).toBeNull()

    const slow = tracked('Accounts', { ...refreshing, slow: true })
    await render([slow, fine])
    expect(live.textContent).toBe('Still refreshing…')
    expect(button()!.textContent).toBe('Cancel')
    await act(() => button()!.click())
    expect(slow.report.cancel).toHaveBeenCalledTimes(1)
    expect(fine.report.cancel).not.toHaveBeenCalled()
    expect(restoreFocus).toHaveBeenCalledTimes(1)
  })

  it('keeps focus on the action when a slow refresh fails under it', async () => {
    const { button, render, restoreFocus } = await mount([
      tracked('Revenue', { ...refreshing, slow: true }),
    ])
    const cancel = button()!
    cancel.focus()
    await render([tracked('Revenue', { error: 'Service unavailable' })])
    // Retry is a new button (the old one must not slide into its place), and
    // focus is carried onto it rather than dropped or sent to the heading.
    expect(button()).not.toBe(cancel)
    expect(button()!.textContent).toBe('Retry')
    expect(document.activeElement).toBe(button())
    expect(restoreFocus).not.toHaveBeenCalled()
  })

  it('hands focus back when the focused action leaves on its own', async () => {
    const { button, render, restoreFocus } = await mount([
      tracked('Revenue', { ...refreshing, slow: true }),
    ])
    button()!.focus()
    // The slow refresh answers before Cancel is used.
    await render([tracked('Revenue')])
    expect(button()).toBeNull()
    expect(restoreFocus).toHaveBeenCalledTimes(1)
  })

  it('leaves focus alone when the reader has moved on', async () => {
    const elsewhere = document.createElement('button')
    document.body.append(elsewhere)
    const { button, render, restoreFocus } = await mount([
      tracked('Revenue', { ...refreshing, slow: true }),
    ])
    button()!.focus()
    elsewhere.focus()
    await render([tracked('Revenue')])
    expect(restoreFocus).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(elsewhere)
  })

  it('says a canceled refresh was canceled, with Retry and no invented reason', async () => {
    const { live, button } = await mount([
      tracked('Revenue', { error: REPORT_CANCELED }),
    ])
    expect(live.textContent).toBe('Refresh canceled. Showing saved results.')
    expect(button()!.textContent).toBe('Retry')
  })

  it('keeps the stopped report named, and the sentinel out, on a partial cancel', async () => {
    const { live, render } = await mount([
      tracked('Accounts'),
      tracked('Website', { error: REPORT_CANCELED }),
    ])
    expect(live.textContent).toBe(
      'Refresh canceled. Showing saved results. Website',
    )
    await render([
      tracked('Accounts', { error: 'Timed out' }),
      tracked('Website', { error: REPORT_CANCELED }),
    ])
    expect(live.textContent).toBe(
      'Refresh failed. Showing saved results. Accounts: Timed out · Website: canceled',
    )
    expect(live.textContent).not.toContain(REPORT_CANCELED)
  })
})
