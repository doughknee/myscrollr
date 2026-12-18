import type { CaptureResult } from 'posthog-js'
import type posthogSlim from 'posthog-js/dist/module.slim'

type PostHog = typeof posthogSlim

export type PlanCohort = 'founding_1000' | 'standard_v2'
export type WebsiteAnalyticsDecision = 'unknown' | 'enabled' | 'declined'
export type WebsiteAnalyticsEvent = 'download_selected'
export type WebsiteAnalyticsPolicy =
  | 'unknown'
  | 'default-on'
  | 'consent-required'

const STORAGE_KEY = 'scrollr-analytics-consent-v1'
const SIGNUP_FLOW_KEY = 'scrollr-analytics-signup-flow-v1'
const PRIVATE_PATHS = [
  '/account',
  '/admin',
  '/callback',
  '/invite',
  '/support',
  '/u/',
]
const ALLOWED_PLATFORMS = new Set(['windows', 'macos', 'linux'])
const ALLOWED_EVENTS = new Set([
  '$pageview',
  '$identify',
  'signup_completed',
  'download_selected',
])
const ALLOWED_PROPERTIES = new Set([
  'token',
  'distinct_id',
  '$anon_distinct_id',
  '$process_person_profile',
  '$session_id',
  '$window_id',
  'surface',
  'path',
  'platform',
  'plan_cohort',
  'free_widget_limit',
  '$current_url',
  '$pathname',
  '$host',
  '$referring_domain',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  '$ip',
  '$geoip_disable',
])
const PLAN_COHORTS = new Set(['founding_1000', 'standard_v2'])
const isPlanCohort = (value: unknown): value is PlanCohort =>
  typeof value === 'string' && PLAN_COHORTS.has(value)
// The API stores the limit as a 16-bit integer, so that is its ceiling.
const MAX_WIDGET_LIMIT = 32767
const isWidgetLimit = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 1 &&
  value <= MAX_WIDGET_LIMIT
const COHORT_PROPERTIES = ['plan_cohort', 'free_widget_limit'] as const
/**
 * Stop sending cohort properties registered for an earlier account. They
 * are kept in the browser's storage, so they outlive the page.
 */
function dropCohortProperties(
  posthog: PostHog,
  keys: ReadonlyArray<(typeof COHORT_PROPERTIES)[number]> = COHORT_PROPERTIES,
): void {
  if (typeof posthog.unregister !== 'function') return
  for (const key of keys) posthog.unregister(key)
}
let initialized = false
// The SDK is ~48 KB gzipped and only needed once a user has opted in, so it
// loads on first use rather than riding in the shared entry chunk. Calls made
// before it arrives queue on the same promise and run in order.
let sdk: PostHog | null = null
let sdkLoad: Promise<PostHog> | null = null
function withSdk(fn: (posthog: PostHog) => void): void {
  if (sdk) return fn(sdk)
  sdkLoad ??= import('posthog-js/dist/module.slim').then(
    (mod) => (sdk = mod.default),
  )
  void sdkLoad.then(fn)
}
let suppressed = true
let analyticsPolicy: WebsiteAnalyticsPolicy = 'unknown'
let lastPageview = { path: '', at: 0 }

export function sanitizeWebsiteCapture(
  result: CaptureResult | null,
): CaptureResult | null {
  if (!result || !ALLOWED_EVENTS.has(result.event)) return null
  const properties = Object.fromEntries(
    Object.entries(result.properties).filter(([key]) =>
      ALLOWED_PROPERTIES.has(key),
    ),
  )
  for (const key of ['utm_source', 'utm_medium', 'utm_campaign']) {
    if (
      typeof properties[key] !== 'string' ||
      !/^[a-zA-Z0-9._-]{1,64}$/.test(properties[key])
    ) {
      delete properties[key]
    }
  }
  if (
    typeof properties.$referring_domain !== 'string' ||
    !/^[a-zA-Z0-9.-]{1,120}$/.test(properties.$referring_domain)
  ) {
    delete properties.$referring_domain
  }
  if (!isPlanCohort(properties.plan_cohort)) delete properties.plan_cohort
  if (!isWidgetLimit(properties.free_widget_limit)) {
    delete properties.free_widget_limit
  }
  const path =
    typeof properties.path === 'string' ? allowedPath(properties.path) : null
  if (path && typeof window !== 'undefined') {
    properties.path = path
    properties.$pathname = path
    properties.$host = window.location.hostname
    properties.$current_url = `${window.location.origin}${path}`
  } else {
    delete properties.$current_url
    delete properties.$pathname
    delete properties.$host
  }
  return {
    ...result,
    properties: {
      ...properties,
      $ip: null,
      $geoip_disable: true,
    },
    $set: undefined,
    $set_once: undefined,
  }
}

function configured(): boolean {
  return Boolean(import.meta.env.PROD && import.meta.env.VITE_POSTHOG_KEY)
}

function initialize(): boolean {
  if (!configured()) return false
  if (!initialized) {
    withSdk((posthog) =>
      posthog.init(import.meta.env.VITE_POSTHOG_KEY, {
        api_host: '/ingest',
        ui_host: 'https://us.posthog.com',
        advanced_disable_flags: true,
        autocapture: false,
        before_send: sanitizeWebsiteCapture,
        capture_pageview: false,
        capture_pageleave: false,
        capture_performance: false,
        disable_session_recording: true,
        disable_surveys: true,
        person_profiles: 'identified_only',
        opt_out_capturing_by_default: true,
        opt_out_persistence_by_default: true,
        persistence: 'localStorage',
        // Limited service-provider analytics use the regional policy and Scrollr choice below.
        respect_dnt: false,
      }),
    )
    initialized = true
  }
  return true
}

export function getWebsiteAnalyticsDecision(): WebsiteAnalyticsDecision {
  if (typeof window === 'undefined') return 'unknown'
  const value = localStorage.getItem(STORAGE_KEY)
  if (value === 'enabled' || value === 'declined') return value
  return analyticsPolicy === 'default-on' ? 'enabled' : 'unknown'
}

export function getWebsiteAnalyticsPolicy(): WebsiteAnalyticsPolicy {
  return analyticsPolicy
}

export function normalizeWebsiteAnalyticsPolicy(
  policy: unknown,
): Exclude<WebsiteAnalyticsPolicy, 'unknown'> {
  return policy === 'default-on' ? 'default-on' : 'consent-required'
}

export function setWebsiteAnalyticsPolicy(
  policy: WebsiteAnalyticsPolicy,
): void {
  analyticsPolicy = policy
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('scrollr:analytics-consent-changed'))
  }
}

export function setWebsiteAnalyticsDecision(
  decision: Exclude<WebsiteAnalyticsDecision, 'unknown'>,
): void {
  if (typeof window === 'undefined') return
  localStorage.setItem(STORAGE_KEY, decision)
  if (decision === 'enabled') {
    if (initialize()) {
      withSdk((posthog) => {
        posthog.reset()
        posthog.opt_in_capturing({ captureEventName: false })
      })
    }
  } else {
    sessionStorage.removeItem(SIGNUP_FLOW_KEY)
    if (initialize()) {
      withSdk((posthog) => {
        posthog.reset()
        posthog.opt_out_capturing()
      })
    }
  }
  window.dispatchEvent(new CustomEvent('scrollr:analytics-consent-changed'))
}

function allowedPath(rawPath: string): string | null {
  const path = rawPath.split(/[?#]/, 1)[0] || '/'
  return PRIVATE_PATHS.some(
    (privatePath) => path === privatePath || path.startsWith(privatePath),
  )
    ? null
    : path
}

function ready(): boolean {
  if (suppressed) return false
  if (getWebsiteAnalyticsDecision() !== 'enabled') return false
  const needsOptIn = !initialized
  if (!initialize()) return false
  if (needsOptIn) {
    withSdk((posthog) => posthog.opt_in_capturing({ captureEventName: false }))
  }
  return true
}

export function setWebsiteAnalyticsSuppressed(next: boolean): void {
  suppressed = next
}

export function captureWebsitePageview(rawPath: string): void {
  const path = allowedPath(rawPath)
  if (!path || !ready()) return
  const now = Date.now()
  if (lastPageview.path === path && now - lastPageview.at < 1000) return
  lastPageview = { path, at: now }
  const properties: Record<string, string> = {
    path,
    surface: 'website',
    $current_url: `${window.location.origin}${path}`,
    $pathname: path,
    $host: window.location.hostname,
  }
  if (typeof document !== 'undefined' && document.referrer) {
    try {
      const referrer = new URL(document.referrer)
      if (referrer.hostname !== window.location.hostname) {
        properties.$referring_domain = referrer.hostname.slice(0, 120)
      }
    } catch {
      // Invalid referrers are ignored, never forwarded verbatim.
    }
  }
  if (typeof window !== 'undefined' && window.location.search) {
    const params = new URLSearchParams(window.location.search)
    for (const [query, property] of [
      ['utm_source', 'utm_source'],
      ['utm_medium', 'utm_medium'],
      ['utm_campaign', 'utm_campaign'],
    ] as const) {
      const value = params.get(query)
      if (value && /^[a-zA-Z0-9._-]{1,64}$/.test(value)) {
        properties[property] = value
      }
    }
  }
  withSdk((posthog) => posthog.capture('$pageview', properties))
}

export function captureWebsiteEvent(
  event: WebsiteAnalyticsEvent,
  properties: { platform?: string } = {},
): void {
  if (typeof window === 'undefined' || !allowedPath(window.location.pathname))
    return
  if (!ready()) return
  const safeProperties: Record<string, string> = { surface: 'website' }
  if (properties.platform && ALLOWED_PLATFORMS.has(properties.platform)) {
    safeProperties.platform = properties.platform
  }
  withSdk((posthog) => posthog.capture(event, safeProperties))
}

export function beginWebsiteSignupFlow(): void {
  if (
    typeof window === 'undefined' ||
    !allowedPath(window.location.pathname) ||
    !ready()
  )
    return
  sessionStorage.setItem(SIGNUP_FLOW_KEY, 'pending')
}

export function hasPendingWebsiteSignupFlow(): boolean {
  if (typeof window === 'undefined') return false
  return sessionStorage.getItem(SIGNUP_FLOW_KEY) === 'pending'
}

export interface WebsiteAnalyticsContext {
  eligible: boolean
  verified: boolean
  analytics_distinct_id?: string
  /** Which Free allowance the account holds. Not personal data. */
  plan_cohort?: PlanCohort
  free_widget_limit?: number
}

export function applyWebsiteAnalyticsContext(
  context: WebsiteAnalyticsContext,
): boolean {
  if (typeof window === 'undefined') return false
  const pending = hasPendingWebsiteSignupFlow()
  const distinctID = context.analytics_distinct_id ?? ''
  sessionStorage.removeItem(SIGNUP_FLOW_KEY)
  if (!initialize()) return false
  const validContext =
    context.eligible &&
    /^[0-9a-f]{64}$/i.test(distinctID) &&
    getWebsiteAnalyticsDecision() === 'enabled'
  withSdk((posthog) => {
    const currentID = posthog.get_distinct_id()
    const hasPriorAccountIdentity = /^[0-9a-f]{64}$/i.test(currentID)
    if (
      hasPriorAccountIdentity &&
      (!validContext || currentID !== distinctID)
    ) {
      posthog.reset()
    }
    if (!validContext) return
    posthog.opt_in_capturing({ captureEventName: false })
    posthog.identify(distinctID)
    // Only the two known cohort names and a sane whole-number limit are
    // ever sent; anything else from the server is dropped here.
    const cohort = {
      ...(isPlanCohort(context.plan_cohort)
        ? { plan_cohort: context.plan_cohort }
        : {}),
      ...(isWidgetLimit(context.free_widget_limit)
        ? { free_widget_limit: context.free_widget_limit }
        : {}),
    }
    // Registered so later events from this account carry the cohort too.
    // A value the server did not send this time is removed, so an old one
    // never lingers.
    dropCohortProperties(
      posthog,
      COHORT_PROPERTIES.filter((key) => !(key in cohort)),
    )
    if (
      Object.keys(cohort).length > 0 &&
      typeof posthog.register === 'function'
    ) {
      posthog.register(cohort)
    }
    if (pending && context.verified) {
      posthog.capture('signup_completed', { surface: 'website', ...cohort })
    }
  })
  return validContext
}

/**
 * Call before capturing for a signed-out visitor: cohort properties left
 * in storage by an earlier signed-in visit must not ride on their events.
 * Does nothing unless capture is about to happen anyway.
 */
export function clearWebsiteAnalyticsCohort(): void {
  if (typeof window === 'undefined' || !ready()) return
  withSdk((posthog) => dropCohortProperties(posthog))
}

export function resetWebsiteAnalyticsIdentity(): void {
  if (!initialized) return
  withSdk((posthog) => {
    posthog.reset()
    dropCohortProperties(posthog)
    if (getWebsiteAnalyticsDecision() === 'enabled') {
      posthog.opt_in_capturing({ captureEventName: false })
    }
  })
}
