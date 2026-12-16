import * as Sentry from '@sentry/react'
import { isNotFound, isRedirect } from '@tanstack/react-router'
import type { ErrorEvent, EventHint } from '@sentry/react'
import { ERROR_NAMES, isExpected, safeReport } from '@/lib/errorReport'

declare const __APP_VERSION__: string

// The only event fields that leave the page. Everything else the SDK or an
// integration attaches (request, breadcrumbs, extra, user, contexts, message,
// transaction) can carry a URL, a token or someone's input, so it is dropped.
const EVENT_FIELDS = [
  'event_id',
  'timestamp',
  'platform',
  'level',
  'environment',
  'release',
  'sdk',
  'exception',
  'debug_meta',
  'fingerprint',
  'tags',
]

/**
 * A stack location is kept only when it is one of our own built bundles, and
 * then only as its file name. A page URL (inline script), an extension or a
 * third-party script becomes undefined.
 */
function buildAsset(url: string | undefined): string | undefined {
  const prefix = `${window.location.origin}/assets/`
  const name = url?.startsWith(prefix) ? url.slice(prefix.length) : ''
  if (!/^[\w.$-]+-[\w-]{8}\.js$/.test(name)) return undefined
  // A stack URL can be constructed by a third party. Only trust module
  // names actually linked by this build, even on our own origin.
  const asset = `/assets/${name}`
  const selector = `script[type="module"][src="${asset}"],link[rel="modulepreload"][href="${asset}"]`
  return document.querySelector(selector) ? `app://${asset}` : undefined
}

/**
 * Reduce an event to the allowlist above. An error the SDK caught on its own
 * keeps its (allowlisted) type and where in our bundles it happened; its
 * message and function names are dropped because either can hold user input.
 * Only the synthetic errors from `lib/errorReport` keep their message.
 */
export function scrubEvent(
  event: ErrorEvent,
  hint: EventHint,
): ErrorEvent | null {
  // Not faults, whoever captured them (us, React or the SDK's own handlers):
  // an offline visitor, a cancelled request, a failure the HTTP layer judged.
  if (
    navigator.onLine === false ||
    isExpected(hint.originalException) ||
    event.exception?.values?.some((value) => value.type === 'AbortError')
  ) {
    return null
  }
  // Attachments ride in the envelope beside the event; none are ever ours.
  delete hint.attachments

  const fields = event as unknown as Record<string, unknown>
  for (const key of Object.keys(fields)) {
    if (!EVENT_FIELDS.includes(key)) delete fields[key]
  }
  // Tags set on a scope by anything else would merge in, so they are replaced
  // by the report's own rather than filtered.
  const safe = safeReport(hint.originalException)
  event.tags = safe?.tags
  event.fingerprint = safe?.fingerprint
  if (event.exception?.values) {
    event.exception.values = event.exception.values.map((value) => ({
      type: ERROR_NAMES.includes(value.type ?? '') ? value.type : 'Error',
      value: safe?.fingerprint.join(' '),
      mechanism: value.mechanism && {
        type: value.mechanism.type,
        handled: value.mechanism.handled,
      },
      stacktrace: {
        frames: (value.stacktrace?.frames ?? []).map((frame) => {
          const file = buildAsset(frame.abs_path ?? frame.filename)
          return file
            ? {
                filename: file,
                abs_path: file,
                lineno: frame.lineno,
                colno: frame.colno,
                in_app: true,
              }
            : { filename: '[external]', in_app: false }
        }),
      },
    }))
  }
  // Source maps are matched by debug id, keyed on the same file name.
  if (event.debug_meta?.images) {
    event.debug_meta.images = event.debug_meta.images.filter((image) => {
      if (image.type !== 'sourcemap') return false
      const file = buildAsset(image.code_file)
      if (file) image.code_file = file
      return Boolean(file)
    })
  }
  return event
}

/**
 * Initialize Sentry for the marketing site.
 *
 * Privacy posture (see AGENTS.md "Error Monitoring — Sentry"):
 * - No IPs, no cookies, no query strings (Logto auth flow includes
 *   `code=` / `state=` in URLs)
 * - No request bodies or headers
 * - No user emails or usernames
 * - No error text, function names or page URLs: events are reduced to an
 *   allowlist by `scrubEvent`, and stack frames to our own bundle file names
 * - Trace propagation locked to api.myscrollr.com — never to
 *   Stripe, Logto, or any third party
 *
 * SSR safety: the entire init body is gated on `typeof window !== 'undefined'`
 * so the prerender pass (Node, no browser globals) is a no-op. The Sentry
 * React SDK touches `window` at module top-level; gating prevents prerender
 * crashes.
 */
export function initSentry() {
  // Build-time / prerender / SSR — skip
  if (typeof window === 'undefined') return
  if (!import.meta.env.VITE_SENTRY_DSN) return
  // Dev mode — never report
  if (!import.meta.env.PROD) return

  const client = Sentry.init({
    dsn: import.meta.env.VITE_SENTRY_DSN,
    // Same-origin tunnel avoids browser tracking protection/ad blockers
    // blocking direct requests to GlitchTip.
    tunnel: '/api/sentry-envelope',
    environment: 'production',
    release: `myscrollr-web@${__APP_VERSION__}`,

    // Privacy: do not send any default PII (IP, cookies, etc.)
    sendDefaultPii: false,
    attachStacktrace: true,
    maxBreadcrumbs: 0,
    beforeBreadcrumb: () => null,

    tracesSampleRate: 0,
    // Only attach tracing headers to our own API. NEVER to third-party
    // services (Stripe, Logto, TwelveData, ESPN, RSS sources).
    tracePropagationTargets: [/^https:\/\/api\.myscrollr\./],

    beforeSend: scrubEvent,
  })
  // The SDK's own processing errors bypass beforeSend.
  client?.addEventProcessor((event, hint) =>
    hint.data?.__sentry__ ? null : event,
  )
}

/**
 * React 19 root error hooks. They reach what the top-level boundary cannot:
 * errors the router's own boundaries catch, and errors nothing catches. The
 * SDK marks an error it has captured, so one the boundary also sees is sent
 * once. A not-found or a redirect is the router working, not a fault.
 */
export function reactErrorHandlers() {
  const handler =
    (handled: boolean) =>
    (error: unknown, info: { componentStack?: string }) => {
      if (isNotFound(error) || isRedirect(error) || isExpected(error)) return
      // reactErrorHandler() without a callback marks even recovered errors as
      // unhandled, which incorrectly counts them as crashed sessions.
      Sentry.captureReactException(error, info, {
        mechanism: { type: 'auto.function.react.error_handler', handled },
      })
    }
  return { onCaughtError: handler(true), onUncaughtError: handler(false) }
}
