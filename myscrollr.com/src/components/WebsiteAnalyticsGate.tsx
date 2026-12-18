import { useEffect, useRef, useState } from 'react'
import type { WebsiteAnalyticsContext } from '@/lib/posthog'
import { useScrollrAuth } from '@/hooks/useScrollrAuth'
import { analyticsPolicyApi, authenticatedFetch, userApi } from '@/api/client'
import {
  applyWebsiteAnalyticsContext,
  captureWebsitePageview,
  clearWebsiteAnalyticsCohort,
  getWebsiteAnalyticsDecision,
  normalizeWebsiteAnalyticsPolicy,
  resetWebsiteAnalyticsIdentity,
  setWebsiteAnalyticsPolicy,
  setWebsiteAnalyticsSuppressed,
} from '@/lib/posthog'

const FOUNDING_CLAIM_RETRY_MS = 2000

/**
 * Ask the API for this account's Founding 1,000 spot. The API decides
 * whether one is left and whether the account qualifies; asking again is
 * harmless. One retry covers a brief outage. Never rejects: a failed
 * claim must not hold up anything waiting on it.
 */
async function claimFoundingSlot(
  getToken: () => Promise<string | null>,
  stillSignedIn: () => boolean,
): Promise<void> {
  try {
    await userApi.claimFoundingSlot(getToken)
  } catch {
    await new Promise((resolve) => setTimeout(resolve, FOUNDING_CLAIM_RETRY_MS))
    if (!stillSignedIn()) return
    try {
      await userApi.claimFoundingSlot(getToken)
    } catch {
      // Best effort. The account page asks again when it loads.
    }
  }
}

export function WebsiteAnalyticsGate() {
  const { getAccessToken, isAuthenticated, isLoading } = useScrollrAuth()
  // The claim for the current signed-in session; null while signed out.
  const foundingClaim = useRef<Promise<void> | null>(null)
  const checkedUser = useRef(false)
  const retriedUser = useRef(false)
  const wasAuthenticated = useRef(false)
  const [consentRevision, setConsentRevision] = useState(0)
  const [policyReady, setPolicyReady] = useState(false)
  const [policyRevision, setPolicyRevision] = useState(0)

  useEffect(() => {
    let current = true
    setPolicyReady(false)
    void analyticsPolicyApi
      .get()
      .then(({ policy }) => {
        if (!current) return
        setWebsiteAnalyticsPolicy(normalizeWebsiteAnalyticsPolicy(policy))
      })
      .catch(() => {
        if (current) setWebsiteAnalyticsPolicy('consent-required')
      })
      .finally(() => {
        if (current) setPolicyReady(true)
      })
    return () => {
      current = false
    }
  }, [policyRevision])

  useEffect(() => {
    const refresh = () => setPolicyRevision((value) => value + 1)
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') refresh()
    }
    const timer = window.setInterval(
      () => {
        if (document.hidden) return
        refresh()
      },
      15 * 60 * 1000,
    )
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refreshWhenVisible)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
    }
  }, [])

  useEffect(() => {
    const changed = () => setConsentRevision((value) => value + 1)
    window.addEventListener('scrollr:analytics-consent-changed', changed)
    return () =>
      window.removeEventListener('scrollr:analytics-consent-changed', changed)
  }, [])

  // Founding 1,000 is a product entitlement, not analytics: every signed-in
  // account claims once per session whatever its analytics choice. Declared
  // before the analytics effect so that effect finds the claim to wait on.
  useEffect(() => {
    if (isLoading) return
    if (!isAuthenticated) {
      foundingClaim.current = null
      return
    }
    if (foundingClaim.current) return
    const claim: Promise<void> = claimFoundingSlot(
      getAccessToken,
      () => foundingClaim.current === claim,
    )
    foundingClaim.current = claim
  }, [getAccessToken, isAuthenticated, isLoading])

  useEffect(() => {
    if (!policyReady) {
      setWebsiteAnalyticsSuppressed(true)
      return
    }
    if (isLoading) {
      setWebsiteAnalyticsSuppressed(true)
      return
    }
    if (!isAuthenticated) {
      if (wasAuthenticated.current) resetWebsiteAnalyticsIdentity()
      wasAuthenticated.current = false
      checkedUser.current = false
      retriedUser.current = false
      setWebsiteAnalyticsSuppressed(false)
      // A signed-out visit never carries an earlier account's cohort.
      clearWebsiteAnalyticsCohort()
      captureWebsitePageview(window.location.pathname)
      return
    }
    wasAuthenticated.current = true
    setWebsiteAnalyticsSuppressed(true)
    if (getWebsiteAnalyticsDecision() !== 'enabled') {
      checkedUser.current = false
      retriedUser.current = false
      return
    }
    if (checkedUser.current) return
    checkedUser.current = true
    let current = true
    let retryTimer: number | undefined
    // Wait for the claim so the cohort this reports is the fresh one.
    void (foundingClaim.current ?? Promise.resolve())
      .then(() =>
        current
          ? authenticatedFetch<WebsiteAnalyticsContext>(
              '/users/me/verify-website-signup',
              { method: 'POST' },
              getAccessToken,
            )
          : null,
      )
      .then((context) => {
        if (!current || !context) return
        if (!applyWebsiteAnalyticsContext(context)) return
        retriedUser.current = false
        setWebsiteAnalyticsSuppressed(false)
        captureWebsitePageview(window.location.pathname)
      })
      .catch(() => {
        if (!current || retriedUser.current) return
        checkedUser.current = false
        retriedUser.current = true
        retryTimer = window.setTimeout(
          () => setConsentRevision((value) => value + 1),
          2000,
        )
      })
    return () => {
      current = false
      checkedUser.current = false
      if (retryTimer !== undefined) window.clearTimeout(retryTimer)
    }
  }, [consentRevision, getAccessToken, isAuthenticated, isLoading, policyReady])

  return null
}
