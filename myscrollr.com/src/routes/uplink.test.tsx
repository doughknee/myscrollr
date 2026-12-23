import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  Route,
  buildComparison,
  buildUplinkFAQ,
  freeAllowanceFor,
  loadFreeAllowance,
} from './uplink'
import type { ReactNode } from 'react'
import { FALLBACK_LIMITS } from '@/lib/fallbackTierLimits'

// The Motion+ package is licensed and installed only for builds, so tests
// stand in for it. That is also why this file stays on the default node
// environment and reads the page as static markup: there, an import of a
// package that is not installed is left for the mock to answer. Under
// jsdom the import fails before the mock is asked.
vi.mock('motion-plus/react', () => ({
  AnimateNumber: ({ children }: { children: ReactNode }) => children,
}))

// latestVersion.generated.ts is written at build time by
// scripts/fetch-latest-version.mjs and is gitignored (absent in CI vitest).
vi.mock('@/lib/latestVersion.generated', () => ({
  LATEST_DESKTOP_VERSION: '0.0.0-test',
}))

const view = vi.hoisted(() => ({ client: false }))
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  createFileRoute: () => (options: object) => ({
    options,
    useSearch: () => ({}),
  }),
  // The prerender shows the fallback; the browser swaps in the children.
  ClientOnly: (props: { children: ReactNode; fallback: ReactNode }) =>
    view.client ? props.children : props.fallback,
  Link: (props: { to: string; className?: string; children: ReactNode }) => (
    <a href={props.to} className={props.className}>
      {props.children}
    </a>
  ),
}))
vi.mock('@/hooks/useScrollrAuth', () => ({
  useScrollrAuth: () => ({
    isAuthenticated: false,
    isLoading: false,
    signIn: () => {},
  }),
}))
vi.mock('@/hooks/useGetToken', () => ({
  useGetToken: () => () => Promise.resolve(null),
}))

const { component: Page, head } = (
  Route as unknown as {
    options: { component: () => ReactNode; head: () => unknown }
  }
).options

const PUBLIC_FREE_PAGES = '1 page (3 for Founding 1,000)'
const FOUNDING_FREE_PAGES = '3 pages (Founding 1,000)'
const PAGES_FAQ =
  'Each widget, such as NFL scores or a Stocks watchlist, takes one page on your bar. Free includes 1 page — or 3 pages for life for Founding 1,000 accounts. Uplink gives you unlimited pages. Clock and Weather sit on the edge and use no pages.'

const render = (client: boolean) => {
  view.client = client
  return renderToStaticMarkup(<Page />)
}
const comparisonTable = (html: string) =>
  /<table[\s\S]*?<\/table>/.exec(html)?.[0] ?? ''
/** The Free cell of the "Widget pages on your bar" row. */
const freePages = (entitlements?: unknown) =>
  buildComparison(FALLBACK_LIMITS, freeAllowanceFor(entitlements))[0]

beforeEach(() => {
  view.client = false
})

describe('/uplink as prerendered for a signed-out visitor', () => {
  it('still carries what scripts/check-prerender.mjs looks for', () => {
    const html = render(false)
    expect(html).toContain('Everything unlocked, one simple plan.')
    const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html)?.[1] ?? ''
    expect(h1.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ')).toBe(
      'Your whole desk, running live.',
    )
  })

  it('offers 1 page on Free, 3 for Founding 1,000, in the comparison', () => {
    const table = comparisonTable(render(false))
    expect(table).toContain('Widget pages on your bar')
    // What the visitor reads.
    expect(
      /<span data-free-allowance[^>]*>([^<]*)<\/span>/.exec(table)?.[1],
    ).toBe(PUBLIC_FREE_PAGES)
    // What a Founding member will read after signing in is laid out in the
    // same grid cell, unseen and unread, so the cell is already as tall as
    // either wording needs at any width and the swap moves nothing.
    expect(table).toContain(
      `<span aria-hidden="true" class="invisible col-start-1 row-start-1">${FOUNDING_FREE_PAGES}</span>`,
    )
    expect(table.split(PUBLIC_FREE_PAGES)).toHaveLength(2)
    expect(table.split('3 pages')).toHaveLength(2)
  })

  it('previews a 1-page Free bar in the lab, in the singular', () => {
    const html = render(false)
    expect(html).toContain('Free (1 page)')
    expect(html).toContain('Free: 1 page on your bar')
    expect(html).not.toMatch(/Free \(3 pages\)|1 pages/)
  })

  it('promises nobody three widgets in the copy around it', () => {
    const html = render(false)
    expect(html).not.toMatch(/3 widgets|three widgets|3-widget/i)
    expect(html).toContain('Free keeps your bar live on one screen, forever.')
    expect(html).toContain('Just want Free on 1 screen?')
    expect(html).toContain('Free stays free, forever. No card, no clock.')
    expect(html).toContain('Pages over the Free limit pause')
  })

  it('paints the same comparison once the browser takes over', () => {
    expect(comparisonTable(render(true))).toBe(comparisonTable(render(false)))
  })

  it('gives the Founding count a row of its own above both columns', () => {
    const html = render(false)
    const slot = html.indexOf('data-slot="founding-counter"')
    const columns = html.indexOf('class="grid gap-8 lg:grid-cols-2"')
    expect(columns).toBeGreaterThan(-1)
    const heading = html.indexOf('Free vs Uplink · No hidden paywalls')
    expect(slot).toBeGreaterThan(-1)
    expect(slot).toBeLessThan(columns)
    expect(columns).toBeLessThan(heading)
    // The row keeps its height with nothing in it, so a count that loads,
    // fails, or is hidden once every spot is gone moves nothing below.
    const row = /<div data-slot="founding-counter"[^>]*>/.exec(html)?.[0] ?? ''
    expect(row).toContain('min-h-13')
    expect(row).toContain('sm:min-h-8')
    // Until the count loads there is only the pill's invisible placeholder.
    expect(html).toContain('data-state="loading"')
    expect(html).not.toContain('Founding Spots')
  })
})

describe('the Free pages cell', () => {
  it('uses the public wording when the account is unknown', () => {
    for (const entitlements of [
      undefined,
      null,
      'founding_1000',
      {},
      { plan_cohort: 'vip', free_widget_limit: 9 },
    ]) {
      expect(freePages(entitlements).free).toBe(PUBLIC_FREE_PAGES)
    }
  })

  it('tells a Founding 1,000 member they keep 3 pages', () => {
    const founding = (free_widget_limit?: unknown) =>
      freePages({ plan_cohort: 'founding_1000', free_widget_limit }).free
    expect(founding(3)).toBe('3 pages (Founding 1,000)')
    // Never fewer than 3, whatever number arrives.
    expect(founding(1)).toBe('3 pages (Founding 1,000)')
    expect(founding()).toBe('3 pages (Founding 1,000)')
    expect(founding(5)).toBe('5 pages (Founding 1,000)')
  })

  it("tells a standard account its own number, in plain 'page' or 'pages'", () => {
    const standard = (free_widget_limit?: unknown) =>
      freePages({ plan_cohort: 'standard_v2', free_widget_limit }).free
    expect(standard(1)).toBe('1 page')
    expect(standard(2)).toBe('2 pages')
    // A missing or broken number is the standard 1, never the Founding 3.
    expect(standard()).toBe('1 page')
    expect(standard(0)).toBe('1 page')
    expect(standard(Number.NaN)).toBe('1 page')
    expect(standard('3')).toBe('1 page')
  })

  it('holds room for every other wording the cell can change to', () => {
    // Which wording wraps onto more lines depends on the column width, so
    // each state reserves the others rather than one assumed-longest.
    const held = (entitlements?: unknown) => freePages(entitlements).freeHold
    expect(held()).toEqual([FOUNDING_FREE_PAGES])
    expect(
      held({ plan_cohort: 'founding_1000', free_widget_limit: 3 }),
    ).toEqual([PUBLIC_FREE_PAGES])
    expect(held({ plan_cohort: 'standard_v2', free_widget_limit: 1 })).toEqual([
      PUBLIC_FREE_PAGES,
      FOUNDING_FREE_PAGES,
    ])
    // No other row changes with the viewer.
    for (const row of buildComparison(FALLBACK_LIMITS).slice(1)) {
      expect(row.freeHold).toBeUndefined()
    }
  })
})

describe('reading a signed-in account', () => {
  const FOUNDING = { plan_cohort: 'founding_1000', free_widget_limit: 3 }
  const STANDARD = { plan_cohort: 'standard_v2', free_widget_limit: 1 }
  const down = () => Promise.reject(new Error('unavailable'))
  const noWait = () => Promise.resolve()
  /** Run the load and return every allowance it showed, in order. */
  async function shown(
    api: Parameters<typeof loadFreeAllowance>[0],
    stillWanted = () => true,
    wait: (ms: number) => Promise<void> = noWait,
  ) {
    const seen: Array<string> = []
    await loadFreeAllowance(
      api,
      (allowance) =>
        seen.push(buildComparison(FALLBACK_LIMITS, allowance)[0].free ?? ''),
      stillWanted,
      wait,
    )
    return seen
  }

  it('claims the Founding spot before reading the account', async () => {
    const order: Array<string> = []
    const api = {
      claim: vi.fn(() => {
        order.push('claim')
        return Promise.resolve(FOUNDING)
      }),
      overview: vi.fn(() => {
        order.push('overview')
        return Promise.resolve({ entitlements: FOUNDING })
      }),
    }
    expect(await shown(api)).toEqual([FOUNDING_FREE_PAGES])
    expect(order).toEqual(['claim', 'overview'])
  })

  it('retries a failed claim once and reads the account again when it lands', async () => {
    const claim = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce(FOUNDING)
    const overview = vi
      .fn<() => Promise<{ entitlements?: unknown }>>()
      .mockResolvedValueOnce({ entitlements: STANDARD })
      .mockResolvedValueOnce({ entitlements: FOUNDING })
    const wait = vi.fn(noWait)

    // The account is shown straight away, then corrected: it does not stay
    // on the smaller allowance.
    expect(await shown({ claim, overview }, () => true, wait)).toEqual([
      '1 page',
      FOUNDING_FREE_PAGES,
    ])
    expect(claim).toHaveBeenCalledTimes(2)
    expect(overview).toHaveBeenCalledTimes(2)
    expect(wait).toHaveBeenCalledExactlyOnceWith(2000)
  })

  it('gives up after the one retry and keeps what it read', async () => {
    const claim = vi.fn(down)
    const overview = vi.fn(() => Promise.resolve({ entitlements: STANDARD }))
    expect(await shown({ claim, overview })).toEqual(['1 page'])
    expect(claim).toHaveBeenCalledTimes(2)
    expect(overview).toHaveBeenCalledTimes(1)
  })

  it('keeps the first answer when the read after the retry fails', async () => {
    const claim = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce(FOUNDING)
    const overview = vi
      .fn<() => Promise<{ entitlements?: unknown }>>()
      .mockResolvedValueOnce({ entitlements: STANDARD })
      .mockRejectedValueOnce(new Error('unavailable'))
    expect(await shown({ claim, overview })).toEqual(['1 page'])
  })

  it('falls back to the public wording when the account cannot be read', async () => {
    const claim = vi.fn(() => Promise.resolve(FOUNDING))
    expect(await shown({ claim, overview: down })).toEqual([PUBLIC_FREE_PAGES])
    // The claim went through, so there is nothing to retry.
    expect(claim).toHaveBeenCalledTimes(1)
  })

  it('shows nothing and stops retrying once the answer is no longer wanted', async () => {
    const claim = vi.fn(down)
    const overview = vi.fn(() => Promise.resolve({ entitlements: STANDARD }))
    expect(await shown({ claim, overview }, () => false)).toEqual([])
    expect(overview).not.toHaveBeenCalled()

    // Signed out during the wait before the retry.
    let wanted = true
    claim.mockClear()
    const seen = await shown(
      { claim, overview },
      () => wanted,
      () => {
        wanted = false
        return Promise.resolve()
      },
    )
    expect(seen).toEqual(['1 page'])
    expect(claim).toHaveBeenCalledTimes(1)
  })
})

describe('the pages question', () => {
  it('explains both Free allowances', () => {
    const faq = buildUplinkFAQ(FALLBACK_LIMITS)
    expect(faq[0].question).toBe(
      'What are widgets and pages, and how many do I get?',
    )
    expect(faq[0].answer).toBe(PAGES_FAQ)
    for (const { answer } of faq) {
      expect(answer).not.toMatch(/Free includes 3 pages|3 widgets/)
    }
  })

  it('gives search engines the same answer and description', () => {
    const published = JSON.stringify(head())
    expect(published).toContain(
      'Free includes 1 page — or 3 pages for life for Founding 1,000 accounts.',
    )
    expect(published).toContain('Free stays free forever.')
    expect(published).not.toMatch(/three widgets|Free includes 3 pages/)
  })
})
