import * as Sentry from '@sentry/react'

/**
 * Privacy-safe reports for failures the UI already handled (AGENTS.md "Error
 * Monitoring"). Every event is a synthetic error built from the constants in
 * this file: the caught error, its message, the URL, the headers and the body
 * never leave the page.
 */

// Every API route the site calls. `:id` stands for any dynamic segment. A path
// that matches none is reported as `/unlisted`, so raw input is never sent.
const ROUTES = [
  '/catalog',
  '/tier-limits',
  '/business-leads',
  '/public/analytics-policy',
  '/invite/complete',
  '/invite/username-available',
  '/support/ticket',
  '/support/ticket/public',
  '/checkout/session',
  '/checkout/lifetime',
  '/checkout/setup-intent',
  '/checkout/subscribe',
  '/checkout/payment-intent',
  '/checkout/return',
  '/users/me/preferences',
  '/users/me/overview',
  '/users/me/profile',
  '/users/me/password/reset',
  '/users/me/export',
  '/users/me/delete',
  '/users/me/delete/cancel',
  '/users/me/delete/status',
  '/users/me/verify-website-signup',
  '/users/me/subscription',
  '/users/me/subscription/preview',
  '/users/me/subscription/plan',
  '/users/me/subscription/cancel',
  '/users/me/subscription/portal',
  '/admin/me',
  '/admin/overview',
  '/admin/versions',
  '/admin/accounts',
  '/admin/accounts/:id',
  '/admin/admins',
  '/admin/admins/:id',
  '/admin/settings',
  '/admin/analytics',
  '/admin/audience',
  '/admin/desktop-usage',
  '/admin/product-analytics',
  '/admin/revenue',
  '/admin/website',
  '/admin/week1-return',
  '/admin/presence/live',
  '/admin/support/queue',
  '/admin/support/search',
  '/admin/support/summary',
  '/admin/support/autosend',
  '/admin/support/stream',
  '/admin/support/case/:id',
  '/admin/support/case/:id/dismiss',
  '/admin/support/case/:id/link',
  '/admin/support/case/:id/reply',
  '/admin/support/case/:id/restore',
  '/admin/support/draft/:id/:id',
]

/** The allowlisted route a path belongs to. Returns a constant, never input. */
export function normalizeRoute(path: string): string {
  const segments = path.split(/[?#]/, 1)[0].split('/')
  return (
    ROUTES.find((route) => {
      const parts = route.split('/')
      return (
        parts.length === segments.length &&
        parts.every((part, i) => part === ':id' || part === segments[i])
      )
    }) ?? '/unlisted'
  )
}

/** Error names an event may carry. Anything else is sent as plain `Error`. */
export const ERROR_NAMES = [
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'AggregateError',
  'TimeoutError',
  'NetworkError',
  'NotAllowedError',
  'SecurityError',
  'QuotaExceededError',
  'LogtoError',
  'LogtoClientError',
  'LogtoRequestError',
  'OidcError',
  'HttpClientError',
  'HandledError',
]

// Stripe error types that are a fault, not a customer's card or form.
const STRIPE_FAULTS = [
  'api_error',
  'api_connection_error',
  'authentication_error',
  'idempotency_error',
  'invalid_request_error',
  'rate_limit_error',
]
// A declined card and a form mistake are the customer's to fix, not ours.
const STRIPE_EXPECTED = ['card_error', 'validation_error']

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
const FAILURES = ['http', 'network', 'timeout', 'parse']

// Where a screen can catch a failure: the flow, then the step inside it.
const FLOWS = {
  auth: ['callback', 'sign-in'],
  checkout: ['init', 'submit', 'confirm-payment', 'confirm-setup'],
  billing: ['subscription', 'portal', 'cancel'],
}

// A retry loop or a doubled effect is one failure. Later repeats are sent and
// grouped by fingerprint, so the count stays honest.
const REPEAT_MS = 30_000
const lastSent = new Map<string, number>()

interface SafeReport {
  tags: Record<string, string>
  fingerprint: Array<string>
}
const safeReports = new WeakMap<object, SafeReport>()
const judgedErrors = new WeakSet<object>()

const isObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null

/**
 * The tags and fingerprint of a synthetic error built here. `beforeSend` sends
 * exactly these and keeps the message; every other event loses both.
 */
export const safeReport = (error: unknown) =>
  isObject(error) ? safeReports.get(error) : undefined

/**
 * Marks an error the HTTP layer has already reported or chosen to skip (an
 * expected 4xx), so neither a caller's catch nor the SDK reports it again.
 */
export function judged<T>(error: T): T {
  if (isObject(error)) judgedErrors.add(error)
  return error
}

export function isExpected(error: unknown) {
  if (!isObject(error)) return false
  const { name, status } = error as { name?: unknown; status?: unknown }
  return (
    judgedErrors.has(error) ||
    name === 'AbortError' ||
    (typeof status === 'number' && status >= 400 && status < 500)
  )
}

function capture(
  name: string,
  tags: Record<string, string>,
  fingerprint: Array<string>,
) {
  // Prerender has no browser; an offline visitor is not a fault of ours.
  if (typeof window === 'undefined' || navigator.onLine === false) return
  const key = fingerprint.join(' ')
  const now = Date.now()
  if (now - (lastSent.get(key) ?? -Infinity) < REPEAT_MS) return
  lastSent.set(key, now)
  const error = new Error(key)
  error.name = name
  safeReports.set(error, { tags, fingerprint })
  Sentry.captureException(error, { tags, fingerprint })
}

/**
 * A failed API call: a 5xx, an unreadable 2xx body, or no answer while online.
 * Anything else (a 4xx, an unknown method or kind) is dropped or masked here,
 * so a careless caller cannot leak through this function.
 */
export function reportHttpFailure(
  method: string | undefined,
  path: string,
  status: number,
  failure: 'http' | 'network' | 'timeout' | 'parse',
) {
  if (!FAILURES.includes(failure) || (status >= 400 && status < 500)) return
  const code = failure === 'network' || failure === 'timeout' ? 0 : status
  const least = failure === 'http' ? 500 : failure === 'parse' ? 200 : 0
  if (!Number.isInteger(code) || code < least || code > 599) return
  const upper = (method ?? 'GET').toUpperCase()
  const verb = METHODS.includes(upper) ? upper : 'OTHER'
  const endpoint = normalizeRoute(path)
  capture(
    'HttpClientError',
    {
      source: 'http-client',
      endpoint,
      method: verb,
      status: String(code),
      failure,
    },
    ['http-client', verb, endpoint, String(code)],
  )
}

/**
 * A failure a screen caught and showed. Sends the flow, the step and what kind
 * of error it was, each from a fixed list; nothing of the error itself.
 */
export function reportCaught<TFlow extends keyof typeof FLOWS>(
  flow: TFlow,
  step: string,
  error: unknown,
) {
  if (isExpected(error)) return
  // A thrown Error has a name; an error Stripe returns has a type.
  const raw: unknown =
    error instanceof Error
      ? error.name
      : (error as { type?: unknown } | null | undefined)?.type
  const label = typeof raw === 'string' ? raw : ''
  if (STRIPE_EXPECTED.includes(label)) return
  const kind =
    ERROR_NAMES.includes(label) || STRIPE_FAULTS.includes(label)
      ? label
      : 'other'
  const category = Object.hasOwn(FLOWS, flow) ? flow : 'other'
  const endpoint =
    category !== 'other' && FLOWS[category].includes(step) ? step : 'other'
  capture('HandledError', { source: 'flow', category, endpoint, kind }, [
    'flow',
    category,
    endpoint,
    kind,
  ])
}
