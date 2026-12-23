import type { CaptureResult } from 'posthog-js'
import type posthogSlim from 'posthog-js/dist/module.slim'

type PostHog = typeof posthogSlim

export type PlanCohort = 'founding_1000' | 'standard_v2'
export type WebsiteAnalyticsDecision = 'unknown' | 'enabled' | 'declined'
export type WebsiteAnalyticsEvent = 'download_selected'
export type WebsiteAnalyticsPolicy =
  'unknown' | 'default-on' | 'consent-required'

const STORAGE_KEY = 'scrollr-analytics-consent-v1'
const SIGNUP_FLOW_KEY = 'scrollr-analytics-signup-flow-v1'
const UTM_KEY = 'scrollr:utm_params'
const UTM_PROPERTIES = ['utm_source', 'utm_medium', 'utm_campaign'] as const
const UTM_VALUE = /^[a-zA-Z0-9._-]{1,64}$/
export type WebsiteUtmParams = Partial<
  Record<(typeof UTM_PROPERTIES)[number], string>
>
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

/** Keep only the three campaign tags, and only values that look like tags. */
function validUtmParams(read: (key: string) => unknown): WebsiteUtmParams {
  const params: WebsiteUtmParams = {}
  for (const key of UTM_PROPERTIES) {
    const value = read(key)
    if (typeof value === 'string' && UTM_VALUE.test(value)) params[key] = value
  }
  return params
}

/** The campaign tags on the address the visitor is on right now. */
function urlUtmParams(): WebsiteUtmParams {
  if (typeof window === 'undefined' || !window.location.search) return {}
  const query = new URLSearchParams(window.location.search)
  return validUtmParams((key) => query.get(key))
}

// Storage can be switched off (private modes, strict settings), and then
// every call throws. Each call is guarded on its own, so sign-in, signup
// verification and opting out carry on, and only what would have been
// stored is lost.
function readSession(key: string): string | null {
  if (typeof window === 'undefined') return null
  try {
    return sessionStorage.getItem(key)
  } catch {
    return null
  }
}

function writeSession(key: string, value: string): void {
  if (typeof window === 'undefined') return
  try {
    sessionStorage.setItem(key, value)
  } catch {
    // Not stored.
  }
}

function removeSession(key: string): void {
  if (typeof window === 'undefined') return
  try {
    sessionStorage.removeItem(key)
  } catch {
    // Nothing could have been stored.
  }
}

/**
 * The campaign tags this tab arrived with. Checked again on the way out, so
 * nothing edited into storage by hand is ever sent.
 */
function storedUtmParams(): WebsiteUtmParams {
  try {
    const stored: unknown = JSON.parse(readSession(UTM_KEY) ?? 'null')
    if (typeof stored !== 'object' || stored === null) return {}
    return validUtmParams((key) => (stored as Record<string, unknown>)[key])
  } catch {
    return {}
  }
}

/** Read the stored tags and forget them: a signup is credited once. */
function takeStoredUtmParams(): WebsiteUtmParams {
  const params = storedUtmParams()
  removeSession(UTM_KEY)
  return params
}

/**
 * Remember the campaign tags (utm_source, utm_medium, utm_campaign) a visitor
 * arrived with, so a signup can still be credited to them after the address
 * changes: other pages, then the sign-in service, then /callback.
 *
 * Read from public pages only. A private address such as /callback or
 * /account never adds or replaces tags, so the ones from the landing page
 * survive the trip through it.
 *
 * Kept in this tab only and never sent from here. They reach PostHog solely
 * on signup_completed, which needs analytics switched on. A later public
 * address with new tags replaces them; one without tags leaves them alone.
 * Someone who has declined analytics has nothing stored.
 */
export function captureInitialUtmParams(): void {
  if (typeof window === 'undefined') return
  if (!allowedPath(window.location.pathname)) return
  const params = urlUtmParams()
  if (Object.keys(params).length === 0) return
  if (getWebsiteAnalyticsDecision() === 'declined') return
  writeSession(UTM_KEY, JSON.stringify(params))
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
// A choice the browser would not store. Honored for as long as the page is
// open, so declining still counts where storage is blocked.
let unsavedChoice: Exclude<WebsiteAnalyticsDecision, 'unknown'> | null = null
// Goes up each time analytics is declined or the visitor signs out. Work
// waiting on the SDK remembers the number it was queued under.
let consentEpoch = 0

/**
 * True while analytics is on and nobody has declined or signed out since
 * `epoch` was read. The SDK can take a moment to load; anything queued
 * behind it asks this again right before it runs.
 */
function stillAllowed(epoch: number): boolean {
  return epoch === consentEpoch && getWebsiteAnalyticsDecision() === 'enabled'
}

/** Run `fn` with the SDK, unless analytics was switched off while it loaded. */
function withSdkWhileAllowed(fn: (posthog: PostHog) => void): void {
  const epoch = consentEpoch
  withSdk((posthog) => {
    if (stillAllowed(epoch)) fn(posthog)
  })
}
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
  for (const key of UTM_PROPERTIES) {
    if (
      typeof properties[key] !== 'string' ||
      !UTM_VALUE.test(properties[key])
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
        // Campaign tags are read in this file, from public pages only. The
        // SDK must not also lift them off private addresses like /callback.
        save_campaign_params: false,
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
  if (unsavedChoice) return unsavedChoice
  let value: string | null = null
  try {
    value = localStorage.getItem(STORAGE_KEY)
  } catch {
    // Storage is blocked: fall through to the regional policy.
  }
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
  try {
    localStorage.setItem(STORAGE_KEY, decision)
    unsavedChoice = null
  } catch {
    unsavedChoice = decision
  }
  if (decision === 'enabled') {
    if (initialize()) {
      withSdkWhileAllowed((posthog) => {
        posthog.reset()
        posthog.opt_in_capturing({ captureEventName: false })
      })
    }
  } else {
    // Anything still waiting on the SDK is dropped.
    consentEpoch += 1
    removeSession(SIGNUP_FLOW_KEY)
    removeSession(UTM_KEY)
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
    withSdkWhileAllowed((posthog) =>
      posthog.opt_in_capturing({ captureEventName: false }),
    )
  }
  return true
}

export function setWebsiteAnalyticsSuppressed(next: boolean): void {
  suppressed = next
}

export function captureWebsitePageview(rawPath: string): void {
  // Before the checks below: the landing page is usually seen while capture
  // is still held back, and that is the only time its tags are in the address.
  captureInitialUtmParams()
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
  Object.assign(properties, urlUtmParams())
  withSdkWhileAllowed((posthog) => posthog.capture('$pageview', properties))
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
  withSdkWhileAllowed((posthog) => posthog.capture(event, safeProperties))
}

/**
 * Note that a sign-in was started from this tab. Only the intent is kept,
 * and nothing is sent: it does not matter which page the button was on or
 * whether capture is being held back right now. Whether signup_completed
 * goes out is decided when the account comes back verified, and that still
 * needs analytics switched on. Someone who has declined leaves no note.
 */
export function beginWebsiteSignupFlow(): void {
  if (typeof window === 'undefined') return
  captureInitialUtmParams()
  if (getWebsiteAnalyticsDecision() === 'declined') return
  writeSession(SIGNUP_FLOW_KEY, 'pending')
}

export function hasPendingWebsiteSignupFlow(): boolean {
  return readSession(SIGNUP_FLOW_KEY) === 'pending'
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
  removeSession(SIGNUP_FLOW_KEY)
  if (!initialize()) return false
  const validContext =
    context.eligible &&
    /^[0-9a-f]{64}$/i.test(distinctID) &&
    getWebsiteAnalyticsDecision() === 'enabled'
  // The signup's campaign tags are taken now, together with its marker and
  // before any wait for the SDK: a tagged page opened in the meantime can
  // then neither replace them nor be used up in their place.
  const signupUtm =
    validContext && pending && context.verified ? takeStoredUtmParams() : null
  const epoch = consentEpoch
  withSdk((posthog) => {
    // Asked again here: analytics may have been declined, or the visitor
    // signed out, while the SDK was loading.
    const allowed = validContext && stillAllowed(epoch)
    const currentID = posthog.get_distinct_id()
    const hasPriorAccountIdentity = /^[0-9a-f]{64}$/i.test(currentID)
    if (hasPriorAccountIdentity && (!allowed || currentID !== distinctID)) {
      posthog.reset()
    }
    if (!allowed) return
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
    if (signupUtm) {
      posthog.capture('signup_completed', {
        surface: 'website',
        ...signupUtm,
        ...cohort,
      })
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
  // Signing out ends the visit: anything still waiting on the SDK is
  // dropped and pending signup/campaign tags go, whether or not the SDK ever loaded.
  consentEpoch += 1
  removeSession(SIGNUP_FLOW_KEY)
  removeSession(UTM_KEY)
  if (!initialized) return
  withSdk((posthog) => {
    posthog.reset()
    dropCohortProperties(posthog)
    if (getWebsiteAnalyticsDecision() === 'enabled') {
      posthog.opt_in_capturing({ captureEventName: false })
    }
  })
}
