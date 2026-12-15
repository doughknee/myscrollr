import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const capture = vi.hoisted(() => vi.fn())
vi.mock('@sentry/react', () => ({ captureException: capture }))

// Planted in every place a real request carries something private.
const SECRET = 'private-canary'
const getToken = () => Promise.resolve(`token-${SECRET}`)

// A fresh module graph per test, so the repeat window never carries over.
async function load() {
  vi.resetModules()
  return {
    ...(await import('@/api/client')),
    ...(await import('@/api/adminRequest')),
    ...(await import('./errorReport')),
  }
}

const answer = (body: string, status: number) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response(body, { status }))),
  )

/** Everything handed to the SDK for one capture, as the text it would send. */
function sentText(call = 0) {
  const [error, context] = capture.mock.calls[call] as [Error, object]
  return JSON.stringify([error.name, error.message, context])
}

const fingerprint = (call = 0) =>
  (capture.mock.calls[call][1] as { fingerprint: Array<string> }).fingerprint

beforeEach(() => {
  capture.mockClear()
  vi.stubGlobal('window', {})
  vi.stubGlobal('navigator', { onLine: true })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('API failures are reported without anything private', () => {
  it('reports a 5xx on a real billing path by route, method and status', async () => {
    const { billingApi } = await load()
    answer(`{"error":"pq: ${SECRET}"}`, 500)
    await expect(
      billingApi.getCheckoutReturn(`cs_live_${SECRET}`, getToken),
    ).rejects.toThrow('on our side')

    expect(capture).toHaveBeenCalledTimes(1)
    expect(fingerprint()).toEqual([
      'http-client',
      'GET',
      '/checkout/return',
      '500',
    ])
    expect(capture.mock.calls[0][1]).toMatchObject({
      tags: {
        source: 'http-client',
        endpoint: '/checkout/return',
        method: 'GET',
        status: '500',
        failure: 'http',
      },
    })
    expect(sentText()).not.toContain(SECRET)
  })

  it('reports a 2xx body that is not JSON, and one that is the wrong shape', async () => {
    const { userApi, catalogApi } = await load()
    answer(`<html>${SECRET}</html>`, 200)
    await expect(userApi.overview(getToken)).rejects.toThrow()
    expect(fingerprint()).toEqual([
      'http-client',
      'GET',
      '/users/me/overview',
      '200',
    ])

    answer(`{"widgets":"${SECRET}"}`, 200)
    await expect(catalogApi.get()).rejects.toThrow('Unexpected catalog')
    expect(fingerprint(1)).toEqual(['http-client', 'GET', '/catalog', '200'])
    expect(sentText() + sentText(1)).not.toContain(SECRET)
  })

  it('masks every dynamic segment of a staff route, and any route it does not know', async () => {
    const { boundedAdminRequest } = await load()
    answer(`{"error":"${SECRET}"}`, 503)
    const call = (path: string) =>
      boundedAdminRequest(getToken, path, 'failed', 'timed out', {
        method: 'POST',
        body: JSON.stringify({ text: SECRET }),
      }).catch(() => undefined)

    await call(`/admin/support/case/${SECRET}%40mail.example/reply?q=${SECRET}`)
    await call(`/admin/${SECRET}/new-thing`)

    expect(fingerprint()).toEqual([
      'http-client',
      'POST',
      '/admin/support/case/:id/reply',
      '503',
    ])
    expect(fingerprint(1)).toEqual(['http-client', 'POST', '/unlisted', '503'])
    expect(sentText() + sentText(1)).not.toContain(SECRET)
  })

  it('reports an unparseable staff response', async () => {
    const { boundedAdminRequest } = await load()
    answer(`not json ${SECRET}`, 200)
    await expect(
      boundedAdminRequest(getToken, '/admin/overview', 'failed', 'timed out'),
    ).rejects.toThrow()
    expect(fingerprint()).toEqual([
      'http-client',
      'GET',
      '/admin/overview',
      '200',
    ])
  })

  it('reports no answer as status 0 while online, and nothing while offline', async () => {
    const { billingApi, boundedAdminRequest } = await load()
    vi.stubGlobal('fetch', () =>
      Promise.reject(new TypeError(`Failed to fetch ${SECRET}`)),
    )
    await expect(billingApi.getSubscription(getToken)).rejects.toThrow(
      'Could not reach Scrollr',
    )
    await boundedAdminRequest(getToken, '/admin/me', 'f', 't').catch(() => {})
    expect(fingerprint()).toEqual([
      'http-client',
      'GET',
      '/users/me/subscription',
      '0',
    ])
    expect(fingerprint(1)).toEqual(['http-client', 'GET', '/admin/me', '0'])
    expect(sentText() + sentText(1)).not.toContain(SECRET)

    capture.mockClear()
    vi.stubGlobal('navigator', { onLine: false })
    await expect(billingApi.createPortalSession(getToken)).rejects.toThrow()
    await boundedAdminRequest(getToken, '/admin/settings', 'f', 't').catch(
      () => {},
    )
    expect(capture).not.toHaveBeenCalled()
  })

  it('stays silent when the caller cancels', async () => {
    const { authenticatedFetch, boundedAdminRequest } = await load()
    const controller = new AbortController()
    controller.abort()
    vi.stubGlobal('fetch', () =>
      Promise.reject(new DOMException('Aborted', 'AbortError')),
    )
    const options = { signal: controller.signal }
    await expect(
      authenticatedFetch('/users/me/overview', options, getToken),
    ).rejects.toThrow()
    await expect(
      boundedAdminRequest(getToken, '/admin/me', 'f', 't', options),
    ).rejects.toThrow()
    // Fetch may reject with AbortError without aborting the caller's signal.
    await expect(authenticatedFetch('/catalog', {}, getToken)).rejects.toThrow()
    await expect(
      boundedAdminRequest(getToken, '/admin/me', 'f', 't'),
    ).rejects.toThrow()
    expect(capture).not.toHaveBeenCalled()
  })

  it('reports a dropped body stream once as a network failure', async () => {
    const { authenticatedFetch, reportCaught } = await load()
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError(SECRET))
            },
          }),
        ),
      ),
    )
    const err = await authenticatedFetch('/catalog', {}, getToken).catch(
      (e: unknown) => e,
    )
    reportCaught('checkout', 'init', err)
    expect(capture).toHaveBeenCalledTimes(1)
    expect(fingerprint()).toEqual(['http-client', 'GET', '/catalog', '0'])
    expect(sentText()).not.toContain(SECRET)
  })

  it('stays silent for an expected 4xx, also when the screen catches it', async () => {
    const { billingApi, boundedAdminRequest, reportCaught } = await load()
    for (const status of [400, 401, 403, 404, 409, 422, 429]) {
      answer('{"error":"That trial has ended"}', status)
      const error = await billingApi
        .confirmSubscription(`seti_${SECRET}`, 'price_1', getToken, true)
        .catch((err: unknown) => err)
      reportCaught('checkout', 'submit', error)
      await boundedAdminRequest(getToken, '/admin/me', 'f', 't').catch(() => {})
    }
    expect(capture).not.toHaveBeenCalled()
  })

  it('sends a repeat once inside the window, and again after it', async () => {
    const { billingApi } = await load()
    vi.useFakeTimers({ toFake: ['Date'] })
    answer('{}', 502)
    const fail = () => billingApi.getSubscription(getToken).catch(() => {})
    await fail()
    await fail()
    expect(capture).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(31_000)
    await fail()
    expect(capture).toHaveBeenCalledTimes(2)
  })

  it('reports nothing during prerender', async () => {
    const { billingApi } = await load()
    vi.unstubAllGlobals()
    answer('{}', 500)
    await expect(billingApi.getSubscription(getToken)).rejects.toThrow()
    expect(capture).not.toHaveBeenCalled()
  })
})

describe('the helper cannot be made to leak by its caller', () => {
  it('drops a 4xx and masks an unknown method or path', async () => {
    const { reportHttpFailure } = await load()
    reportHttpFailure(SECRET, '/catalog', 401, 'http')
    reportHttpFailure('GET', '/catalog', 404, 'http')
    reportHttpFailure('GET', '/catalog', 422, 'parse')
    reportHttpFailure('GET', '/catalog', 409, 'network')
    reportHttpFailure('GET', '/catalog', 500, SECRET as 'http')
    reportHttpFailure('GET', '/catalog', Number.NaN, 'parse')
    expect(capture).not.toHaveBeenCalled()

    reportHttpFailure(SECRET, `/users/${SECRET}?token=${SECRET}`, 500, 'http')
    expect(fingerprint()).toEqual(['http-client', 'OTHER', '/unlisted', '500'])
    expect(sentText()).not.toContain(SECRET)
    expect(sentText().toLowerCase()).not.toContain(SECRET)
  })

  it('uses status 0 for a dropped connection after headers', async () => {
    const { reportHttpFailure } = await load()
    reportHttpFailure('post', '/business-leads', 200, 'network')
    expect(fingerprint()).toEqual([
      'http-client',
      'POST',
      '/business-leads',
      '0',
    ])
  })
})

describe('failures a screen caught', () => {
  it('sends the flow, the step and the kind of error, never the error', async () => {
    const { reportCaught } = await load()
    const thrown = new Error(`checkout broke for ${SECRET}`)
    thrown.name = `Error${SECRET}`
    reportCaught('checkout', 'init', thrown)
    reportCaught('checkout', 'confirm-setup', {
      type: 'api_error',
      message: SECRET,
      setup_intent: { id: `seti_${SECRET}`, client_secret: SECRET },
    })
    reportCaught('auth', 'callback', new TypeError(`state=${SECRET}`))

    expect(capture.mock.calls.map((call) => call[1].tags)).toEqual([
      { source: 'flow', category: 'checkout', endpoint: 'init', kind: 'other' },
      {
        source: 'flow',
        category: 'checkout',
        endpoint: 'confirm-setup',
        kind: 'api_error',
      },
      {
        source: 'flow',
        category: 'auth',
        endpoint: 'callback',
        kind: 'TypeError',
      },
    ])
    expect(fingerprint(1)).toEqual([
      'flow',
      'checkout',
      'confirm-setup',
      'api_error',
    ])
    expect(sentText() + sentText(1) + sentText(2)).not.toContain(SECRET)
  })

  it('masks a flow or step it does not know', async () => {
    const { reportCaught } = await load()
    reportCaught(SECRET as 'auth', SECRET, new Error('x'))
    reportCaught('billing', SECRET, new Error('x'))
    expect(fingerprint()).toEqual(['flow', 'other', 'other', 'Error'])
    expect(fingerprint(1)).toEqual(['flow', 'billing', 'other', 'Error'])
  })

  it('skips a declined card, a form mistake and a cancelled request', async () => {
    const { reportCaught } = await load()
    reportCaught('checkout', 'confirm-payment', { type: 'card_error' })
    reportCaught('checkout', 'confirm-setup', { type: 'validation_error' })
    reportCaught('billing', 'portal', new DOMException('Aborted', 'AbortError'))
    expect(capture).not.toHaveBeenCalled()
  })
})
