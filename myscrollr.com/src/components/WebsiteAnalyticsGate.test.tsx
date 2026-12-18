// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebsiteAnalyticsGate } from './WebsiteAnalyticsGate'
import { ScrollrAuthProvider } from '@/hooks/useScrollrAuth'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const calls = vi.hoisted(() => ({
  token: vi.fn(),
  verify: vi.fn(),
  capture: vi.fn(),
  claim: vi.fn(),
  clearCohort: vi.fn(),
  reset: vi.fn(),
  /** Names of the calls above, in the order they happened. */
  order: [] as Array<string>,
  decision: 'enabled' as 'enabled' | 'declined' | 'unknown',
  authenticated: true,
}))
vi.mock('@logto/react', () => ({
  useLogto: () => {
    const [isLoading, setLoading] = useState(false)
    return {
      isAuthenticated: calls.authenticated,
      isLoading,
      getAccessToken: async () => {
        calls.token()
        setLoading(true)
        await new Promise((resolve) => setTimeout(resolve, 10))
        setLoading(false)
        return 'test-token'
      },
    }
  },
}))
vi.mock('@/api/client', () => ({
  analyticsPolicyApi: { get: () => Promise.resolve({ policy: 'default-on' }) },
  authenticatedFetch: async (
    _path: string,
    _options: unknown,
    getToken: () => Promise<string>,
  ) => {
    await getToken()
    calls.order.push('verify')
    calls.verify()
    return { eligible: true, verified: false }
  },
  userApi: {
    claimFoundingSlot: (getToken: () => Promise<string | null>) => {
      calls.order.push('claim')
      return calls.claim(getToken)
    },
  },
}))
vi.mock('@/lib/posthog', () => ({
  getWebsiteAnalyticsDecision: () => calls.decision,
  normalizeWebsiteAnalyticsPolicy: (policy: string) => policy,
  setWebsiteAnalyticsPolicy: vi.fn(),
  setWebsiteAnalyticsSuppressed: vi.fn(),
  resetWebsiteAnalyticsIdentity: calls.reset,
  applyWebsiteAnalyticsContext: () => true,
  clearWebsiteAnalyticsCohort: () => {
    calls.order.push('clearCohort')
    calls.clearCohort()
  },
  captureWebsitePageview: (path: string) => {
    calls.order.push('capture')
    calls.capture(path)
  },
}))

const FOUNDING = { plan_cohort: 'founding_1000', free_widget_limit: 3 }

const gate = (
  <ScrollrAuthProvider>
    <WebsiteAnalyticsGate />
  </ScrollrAuthProvider>
)

let unmount: (() => Promise<void>) | null = null

async function mountGate() {
  const root = createRoot(document.createElement('div'))
  unmount = async () => {
    await act(() => root.unmount())
  }
  await act(() => root.render(gate))
  return { rerender: () => act(() => root.render(gate)) }
}

/** Let timers and the promises behind them run. */
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

beforeEach(() => {
  vi.clearAllMocks()
  calls.verify.mockReset()
  calls.claim.mockReset()
  calls.claim.mockResolvedValue(FOUNDING)
  calls.order.length = 0
  calls.decision = 'enabled'
  calls.authenticated = true
  vi.useFakeTimers()
})

afterEach(async () => {
  await unmount?.()
  unmount = null
  vi.useRealTimers()
})

it.each([false, true])(
  'bounds verification despite SDK loading and failed=%s',
  async (failed) => {
    calls.verify.mockImplementation(() => {
      if (failed) throw new Error('Rate limited')
    })
    const { rerender } = await mountGate()
    for (let i = 0; i < 8; i++) await advance(20)
    await rerender()
    await advance(3000)
    await advance(3000)
    expect(calls.verify).toHaveBeenCalledTimes(failed ? 2 : 1)
    expect(calls.token).toHaveBeenCalledTimes(failed ? 2 : 1)
    expect(calls.capture).toHaveBeenCalledTimes(failed ? 0 : 1)
    // The claim is separate from verification and is never repeated by it.
    expect(calls.claim).toHaveBeenCalledTimes(1)
  },
)

describe('Founding 1,000 claim', () => {
  it('claims for a signed-in account that declined analytics', async () => {
    for (const decision of ['declined', 'unknown'] as const) {
      calls.claim.mockClear()
      calls.decision = decision
      const { rerender } = await mountGate()
      await advance(50)
      await rerender()
      await advance(6000)

      expect(calls.claim).toHaveBeenCalledTimes(1)
      expect(calls.claim).toHaveBeenCalledWith(expect.any(Function))
      // Declining analytics still means no analytics.
      expect(calls.verify).not.toHaveBeenCalled()
      expect(calls.capture).not.toHaveBeenCalled()
      await unmount?.()
      unmount = null
    }
  })

  it('retries once after a brief outage, then stops', async () => {
    calls.claim
      .mockRejectedValueOnce(
        new Error('Something went wrong on our side. Try again in a minute.'),
      )
      .mockResolvedValue(FOUNDING)
    await mountGate()
    await advance(50)
    expect(calls.claim).toHaveBeenCalledTimes(1)
    // Verification waits for the claim, retry included.
    expect(calls.verify).not.toHaveBeenCalled()

    await advance(2000)
    expect(calls.claim).toHaveBeenCalledTimes(2)
    await advance(6000)
    expect(calls.claim).toHaveBeenCalledTimes(2)
    expect(calls.verify).toHaveBeenCalledTimes(1)
    expect(calls.order.filter((name) => name !== 'capture')).toEqual([
      'claim',
      'claim',
      'verify',
    ])
  })

  it('gives up after the one retry without holding up verification', async () => {
    calls.claim.mockRejectedValue(new Error('Request failed'))
    await mountGate()
    await advance(10_000)

    expect(calls.claim).toHaveBeenCalledTimes(2)
    expect(calls.verify).toHaveBeenCalledTimes(1)
    expect(calls.capture).toHaveBeenCalledTimes(1)
  })

  it('finishes the claim before asking the API for the cohort', async () => {
    let land: (value: unknown) => void = () => {}
    calls.claim.mockReturnValue(new Promise((resolve) => (land = resolve)))
    await mountGate()
    await advance(5000)
    expect(calls.claim).toHaveBeenCalledTimes(1)
    expect(calls.verify).not.toHaveBeenCalled()

    land(FOUNDING)
    await advance(50)
    expect(calls.verify).toHaveBeenCalledTimes(1)
    expect(calls.order.slice(0, 2)).toEqual(['claim', 'verify'])
  })

  it('claims once per signed-in session, whatever else changes', async () => {
    const { rerender } = await mountGate()
    await advance(50)
    await rerender()
    await act(() => {
      window.dispatchEvent(new Event('scrollr:analytics-consent-changed'))
      window.dispatchEvent(new Event('focus'))
    })
    await advance(6000)
    expect(calls.claim).toHaveBeenCalledTimes(1)
  })

  it('does not claim for a signed-out visitor', async () => {
    calls.authenticated = false
    await mountGate()
    await advance(6000)
    expect(calls.claim).not.toHaveBeenCalled()
    expect(calls.verify).not.toHaveBeenCalled()
  })
})

it('clears any stored account cohort before a signed-out pageview', async () => {
  calls.authenticated = false
  await mountGate()
  await advance(50)

  expect(calls.clearCohort).toHaveBeenCalled()
  expect(calls.capture).toHaveBeenCalled()
  expect(calls.order.indexOf('clearCohort')).toBeLessThan(
    calls.order.indexOf('capture'),
  )
  expect(calls.order.lastIndexOf('clearCohort')).toBeLessThan(
    calls.order.lastIndexOf('capture'),
  )
})
