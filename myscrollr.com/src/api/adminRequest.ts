import { API_BASE, readJson } from './client'
import type { TokenGetter } from '@/hooks/useGetToken'
import { refreshTokenAfter401 } from '@/hooks/useGetToken'
import { isExpected, judged, reportHttpFailure } from '@/lib/errorReport'

export const ADMIN_SESSION_EXPIRED = 'scrollr:admin-session-expired'

export class AdminApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message)
    this.name = 'AdminApiError'
  }
}

/** Bounds authentication, transport and body reads; writes are never retried. */
export async function boundedAdminRequest<T>(
  getToken: TokenGetter,
  path: string,
  fallbackError: string,
  timeoutError: string,
  options: RequestInit = {},
): Promise<T> {
  const controller = new AbortController()
  const signal = options.signal
  const forwardAbort = () => controller.abort(signal?.reason)
  if (signal?.aborted) forwardAbort()
  else signal?.addEventListener('abort', forwardAbort, { once: true })
  let timedOut = false
  const didTimeOut = () => timedOut
  const abortError = () =>
    controller.signal.reason ?? new DOMException('Aborted', 'AbortError')
  const aborted = new Promise<never>((_, reject) => {
    if (controller.signal.aborted) reject(abortError())
    else
      controller.signal.addEventListener('abort', () => reject(abortError()), {
        once: true,
      })
  })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, 30_000)
  const execute = (token: string | null) => {
    const headers: Record<string, string> = {
      ...((options.headers as Record<string, string> | undefined) ?? {}),
    }
    if (token) headers.Authorization = `Bearer ${token}`
    if (options.body) headers['Content-Type'] = 'application/json'
    return Promise.race([
      fetch(`${API_BASE}${path}`, {
        ...options,
        headers,
        credentials: 'include',
        signal: controller.signal,
      }).catch((error: unknown) => {
        // A timeout or a caller's cancel aborts the signal; neither is a network fault.
        if (!controller.signal.aborted && !isExpected(error)) {
          reportHttpFailure(options.method, path, 0, 'network')
        }
        throw judged(error)
      }),
      aborted,
    ])
  }
  const isAborted = () => controller.signal.aborted
  try {
    const token = await Promise.race([getToken(), aborted])
    if (isAborted()) throw abortError()
    let response = await execute(token)
    if (response.status === 401) {
      const freshToken = await Promise.race([
        refreshTokenAfter401(getToken, token),
        aborted,
      ])
      if (isAborted()) throw abortError()
      if (freshToken) {
        response = await execute(freshToken)
      }
    }
    if (response.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(ADMIN_SESSION_EXPIRED))
    }
    if (response.status >= 500) {
      reportHttpFailure(options.method, path, response.status, 'http')
    }
    if (!response.ok) {
      const body = (await Promise.race([
        response.json().catch(() => null),
        aborted,
      ])) as { error?: string } | null
      throw judged(
        new AdminApiError(body?.error || fallbackError, response.status),
      )
    }
    if (response.status === 204) return undefined as T
    return await Promise.race([
      readJson<T>(response, options.method, path, controller.signal),
      aborted,
    ])
  } catch (error) {
    if (didTimeOut()) {
      reportHttpFailure(options.method, path, 0, 'timeout')
      throw judged(new Error(timeoutError))
    }
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', forwardAbort)
    controller.abort()
  }
}
