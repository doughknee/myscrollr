import { useRef } from 'react'
import { useScrollrAuth } from '@/hooks/useScrollrAuth'

export type TokenGetter = (() => Promise<string | null>) & {
  invalidate?: () => void
  forceRefresh?: () => Promise<string | null>
}

/**
 * Decode a JWT's `exp` claim (in epoch ms) using RFC 7515 base64url decoding.
 * Returns `null` if the token is not a valid JWT or lacks a numeric `exp`.
 */
export function decodeJwtExpiryMs(token: string): number | null {
  const segment = token.split('.')[1]
  if (!segment) return null
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/')
  const padLen = (4 - (base64.length % 4)) % 4
  const padded = padLen === 0 ? base64 : base64 + '='.repeat(padLen)
  try {
    const payload = JSON.parse(atob(padded))
    return typeof payload?.exp === 'number' ? payload.exp * 1000 : null
  } catch {
    return null
  }
}

/**
 * Request a fresh token after a 401, invalidating any cached value first.
 * Returns `null` if the getter did not yield a different token.
 */
export async function refreshTokenAfter401(
  getToken: TokenGetter,
  rejectedToken: string | null,
): Promise<string | null> {
  if (!rejectedToken) return null
  getToken.invalidate?.()
  const fresh = getToken.forceRefresh
    ? await getToken.forceRefresh()
    : await getToken()
  if (!fresh || fresh === rejectedToken) return null
  return fresh
}

/**
 * Returns a stable `getToken` function that fetches (and caches) a JWT
 * access token from the auth provider (Logto SDK). The cached token is reused
 * as long as it has more than 60 s of lifetime remaining, which avoids
 * triggering Logto's internal `setIsLoading` on every call. Concurrent cache
 * misses share a single in-flight request, and callers can invalidate or force
 * a refresh after a 401.
 *
 * The returned `getToken` has a stable identity (never changes reference)
 * so it is safe to use in dependency arrays without causing re-renders.
 */
export function useGetToken(): TokenGetter {
  const { getAccessToken } = useScrollrAuth()
  const tokenCacheRef = useRef<{ token: string; expiry: number } | null>(null)
  const inflightRef = useRef<Promise<string | null> | null>(null)
  const cacheVersionRef = useRef(0)

  // Store getAccessToken in a ref so getToken's identity never changes.
  // getAccessToken is already stable (empty deps) from useScrollrAuth,
  // but this adds defense-in-depth.
  const getAccessTokenRef = useRef(getAccessToken)
  getAccessTokenRef.current = getAccessToken

  const getterRef = useRef<TokenGetter | null>(null)
  if (!getterRef.current) {
    const invalidate = () => {
      tokenCacheRef.current = null
      inflightRef.current = null
      cacheVersionRef.current += 1
    }

    const fetchToken = (bypassCache: boolean): Promise<string | null> => {
      if (bypassCache) {
        invalidate()
      } else {
        const cached = tokenCacheRef.current
        if (cached && cached.expiry - Date.now() > 60_000) {
          return Promise.resolve(cached.token)
        }
        if (inflightRef.current) {
          return inflightRef.current
        }
      }

      const version = cacheVersionRef.current
      const pending = Promise.resolve(getAccessTokenRef.current())
        .then((token) => {
          const resolved = token ?? null
          if (resolved && cacheVersionRef.current === version) {
            const expiry = decodeJwtExpiryMs(resolved)
            if (expiry !== null) {
              tokenCacheRef.current = { token: resolved, expiry }
            }
          }
          return resolved
        })
        .finally(() => {
          if (inflightRef.current === pending) {
            inflightRef.current = null
          }
        })

      inflightRef.current = pending
      return pending
    }

    const fn: TokenGetter = () => fetchToken(false)
    fn.invalidate = invalidate
    fn.forceRefresh = () => fetchToken(true)
    getterRef.current = fn
  }

  return getterRef.current
}
