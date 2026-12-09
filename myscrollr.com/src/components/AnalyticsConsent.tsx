import { useEffect, useState } from 'react'
import {
  getWebsiteAnalyticsDecision,
  getWebsiteAnalyticsPolicy,
  setWebsiteAnalyticsDecision,
} from '@/lib/posthog'

function readAnalytics() {
  return {
    decision: getWebsiteAnalyticsDecision(),
    policy: getWebsiteAnalyticsPolicy(),
  }
}

interface AnalyticsConsentProps {
  offsetForBottomBar?: boolean
}

export default function AnalyticsConsent({
  offsetForBottomBar = false,
}: AnalyticsConsentProps) {
  const [analytics, setAnalytics] = useState(readAnalytics)
  const [managing, setManaging] = useState(false)

  useEffect(() => {
    const refresh = () => setAnalytics(readAnalytics())
    const manage = () => setManaging(true)
    refresh()
    window.addEventListener('scrollr:analytics-consent-changed', refresh)
    window.addEventListener('scrollr:manage-analytics', manage)
    return () => {
      window.removeEventListener('scrollr:analytics-consent-changed', refresh)
      window.removeEventListener('scrollr:manage-analytics', manage)
    }
  }, [])

  const { decision, policy } = analytics
  if (
    policy === 'unknown' ||
    (!managing && (decision !== 'unknown' || policy === 'default-on'))
  )
    return null

  const choose = (next: 'enabled' | 'declined') => {
    setWebsiteAnalyticsDecision(next)
    setAnalytics(readAnalytics())
    setManaging(false)
  }

  return (
    <section
      aria-label="Analytics privacy choice"
      className={`fixed inset-x-0 ${
        offsetForBottomBar ? 'bottom-16' : 'bottom-0'
      } z-[110] border-t border-hairline bg-base-100/95 backdrop-blur-md`}
    >
      <div className="mx-auto flex max-w-[1280px] flex-col gap-2.5 px-5 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:px-8">
        <div className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-3">
          <h2 className="shrink-0 font-mono text-xs font-bold uppercase tracking-[0.12em] text-base-content">
            Analytics
          </h2>
          <p className="text-xs leading-snug text-base-content/75">
            Usage analytics help us improve Scrollr. PostHog counts public-page
            visits, signups, and downloads—never replay, IP, or location
            (checked locally).{' '}
            <a
              className="inline-flex min-h-[24px] items-center font-semibold text-primary-ink underline underline-offset-2 hover:opacity-100"
              href="/legal?doc=privacy"
            >
              Privacy details
            </a>
            .
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            className="inline-flex min-h-[36px] flex-1 cursor-pointer items-center justify-center rounded-[4px] border border-base-content/30 bg-transparent px-4 py-1.5 font-mono text-xs font-semibold uppercase tracking-[0.08em] text-base-content transition-colors hover:border-base-content/60 hover:bg-base-200 sm:flex-none"
            onClick={() => choose('declined')}
          >
            Decline
          </button>
          <button
            type="button"
            className="inline-flex min-h-[36px] flex-1 cursor-pointer items-center justify-center rounded-[4px] border border-primary bg-primary px-4 py-1.5 font-mono text-xs font-bold uppercase tracking-[0.08em] text-primary-content transition-[filter] hover:brightness-105 sm:flex-none"
            onClick={() => choose('enabled')}
          >
            Allow
          </button>
        </div>
      </div>
    </section>
  )
}
