import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  authenticatedFetch,
  businessApi,
  gdprApi,
  parseCatalog,
  parseTierLimits,
} from './client'
import type { TokenGetter } from '@/hooks/useGetToken'
import { FALLBACK_LIMITS } from '@/lib/fallbackTierLimits'
import { CATALOG_SNAPSHOT } from '@/lib/catalog'

afterEach(() => vi.unstubAllGlobals())

const payload = {
  name: 'A',
  email: 'a@b.co',
  company: 'C',
  use_case: 'news' as const,
  message: 'hello there friend',
}

describe('form errors say what to do', () => {
  it('turns a transport failure into a sentence', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.reject(new TypeError('Failed to fetch')),
    )
    await expect(businessApi.submit(payload)).rejects.toThrow(
      'Could not reach Scrollr',
    )
  })

  it('does not echo a raw 429 or 5xx body', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        new Response('{"error":"rate limit exceeded"}', { status: 429 }),
      ),
    )
    await expect(businessApi.submit(payload)).rejects.toThrow(
      'Wait a few minutes',
    )
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        new Response('{"error":"pq: db.internal"}', { status: 500 }),
      ),
    )
    await expect(businessApi.submit(payload)).rejects.toThrow('on our side')
  })

  it('keeps the server sentence for a validation error', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        new Response('{"error":"Email is invalid"}', { status: 400 }),
      ),
    )
    await expect(businessApi.submit(payload)).rejects.toThrow(
      'Email is invalid',
    )
  })
})

describe('API shape guards fall back instead of crashing a page', () => {
  it('rejects tier limits missing a tier', () => {
    expect(() => parseTierLimits({})).toThrow()
    expect(() => parseTierLimits({ tiers: { free: {} } })).toThrow()
    expect(parseTierLimits(FALLBACK_LIMITS)).toBe(FALLBACK_LIMITS)
  })

  it('rejects a catalog with a malformed entry', () => {
    expect(() => parseCatalog({ widgets: [{ id: 'x' }] })).toThrow()
    expect(() => parseCatalog(null)).toThrow()
    const ok = { version: '1', widgets: CATALOG_SNAPSHOT }
    expect(parseCatalog(ok)).toBe(ok)
  })
})

describe('a hung API ends in an error, not a spinner', () => {
  it('gives up at the deadline with a plain sentence', async () => {
    const deadline = new AbortController()
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(deadline.signal)
    vi.stubGlobal(
      'fetch',
      (_u: string, init: RequestInit) =>
        new Promise((_, reject) =>
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          ),
        ),
    )
    const result = expect(businessApi.submit(payload)).rejects.toThrow(
      'taking too long',
    )
    deadline.abort()
    await result
    expect(timeout).toHaveBeenCalledWith(30_000)
    timeout.mockRestore()
  })
})

describe('authenticatedFetch 401 retry & gdprApi.exportData timeout', () => {
  it('invalidates cache and retries once with a fresh token on 401', async () => {
    const invalidate = vi.fn()
    const getToken: TokenGetter = Object.assign(
      vi.fn(() => Promise.resolve('stale-token')),
      {
        invalidate,
        forceRefresh: vi.fn(() => Promise.resolve('fresh-token')),
      },
    )
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      )
    vi.stubGlobal('fetch', fetchMock)

    const result = await authenticatedFetch<{ ok: boolean }>(
      '/users/me/preferences',
      {},
      getToken,
    )
    expect(result).toEqual({ ok: true })
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(
      (fetchMock.mock.calls[0][1].headers as Record<string, string>)
        .Authorization,
    ).toBe('Bearer stale-token')
    expect(
      (fetchMock.mock.calls[1][1].headers as Record<string, string>)
        .Authorization,
    ).toBe('Bearer fresh-token')
  })

  it('bounds gdprApi.exportData with a 60s timeout', async () => {
    const deadline = new AbortController()
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(deadline.signal)
    vi.stubGlobal(
      'fetch',
      (_u: string, init: RequestInit) =>
        new Promise((_, reject) => {
          if (init.signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'))
            return
          }
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          )
        }),
    )

    const result = expect(
      gdprApi.exportData(() => Promise.resolve('token-1')),
    ).rejects.toThrow('taking too long')
    await Promise.resolve()
    deadline.abort()
    await result
    expect(timeout).toHaveBeenCalledWith(60_000)
    timeout.mockRestore()
  })
})
