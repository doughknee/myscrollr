import { useCallback, useLayoutEffect, useRef } from 'react'
import { AlertTriangle, Loader2 } from 'lucide-react'
import { REPORT_CANCELED } from './ui'
import type { Report } from './ui'

/** A report the visible view draws from, named the way its panel is. */
export interface TrackedReport {
  label: string
  report: Report<unknown>
}

export type RefreshState =
  | { kind: 'idle' }
  | { kind: 'refreshing'; slow: boolean; reports: Array<TrackedReport> }
  | {
      kind: 'stale'
      canceled: boolean
      /**
       * Which report, and what its source said. After a cancel: the reports
       * it stopped when the view has others it did not, otherwise empty.
       */
      detail: string
      reports: Array<TrackedReport>
    }

/**
 * What the reports on screen are doing, decided once (SCROLLR-355).
 *
 * Only a report that still has a snapshot on screen counts. One with nothing
 * to show draws its own loading or error panel where its figures would be, and
 * `useReport` never hands a snapshot across populations, so a stale notice
 * here is always about the figures the reader is looking at.
 */
export function refreshStateOf(reports: Array<TrackedReport>): RefreshState {
  const shown = reports.filter(({ report }) => report.data)
  const refreshing = shown.filter(({ report }) => report.refreshing)
  if (refreshing.length) {
    return {
      kind: 'refreshing',
      slow: refreshing.some(({ report }) => report.slow),
      reports: refreshing,
    }
  }
  const stale = shown.filter(({ report }) => report.error)
  if (!stale.length) return { kind: 'idle' }
  const canceled = stale.every(({ report }) => report.error === REPORT_CANCELED)
  // A view with one report needs no name: its tab already says which.
  const named = reports.length > 1
  const reasons = new Map<string, Array<string>>()
  for (const { label, report } of stale) {
    // The sentinel is how a cancel is recognized, never what is shown.
    const reason =
      report.error === REPORT_CANCELED ? 'canceled' : (report.error ?? '')
    reasons.set(reason, [...(reasons.get(reason) ?? []), label])
  }
  const detail = canceled
    ? // Stopping every report on the view needs no list; stopping some does.
      named && stale.length < reports.length
      ? stale.map(({ label }) => label).join(', ')
      : ''
    : [...reasons]
        .map(([reason, labels]) =>
          named ? `${labels.join(', ')}: ${reason}` : reason,
        )
        .join(' · ')
  return { kind: 'stale', canceled, detail, reports: stale }
}

/**
 * The one place Analytics says a refresh is running, slow, canceled or failed.
 *
 * It hangs under the sticky command bar, inside room the page always
 * reserves, so it can appear, change and clear without moving a chart, a
 * heading or a verdict by a pixel, and it stays in view however far down the
 * report the reader has scrolled. The live region is mounted while empty so
 * each change is announced; the action sits beside it, not inside it.
 */
export function AnalyticsRefreshStatus({
  reports,
  restoreFocus,
}: {
  reports: Array<TrackedReport>
  /**
   * Called when the action leaves for good while it holds focus: after Retry
   * or Cancel is used, or when a refresh succeeds under a focused Cancel.
   */
  restoreFocus?: () => void
}) {
  const state = refreshStateOf(reports)
  const slow = state.kind === 'refreshing' && state.slow
  const action = slow
    ? { label: 'Cancel', run: (report: Report<unknown>) => report.cancel?.() }
    : state.kind === 'stale'
      ? { label: 'Retry', run: (report: Report<unknown>) => report.retry?.() }
      : null

  // Cancel and Retry are separate buttons (keyed below): one button whose
  // label changed would slide sideways as the sentence beside it changed,
  // and that is a layout shift. So focus is carried across by hand. React
  // detaches a ref before it removes the node, which is the last moment to
  // see that the button being taken away was the focused element.
  const button = useRef<HTMLButtonElement | null>(null)
  const focusLeft = useRef(false)
  const trackButton = useCallback((node: HTMLButtonElement | null) => {
    if (!node && button.current && document.activeElement === button.current)
      focusLeft.current = true
    button.current = node
  }, [])
  useLayoutEffect(() => {
    if (!focusLeft.current) return
    focusLeft.current = false
    // Cancel gave way to Retry: stay on the action. Otherwise it is gone.
    if (button.current) button.current.focus({ preventScroll: true })
    else restoreFocus?.()
  })

  return (
    <div className="analytics-refresh-status" data-state={state.kind}>
      <p role="status">
        {state.kind === 'refreshing' && (
          <>
            <Loader2 size={13} className="animate-spin" aria-hidden />
            <span>{slow ? 'Still refreshing…' : 'Refreshing…'}</span>
          </>
        )}
        {state.kind === 'stale' && (
          <>
            <AlertTriangle size={13} aria-hidden />
            <span>
              <span className="analytics-refresh-cause">
                {state.canceled ? 'Refresh canceled.' : 'Refresh failed.'}
              </span>{' '}
              Showing saved results.
            </span>
            {state.detail && (
              // The space is for a screen reader: two sentences, not
              // "results.Service unavailable". A flex row does not draw it.
              <>
                {' '}
                <span className="analytics-refresh-detail" title={state.detail}>
                  {state.detail}
                </span>
              </>
            )}
          </>
        )}
      </p>
      {action && state.kind !== 'idle' && (
        <button
          key={action.label}
          ref={trackButton}
          type="button"
          onClick={() => {
            restoreFocus?.()
            state.reports.forEach(({ report }) => action.run(report))
          }}
        >
          {action.label}
        </button>
      )}
    </div>
  )
}
