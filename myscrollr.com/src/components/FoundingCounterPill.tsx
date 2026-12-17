import { useEffect, useState } from 'react'
import { API_BASE } from '@/api/client'

/** Body of the public `GET /founding-slots` endpoint. */
export interface FoundingSlotsStatus {
  claimed: number
  cap: number
  remaining: number
  open: boolean
  cutoff_at: string
}

export interface FoundingCounterPillProps {
  /** API origin. Defaults to the site's configured API. */
  apiUrl?: string
  /**
   * Status already in hand (a route loader, a parent fetch). When given,
   * including `null` for "known unavailable", the pill does not fetch.
   */
  initialStatus?: FoundingSlotsStatus | null
  className?: string
  /** Render nothing once the spots are gone, instead of the closed pill. */
  hideWhenClosed?: boolean
}

// Fixed locale: the server and the browser must print the same digits, or
// hydration flags the text as a mismatch.
const numberFormat = new Intl.NumberFormat('en-US')

// Longest single wait (about 23 days). Browser timers overflow, and fire at
// once, a little past this, so a longer wait is taken in steps.
const MAX_TIMER_MS = 2_000_000_000

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/**
 * Accept only the exact shape the API promises, with numbers that agree
 * with each other; anything else is "no data".
 */
function parseStatus(body: unknown): FoundingSlotsStatus | null {
  if (typeof body !== 'object' || body === null) return null
  const { claimed, cap, remaining, open, cutoff_at } = body as Record<
    string,
    unknown
  >
  if (!isCount(claimed) || !isCount(cap) || !isCount(remaining)) return null
  if (cap < 1 || remaining !== Math.max(0, cap - claimed)) return null
  if (typeof open !== 'boolean') return null
  if (typeof cutoff_at !== 'string' || Number.isNaN(Date.parse(cutoff_at))) {
    return null
  }
  return { claimed, cap, remaining, open, cutoff_at }
}

/** What one request to one URL came back with (`null` = no usable count). */
interface FetchResult {
  url: string
  status: FoundingSlotsStatus | null
}

const PILL =
  'inline-flex min-h-8 max-w-full flex-wrap items-center gap-x-2.5 gap-y-0.5 rounded-[4px] border border-hairline bg-base-100 px-3 py-1.5 font-mono text-xs leading-snug text-base-content'

/**
 * Live count of claimed Founding 1,000 spots. Shows only numbers the API
 * returned: no estimate, no countdown. If the count cannot be loaded the
 * pill renders nothing. It switches to closed by itself once cutoff_at
 * passes.
 */
export default function FoundingCounterPill({
  apiUrl = API_BASE,
  initialStatus,
  className,
  hideWhenClosed = false,
}: FoundingCounterPillProps) {
  // Fetch only when no status was passed in.
  const requestUrl =
    initialStatus === undefined
      ? `${apiUrl.replace(/\/+$/, '')}/founding-slots`
      : null
  const [result, setResult] = useState<FetchResult | null>(null)
  // The cutoff_at value this browser's clock has already gone past.
  const [passedCutoff, setPassedCutoff] = useState<string | null>(null)

  // A count belongs to the URL it was fetched from. Once the URL changes,
  // or a status is passed in instead, forget it straight away so an old
  // count is never shown while the new one loads.
  if (result !== null && result.url !== requestUrl) setResult(null)
  const settled = result?.url === requestUrl ? result : null

  useEffect(() => {
    if (requestUrl === null) return
    const controller = new AbortController()
    const settle = (status: FoundingSlotsStatus | null) => {
      if (!controller.signal.aborted) setResult({ url: requestUrl, status })
    }
    fetch(requestUrl, { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((body: unknown) => settle(parseStatus(body)))
      .catch(() => settle(null))
    return () => controller.abort()
  }, [requestUrl])

  const loading = requestUrl !== null && settled === null
  const status =
    requestUrl === null ? (initialStatus ?? null) : (settled?.status ?? null)

  // Set while spots can still be claimed: the moment they stop being offered.
  const liveCutoff =
    status !== null &&
    status.open &&
    status.remaining > 0 &&
    passedCutoff !== status.cutoff_at
      ? status.cutoff_at
      : null

  // Founding closes at cutoff_at even if nobody reloads the page. One timer
  // waits for that moment (re-armed when it is further off than a timer can
  // hold) and the clock is re-read whenever the tab comes back, since timers
  // stall in background tabs and through sleep. Nothing here is displayed.
  useEffect(() => {
    if (liveCutoff === null) return
    const cutoffMs = Date.parse(liveCutoff)
    if (Number.isNaN(cutoffMs)) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = () => {
      clearTimeout(timer)
      const msLeft = cutoffMs - Date.now()
      if (msLeft <= 0) {
        setPassedCutoff(liveCutoff)
        return
      }
      timer = setTimeout(check, Math.min(msLeft, MAX_TIMER_MS))
    }
    check()
    document.addEventListener('visibilitychange', check)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', check)
    }
  }, [liveCutoff])

  const extra = className ? ` ${className}` : ''

  if (loading) {
    // Hold the pill's height while the count loads so the page around it
    // does not jump when the numbers arrive.
    return (
      <span
        aria-hidden="true"
        data-state="loading"
        className={`invisible inline-flex min-h-8${extra}`}
      />
    )
  }

  if (status === null) return null

  const { claimed, cap, remaining } = status

  if (liveCutoff !== null) {
    return (
      <div data-state="open" className={`${PILL}${extra}`}>
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
        />
        <span className="font-semibold tabular-nums">
          {`${numberFormat.format(claimed)} / ${numberFormat.format(cap)} Founding Spots Claimed`}
        </span>
        <span
          aria-hidden="true"
          className="hidden h-3 w-px shrink-0 bg-base-content/25 sm:block"
        />
        <span className="font-bold tabular-nums text-primary-ink">
          {`${numberFormat.format(remaining)} left`}
        </span>
      </div>
    )
  }

  if (hideWhenClosed) return null

  return (
    <div data-state="closed" className={`${PILL}${extra}`}>
      <span
        aria-hidden="true"
        className="h-1.5 w-1.5 shrink-0 rounded-full bg-base-content/40"
      />
      <span className="font-semibold tabular-nums text-base-content/75">
        {claimed >= cap
          ? `All ${numberFormat.format(cap)} Founding Spots Claimed`
          : 'Founding Spots Closed'}
      </span>
    </div>
  )
}
