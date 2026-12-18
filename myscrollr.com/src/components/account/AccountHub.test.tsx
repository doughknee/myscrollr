// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import {
  AccountHub,
  applyKeepResult,
  countsTowardLimit,
  formatWidgetName,
  freeAllowance,
} from '@/components/account/AccountHub'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  overview: vi.fn(),
  keepWidgets: vi.fn(),
  claim: vi.fn(),
  token: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
  navigate: vi.fn(),
  authenticated: true,
}))
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => () => ({}),
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  useNavigate: () => mocks.navigate,
}))
vi.mock('@/hooks/useScrollrAuth', () => ({
  useScrollrAuth: () => ({
    isAuthenticated: mocks.authenticated,
    isLoading: false,
    signIn: mocks.signIn,
    signOut: mocks.signOut,
  }),
}))
vi.mock('@/hooks/useGetToken', () => ({ useGetToken: () => mocks.token }))
vi.mock('@/api/client', () => ({
  API_BASE: '',
  catalogApi: { get: vi.fn() },
  userApi: {
    overview: mocks.overview,
    keepWidgets: mocks.keepWidgets,
    claimFoundingSlot: mocks.claim,
  },
}))
vi.mock('@/components/billing/SubscriptionStatus', () => ({
  default: ({ freeWidgetLimit }: { freeWidgetLimit?: number }) => (
    <p data-free-widget-limit={freeWidgetLimit}>Subscription details</p>
  ),
}))
vi.mock('@/components/account/AccountDangerZone', () => ({
  default: () => <p>Your data controls</p>,
}))

type Cohort = 'founding_1000' | 'standard_v2'

const FIVE = [
  'finance_stocks',
  'news_bbc',
  'news_npr',
  'sports_nba',
  'sports_nfl',
]

/** An overview body in the API's wire shape. */
function overviewOf(options: {
  tier?: string
  cohort?: Cohort
  limit?: number
  enabled?: Array<string>
  disabled?: Array<string>
  /** Rows given whole, for the API's `counts_toward_limit` flag. */
  rows?: Array<{ type: string; enabled: boolean; counts_toward_limit?: boolean }>
}) {
  const {
    tier = 'free',
    cohort,
    limit,
    enabled = [],
    disabled = [],
    rows = [],
  } = options
  const row = (type: string, on: boolean) => ({
    type,
    enabled: on,
    ticker_enabled: on,
  })
  return {
    identity: {
      sub: 'user-1',
      name: 'Test customer',
      username: 'test',
      email: 'test@example.test',
    },
    tier: {
      current: tier,
      is_super_user: false,
      label: tier === 'free' ? 'Free' : 'Uplink',
      limits: { max_widgets: tier === 'free' ? (limit ?? 3) : null },
    },
    ...(cohort
      ? { entitlements: { plan_cohort: cohort, free_widget_limit: limit } }
      : {}),
    subscription: null,
    widgets: {
      total: enabled.length + disabled.length,
      enabled: enabled.length,
      by_type: [
        ...enabled.map((type) => row(type, true)),
        ...disabled.map((type) => row(type, false)),
        ...rows.map((r) => ({ ...r, ticker_enabled: r.enabled })),
      ],
    },
    links: { logto_account: 'https://example.test/security' },
    gdpr: { deletion_status: 'none', purge_at: null },
  }
}

const mounted: Array<() => Promise<void>> = []

/** Let the claim, then the overview read behind it, land. */
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

async function mountHub() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(() => root.render(<AccountHub />))
  await settle()
  mounted.push(async () => {
    await act(() => root.unmount())
    container.remove()
  })
  return container
}

const dialog = (c: HTMLElement) => c.querySelector('[role="dialog"]')
const banner = (c: HTMLElement) =>
  c.querySelector('[data-banner="over-free-limit"]')
const cohortBadge = (c: HTMLElement) => c.querySelector('[data-cohort]')
const buttonNamed = (c: Element, name: string) =>
  Array.from(c.querySelectorAll('button')).find(
    (b) => b.textContent === name || b.getAttribute('aria-label') === name,
  )
const confirmButton = (c: HTMLElement) =>
  c.querySelector<HTMLButtonElement>('[data-action="confirm-keep"]')!
const checkedNames = (c: HTMLElement) =>
  Array.from(dialog(c)!.querySelectorAll('label'))
    .filter((label) => label.querySelector('input')!.checked)
    .map((label) => label.querySelector('span:nth-of-type(2)')!.textContent)

/** Press Keep selected and let the save and the refresh behind it land. */
async function confirm(c: HTMLElement) {
  await act(() => confirmButton(c).click())
  await settle()
}

/** Tick widgets in the open picker by their display name. */
async function pick(c: HTMLElement, names: Array<string>) {
  for (const name of names) {
    const label = Array.from(dialog(c)!.querySelectorAll('label')).find(
      (l) => l.querySelector('span:nth-of-type(2)')?.textContent === name,
    )
    if (!label) throw new Error(`No widget named ${name} in the picker`)
    await act(() => label.querySelector('input')!.click())
  }
}

beforeEach(() => {
  mocks.authenticated = true
  mocks.overview.mockReset()
  mocks.keepWidgets.mockReset()
  mocks.claim.mockReset()
  mocks.claim.mockResolvedValue({
    plan_cohort: 'standard_v2',
    free_widget_limit: 1,
  })
  mocks.navigate.mockReset()
  mocks.signIn.mockReset()
})

afterEach(async () => {
  for (const unmount of mounted.splice(0)) await unmount()
})

it('recovers account loading errors and provides a real signed-out entry point', async () => {
  mocks.overview
    .mockRejectedValueOnce(new Error('Request failed'))
    .mockResolvedValue({
      identity: {
        name: 'Test customer',
        username: 'test',
        email: 'test@example.test',
      },
      tier: { current: 'free' },
      links: { logto_account: 'https://example.test/security' },
      gdpr: { deletion_status: 'none', purge_at: null },
    })
  const container = document.createElement('div'),
    root = createRoot(container)
  try {
    await act(() => root.render(<AccountHub />))
    await settle()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not load your account',
    )
    expect(container.textContent).not.toContain('Profile & security')
    const retry = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Try again',
    )!
    await act(() => retry.click())
    expect(mocks.overview).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('Profile & security')
    expect(container.textContent).toContain('Plan & billing')
    // An overview with no entitlements or widgets block (an older API
    // build) shows no cohort line and no downgrade prompt.
    expect(cohortBadge(container)).toBeNull()
    expect(banner(container)).toBeNull()
    expect(dialog(container)).toBeNull()
    mocks.authenticated = false
    await act(() => root.render(<AccountHub />))
    expect(container.textContent).not.toContain('Test customer')
    const signIn = container.querySelector('button')!
    await act(() => signIn.click())
    expect(mocks.signIn).toHaveBeenCalledWith('/account')
  } finally {
    await act(() => root.unmount())
  }
})

describe('cohort line in Plan & billing', () => {
  it('shows the Founding 1,000 badge on Free and on Uplink', async () => {
    for (const tier of ['free', 'uplink']) {
      mocks.overview.mockResolvedValue(
        overviewOf({ tier, cohort: 'founding_1000', limit: 3 }),
      )
      const container = await mountHub()
      const badge = cohortBadge(container)
      expect(badge?.getAttribute('data-cohort')).toBe('founding_1000')
      expect(badge?.textContent).toBe('Founding 1,000 · 3 free widgets')
      const plan = container.querySelector(
        '[aria-labelledby="account-plan-heading"]',
      )
      expect(plan?.contains(badge)).toBe(true)
    }
  })

  it('never shows a Founding 1,000 member fewer than 3', async () => {
    mocks.overview.mockResolvedValue(
      overviewOf({ cohort: 'founding_1000', limit: 1 }),
    )
    expect(cohortBadge(await mountHub())?.textContent).toBe(
      'Founding 1,000 · 3 free widgets',
    )

    mocks.overview.mockResolvedValue(
      overviewOf({ cohort: 'founding_1000', limit: 5 }),
    )
    expect(cohortBadge(await mountHub())?.textContent).toBe(
      'Founding 1,000 · 5 free widgets',
    )
  })

  it('shows a standard account its Free allowance, singular or plural', async () => {
    mocks.overview.mockResolvedValue(
      overviewOf({ cohort: 'standard_v2', limit: 1 }),
    )
    const one = cohortBadge(await mountHub())
    expect(one?.getAttribute('data-cohort')).toBe('standard_v2')
    expect(one?.textContent).toBe('1 free widget')

    mocks.overview.mockResolvedValue(
      overviewOf({ cohort: 'standard_v2', limit: 2 }),
    )
    expect(cohortBadge(await mountHub())?.textContent).toBe('2 free widgets')
  })

  it('shows a standard account on Uplink no Free allowance', async () => {
    mocks.overview.mockResolvedValue(
      overviewOf({ tier: 'uplink', cohort: 'standard_v2', limit: 1 }),
    )
    const container = await mountHub()
    expect(container.textContent).toContain('Plan & billing')
    expect(cohortBadge(container)).toBeNull()
  })
})

describe('choosing widgets after a move to Free', () => {
  it('shows nothing to a Founding 1,000 member with 3 widgets on', async () => {
    mocks.overview.mockResolvedValue(
      overviewOf({
        cohort: 'founding_1000',
        limit: 3,
        enabled: ['finance_stocks', 'news_npr', 'sports_nfl'],
        disabled: ['news_bbc', 'sports_nba'],
      }),
    )
    const container = await mountHub()
    expect(container.textContent).toContain('Plan & billing')
    expect(dialog(container)).toBeNull()
    expect(banner(container)).toBeNull()
    expect(buttonNamed(container, 'Choose widgets to keep')).toBeUndefined()
    expect(container.textContent).not.toContain('Over your Free limit')
  })

  it('does not count utilities, which never use a plan slot', async () => {
    mocks.overview.mockResolvedValue(
      overviewOf({
        cohort: 'founding_1000',
        limit: 3,
        enabled: ['finance_stocks', 'news_npr', 'sports_nfl', 'clock', 'weather'],
      }),
    )
    const container = await mountHub()
    expect(dialog(container)).toBeNull()
    expect(banner(container)).toBeNull()
  })

  it('shows nothing on a paid plan, however many widgets are on', async () => {
    for (const cohort of ['founding_1000', 'standard_v2'] as const) {
      mocks.overview.mockResolvedValue(
        overviewOf({ tier: 'uplink', cohort, limit: 1, enabled: FIVE }),
      )
      const container = await mountHub()
      expect(dialog(container)).toBeNull()
      expect(banner(container)).toBeNull()
    }
  })

  it('lets a Founding 1,000 member with 5 on keep 3, then refreshes', async () => {
    mocks.overview
      .mockResolvedValueOnce(
        overviewOf({ cohort: 'founding_1000', limit: 3, enabled: FIVE }),
      )
      .mockResolvedValue(
        overviewOf({
          cohort: 'founding_1000',
          limit: 3,
          enabled: ['finance_stocks', 'news_npr', 'sports_nfl'],
          disabled: ['news_bbc', 'sports_nba'],
        }),
      )
    mocks.keepWidgets.mockResolvedValue({
      kept: ['finance_stocks', 'news_npr', 'sports_nfl'],
      disabled: ['news_bbc', 'sports_nba'],
      free_widget_limit: 3,
      plan_cohort: 'founding_1000',
    })
    const container = await mountHub()

    const picker = dialog(container)!
    expect(picker.querySelector('h2')?.textContent).toBe(
      'As a Founding 1,000 member, choose 3 widgets to keep active',
    )
    expect(picker.textContent).toContain('which keeps 3 widgets active')
    // Catalog names, not raw ids.
    expect(
      Array.from(picker.querySelectorAll('label')).map(
        (l) => l.querySelector('span:nth-of-type(2)')?.textContent,
      ),
    ).toEqual(['Stocks', 'BBC News', 'NPR', 'NBA', 'NFL'])
    expect(banner(container)?.textContent).toContain(
      '5 widgets switched on. As a Founding 1,000 member, Free keeps 3 active.',
    )

    await pick(container, ['Stocks', 'NPR', 'NFL'])
    expect(picker.textContent).toContain('Selected 3 / 3')
    await confirm(container)

    expect(mocks.keepWidgets).toHaveBeenCalledExactlyOnceWith(
      ['finance_stocks', 'news_npr', 'sports_nfl'],
      mocks.token,
    )
    expect(mocks.overview).toHaveBeenCalledTimes(2)
    expect(dialog(container)).toBeNull()
    expect(banner(container)).toBeNull()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(cohortBadge(container)?.textContent).toBe(
      'Founding 1,000 · 3 free widgets',
    )
  })

  it('lets a standard account with 4 on keep 1, then refreshes', async () => {
    const four = ['finance_stocks', 'news_bbc', 'news_npr', 'sports_nfl']
    mocks.overview
      .mockResolvedValueOnce(
        overviewOf({ cohort: 'standard_v2', limit: 1, enabled: four }),
      )
      .mockResolvedValue(
        overviewOf({
          cohort: 'standard_v2',
          limit: 1,
          enabled: ['news_npr'],
          disabled: ['finance_stocks', 'news_bbc', 'sports_nfl'],
        }),
      )
    mocks.keepWidgets.mockResolvedValue({
      kept: ['news_npr'],
      disabled: ['finance_stocks', 'news_bbc', 'sports_nfl'],
      free_widget_limit: 1,
      plan_cohort: 'standard_v2',
    })
    const container = await mountHub()

    const picker = dialog(container)!
    expect(picker.querySelector('h2')?.textContent).toBe(
      'Choose 1 widget to keep active',
    )
    expect(picker.textContent).toContain('which keeps 1 widget active')
    expect(picker.textContent).not.toContain('Founding')
    expect(banner(container)?.textContent).toContain(
      '4 widgets switched on. Free keeps 1 active.',
    )

    await pick(container, ['NPR'])
    await confirm(container)

    expect(mocks.keepWidgets).toHaveBeenCalledExactlyOnceWith(
      ['news_npr'],
      mocks.token,
    )
    expect(mocks.overview).toHaveBeenCalledTimes(2)
    expect(dialog(container)).toBeNull()
    expect(banner(container)).toBeNull()
    expect(cohortBadge(container)?.textContent).toBe('1 free widget')
  })

  it('sends Re-subscribe to the Uplink page', async () => {
    mocks.overview.mockResolvedValue(
      overviewOf({ cohort: 'founding_1000', limit: 3, enabled: FIVE }),
    )
    const container = await mountHub()
    const resubscribe = container.querySelector<HTMLButtonElement>(
      '[data-action="resubscribe"]',
    )!
    expect(resubscribe.textContent).toBe('Re-subscribe to keep all 5')
    await act(() => resubscribe.click())

    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/uplink',
      search: { session_id: undefined },
    })
    expect(mocks.keepWidgets).not.toHaveBeenCalled()
  })

  it('shows a failed save and keeps the selection for a retry', async () => {
    mocks.overview
      .mockResolvedValueOnce(
        overviewOf({ cohort: 'founding_1000', limit: 3, enabled: FIVE }),
      )
      .mockResolvedValue(
        overviewOf({
          cohort: 'founding_1000',
          limit: 3,
          enabled: ['finance_stocks', 'news_npr', 'sports_nfl'],
          disabled: ['news_bbc', 'sports_nba'],
        }),
      )
    mocks.keepWidgets
      .mockRejectedValueOnce(
        new Error('Something went wrong on our side. Try again in a minute.'),
      )
      .mockResolvedValue({})
    const container = await mountHub()
    await pick(container, ['Stocks', 'NPR', 'NFL'])
    await confirm(container)

    // The failure is said inside the picker, which is still open: one
    // message, in the dialog's own flow, nothing floating over the page.
    const alerts = container.querySelectorAll('[role="alert"]')
    expect(alerts).toHaveLength(1)
    const alert = alerts[0]
    expect(dialog(container)!.contains(alert)).toBe(true)
    expect(alert.textContent).toBe(
      'Your widgets were not changed. Something went wrong on our side. Try again in a minute.',
    )
    expect(alert.className).not.toContain('fixed')
    expect(container.querySelector('.fixed [role="alert"]')).toBe(alert)
    expect(container.querySelectorAll('.fixed')).toHaveLength(1)
    // Nothing was lost: same picker, same ticks, same account data.
    expect(dialog(container)).not.toBeNull()
    expect(checkedNames(container)).toEqual(['Stocks', 'NPR', 'NFL'])
    expect(confirmButton(container).disabled).toBe(false)
    expect(mocks.overview).toHaveBeenCalledTimes(1)
    expect(banner(container)).not.toBeNull()

    await confirm(container)
    expect(mocks.keepWidgets).toHaveBeenCalledTimes(2)
    expect(mocks.keepWidgets).toHaveBeenLastCalledWith(
      ['finance_stocks', 'news_npr', 'sports_nfl'],
      mocks.token,
    )
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(dialog(container)).toBeNull()
    expect(banner(container)).toBeNull()
  })

  it('keeps the failure visible in the banner once the picker is closed', async () => {
    mocks.overview.mockResolvedValue(
      overviewOf({ cohort: 'standard_v2', limit: 1, enabled: FIVE }),
    )
    mocks.keepWidgets.mockRejectedValue(new Error('Request failed'))
    const container = await mountHub()
    await pick(container, ['NPR'])
    await confirm(container)
    await act(() => buttonNamed(dialog(container)!, 'Close')!.click())

    expect(dialog(container)).toBeNull()
    const alert = banner(container)!.querySelector('[role="alert"]')!
    expect(alert.textContent).toBe(
      'Your widgets were not changed. Request failed',
    )
    expect(alert.className).not.toContain('fixed')

    // Reopening starts a fresh attempt.
    await act(() => buttonNamed(container, 'Choose widgets to keep')!.click())
    expect(dialog(container)).not.toBeNull()
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it('leaves a calm banner after dismissal that reopens the picker', async () => {
    mocks.overview.mockResolvedValue(
      overviewOf({ cohort: 'standard_v2', limit: 1, enabled: FIVE }),
    )
    const container = await mountHub()
    expect(dialog(container)).not.toBeNull()
    await act(() => buttonNamed(dialog(container)!, 'Close')!.click())

    expect(dialog(container)).toBeNull()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    const plan = container.querySelector(
      '[aria-labelledby="account-plan-heading"]',
    )!
    expect(plan.contains(banner(container))).toBe(true)
    expect(banner(container)!.textContent).toContain(
      'The rest are switched off, never deleted.',
    )
    expect(mocks.keepWidgets).not.toHaveBeenCalled()

    await act(() => buttonNamed(container, 'Choose widgets to keep')!.click())
    expect(dialog(container)?.querySelector('h2')?.textContent).toBe(
      'Choose 1 widget to keep active',
    )
  })

  it('sends one request however often Keep selected is pressed', async () => {
    mocks.overview.mockResolvedValue(
      overviewOf({ cohort: 'standard_v2', limit: 1, enabled: FIVE }),
    )
    let finish: (value: unknown) => void = () => {}
    mocks.keepWidgets.mockReturnValue(
      new Promise((resolve) => (finish = resolve)),
    )
    const container = await mountHub()
    await pick(container, ['NPR'])
    await confirm(container)
    await confirm(container)

    expect(mocks.keepWidgets).toHaveBeenCalledTimes(1)
    const status = container.querySelector('[role="status"]')!
    expect(status.textContent).toBe('Saving…')
    expect(dialog(container)!.contains(status)).toBe(true)

    // While the save is in flight the choice is locked: every box and
    // Keep selected are disabled, and pressing them changes nothing.
    expect(confirmButton(container).disabled).toBe(true)
    const boxes = Array.from(
      dialog(container)!.querySelectorAll<HTMLInputElement>('input'),
    )
    expect(boxes).toHaveLength(5)
    expect(boxes.every((box) => box.disabled)).toBe(true)
    await pick(container, ['Stocks'])
    await pick(container, ['NPR'])
    expect(checkedNames(container)).toEqual(['NPR'])
    expect(dialog(container)!.textContent).toContain('Selected 1 / 1')
    expect(mocks.keepWidgets).toHaveBeenCalledTimes(1)
    finish({})
    await settle()
    expect(container.querySelector('[role="status"]')).toBeNull()
    expect(dialog(container)).toBeNull()
  })
})

describe('claiming a Founding 1,000 spot on arrival', () => {
  it('claims before the first read, so the badge is there at once', async () => {
    const order: Array<string> = []
    mocks.claim.mockImplementation(() => {
      order.push('claim')
      return Promise.resolve({
        plan_cohort: 'founding_1000',
        free_widget_limit: 3,
      })
    })
    mocks.overview.mockImplementation(() => {
      order.push('overview')
      return Promise.resolve(overviewOf({ cohort: 'founding_1000', limit: 3 }))
    })
    const container = await mountHub()

    expect(order).toEqual(['claim', 'overview'])
    expect(mocks.claim).toHaveBeenCalledExactlyOnceWith(mocks.token)
    expect(cohortBadge(container)?.textContent).toBe(
      'Founding 1,000 · 3 free widgets',
    )
  })

  it('waits for the claim to finish before reading the account', async () => {
    let land: (value: unknown) => void = () => {}
    mocks.claim.mockReturnValue(new Promise((resolve) => (land = resolve)))
    mocks.overview.mockResolvedValue(
      overviewOf({ cohort: 'founding_1000', limit: 3 }),
    )
    const container = await mountHub()
    expect(mocks.overview).not.toHaveBeenCalled()

    land({})
    await settle()
    expect(mocks.overview).toHaveBeenCalledTimes(1)
    expect(cohortBadge(container)).not.toBeNull()
  })

  it('loads the account all the same when the claim fails', async () => {
    mocks.claim.mockRejectedValue(new Error('Request failed'))
    mocks.overview.mockResolvedValue(
      overviewOf({ cohort: 'standard_v2', limit: 1 }),
    )
    const container = await mountHub()

    expect(mocks.claim).toHaveBeenCalledTimes(1)
    expect(mocks.overview).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(cohortBadge(container)?.textContent).toBe('1 free widget')
  })

  it('does not claim again when the account is re-read', async () => {
    mocks.overview
      .mockRejectedValueOnce(new Error('Request failed'))
      .mockResolvedValue(overviewOf({ cohort: 'standard_v2', limit: 1 }))
    const container = await mountHub()
    await act(() => buttonNamed(container, 'Try again')!.click())

    expect(mocks.overview).toHaveBeenCalledTimes(2)
    expect(mocks.claim).toHaveBeenCalledTimes(1)
  })
})

describe('widgets that do not use a plan slot', () => {
  it('never counts a retired widget still on the account', async () => {
    mocks.overview.mockResolvedValue(
      overviewOf({
        cohort: 'standard_v2',
        limit: 1,
        enabled: ['news_npr', 'predictions'],
      }),
    )
    const container = await mountHub()
    expect(container.textContent).toContain('Plan & billing')
    expect(dialog(container)).toBeNull()
    expect(banner(container)).toBeNull()
  })

  it('never offers or submits a retired widget', async () => {
    mocks.overview.mockResolvedValue(
      overviewOf({
        cohort: 'standard_v2',
        limit: 1,
        enabled: ['news_npr', 'predictions', 'news_bbc'],
      }),
    )
    mocks.keepWidgets.mockResolvedValue({
      kept: ['news_npr'],
      disabled: ['news_bbc'],
      free_widget_limit: 1,
      plan_cohort: 'standard_v2',
    })
    const container = await mountHub()

    expect(banner(container)?.textContent).toContain(
      '2 widgets switched on. Free keeps 1 active.',
    )
    expect(
      Array.from(dialog(container)!.querySelectorAll('label')).map(
        (l) => l.querySelector('span:nth-of-type(2)')?.textContent,
      ),
    ).toEqual(['NPR', 'BBC News'])
    expect(dialog(container)!.textContent).not.toMatch(/predictions/i)

    await pick(container, ['NPR'])
    await confirm(container)
    expect(mocks.keepWidgets).toHaveBeenCalledExactlyOnceWith(
      ['news_npr'],
      mocks.token,
    )
  })

  it("follows the API's own flag when it sends one", () => {
    const row = (type: string, counts_toward_limit?: boolean) => ({
      type,
      enabled: true,
      ticker_enabled: true,
      ...(counts_toward_limit === undefined ? {} : { counts_toward_limit }),
    })
    // No flag: only a catalog widget that is not a free-slot one counts.
    expect(countsTowardLimit(row('news_npr'))).toBe(true)
    expect(countsTowardLimit(row('predictions'))).toBe(false)
    expect(countsTowardLimit(row('clock'))).toBe(false)
    expect(countsTowardLimit(row('weather'))).toBe(false)
    // A flag wins either way.
    expect(countsTowardLimit(row('news_npr', false))).toBe(false)
    expect(countsTowardLimit(row('predictions', false))).toBe(false)
    expect(countsTowardLimit(row('brand_new', true))).toBe(true)

    const allowance = freeAllowance(
      overviewOf({
        cohort: 'standard_v2',
        limit: 1,
        rows: [
          { type: 'news_npr', enabled: true, counts_toward_limit: true },
          { type: 'predictions', enabled: true, counts_toward_limit: false },
          { type: 'brand_new', enabled: true, counts_toward_limit: true },
          { type: 'news_bbc', enabled: false, counts_toward_limit: true },
        ],
      }) as unknown as Parameters<typeof freeAllowance>[0],
    )
    expect(allowance.enabled.map((w) => w.id)).toEqual([
      'news_npr',
      'brand_new',
    ])
    expect(allowance.overLimit).toBe(true)
  })
})

describe('after a save', () => {
  it('shows the saved result even when the refresh that follows fails', async () => {
    mocks.overview
      .mockResolvedValueOnce(
        overviewOf({ cohort: 'founding_1000', limit: 3, enabled: FIVE }),
      )
      .mockRejectedValue(new Error('Request failed'))
    mocks.keepWidgets.mockResolvedValue({
      kept: ['finance_stocks', 'news_npr', 'sports_nfl'],
      disabled: ['news_bbc', 'sports_nba'],
      free_widget_limit: 3,
      plan_cohort: 'founding_1000',
    })
    const container = await mountHub()
    await pick(container, ['Stocks', 'NPR', 'NFL'])
    await confirm(container)

    expect(mocks.keepWidgets).toHaveBeenCalledTimes(1)
    expect(mocks.overview).toHaveBeenCalledTimes(2)
    // The refresh failed and says so, but nothing claims the account is
    // still over its limit: the save itself said what is on now.
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not load your account',
    )
    expect(dialog(container)).toBeNull()
    expect(banner(container)).toBeNull()
    expect(buttonNamed(container, 'Choose widgets to keep')).toBeUndefined()
    expect(cohortBadge(container)?.textContent).toBe(
      'Founding 1,000 · 3 free widgets',
    )
  })

  it('applies the cohort and limit the save reports', () => {
    const before = overviewOf({
      cohort: 'standard_v2',
      limit: 1,
      enabled: [...FIVE, 'predictions', 'clock'],
    }) as unknown as Parameters<typeof applyKeepResult>[0]
    const after = applyKeepResult(
      before,
      {
        kept: ['finance_stocks', 'news_npr', 'sports_nfl'],
        disabled: ['news_bbc', 'sports_nba'],
        free_widget_limit: 3,
        plan_cohort: 'founding_1000',
      },
      ['finance_stocks', 'news_npr', 'sports_nfl'],
    )

    expect(after.entitlements).toEqual({
      plan_cohort: 'founding_1000',
      free_widget_limit: 3,
    })
    const on = after.widgets.by_type.filter((w) => w.enabled).map((w) => w.type)
    // Widgets the save did not mention are left exactly as they were.
    expect(on).toEqual([
      'finance_stocks',
      'news_npr',
      'sports_nfl',
      'predictions',
      'clock',
    ])
    expect(after.widgets.enabled).toBe(5)
    expect(after.widgets.total).toBe(7)
    expect(freeAllowance(after).overLimit).toBe(false)
    // The original is not modified.
    expect(before.widgets.by_type.every((w) => w.enabled)).toBe(true)
    expect(before.entitlements?.plan_cohort).toBe('standard_v2')
  })

  it('falls back to what was asked for when the save reports nothing', () => {
    const before = overviewOf({
      cohort: 'standard_v2',
      limit: 1,
      enabled: [...FIVE, 'clock'],
    }) as unknown as Parameters<typeof applyKeepResult>[0]
    const after = applyKeepResult(
      before,
      {} as Parameters<typeof applyKeepResult>[1],
      ['news_npr'],
    )

    expect(
      after.widgets.by_type.filter((w) => w.enabled).map((w) => w.type),
    ).toEqual(['news_npr', 'clock'])
    expect(after.entitlements).toEqual(before.entitlements)
    expect(freeAllowance(after).overLimit).toBe(false)
  })
})

describe('cancel copy', () => {
  it("is given the account's own Free widget limit", async () => {
    for (const [options, expected] of [
      [{ tier: 'uplink', cohort: 'standard_v2', limit: 1 }, '1'],
      [{ tier: 'uplink', cohort: 'standard_v2', limit: 2 }, '2'],
      [{ tier: 'uplink', cohort: 'founding_1000', limit: 3 }, '3'],
      [{ tier: 'uplink', cohort: 'founding_1000', limit: 1 }, '3'],
      [{ tier: 'uplink' }, '3'],
    ] as const) {
      mocks.overview.mockResolvedValue(overviewOf(options))
      const container = await mountHub()
      expect(
        container
          .querySelector('[data-free-widget-limit]')
          ?.getAttribute('data-free-widget-limit'),
      ).toBe(expected)
    }
  })
})

describe('freeAllowance', () => {
  const read = (options: Parameters<typeof overviewOf>[0]) =>
    freeAllowance(
      overviewOf(options) as unknown as Parameters<typeof freeAllowance>[0],
    )

  it('uses 3 for Founding 1,000 and the stored limit for standard', () => {
    expect(read({ cohort: 'founding_1000', limit: 3 }).limit).toBe(3)
    expect(read({ cohort: 'founding_1000', limit: 1 }).limit).toBe(3)
    expect(read({ cohort: 'standard_v2', limit: 1 }).limit).toBe(1)
    expect(read({ cohort: 'standard_v2', limit: 2 }).limit).toBe(2)
    expect(read({ cohort: 'standard_v2', limit: 0 }).limit).toBe(1)
  })

  it('is over the limit only on Free and only above it', () => {
    const three = ['finance_stocks', 'news_npr', 'sports_nfl']
    expect(
      read({ cohort: 'founding_1000', limit: 3, enabled: three }).overLimit,
    ).toBe(false)
    expect(
      read({ cohort: 'founding_1000', limit: 3, enabled: FIVE }).overLimit,
    ).toBe(true)
    expect(
      read({ cohort: 'standard_v2', limit: 1, enabled: ['news_npr'] })
        .overLimit,
    ).toBe(false)
    expect(
      read({ cohort: 'standard_v2', limit: 1, enabled: three }).overLimit,
    ).toBe(true)
    expect(
      read({ tier: 'uplink', cohort: 'standard_v2', limit: 1, enabled: FIVE })
        .overLimit,
    ).toBe(false)
  })

  it('falls back to the tier limit when the API sends no entitlements', () => {
    const fallback = read({ limit: 2, enabled: FIVE })
    expect(fallback.cohort).toBeNull()
    expect(fallback.limit).toBe(2)
    expect(fallback.overLimit).toBe(true)
  })
})

describe('formatWidgetName', () => {
  it('uses the catalog name, or makes an unknown id readable', () => {
    expect(formatWidgetName('news_npr')).toBe('NPR')
    expect(formatWidgetName('finance_stocks')).toBe('Stocks')
    expect(formatWidgetName('sports_premierleague')).toBe('Premier League')
    expect(formatWidgetName('podcasts_daily-show')).toBe('Podcasts Daily Show')
  })
})
