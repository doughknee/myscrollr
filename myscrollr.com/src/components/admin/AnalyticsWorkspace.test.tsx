// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AnalyticsPage from './AnalyticsPage'
import {
  audience,
  desktop,
  revenue,
  signup,
  support,
  website,
} from './dashboardFixtures'
import type { Root } from 'react-dom/client'
import { parseFilter, parsePeriod, parseView } from '@/lib/adminFormat'
import * as reports from '@/api/adminDashboard'
import * as analytics from '@/api/adminAnalytics'

vi.mock('@/hooks/useGetToken', () => {
  const token = () => Promise.resolve(null)
  return { useGetToken: () => token }
})
vi.mock('@/api/adminDashboard', () => ({
  loadAudience: vi.fn(),
  loadDesktopUsage: vi.fn(),
  loadRevenue: vi.fn(),
  loadWebsite: vi.fn(),
  loadSupportSummary: vi.fn(),
}))
vi.mock('@/api/adminAnalytics', () => ({
  loadWeek1Return: vi.fn(),
  loadSignupAnalytics: vi.fn(),
}))

let root: Root
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  vi.mocked(reports.loadAudience).mockResolvedValue(audience)
  vi.mocked(reports.loadDesktopUsage).mockResolvedValue(desktop)
  vi.mocked(reports.loadRevenue).mockResolvedValue(revenue)
  vi.mocked(reports.loadWebsite).mockResolvedValue(website)
  vi.mocked(reports.loadSupportSummary).mockResolvedValue(support)
  vi.mocked(analytics.loadWeek1Return).mockResolvedValue({
    generated_at: '2026-10-20T00:00:00Z',
    definition: 'Sample weekly cohorts.',
    cohorts: [],
  })
  vi.mocked(analytics.loadSignupAnalytics).mockResolvedValue(signup)
})
afterEach(async () => {
  vi.useRealTimers()
  await act(() => root.unmount())
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

async function mount() {
  const rootRoute = createRootRoute({ component: Outlet })
  const admin = createRoute({
    getParentRoute: () => rootRoute,
    path: 'admin',
    component: Outlet,
  })
  const route = createRoute({
    getParentRoute: () => admin,
    path: 'analytics',
    validateSearch: (s: Record<string, unknown>) => ({
      period: parsePeriod(s.period),
      view: parseView(s.view),
      os: parseFilter(s.os),
      version: parseFilter(s.version),
      plan: parseFilter(s.plan),
    }),
    component: AnalyticsPage,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([admin.addChildren([route])]),
    history: createMemoryHistory({
      initialEntries: ['/admin/analytics?period=7d&view=growth'],
    }),
  })
  await router.load()
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(() => root.render(<RouterProvider router={router} />))
  return host
}

const refreshButton = (host: HTMLElement) =>
  Array.from(host.querySelectorAll<HTMLButtonElement>('nav button')).find(
    (b) => b.textContent === 'Refresh',
  )!
const periodButton = (host: HTMLElement, label: string) =>
  Array.from(
    host.querySelectorAll<HTMLButtonElement>(
      '[aria-label="Time window"] button',
    ),
  ).find((b) => b.textContent === label)!
function refreshStatus(host: HTMLElement) {
  const status = host.querySelector<HTMLElement>('.analytics-refresh-status')!
  return { status, live: status.querySelector('[role="status"]')! }
}

describe('Analytics report isolation', () => {
  it('keeps a failed refresh readable in place, says so under the command bar and retries only the failed report', async () => {
    const host = await mount()
    const chart = host.querySelector('#growth .analytics-chart')
    const verdict = host.querySelector('#growth .analytics-heading-actions')!
    const verdictText = verdict.textContent
    const { status, live } = refreshStatus(host)
    expect(status.dataset.state).toBe('idle')
    expect(live.textContent).toBe('')
    vi.mocked(reports.loadAudience).mockRejectedValueOnce(
      new Error('Connection lost'),
    )
    await act(() => refreshButton(host).click())
    // The figures are the same nodes: nothing was torn down and rebuilt.
    // (That nothing moves is a browser measurement; jsdom has no layout.)
    expect(host.querySelector('#growth .analytics-chart')).toBe(chart)
    expect(host.querySelector('#growth')!.textContent).toContain('183')
    expect(status.dataset.state).toBe('stale')
    expect(live.textContent).toContain('Refresh failed. Showing saved results.')
    expect(live.textContent).toContain('Accounts: Connection lost')
    // The verdict keeps its place; the notice does not take it over.
    expect(verdict.textContent).toBe(verdictText)
    expect(host.querySelector('#growth [role="status"]')).toBeNull()
    await act(() => status.querySelector('button')!.click())
    expect(document.activeElement).toBe(host.querySelector('#growth-heading'))
    expect(status.dataset.state).toBe('idle')
    expect(live.textContent).toBe('')
    expect(status.querySelector('button')).toBeNull()
    expect(host.querySelector('#growth .analytics-chart')).toBe(chart)
    // One live region for the whole cycle, mounted before it spoke.
    expect(refreshStatus(host)).toEqual({ status, live })
    expect(reports.loadAudience).toHaveBeenCalledTimes(3)
    expect(reports.loadWebsite).toHaveBeenCalledTimes(2)
    expect(reports.loadRevenue).toHaveBeenCalledTimes(1)
  })

  it('shows a refresh in the same slot, offers Cancel once it is slow and keeps the figures when canceled', async () => {
    const host = await mount()
    const chart = host.querySelector('#growth .analytics-chart')
    const { status, live } = refreshStatus(host)
    let finish!: (value: typeof audience) => void
    vi.mocked(reports.loadAudience).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await act(() => refreshButton(host).click())
    expect(status.dataset.state).toBe('refreshing')
    expect(live.textContent).toBe('Refreshing…')
    expect(status.querySelector('button')).toBeNull()
    await act(() => vi.advanceTimersByTime(3_000))
    expect(live.textContent).toBe('Still refreshing…')
    expect(status.querySelector('button')!.textContent).toBe('Cancel')
    await act(() => status.querySelector('button')!.click())
    expect(status.dataset.state).toBe('stale')
    // Only Accounts was still running: the notice says which report it means.
    expect(live.textContent).toBe(
      'Refresh canceled. Showing saved results. Accounts',
    )
    expect(status.querySelector('button')!.textContent).toBe('Retry')
    expect(host.querySelector('#growth .analytics-chart')).toBe(chart)
    expect(document.activeElement).toBe(host.querySelector('#growth-heading'))
    // The canceled request answers late: it must not land or clear the notice.
    await act(() => finish({ ...audience, total: 999_999, set_up: 999_999 }))
    expect(host.querySelector('#growth')!.textContent).not.toContain('999,999')
    expect(status.dataset.state).toBe('stale')
  })

  it('hands focus to the sticky Refresh, kept focusable, when the heading is scrolled out of view', async () => {
    const host = await mount()
    const { status } = refreshStatus(host)
    const refresh = refreshButton(host)
    const scrolledDown = () => {
      vi.spyOn(
        host.querySelector('#growth-heading')!,
        'getBoundingClientRect',
      ).mockReturnValue({ top: -400, bottom: -360 } as DOMRect)
      vi.spyOn(
        host.querySelector('.analytics-command-bar')!,
        'getBoundingClientRect',
      ).mockReturnValue({ top: 0, bottom: 64 } as DOMRect)
    }
    vi.mocked(reports.loadAudience).mockRejectedValueOnce(
      new Error('Connection lost'),
    )
    await act(() => refresh.click())
    scrolledDown()
    let finish!: (value: typeof audience) => void
    vi.mocked(reports.loadAudience).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    status.querySelector('button')!.focus()
    await act(() => status.querySelector('button')!.click())
    // The retry is running. A `disabled` button would drop focus to the page.
    expect(status.dataset.state).toBe('refreshing')
    expect(document.activeElement).toBe(refresh)
    expect(refresh.disabled).toBe(false)
    expect(refresh.getAttribute('aria-disabled')).toBe('true')
    // Focusable is not clickable: a second press starts nothing.
    const started = vi.mocked(reports.loadAudience).mock.calls.length
    await act(() => refresh.click())
    expect(reports.loadAudience).toHaveBeenCalledTimes(started)
    await act(() => finish(audience))
    expect(status.dataset.state).toBe('idle')
    expect(document.activeElement).toBe(refresh)
    expect(refresh.hasAttribute('aria-disabled')).toBe(false)
  })

  it('sends focus to the sticky Refresh after a Cancel made while scrolled down', async () => {
    const host = await mount()
    const { status } = refreshStatus(host)
    const refresh = refreshButton(host)
    vi.mocked(reports.loadAudience).mockReturnValueOnce(new Promise(() => {}))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await act(() => refresh.click())
    await act(() => vi.advanceTimersByTime(3_000))
    vi.spyOn(
      host.querySelector('#growth-heading')!,
      'getBoundingClientRect',
    ).mockReturnValue({ top: -400, bottom: -360 } as DOMRect)
    vi.spyOn(
      host.querySelector('.analytics-command-bar')!,
      'getBoundingClientRect',
    ).mockReturnValue({ top: 0, bottom: 64 } as DOMRect)
    const cancel = status.querySelector('button')!
    expect(cancel.textContent).toBe('Cancel')
    cancel.focus()
    // Refresh is mid-load here, and still has to be able to take focus.
    await act(() => cancel.click())
    expect(status.dataset.state).toBe('stale')
    expect(document.activeElement).toBe(refresh)
    expect(status.querySelector('button')!.textContent).toBe('Retry')
  })

  it('never carries saved results or their notice into another population', async () => {
    const host = await mount()
    const { status, live } = refreshStatus(host)
    vi.mocked(reports.loadAudience).mockRejectedValueOnce(
      new Error('Connection lost'),
    )
    await act(() => refreshButton(host).click())
    expect(status.dataset.state).toBe('stale')
    expect(host.querySelector('#growth')!.textContent).toContain('183')

    // A different time window is a different population: its own load, from
    // nothing, with the seven-day figures and their notice gone at once.
    let fail!: (error: Error) => void
    vi.mocked(reports.loadAudience).mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = reject
      }),
    )
    await act(() => periodButton(host, '30d').click())
    expect(reports.loadAudience).toHaveBeenLastCalledWith(
      expect.any(Function),
      '30d',
      expect.any(AbortSignal),
      { os: undefined, version: undefined, plan: undefined },
    )
    expect(status.dataset.state).toBe('idle')
    expect(live.textContent).toBe('')
    expect(host.querySelector('#growth .analytics-chart')).toBeNull()
    expect(host.querySelector('#growth')!.textContent).not.toContain('183')
    expect(host.querySelector('#growth')!.textContent).toContain(
      'Loading audience',
    )

    // It fails with nothing of its own to show: a plain error, never "saved".
    await act(() => fail(new Error('Thirty days unavailable')))
    expect(host.querySelector('#growth')!.textContent).toContain(
      'Thirty days unavailable',
    )
    expect(host.querySelector('#growth .analytics-chart')).toBeNull()
    expect(host.querySelector('#growth')!.textContent).not.toContain('183')
    expect(status.dataset.state).toBe('idle')
    expect(live.textContent).toBe('')

    // Back on seven days the failed snapshot is not resurrected: it loads again.
    const before = vi.mocked(reports.loadAudience).mock.calls.length
    await act(() => periodButton(host, '7d').click())
    expect(reports.loadAudience).toHaveBeenCalledTimes(before + 1)
    expect(host.querySelector('#growth .analytics-chart')).not.toBeNull()
    expect(status.dataset.state).toBe('idle')
  })

  it('speaks only for the view on screen', async () => {
    const host = await mount()
    const { status, live } = refreshStatus(host)
    const tab = (label: string) =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('nav button')).find(
        (b) => b.getAttribute('aria-label') === label,
      )!
    await act(() => tab('Revenue').click())
    vi.mocked(reports.loadRevenue).mockRejectedValueOnce(
      new Error('Stripe unavailable'),
    )
    await act(() => refreshButton(host).click())
    expect(status.dataset.state).toBe('stale')
    // One report in this view, so its tab names it and the notice need not.
    expect(live.textContent).toBe(
      'Refresh failed. Showing saved results. Stripe unavailable',
    )
    expect(host.querySelector('#revenue')!.textContent).toContain(
      'Net earnings over time',
    )
    await act(() => tab('Growth').click())
    expect(status.dataset.state).toBe('idle')
    expect(live.textContent).toBe('')
    await act(() => tab('Revenue').click())
    expect(status.dataset.state).toBe('stale')
  })

  it('keeps population controls on every tab and passes all dimensions to account reports', async () => {
    const host = await mount()
    const select = host.querySelector<HTMLSelectElement>(
      '.analytics-population-controls select[name="os"]',
    )!
    await act(() => {
      select.value = 'windows'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    for (const load of [
      reports.loadAudience,
      reports.loadRevenue,
      reports.loadSupportSummary,
    ]) {
      expect(load).toHaveBeenLastCalledWith(
        expect.any(Function),
        '7d',
        expect.any(AbortSignal),
        { os: 'windows', version: undefined, plan: undefined },
      )
    }
    expect(analytics.loadWeek1Return).toHaveBeenLastCalledWith(
      expect.any(Function),
      expect.any(AbortSignal),
      { os: 'windows', version: undefined, plan: undefined },
    )
    for (const label of ['Revenue', 'Support', 'Desktop usage', 'Growth']) {
      const button = Array.from(host.querySelectorAll('nav button')).find(
        (b) => b.getAttribute('aria-label') === label,
      ) as HTMLButtonElement
      await act(() => button.click())
      expect(select.closest('[hidden]')).toBeNull()
      expect(select.value).toBe('windows')
    }
    // View changes reuse reports for the selected population.
    expect(reports.loadRevenue).toHaveBeenCalledTimes(2)
    expect(reports.loadWebsite).toHaveBeenCalledTimes(1)
  })

  it('defaults to desktop and restores its cached result while ignoring a superseded website scan', async () => {
    let finishWebsite!: (value: analytics.SignupAnalytics) => void
    vi.mocked(analytics.loadSignupAnalytics)
      .mockResolvedValueOnce({
        ...signup,
        coverage: { ...signup.coverage, note: 'Desktop result' },
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishWebsite = resolve
          }),
      )
    const host = await mount()
    expect(analytics.loadSignupAnalytics).not.toHaveBeenCalled()
    const health = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((el) => el.textContent === 'Signup health')!
    await act(() => health.click())
    expect(analytics.loadSignupAnalytics).toHaveBeenLastCalledWith(
      expect.any(Function),
      'desktop',
      7,
      expect.any(AbortSignal),
    )
    expect(host.textContent).toContain('Desktop result')
    const application = host.querySelector('[aria-label="Application"]')!
    const button = (label: string) =>
      Array.from(application.querySelectorAll('button')).find(
        (el) => el.textContent === label,
      )!
    await act(() => button('Website').click())
    expect(host.textContent).not.toContain('Desktop result')
    expect(host.textContent).toContain('Loading signup diagnostics')
    await act(() => button('Desktop app').click())
    expect(host.textContent).toContain('Desktop result')
    expect(analytics.loadSignupAnalytics).toHaveBeenCalledTimes(2)
    await act(() =>
      finishWebsite({
        ...signup,
        coverage: { ...signup.coverage, note: 'Superseded website result' },
      }),
    )
    expect(host.textContent).not.toContain('Superseded website result')
    expect(host.textContent).toContain('Desktop result')
  })

  it('keeps other views usable when a hidden report and its verdict throw, then retries only that report', async () => {
    vi.mocked(reports.loadRevenue).mockResolvedValueOnce({} as typeof revenue)
    const host = await mount()
    expect(host.textContent).toContain('New accounts over time')
    expect(host.textContent).toContain('Do new users come back?')
    const failure = host.querySelector('[aria-label="Revenue unavailable"]')!
    expect(failure).not.toBeNull()
    const nav = host.querySelector('nav')!
    const revenueButton = Array.from(nav.querySelectorAll('button')).find(
      (b) => b.textContent === 'Revenue',
    )!
    await act(() => revenueButton.click())
    expect(failure.closest('[hidden]')).toBeNull()
    await act(() => failure.querySelector('button')!.click())
    expect(host.querySelector('[aria-label="Revenue unavailable"]')).toBeNull()
    expect(host.textContent).toContain('Net earnings over time')
    expect(reports.loadRevenue).toHaveBeenCalledTimes(2)
    expect(reports.loadAudience).toHaveBeenCalledTimes(1)
  })

  it('clears diagnostics when the effective signup window changes', async () => {
    let finish!: (value: analytics.SignupAnalytics) => void
    vi.mocked(analytics.loadSignupAnalytics)
      .mockResolvedValueOnce({
        ...signup,
        coverage: { ...signup.coverage, note: 'Seven-day signup result' },
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          }),
      )
    const host = await mount()
    const health = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((el) => el.textContent === 'Signup health')!
    await act(() => health.click())
    expect(host.textContent).toContain('Seven-day signup result')
    const period = Array.from(
      host.querySelectorAll('[aria-label="Time window"] button'),
    ).find((button) => button.textContent === '30d') as HTMLButtonElement
    await act(() => period.click())
    expect(host.textContent).not.toContain('Seven-day signup result')
    expect(host.textContent).toContain('Loading signup diagnostics')
    expect(analytics.loadSignupAnalytics).toHaveBeenLastCalledWith(
      expect.any(Function),
      'desktop',
      30,
      expect.any(AbortSignal),
    )
    await act(() =>
      finish({
        ...signup,
        window_days: 30,
        coverage: { ...signup.coverage, note: 'Thirty-day signup result' },
      }),
    )
    expect(host.textContent).toContain('Thirty-day signup result')
  })

  it('preserves the open diagnostic snapshot on toolbar refresh and replaces it in place', async () => {
    let finish!: (value: analytics.SignupAnalytics) => void
    vi.mocked(analytics.loadSignupAnalytics)
      .mockResolvedValueOnce({
        ...signup,
        coverage: { ...signup.coverage, note: 'Existing diagnosis' },
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          }),
      )
    const host = await mount()
    const health = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((el) => el.textContent === 'Signup health')!
    await act(() => health.click())
    const refresh = Array.from(
      host.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((el) => el.textContent === 'Refresh')!
    await act(() => refresh.click())
    expect(analytics.loadSignupAnalytics).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('Existing diagnosis')
    expect(host.textContent).not.toContain('Loading signup diagnostics')
    await act(() =>
      finish({
        ...signup,
        coverage: { ...signup.coverage, note: 'Refreshed diagnosis' },
      }),
    )
    expect(host.textContent).toContain('Refreshed diagnosis')
    expect(host.textContent).not.toContain('Existing diagnosis')
  })

  it('isolates malformed cohorts from the growth report', async () => {
    vi.mocked(analytics.loadWeek1Return).mockResolvedValueOnce({
      generated_at: '2026-10-20T00:00:00Z',
      definition: '',
      cohorts: 'invalid',
    } as unknown as analytics.Week1ReturnReport)
    const host = await mount()
    expect(host.textContent).toContain('New accounts over time')
    const failure = host.querySelector(
      '[aria-label="Week-1 return unavailable"]',
    )!
    expect(failure).not.toBeNull()
    await act(() => failure.querySelector('button')!.click())
    expect(
      host.querySelector('[aria-label="Week-1 return unavailable"]'),
    ).toBeNull()
    expect(host.textContent).toContain('No weekly cohort has matured yet')
  })
})
