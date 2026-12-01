// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decodeJwtExpiryMs, useGetToken } from './useGetToken'
import type { TokenGetter } from './useGetToken'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  getAccessToken: vi.fn<() => Promise<string | undefined>>(),
}))

vi.mock('@/hooks/useScrollrAuth', () => ({
  useScrollrAuth: () => ({
    getAccessToken: mocks.getAccessToken,
  }),
}))

/** Build a synthetic JWT whose payload uses base64url chars (`-` and `_`) and no `=` padding. */
function makeBase64UrlJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj))
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.sig`
}

afterEach(() => {
  mocks.getAccessToken.mockReset()
})

describe('decodeJwtExpiryMs', () => {
  it('decodes base64url JWT payloads containing - and _ without padding', () => {
    const exp = Math.floor(Date.now() / 1000) + 600
    // Choose a string that produces both '-' and '_' in base64url:
    // bytes 0xfb, 0xef, 0xff produce "+///" -> "-___"
    const jwt = makeBase64UrlJwt({
      exp,
      sub: 'user??>>??>>',
      note: 'subjects?_?~',
    })
    const segment = jwt.split('.')[1]
    expect(segment).not.toContain('=')
    expect(decodeJwtExpiryMs(jwt)).toBe(exp * 1000)
  })

  it('decodes a raw base64url segment with explicit - and _ characters', () => {
    // '{"exp":1900000000,"k":"?>?"}' -> verify base64url chars decode cleanly
    const json = '{"exp":1900000000,"v":">?>?>?"}'
    const base64url = Buffer.from(json)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '')
    expect(base64url).toMatch(/[-_]/)
    expect(decodeJwtExpiryMs(`hdr.${base64url}.sig`)).toBe(1_900_000_000_000)
  })

  it('returns null for malformed or non-exp tokens', () => {
    expect(decodeJwtExpiryMs('not-a-jwt')).toBeNull()
    expect(decodeJwtExpiryMs(makeBase64UrlJwt({ sub: 'abc' }))).toBeNull()
  })
})

describe('useGetToken', () => {
  async function mountHook() {
    let getter!: TokenGetter
    function Harness() {
      getter = useGetToken()
      return null
    }
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(() => root.render(<Harness />))
    return {
      getter,
      unmount: () => act(() => root.unmount()),
    }
  }

  it('caches base64url JWTs, deduplicates concurrent calls, and refreshes on forceRefresh', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600
    const token1 = makeBase64UrlJwt({ exp, v: '>?>?>?' })
    const token2 = makeBase64UrlJwt({ exp: exp + 60, v: '>?>?>?2' })

    let resolveFirst!: (val: string) => void
    mocks.getAccessToken.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        }),
    )

    const { getter, unmount } = await mountHook()
    try {
      // Concurrent cache misses share a single in-flight request
      const p1 = getter()
      const p2 = getter()
      expect(mocks.getAccessToken).toHaveBeenCalledTimes(1)
      resolveFirst(token1)
      expect(await Promise.all([p1, p2])).toEqual([token1, token1])

      // Subsequent call hits cache without calling getAccessToken again
      expect(await getter()).toBe(token1)
      expect(mocks.getAccessToken).toHaveBeenCalledTimes(1)

      // Force refresh bypasses cache and fetches a fresh token
      mocks.getAccessToken.mockResolvedValueOnce(token2)
      expect(await getter.forceRefresh?.()).toBe(token2)
      expect(mocks.getAccessToken).toHaveBeenCalledTimes(2)

      // Explicit invalidate clears cache
      getter.invalidate?.()
      mocks.getAccessToken.mockResolvedValueOnce(token1)
      expect(await getter()).toBe(token1)
      expect(mocks.getAccessToken).toHaveBeenCalledTimes(3)
    } finally {
      await unmount()
    }
  })
})
