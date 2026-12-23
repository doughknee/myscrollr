import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyWebsiteAnalyticsContext,
  beginWebsiteSignupFlow,
  captureWebsiteEvent,
  captureWebsitePageview,
  clearWebsiteAnalyticsCohort,
  getWebsiteAnalyticsDecision,
  hasPendingWebsiteSignupFlow,
  normalizeWebsiteAnalyticsPolicy,
  resetWebsiteAnalyticsIdentity,
  sanitizeWebsiteCapture,
  setWebsiteAnalyticsDecision,
  setWebsiteAnalyticsPolicy,
  setWebsiteAnalyticsSuppressed,
} from './posthog'

const sdk = vi.hoisted(() => ({
  init: vi.fn(),
  capture: vi.fn(),
  opt_in_capturing: vi.fn(),
  opt_out_capturing: vi.fn(),
  reset: vi.fn(),
  identify: vi.fn(),
  get_distinct_id: vi.fn(() => 'anonymous-id'),
}))

vi.mock('posthog-js/dist/module.slim', () => ({ default: sdk }))

const values = new Map<string, string>()
const sessionValues = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => values.set(key, value),
  clear: () => values.clear(),
})
vi.stubGlobal('window', {
  dispatchEvent: vi.fn(),
  location: {
    hostname: 'example.test',
    origin: 'https://example.test',
    pathname: '/',
    search: '',
  },
})
vi.stubGlobal('sessionStorage', {
  getItem: (key: string) => sessionValues.get(key) ?? null,
  setItem: (key: string, value: string) => sessionValues.set(key, value),
  removeItem: (key: string) => sessionValues.delete(key),
})
vi.stubGlobal('CustomEvent', class {})
const browserPrivacy: {
  doNotTrack: string | null
  globalPrivacyControl?: boolean
} = { doNotTrack: null }
vi.stubGlobal('navigator', browserPrivacy)

const UTM_KEY = 'scrollr:utm_params'
const ACCOUNT = {
  eligible: true,
  verified: true,
  analytics_distinct_id: 'a'.repeat(64),
}
const stored = (): unknown => {
  const raw = sessionValues.get(UTM_KEY)
  return raw === undefined ? undefined : JSON.parse(raw)
}
/**
 * A second copy of the module whose SDK has not loaded yet, as on a first
 * visit. Calls made before `vi.dynamicImportSettled()` wait in its queue.
 */
async function coldModule() {
  vi.resetModules()
  const fresh = await import('./posthog')
  fresh.setWebsiteAnalyticsSuppressed(false)
  return fresh
}

describe('website PostHog privacy boundary', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionValues.clear()
    vi.clearAllMocks()
    sdk.get_distinct_id.mockReturnValue('anonymous-id')
    vi.stubEnv('PROD', true)
    vi.stubEnv('VITE_POSTHOG_KEY', 'test-key')
    window.location.pathname = '/'
    window.location.search = ''
    browserPrivacy.doNotTrack = null
    delete browserPrivacy.globalPrivacyControl
    setWebsiteAnalyticsPolicy('unknown')
    setWebsiteAnalyticsSuppressed(false)
  })

  it('defaults unknown and purges durable identity without capturing on decline', async () => {
    expect(getWebsiteAnalyticsDecision()).toBe('unknown')
    setWebsiteAnalyticsDecision('declined')
    await vi.dynamicImportSettled() // the SDK loads on first use
    expect(getWebsiteAnalyticsDecision()).toBe('declined')
    expect(sdk.init).toHaveBeenCalledWith(
      'test-key',
      expect.objectContaining({
        api_host: '/ingest',
        ui_host: 'https://us.posthog.com',
        advanced_disable_flags: true,
        opt_out_capturing_by_default: true,
        opt_out_persistence_by_default: true,
        respect_dnt: false,
        // Campaign tags are collected by this module alone.
        save_campaign_params: false,
      }),
    )
    expect(sdk.opt_out_capturing).toHaveBeenCalledOnce()
    expect(sdk.reset).toHaveBeenCalledOnce()
    expect(sdk.reset.mock.invocationCallOrder[0]).toBeLessThan(
      sdk.opt_out_capturing.mock.invocationCallOrder[0],
    )
    expect(sdk.capture).not.toHaveBeenCalled()
  })

  it('excludes private routes and strips query strings', async () => {
    setWebsiteAnalyticsDecision('enabled')
    await vi.dynamicImportSettled()
    sdk.capture.mockClear()
    captureWebsitePageview('/download?token=secret')
    captureWebsitePageview('/callback?code=secret')
    expect(sdk.opt_in_capturing).toHaveBeenCalledWith({
      captureEventName: false,
    })
    expect(sdk.capture).toHaveBeenCalledTimes(1)
    expect(sdk.capture).toHaveBeenCalledWith('$pageview', {
      path: '/download',
      surface: 'website',
      $current_url: 'https://example.test/download',
      $pathname: '/download',
      $host: 'example.test',
    })
  })

  it('captures the fixed download conversion', async () => {
    setWebsiteAnalyticsDecision('enabled')
    await vi.dynamicImportSettled()
    sdk.capture.mockClear()
    captureWebsiteEvent('download_selected', { platform: 'windows' })
    expect(sdk.capture).toHaveBeenCalledOnce()
  })

  it('waits for the authentication gate before capturing after consent', async () => {
    window.location.pathname = '/channels'
    setWebsiteAnalyticsDecision('enabled')
    await vi.dynamicImportSettled()
    expect(sdk.capture).not.toHaveBeenCalled()
  })

  it('uses regional consent and explicit choices with GPC or DNT enabled', async () => {
    for (const signal of ['gpc', 'dnt'] as const) {
      localStorage.clear()
      vi.clearAllMocks()
      if (signal === 'gpc') {
        browserPrivacy.globalPrivacyControl = true
      } else {
        browserPrivacy.doNotTrack = '1'
      }

      for (const policy of ['unknown', 'consent-required'] as const) {
        setWebsiteAnalyticsPolicy(policy)
        expect(getWebsiteAnalyticsDecision()).toBe('unknown')
        captureWebsiteEvent('download_selected')
        expect(sdk.capture).not.toHaveBeenCalled()
      }

      setWebsiteAnalyticsPolicy('default-on')
      expect(getWebsiteAnalyticsDecision()).toBe('enabled')
      expect(localStorage.getItem('scrollr-analytics-consent-v1')).toBeNull()
      captureWebsiteEvent('download_selected')
      expect(sdk.capture).toHaveBeenCalledOnce()

      setWebsiteAnalyticsDecision('declined')
      sdk.capture.mockClear()
      captureWebsiteEvent('download_selected')
      expect(getWebsiteAnalyticsDecision()).toBe('declined')
      expect(sdk.identify).not.toHaveBeenCalled()
      expect(sdk.capture).not.toHaveBeenCalled()

      setWebsiteAnalyticsPolicy('consent-required')
      expect(getWebsiteAnalyticsDecision()).toBe('declined')
      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      expect(getWebsiteAnalyticsDecision()).toBe('enabled')
      captureWebsiteEvent('download_selected')
      expect(sdk.capture).toHaveBeenCalledOnce()

      browserPrivacy.doNotTrack = null
      delete browserPrivacy.globalPrivacyControl
    }
  })

  it('uses a US policy default without recording fabricated consent', () => {
    setWebsiteAnalyticsPolicy('default-on')

    expect(getWebsiteAnalyticsDecision()).toBe('enabled')
    expect(localStorage.getItem('scrollr-analytics-consent-v1')).toBeNull()
  })

  it('keeps unknown and consent-required locations consent-first', () => {
    expect(getWebsiteAnalyticsDecision()).toBe('unknown')

    setWebsiteAnalyticsPolicy('consent-required')

    expect(getWebsiteAnalyticsDecision()).toBe('unknown')
  })

  it('fails malformed policy responses closed', () => {
    expect(normalizeWebsiteAnalyticsPolicy('default-on')).toBe('default-on')
    expect(normalizeWebsiteAnalyticsPolicy('US')).toBe('consent-required')
    expect(normalizeWebsiteAnalyticsPolicy(undefined)).toBe('consent-required')
  })

  it('preserves an explicit decline across policy and region changes', () => {
    setWebsiteAnalyticsDecision('declined')
    setWebsiteAnalyticsPolicy('default-on')
    expect(getWebsiteAnalyticsDecision()).toBe('declined')

    setWebsiteAnalyticsPolicy('consent-required')
    expect(getWebsiteAnalyticsDecision()).toBe('declined')
  })

  it('returns to consent-first when a default-on visitor changes region', () => {
    setWebsiteAnalyticsPolicy('default-on')
    expect(getWebsiteAnalyticsDecision()).toBe('enabled')

    setWebsiteAnalyticsPolicy('consent-required')
    expect(getWebsiteAnalyticsDecision()).toBe('unknown')
  })

  it('resets any prior account identity before applying a verified account', async () => {
    setWebsiteAnalyticsDecision('enabled')
    await vi.dynamicImportSettled()
    sdk.get_distinct_id.mockReturnValue('a'.repeat(64))
    sdk.reset.mockClear()
    sdk.opt_in_capturing.mockClear()
    sdk.identify.mockClear()

    expect(
      applyWebsiteAnalyticsContext({
        eligible: true,
        verified: false,
        analytics_distinct_id: 'b'.repeat(64),
      }),
    ).toBe(true)
    expect(sdk.reset).toHaveBeenCalledOnce()
    expect(sdk.reset.mock.invocationCallOrder[0]).toBeLessThan(
      sdk.opt_in_capturing.mock.invocationCallOrder[0],
    )
    expect(sdk.opt_in_capturing.mock.invocationCallOrder[0]).toBeLessThan(
      sdk.identify.mock.invocationCallOrder[0],
    )
  })

  it('strips SDK-added URLs, device details, person properties, and IP data', () => {
    expect(
      sanitizeWebsiteCapture({
        uuid: '00000000-0000-4000-8000-000000000001',
        event: '$pageview',
        properties: {
          token: 'public-key',
          distinct_id: 'anonymous-id',
          surface: 'website',
          path: '/download',
          $current_url: 'https://example.test/callback?code=secret',
          $referrer: 'https://identity.test/?state=secret',
          $browser: 'Browser',
          $ip: '192.0.2.1',
        },
        $set: { email: 'private@example.test' },
      }),
    ).toEqual({
      uuid: '00000000-0000-4000-8000-000000000001',
      event: '$pageview',
      properties: {
        token: 'public-key',
        distinct_id: 'anonymous-id',
        surface: 'website',
        path: '/download',
        $current_url: 'https://example.test/download',
        $pathname: '/download',
        $host: 'example.test',
        $ip: null,
        $geoip_disable: true,
      },
      $set: undefined,
      $set_once: undefined,
    })
  })

  it('drops SDK-generated events and conversions on private routes', async () => {
    expect(
      sanitizeWebsiteCapture({
        uuid: '00000000-0000-4000-8000-000000000002',
        event: '$feature_flag_called',
        properties: {},
      }),
    ).toBeNull()
    window.location.pathname = '/admin'
    setWebsiteAnalyticsDecision('enabled')
    await vi.dynamicImportSettled()
    sdk.capture.mockClear()
    captureWebsiteEvent('download_selected')
    expect(sdk.capture).not.toHaveBeenCalled()
  })

  it('suppresses capture while authentication is loading or present', () => {
    localStorage.setItem('scrollr-analytics-consent-v1', 'enabled')
    setWebsiteAnalyticsSuppressed(true)
    captureWebsitePageview('/download')
    captureWebsiteEvent('download_selected', { platform: 'windows' })
    expect(sdk.capture).not.toHaveBeenCalled()
  })

  it('stitches the stable anonymous journey to a server pseudonym', async () => {
    setWebsiteAnalyticsDecision('enabled')
    await vi.dynamicImportSettled()
    sdk.reset.mockClear()
    sdk.capture.mockClear()
    beginWebsiteSignupFlow()
    const distinctID = 'a'.repeat(64)
    applyWebsiteAnalyticsContext({
      eligible: true,
      verified: true,
      analytics_distinct_id: distinctID,
    })
    expect(sdk.reset).not.toHaveBeenCalled()
    expect(sdk.identify).toHaveBeenCalledWith(distinctID)
    expect(sdk.capture).toHaveBeenCalledWith('signup_completed', {
      surface: 'website',
    })
  })

  it('tags signup and later events with the account cohort', async () => {
    const register = vi.fn()
    Object.assign(sdk, { register })
    try {
      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      sdk.capture.mockClear()
      beginWebsiteSignupFlow()
      applyWebsiteAnalyticsContext({
        eligible: true,
        verified: true,
        analytics_distinct_id: 'a'.repeat(64),
        plan_cohort: 'founding_1000',
        free_widget_limit: 3,
      })
      expect(register).toHaveBeenCalledExactlyOnceWith({
        plan_cohort: 'founding_1000',
        free_widget_limit: 3,
      })
      expect(sdk.identify.mock.invocationCallOrder[0]).toBeLessThan(
        register.mock.invocationCallOrder[0],
      )
      expect(sdk.capture).toHaveBeenCalledWith('signup_completed', {
        surface: 'website',
        plan_cohort: 'founding_1000',
        free_widget_limit: 3,
      })
      expect(register.mock.invocationCallOrder[0]).toBeLessThan(
        sdk.capture.mock.invocationCallOrder[0],
      )
    } finally {
      delete (sdk as { register?: unknown }).register
    }
  })

  it('registers the cohort for a returning account without a signup event', async () => {
    const register = vi.fn()
    Object.assign(sdk, { register })
    try {
      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      sdk.capture.mockClear()
      applyWebsiteAnalyticsContext({
        eligible: true,
        verified: true,
        analytics_distinct_id: 'a'.repeat(64),
        plan_cohort: 'standard_v2',
        free_widget_limit: 1,
      })
      expect(register).toHaveBeenCalledExactlyOnceWith({
        plan_cohort: 'standard_v2',
        free_widget_limit: 1,
      })
      expect(sdk.capture).not.toHaveBeenCalled()
    } finally {
      delete (sdk as { register?: unknown }).register
    }
  })

  it('still sends the cohort on signup when the SDK has no register', async () => {
    setWebsiteAnalyticsDecision('enabled')
    await vi.dynamicImportSettled()
    sdk.capture.mockClear()
    beginWebsiteSignupFlow()
    expect(() =>
      applyWebsiteAnalyticsContext({
        eligible: true,
        verified: true,
        analytics_distinct_id: 'a'.repeat(64),
        plan_cohort: 'standard_v2',
        free_widget_limit: 1,
      }),
    ).not.toThrow()
    expect(sdk.capture).toHaveBeenCalledWith('signup_completed', {
      surface: 'website',
      plan_cohort: 'standard_v2',
      free_widget_limit: 1,
    })
  })

  it('never registers or sends a cohort the server did not vouch for', async () => {
    const register = vi.fn()
    Object.assign(sdk, { register })
    try {
      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      sdk.capture.mockClear()
      beginWebsiteSignupFlow()
      applyWebsiteAnalyticsContext({
        eligible: true,
        verified: true,
        analytics_distinct_id: 'a'.repeat(64),
        plan_cohort: 'someone@example.test',
        free_widget_limit: 2.5,
      } as unknown as Parameters<typeof applyWebsiteAnalyticsContext>[0])
      expect(register).not.toHaveBeenCalled()
      expect(sdk.capture).toHaveBeenCalledWith('signup_completed', {
        surface: 'website',
      })

      register.mockClear()
      applyWebsiteAnalyticsContext({
        eligible: false,
        verified: true,
        analytics_distinct_id: 'a'.repeat(64),
        plan_cohort: 'founding_1000',
        free_widget_limit: 3,
      })
      expect(register).not.toHaveBeenCalled()
    } finally {
      delete (sdk as { register?: unknown }).register
    }
  })

  it('lets only well-formed cohort properties through the send filter', () => {
    const send = (properties: Record<string, unknown>) =>
      sanitizeWebsiteCapture({
        uuid: '00000000-0000-4000-8000-000000000003',
        event: 'signup_completed',
        properties,
      })?.properties
    expect(
      send({
        surface: 'website',
        plan_cohort: 'founding_1000',
        free_widget_limit: 3,
      }),
    ).toMatchObject({ plan_cohort: 'founding_1000', free_widget_limit: 3 })
    const dropped = send({
      surface: 'website',
      plan_cohort: 'someone@example.test',
      free_widget_limit: '3',
    })
    expect(dropped).not.toHaveProperty('plan_cohort')
    expect(dropped).not.toHaveProperty('free_widget_limit')
  })

  it('accepts a limit up to the 16-bit ceiling and nothing above it', async () => {
    const register = vi.fn()
    const unregister = vi.fn()
    Object.assign(sdk, { register, unregister })
    const send = (free_widget_limit: number) =>
      sanitizeWebsiteCapture({
        uuid: '00000000-0000-4000-8000-000000000004',
        event: 'signup_completed',
        properties: { surface: 'website', free_widget_limit },
      })?.properties
    try {
      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      const context = {
        eligible: true,
        verified: false,
        analytics_distinct_id: 'a'.repeat(64),
        plan_cohort: 'standard_v2' as const,
      }
      applyWebsiteAnalyticsContext({ ...context, free_widget_limit: 32767 })
      expect(register).toHaveBeenCalledExactlyOnceWith({
        plan_cohort: 'standard_v2',
        free_widget_limit: 32767,
      })
      expect(unregister).not.toHaveBeenCalled()
      expect(send(32767)).toHaveProperty('free_widget_limit', 32767)

      register.mockClear()
      applyWebsiteAnalyticsContext({ ...context, free_widget_limit: 32768 })
      expect(register).toHaveBeenCalledExactlyOnceWith({
        plan_cohort: 'standard_v2',
      })
      expect(unregister).toHaveBeenCalledExactlyOnceWith('free_widget_limit')
      expect(send(32768)).not.toHaveProperty('free_widget_limit')
    } finally {
      delete (sdk as { register?: unknown }).register
      delete (sdk as { unregister?: unknown }).unregister
    }
  })

  it('drops a cohort value the server stopped sending', async () => {
    const register = vi.fn()
    const unregister = vi.fn()
    Object.assign(sdk, { register, unregister })
    try {
      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      const context = {
        eligible: true,
        verified: false,
        analytics_distinct_id: 'a'.repeat(64),
      }
      applyWebsiteAnalyticsContext({ ...context, free_widget_limit: 3 })
      expect(unregister).toHaveBeenCalledExactlyOnceWith('plan_cohort')
      expect(register).toHaveBeenCalledExactlyOnceWith({ free_widget_limit: 3 })

      register.mockClear()
      unregister.mockClear()
      applyWebsiteAnalyticsContext(context)
      expect(unregister.mock.calls).toEqual([
        ['plan_cohort'],
        ['free_widget_limit'],
      ])
      expect(register).not.toHaveBeenCalled()
    } finally {
      delete (sdk as { register?: unknown }).register
      delete (sdk as { unregister?: unknown }).unregister
    }
  })

  it('never lets an account cohort ride on a later signed-out visit', async () => {
    // A stand-in for the SDK's stored "super properties": whatever is
    // registered is added to every event until it is unregistered. Its
    // reset() deliberately leaves them alone, as storage left over from
    // an earlier page load would.
    const stored: Record<string, unknown> = {}
    const sent: Array<Record<string, unknown>> = []
    Object.assign(sdk, {
      register: vi.fn((props: Record<string, unknown>) =>
        Object.assign(stored, props),
      ),
      unregister: vi.fn((key: string) => {
        delete stored[key]
      }),
    })
    sdk.capture.mockImplementation(
      (event: string, properties: Record<string, unknown>) =>
        sent.push({ event, ...stored, ...properties }),
    )
    const cohort = { plan_cohort: 'founding_1000', free_widget_limit: 3 }
    const last = () => sent[sent.length - 1]
    try {
      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      applyWebsiteAnalyticsContext({
        eligible: true,
        verified: true,
        analytics_distinct_id: 'a'.repeat(64),
        plan_cohort: 'founding_1000',
        free_widget_limit: 3,
      })
      captureWebsitePageview('/widgets')
      expect(last()).toMatchObject({ path: '/widgets', ...cohort })

      // Signing out.
      resetWebsiteAnalyticsIdentity()
      captureWebsitePageview('/business')
      expect(last()).toMatchObject({ path: '/business' })
      expect(last()).not.toHaveProperty('plan_cohort')
      expect(last()).not.toHaveProperty('free_widget_limit')

      // A later visit, signed out from the start, with the cohort still
      // sitting in the browser's storage.
      Object.assign(stored, cohort)
      clearWebsiteAnalyticsCohort()
      captureWebsitePageview('/architecture')
      expect(last()).toMatchObject({ path: '/architecture' })
      expect(last()).not.toHaveProperty('plan_cohort')
      expect(last()).not.toHaveProperty('free_widget_limit')
      expect(stored).toEqual({})
    } finally {
      delete (sdk as { register?: unknown }).register
      delete (sdk as { unregister?: unknown }).unregister
      sdk.capture.mockReset()
    }
  })

  it('leaves the SDK alone when a signed-out visitor is not being counted', async () => {
    const unregister = vi.fn()
    Object.assign(sdk, { unregister })
    try {
      setWebsiteAnalyticsDecision('declined')
      unregister.mockClear()
      clearWebsiteAnalyticsCohort()
      expect(unregister).not.toHaveBeenCalled()

      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      setWebsiteAnalyticsSuppressed(true)
      clearWebsiteAnalyticsCohort()
      expect(unregister).not.toHaveBeenCalled()
    } finally {
      delete (sdk as { unregister?: unknown }).unregister
    }
  })

  it('rejects an invalid server pseudonym', async () => {
    setWebsiteAnalyticsDecision('enabled')
    await vi.dynamicImportSettled()
    sdk.capture.mockClear()
    applyWebsiteAnalyticsContext({
      eligible: true,
      verified: true,
      analytics_distinct_id: 'raw-user-id',
    })
    expect(sdk.identify).not.toHaveBeenCalled()
    expect(sdk.capture).not.toHaveBeenCalled()
  })

  it('resets an identified user and resumes consented anonymous capture', async () => {
    setWebsiteAnalyticsDecision('enabled')
    await vi.dynamicImportSettled()
    sdk.capture.mockClear()
    sdk.opt_in_capturing.mockClear()
    resetWebsiteAnalyticsIdentity()
    captureWebsitePageview('/business')
    expect(sdk.reset).toHaveBeenCalled()
    expect(sdk.opt_in_capturing).toHaveBeenCalledWith({
      captureEventName: false,
    })
    expect(sdk.capture).toHaveBeenCalledWith(
      '$pageview',
      expect.objectContaining({ path: '/business' }),
    )
  })

  describe('campaign tags across the sign-in redirect', () => {
    const TAGGED = '?utm_source=tommy&utm_medium=video&utm_campaign=launch'
    const TAGS = {
      utm_source: 'tommy',
      utm_medium: 'video',
      utm_campaign: 'launch',
    }
    /** Put the browser on a page, the way a navigation would. */
    const visit = (pathname: string, search = '') => {
      window.location.pathname = pathname
      window.location.search = search
      captureWebsitePageview(pathname)
    }
    it('credits a signup to the ad it came from, after other pages and /callback', async () => {
      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      visit('/', TAGGED)
      visit('/download')
      expect(stored()).toEqual(TAGS)
      beginWebsiteSignupFlow()
      // Back from the sign-in service: the address has no tags left.
      visit('/callback', '?code=abc&state=xyz')
      expect(stored()).toEqual(TAGS)
      sdk.capture.mockClear()

      applyWebsiteAnalyticsContext({
        ...ACCOUNT,
        plan_cohort: 'founding_1000',
        free_widget_limit: 3,
      })
      await vi.dynamicImportSettled()

      expect(sdk.capture).toHaveBeenCalledExactlyOnceWith('signup_completed', {
        surface: 'website',
        ...TAGS,
        plan_cohort: 'founding_1000',
        free_widget_limit: 3,
      })
      // The send filter lets every one of them through.
      const sent = sanitizeWebsiteCapture({
        uuid: 'event-id',
        event: 'signup_completed',
        properties: sdk.capture.mock.calls[0][1],
      })
      expect(sent?.properties).toMatchObject({
        ...TAGS,
        plan_cohort: 'founding_1000',
        free_widget_limit: 3,
      })
      // Used once: a second signup in this tab is not credited to the ad.
      expect(stored()).toBeUndefined()
    })

    it('remembers the tags when the signup starts on the landing page itself', async () => {
      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      window.location.search = TAGGED
      beginWebsiteSignupFlow()
      visit('/callback')
      sdk.capture.mockClear()
      applyWebsiteAnalyticsContext({ ...ACCOUNT, plan_cohort: 'standard_v2' })
      await vi.dynamicImportSettled()
      expect(sdk.capture).toHaveBeenCalledExactlyOnceWith('signup_completed', {
        surface: 'website',
        ...TAGS,
        plan_cohort: 'standard_v2',
      })
    })

    it('keeps the tags while capture is held back, and sends nothing without consent', async () => {
      setWebsiteAnalyticsSuppressed(true)
      visit('/', '?utm_source=tommy&utm_campaign=launch')
      expect(stored()).toEqual({ utm_source: 'tommy', utm_campaign: 'launch' })
      // No choice made yet: even a signup that is waiting sends nothing.
      sessionValues.set('scrollr-analytics-signup-flow-v1', 'pending')
      visit('/callback')
      expect(applyWebsiteAnalyticsContext(ACCOUNT)).toBe(false)
      await vi.dynamicImportSettled()
      expect(sdk.capture).not.toHaveBeenCalled()
      expect(sdk.identify).not.toHaveBeenCalled()
    })

    it('drops tags that are too long or not plain tag text', () => {
      visit(
        '/',
        `?utm_source=${'a'.repeat(65)}&utm_medium=%3Cscript%3E&utm_campaign=spring%20sale`,
      )
      expect(stored()).toBeUndefined()
      visit(
        '/',
        '?utm_source=tommy&utm_medium=bad%20value&utm_campaign=launch&utm_term=x&gclid=1',
      )
      expect(stored()).toEqual({ utm_source: 'tommy', utm_campaign: 'launch' })
      // The longest allowed value is kept whole.
      visit('/', `?utm_source=${'a'.repeat(64)}`)
      expect(stored()).toEqual({ utm_source: 'a'.repeat(64) })
    })

    it('checks stored tags again before sending them', async () => {
      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      for (const [raw, expected] of [
        [
          JSON.stringify({
            utm_source: 'not a tag',
            utm_medium: 7,
            utm_campaign: 'launch',
            email: 'someone@example.test',
          }),
          { utm_campaign: 'launch' },
        ],
        ['{not json', {}],
        ['"tommy"', {}],
      ] as const) {
        beginWebsiteSignupFlow()
        sessionValues.set(UTM_KEY, raw)
        sdk.capture.mockClear()
        applyWebsiteAnalyticsContext(ACCOUNT)
        await vi.dynamicImportSettled()
        expect(sdk.capture).toHaveBeenCalledExactlyOnceWith(
          'signup_completed',
          { surface: 'website', ...expected },
        )
      }
    })

    it('replaces the tags only when a new tagged address arrives', () => {
      visit('/', TAGGED)
      visit('/download')
      visit('/uplink', '?plan=annual')
      expect(stored()).toEqual(TAGS)
      // A different ad: its tags replace the old set, never mix with it.
      visit('/', '?utm_source=newsletter')
      expect(stored()).toEqual({ utm_source: 'newsletter' })
    })

    it('forgets the tags when analytics is declined, and stores none after', () => {
      visit('/', TAGGED)
      expect(stored()).toEqual(TAGS)
      setWebsiteAnalyticsDecision('declined')
      expect(stored()).toBeUndefined()
      visit('/', TAGGED)
      beginWebsiteSignupFlow()
      expect(stored()).toBeUndefined()
    })

    it('forgets the tags on sign-out, so the next signup is not credited to them', async () => {
      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      visit('/', TAGGED)
      expect(stored()).toEqual(TAGS)
      resetWebsiteAnalyticsIdentity()
      expect(stored()).toBeUndefined()

      window.location.search = ''
      beginWebsiteSignupFlow()
      sdk.capture.mockClear()
      applyWebsiteAnalyticsContext(ACCOUNT)
      await vi.dynamicImportSettled()
      expect(sdk.capture).toHaveBeenCalledExactlyOnceWith('signup_completed', {
        surface: 'website',
      })
    })

    it('carries on when the browser blocks storage', () => {
      const blocked = () => {
        throw new Error('storage blocked')
      }
      const setItem = vi
        .spyOn(sessionStorage, 'setItem')
        .mockImplementation(blocked)
      const removeItem = vi
        .spyOn(sessionStorage, 'removeItem')
        .mockImplementation(blocked)
      try {
        expect(() => visit('/', TAGGED)).not.toThrow()
        expect(() => resetWebsiteAnalyticsIdentity()).not.toThrow()
      } finally {
        setItem.mockRestore()
        removeItem.mockRestore()
      }
      expect(stored()).toBeUndefined()
    })

    it('takes no tags from a private page, and keeps the landing ones through it', () => {
      visit('/', TAGGED)
      visit('/callback', '?code=abc&utm_source=other&utm_campaign=hijack')
      visit('/account', '?utm_source=other')
      expect(stored()).toEqual(TAGS)

      // Nothing stored yet: a private page still adds nothing, not even
      // when a sign-in starts from it.
      sessionValues.clear()
      visit('/callback', '?utm_source=other')
      beginWebsiteSignupFlow()
      expect(stored()).toBeUndefined()
    })

    it('uses the tags the signup arrived with, not ones from a page opened while the SDK loads', async () => {
      const fresh = await coldModule()
      fresh.setWebsiteAnalyticsDecision('enabled')
      window.location.search = TAGGED
      fresh.captureWebsitePageview('/')
      fresh.beginWebsiteSignupFlow()
      window.location.pathname = '/callback'
      window.location.search = ''
      fresh.applyWebsiteAnalyticsContext(ACCOUNT)
      // Taken together with the signup marker, before the SDK is in.
      expect(stored()).toBeUndefined()
      expect(sdk.capture).not.toHaveBeenCalled()

      window.location.pathname = '/'
      window.location.search = '?utm_source=other'
      fresh.captureWebsitePageview('/')
      await vi.dynamicImportSettled()

      expect(sdk.capture).toHaveBeenCalledWith('signup_completed', {
        surface: 'website',
        ...TAGS,
      })
      expect(stored()).toEqual({ utm_source: 'other' })
    })
  })

  describe('signing in before capture is allowed', () => {
    it('notes a sign-in started on a private page', async () => {
      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      window.location.pathname = '/account'
      beginWebsiteSignupFlow()
      expect(hasPendingWebsiteSignupFlow()).toBe(true)
      sdk.capture.mockClear()

      window.location.pathname = '/callback'
      applyWebsiteAnalyticsContext(ACCOUNT)
      expect(sdk.capture).toHaveBeenCalledExactlyOnceWith('signup_completed', {
        surface: 'website',
      })
      expect(hasPendingWebsiteSignupFlow()).toBe(false)
    })

    it('notes a sign-in started while the regional policy is still loading', async () => {
      setWebsiteAnalyticsSuppressed(true)
      beginWebsiteSignupFlow()
      expect(hasPendingWebsiteSignupFlow()).toBe(true)
      expect(sdk.init).not.toHaveBeenCalled()

      // The policy arrives and switches analytics on for this region.
      setWebsiteAnalyticsPolicy('default-on')
      setWebsiteAnalyticsSuppressed(false)
      applyWebsiteAnalyticsContext(ACCOUNT)
      await vi.dynamicImportSettled()
      expect(sdk.capture).toHaveBeenCalledExactlyOnceWith('signup_completed', {
        surface: 'website',
      })
    })

    it('still sends nothing for that sign-in where consent is required and not given', async () => {
      setWebsiteAnalyticsPolicy('consent-required')
      beginWebsiteSignupFlow()
      expect(hasPendingWebsiteSignupFlow()).toBe(true)
      expect(applyWebsiteAnalyticsContext(ACCOUNT)).toBe(false)
      await vi.dynamicImportSettled()
      expect(sdk.capture).not.toHaveBeenCalled()
      expect(sdk.identify).not.toHaveBeenCalled()
    })

    it('leaves no note for someone who has declined', () => {
      setWebsiteAnalyticsDecision('declined')
      beginWebsiteSignupFlow()
      expect(hasPendingWebsiteSignupFlow()).toBe(false)
    })
  })

  describe('while the SDK is still loading', () => {
    it('sends what was queued once it arrives', async () => {
      const fresh = await coldModule()
      fresh.setWebsiteAnalyticsDecision('enabled')
      fresh.captureWebsitePageview('/download')
      expect(sdk.capture).not.toHaveBeenCalled()
      await vi.dynamicImportSettled()
      expect(sdk.capture).toHaveBeenCalledExactlyOnceWith(
        '$pageview',
        expect.objectContaining({ path: '/download' }),
      )
    })

    it('drops every queued event and the account identity when analytics is declined', async () => {
      const fresh = await coldModule()
      fresh.setWebsiteAnalyticsDecision('enabled')
      fresh.captureWebsitePageview('/download')
      fresh.captureWebsiteEvent('download_selected', { platform: 'windows' })
      fresh.beginWebsiteSignupFlow()
      expect(
        fresh.applyWebsiteAnalyticsContext({
          ...ACCOUNT,
          plan_cohort: 'founding_1000',
          free_widget_limit: 3,
        }),
      ).toBe(true)

      fresh.setWebsiteAnalyticsDecision('declined')
      await vi.dynamicImportSettled()

      expect(sdk.capture).not.toHaveBeenCalled()
      expect(sdk.identify).not.toHaveBeenCalled()
      expect(sdk.opt_in_capturing).not.toHaveBeenCalled()
      expect(sdk.opt_out_capturing).toHaveBeenCalledOnce()
    })

    it('drops every queued event and the account identity on sign-out', async () => {
      const fresh = await coldModule()
      fresh.setWebsiteAnalyticsDecision('enabled')
      fresh.captureWebsitePageview('/download')
      fresh.beginWebsiteSignupFlow()
      fresh.applyWebsiteAnalyticsContext(ACCOUNT)

      fresh.resetWebsiteAnalyticsIdentity()
      await vi.dynamicImportSettled()

      expect(fresh.hasPendingWebsiteSignupFlow()).toBe(false)
      expect(sdk.capture).not.toHaveBeenCalled()
      expect(sdk.identify).not.toHaveBeenCalled()
      // Signing out is not declining: the next page is counted again.
      fresh.captureWebsitePageview('/business')
      expect(sdk.capture).toHaveBeenCalledExactlyOnceWith(
        '$pageview',
        expect.objectContaining({ path: '/business' }),
      )
    })
  })

  describe('when the browser blocks storage', () => {
    const blocked = () => {
      throw new Error('storage blocked')
    }
    const blockSession = () =>
      (['getItem', 'setItem', 'removeItem'] as const).map((method) =>
        vi.spyOn(sessionStorage, method).mockImplementation(blocked),
      )
    const blockLocal = () =>
      (['getItem', 'setItem'] as const).map((method) =>
        vi.spyOn(localStorage, method).mockImplementation(blocked),
      )

    it('still signs in and verifies the account, without a signup to report', async () => {
      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      sdk.capture.mockClear()
      const spies = blockSession()
      try {
        window.location.search = '?utm_source=tommy'
        expect(() => beginWebsiteSignupFlow()).not.toThrow()
        expect(hasPendingWebsiteSignupFlow()).toBe(false)
        expect(applyWebsiteAnalyticsContext(ACCOUNT)).toBe(true)
        expect(sdk.identify).toHaveBeenCalledWith(ACCOUNT.analytics_distinct_id)
        expect(sdk.capture).not.toHaveBeenCalled()
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
    })

    it('still lets someone decline, and honors it without a saved choice', async () => {
      setWebsiteAnalyticsPolicy('default-on')
      expect(getWebsiteAnalyticsDecision()).toBe('enabled')
      const spies = [...blockSession(), ...blockLocal()]
      try {
        expect(() => beginWebsiteSignupFlow()).not.toThrow()
        expect(() => applyWebsiteAnalyticsContext(ACCOUNT)).not.toThrow()
        expect(() => setWebsiteAnalyticsDecision('declined')).not.toThrow()
        await vi.dynamicImportSettled()
        expect(getWebsiteAnalyticsDecision()).toBe('declined')
        sdk.capture.mockClear()
        captureWebsitePageview('/download')
        captureWebsiteEvent('download_selected', { platform: 'windows' })
        expect(sdk.capture).not.toHaveBeenCalled()
        expect(() => resetWebsiteAnalyticsIdentity()).not.toThrow()
      } finally {
        for (const spy of spies) spy.mockRestore()
        // A choice that saves replaces the one held for the open page.
        setWebsiteAnalyticsDecision('declined')
      }
    })

    it('honors a decline even when localStorage still holds an earlier enabled choice and setItem throws', async () => {
      setWebsiteAnalyticsDecision('enabled')
      await vi.dynamicImportSettled()
      const setSpy = vi
        .spyOn(localStorage, 'setItem')
        .mockImplementation(blocked)
      try {
        expect(() => setWebsiteAnalyticsDecision('declined')).not.toThrow()
        expect(getWebsiteAnalyticsDecision()).toBe('declined')
        sdk.capture.mockClear()
        captureWebsitePageview('/download')
        expect(sdk.capture).not.toHaveBeenCalled()
      } finally {
        setSpy.mockRestore()
        setWebsiteAnalyticsDecision('declined')
      }
    })
  })
})
