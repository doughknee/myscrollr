import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { notFound } from '@tanstack/react-router'
import { initSentry, reactErrorHandlers, scrubEvent } from './sentry'
import type * as Sentry from '@sentry/react'
import type { ErrorEvent } from '@sentry/react'
import { judged, reportHttpFailure, safeReport } from '@/lib/errorReport'

const sdk = vi.hoisted(() => ({
  init: vi.fn(),
  captureException: vi.fn(),
  reactReport: vi.fn(),
}))
vi.mock('@sentry/react', () => ({
  init: sdk.init,
  captureException: sdk.captureException,
  captureReactException: sdk.reactReport,
}))

const SECRET = 'private-canary'
const ORIGIN = 'https://myscrollr.com'

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: ORIGIN } })
  vi.stubGlobal('document', {
    querySelector: (selector: string) =>
      selector.includes('/assets/main-Ab12Cd34.js'),
  })
  vi.stubGlobal('navigator', { onLine: true })
})
afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

/** An event as the SDK builds it for an error it caught on its own. */
const automaticEvent = (type = `Error${SECRET}`): ErrorEvent => ({
  type: undefined,
  event_id: 'e1',
  message: SECRET,
  transaction: `/u/${SECRET}`,
  extra: { arguments: [SECRET] },
  user: { id: SECRET, email: `${SECRET}@mail.example` },
  tags: { scope: SECRET },
  fingerprint: [SECRET],
  contexts: { react: { componentStack: `at ${SECRET}` } },
  request: { url: `${ORIGIN}/callback?code=${SECRET}` },
  breadcrumbs: [{ category: 'navigation', data: { to: SECRET } }],
  exception: {
    values: [
      {
        type,
        value: `boom ${SECRET}`,
        mechanism: {
          type: 'auto.browser.global_handlers.onerror',
          handled: false,
          data: { handler: SECRET },
        },
        stacktrace: {
          frames: [
            {
              filename: `${ORIGIN}/u/${SECRET}?token=${SECRET}`,
              function: SECRET,
              lineno: 1,
              colno: 2,
            },
            {
              filename: `${ORIGIN}/assets/main-Ab12Cd34.js?v=${SECRET}`,
              function: SECRET,
            },
            {
              filename: `${ORIGIN}/assets/${SECRET}-Ab12Cd34.js`,
              function: SECRET,
            },
            {
              filename: `${ORIGIN}/assets/main-Ab12Cd34.js`,
              function: SECRET,
              lineno: 10,
              colno: 20,
              vars: { token: SECRET },
            },
          ],
        },
      },
    ],
  },
  debug_meta: {
    images: [
      {
        type: 'sourcemap',
        code_file: `${ORIGIN}/assets/main-Ab12Cd34.js`,
        debug_id: 'd1',
      },
      { type: 'sourcemap', code_file: `${ORIGIN}/u/${SECRET}`, debug_id: 'd2' },
    ],
  },
})

describe('error report privacy', () => {
  it('removes auth URLs and breadcrumbs and disables unsanitized tracing', () => {
    vi.stubGlobal('__APP_VERSION__', 'test')
    vi.stubEnv('PROD', true)
    vi.stubEnv('VITE_SENTRY_DSN', 'https://key@example.test/1')
    initSentry()
    const options = sdk.init.mock.calls[0][0] as Parameters<
      typeof Sentry.init
    >[0] & {}
    for (const url of [
      '/callback?code=secret#token',
      'not a url?code=secret',
    ]) {
      const event: ErrorEvent = {
        type: undefined,
        request: { url, headers: { Authorization: 'secret' } },
        breadcrumbs: [
          { category: 'navigation', data: { from: url, to: '/account' } },
        ],
      }
      expect(options.beforeSend!(event, {})).toBe(event)
      expect(JSON.stringify(event)).not.toContain('secret')
      expect(event.request).toBeUndefined()
      expect(event.breadcrumbs).toBeUndefined()
    }
    expect(options.maxBreadcrumbs).toBe(0)
    expect(options.beforeBreadcrumb!({ category: 'navigation' }, {})).toBeNull()
    expect(options.tracesSampleRate).toBe(0)
  })

  it('reduces an error the SDK caught to its type and our bundle locations', () => {
    const hint = {
      originalException: new Error(SECRET),
      attachments: [{ filename: 'state.json', data: SECRET }],
    }
    const event = scrubEvent(automaticEvent(), hint)!

    expect(JSON.stringify(event)).not.toContain(SECRET)
    expect(hint.attachments).toBeUndefined()
    expect(event.tags).toBeUndefined()
    expect(event.fingerprint).toBeUndefined()
    expect(event.exception!.values![0]).toEqual({
      type: 'Error',
      value: undefined,
      mechanism: {
        type: 'auto.browser.global_handlers.onerror',
        handled: false,
      },
      stacktrace: {
        frames: [
          { filename: '[external]', in_app: false },
          { filename: '[external]', in_app: false },
          { filename: '[external]', in_app: false },
          {
            filename: 'app:///assets/main-Ab12Cd34.js',
            abs_path: 'app:///assets/main-Ab12Cd34.js',
            lineno: 10,
            colno: 20,
            in_app: true,
          },
        ],
      },
    })
    // Use the same file name on the frame and its source map reference.
    expect(event.debug_meta!.images).toEqual([
      {
        type: 'sourcemap',
        code_file: 'app:///assets/main-Ab12Cd34.js',
        debug_id: 'd1',
      },
    ])
    expect(
      scrubEvent(automaticEvent('TypeError'), {})!.exception!.values![0],
    ).toMatchObject({ type: 'TypeError' })
  })

  it('keeps the message of our own report, with its own tags only', () => {
    reportHttpFailure('GET', `/admin/accounts/${SECRET}`, 500, 'http')
    const error = sdk.captureException.mock.calls[0][0] as Error
    const event = automaticEvent('HttpClientError')
    event.exception!.values![0].value = error.message

    const sent = scrubEvent(event, { originalException: error })!
    expect(sent.exception!.values![0].value).toBe(
      'http-client GET /admin/accounts/:id 500',
    )
    expect(sent.tags).toEqual(safeReport(error)!.tags)
    expect(sent.tags).not.toHaveProperty('scope')
    expect(sent.fingerprint).toEqual([
      'http-client',
      'GET',
      '/admin/accounts/:id',
      '500',
    ])
    expect(JSON.stringify(sent)).not.toContain(SECRET)
  })

  it('drops what is not a fault, whoever captured it', () => {
    const cancelled = new DOMException(SECRET, 'AbortError')
    expect(scrubEvent(automaticEvent(), { originalException: cancelled })).toBe(
      null,
    )
    expect(scrubEvent(automaticEvent('AbortError'), {})).toBeNull()
    expect(
      scrubEvent(automaticEvent(), {
        originalException: judged(new Error('Email is invalid')),
      }),
    ).toBeNull()

    vi.stubGlobal('navigator', { onLine: false })
    expect(
      scrubEvent(automaticEvent(), { originalException: new Error('x') }),
    ).toBeNull()
  })
})

describe('React root error hooks', () => {
  it('reports a render error and ignores the router saying not found', () => {
    const { onCaughtError, onUncaughtError } = reactErrorHandlers()
    const info = { componentStack: 'at Page' }
    onCaughtError(notFound(), info)
    onUncaughtError(notFound(), info)
    expect(sdk.reactReport).not.toHaveBeenCalled()

    const error = new Error('render failed')
    onCaughtError(error, info)
    onUncaughtError(error, info)
    expect(sdk.reactReport).toHaveBeenCalledTimes(2)
    expect(
      sdk.reactReport.mock.calls.map(([, , hint]) => hint.mechanism.handled),
    ).toEqual([true, false])
  })
})
