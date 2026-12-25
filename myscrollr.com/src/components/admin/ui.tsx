import { Link } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Inbox,
  Loader2,
  RefreshCw,
  UserX,
} from 'lucide-react'
import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import type { Measured } from '@/api/admin'
import type { Bucket, Comparison, Coverage, Period } from '@/api/adminDashboard'
import type { Verdict, VerdictTone } from '@/lib/overviewVerdicts'
import { AdminApiError } from '@/api/adminRequest'
import {
  PERIODS,
  bucketLabel,
  bucketPoints,
  comparisonDisplay,
  measuredValue,
  periodShort,
  sparkline,
} from '@/lib/adminFormat'

/**
 * The staff dashboard's shared primitives (SCROLLR-210).
 *
 * Everything here encodes one promise: a card shows a real number or says it
 * cannot. `MetricValue` and `DeltaBadge` are where that promise lives —
 * unavailable never renders as a number, not comparable never renders as a
 * delta. Pages compose these; they do not re-decide the rule.
 */

// ── Loading a report ──────────────────────────────────────────────

export interface Report<T> {
  data: T | null
  error: string | null
  loading: boolean
  /** A reload is in flight and `data` is the previous report. */
  refreshing?: boolean
  slow?: boolean
  retry?: () => void
  cancel?: () => void
  /** Read-only snapshots may remain visible, explicitly stale, after a failed refresh. */
  retainSnapshot?: boolean
}

/** The error a canceled load reports, so a caller can tell a cancel from a failure. */
export const REPORT_CANCELED = 'Loading canceled. You can retry.'

/**
 * One bounded load per `load` identity. Changing the period (or the refresh
 * counter) is a new `load`, which aborts the old request and starts over.
 * The previous `data` stays until the new report lands (`refreshing`); an
 * error replaces it by default. Read-only Analytics may opt into retaining
 * the matching snapshot with an explicit error notice; auth failures still clear it.
 */
export function useReport<T>(
  load: (signal: AbortSignal) => Promise<T>,
  population?: string,
  cacheTime = 0,
  retainSnapshot = false,
) {
  // Page-local only: never survives staff sign-out, route unmount or a new user.
  const cache = useRef(new Map<string | undefined, { data: T; at: number }>())
  const cached = cache.current.get(population)
  const cachedData =
    cacheTime > 0 && cached && Date.now() - cached.at < cacheTime
      ? cached.data
      : null
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<
    Report<T> & { population?: string; requestId?: number }
  >({
    population,
    data: null,
    error: null,
    loading: true,
    slow: false,
  })
  // Every load gets its own number. The state a render reads names the load
  // it describes, so a `cancel` handed out for one load can only stop that one.
  const generation = useRef(0)
  const request = useRef<{
    id: number
    controller: AbortController
    settled: boolean
  } | null>(null)
  const lastAttempt = useRef(attempt)

  useEffect(() => {
    const controller = new AbortController()
    const id = ++generation.current
    const active = { id, controller, settled: false }
    request.current = active
    const entry = cache.current.get(population)
    const previous =
      cacheTime > 0 && entry && Date.now() - entry.at < cacheTime
        ? entry.data
        : null
    const explicitRetry = attempt !== lastAttempt.current
    lastAttempt.current = attempt
    if (previous !== null && !explicitRetry) {
      active.settled = true
      setState({
        population,
        requestId: id,
        data: previous,
        error: null,
        loading: false,
        refreshing: false,
        slow: false,
      })
      return () => controller.abort()
    }
    setState((current) => ({
      population,
      requestId: id,
      data: current.population === population ? current.data : previous,
      error: null,
      loading: true,
      refreshing:
        (current.population === population ? current.data : previous) !== null,
      slow: false,
    }))
    const slowTimer = window.setTimeout(() => {
      if (!controller.signal.aborted) {
        setState((current) => ({ ...current, slow: true }))
      }
    }, 3_000)
    load(controller.signal).then(
      (data) => {
        window.clearTimeout(slowTimer)
        if (!controller.signal.aborted) {
          active.settled = true
          if (cacheTime > 0) {
            cache.current.delete(population)
            cache.current.set(population, { data, at: Date.now() })
            if (cache.current.size > 12)
              cache.current.delete(cache.current.keys().next().value)
          }
          setState({
            population,
            requestId: id,
            data,
            error: null,
            loading: false,
            refreshing: false,
            slow: false,
          })
        }
      },
      (error: unknown) => {
        window.clearTimeout(slowTimer)
        if (!controller.signal.aborted) {
          active.settled = true
          const accessDenied =
            error instanceof AdminApiError &&
            (error.status === 401 || error.status === 403)
          if (accessDenied) cache.current.clear()
          cache.current.delete(population)
          setState((current) => ({
            population,
            requestId: id,
            data:
              retainSnapshot &&
              !accessDenied &&
              current.population === population
                ? current.data
                : null,
            error:
              error instanceof Error
                ? error.message
                : 'Could not load this section',
            loading: false,
            refreshing: false,
            slow: false,
          }))
        }
      },
    )
    return () => {
      window.clearTimeout(slowTimer)
      controller.abort()
    }
  }, [attempt, load, population, cacheTime, retainSnapshot])

  // The load this render is showing. Undefined until the state has caught up
  // with a population switch, when there is nothing here to cancel yet.
  const offered = state.population === population ? state.requestId : undefined

  return {
    retainSnapshot,
    ...(state.population === population
      ? state
      : {
          data: cachedData,
          error: null,
          loading: true,
          refreshing: cachedData !== null,
          slow: false,
        }),
    retry: () => setAttempt((value) => value + 1),
    cancel: () => {
      // Bound to the one load it was offered for. A cancel kept from an
      // earlier load (a retry since, or a switch away and back) or one that
      // lands after the answer must not abort or overwrite what replaced it.
      const active = request.current
      if (
        !active ||
        active.id !== offered ||
        active.settled ||
        active.controller.signal.aborted
      )
        return
      active.controller.abort()
      // The reader asked for a newer read and did not get one: the cached
      // copy is no longer served as current when this population is reopened.
      cache.current.delete(population)
      setState((current) => ({
        population,
        requestId: active.id,
        data:
          retainSnapshot && current.population === population
            ? current.data
            : null,
        error: REPORT_CANCELED,
        loading: false,
        refreshing: false,
        slow: false,
      }))
    },
  }
}

/** The three states of a section, decided once. */
export function Loaded<T>({
  report,
  label,
  children,
}: {
  report: Report<T>
  label: string
  children: (data: T) => ReactNode
}) {
  if (report.data) {
    if (report.retainSnapshot) {
      return (
        <div aria-busy={report.refreshing || undefined}>
          <span role="status" className="sr-only">
            {report.refreshing ? `Updating ${label}` : ''}
          </span>
          {children(report.data)}
          {report.refreshing && report.slow && report.cancel && (
            <button
              type="button"
              onClick={report.cancel}
              className="mt-2 min-h-10 cursor-pointer rounded-lg px-3 text-xs font-semibold ring-1 ring-base-300 focus-visible:outline-2 focus-visible:outline-primary"
            >
              Cancel update
            </button>
          )}
          {/* Mounted before it has anything to say: a live region that arrives
              already filled is not reliably announced. */}
          <div role="status">
            {report.error && (
              <div className="admin-error admin-report-stale mt-3">
                <AlertTriangle size={18} aria-hidden />
                <div>
                  <h2>Showing the last loaded {label}.</h2>
                  <p>{report.error}</p>
                </div>
                <button
                  type="button"
                  onClick={report.retry}
                  className="admin-state-action focus-visible:outline-2 focus-visible:outline-primary"
                >
                  Retry
                </button>
              </div>
            )}
          </div>
        </div>
      )
    }
    if (!report.refreshing) return <>{children(report.data)}</>
    return (
      <div aria-busy="true">
        <p
          role="status"
          className="mb-2 flex items-center gap-2 text-xs text-base-content/60"
        >
          <Loader2 className="size-3 animate-spin" aria-hidden /> Updating{' '}
          {label}
          {report.slow && report.cancel && (
            <button
              type="button"
              onClick={report.cancel}
              className="min-h-10 cursor-pointer rounded-lg px-3 font-semibold ring-1 ring-base-300 focus-visible:outline-2 focus-visible:outline-primary"
            >
              Cancel
            </button>
          )}
        </p>
        <div className="opacity-50 transition-opacity">
          {children(report.data)}
        </div>
      </div>
    )
  }
  if (report.error) {
    return (
      <ErrorPanel
        title={`Couldn’t load ${label}`}
        message={report.error}
        onRetry={report.retry}
      />
    )
  }
  return <Loading label={label} slow={report.slow} onCancel={report.cancel} />
}

export function ErrorPanel({
  message,
  onRetry,
  title = 'Request unsuccessful',
}: {
  message: string
  onRetry?: () => void
  title?: string
}) {
  return (
    <div role="alert" className="admin-error">
      <AlertTriangle size={18} aria-hidden />
      <div>
        <h2>{title}</h2>
        <p>{message}</p>
      </div>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="admin-state-action inline-flex items-center justify-center gap-2 focus-visible:outline-2 focus-visible:outline-primary"
        >
          <RefreshCw size={14} aria-hidden /> Retry
        </button>
      )}
    </div>
  )
}

export function EmptyState({
  title,
  icon: Icon = Inbox,
  children,
}: {
  title: string
  /** What is missing, drawn: a search that found nothing is not an inbox. */
  icon?: LucideIcon
  children: ReactNode
}) {
  return (
    <div className="admin-empty">
      <span className="admin-empty-icon" aria-hidden>
        <Icon size={20} />
      </span>
      <h2>{title}</h2>
      {children}
    </div>
  )
}

export function Loading({
  label,
  slow,
  onCancel,
}: {
  label: string
  slow?: boolean
  onCancel?: () => void
}) {
  return (
    <div
      role="status"
      className="admin-loading"
      aria-label={`Loading ${label}`}
    >
      <span className="flex items-center gap-2">
        <Loader2 className="size-4 animate-spin" aria-hidden /> Loading {label}
      </span>
      {slow && onCancel && (
        <button
          type="button"
          onClick={onCancel}
          className="admin-state-action focus-visible:outline-2 focus-visible:outline-primary"
        >
          Cancel
        </button>
      )}
    </div>
  )
}

// ── Layout ────────────────────────────────────────────────────────

export const LINK =
  'rounded text-sm font-semibold text-base-content underline decoration-base-content/30 underline-offset-4 hover:decoration-base-content focus-visible:outline-2 focus-visible:outline-primary'

/**
 * A page's own frame inside the console's full-bleed <main> (SCROLLR-218).
 *
 * The shell stopped capping anything when it became a top bar, so a page that
 * wants a measure asks for one. Overview centres itself at 960 and skips this;
 * Support keeps it only until SCROLLR-219 gives it the whole <main>.
 */
export function PageFrame({ children }: { children: ReactNode }) {
  return (
    <div className="admin-page mx-auto w-full max-w-[1400px] px-6 py-8 lg:px-8">
      {children}
    </div>
  )
}

/**
 * The one page heading every console section shares (SCROLLR-356): the same
 * measure, weight and spacing Analytics set, so moving between sections never
 * moves the title. `eyebrow` sits above the title (a way back, a parent),
 * `actions` sit level with it on the right.
 */
export function PageHeader({
  title,
  eyebrow,
  subtitle,
  actions,
  className,
}: {
  title: ReactNode
  eyebrow?: ReactNode
  subtitle?: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <header
      className={
        className ? `admin-page-header ${className}` : 'admin-page-header'
      }
    >
      <div className="admin-page-header-text">
        {eyebrow && <div className="admin-page-eyebrow">{eyebrow}</div>}
        <h1 className="admin-page-heading">{title}</h1>
        {subtitle && <p className="admin-page-subtitle">{subtitle}</p>}
      </div>
      {actions && <div className="admin-page-actions">{actions}</div>}
    </header>
  )
}

/**
 * A card. `label` is the window the numbers describe — "Current" for a now
 * figure, "Last 7 days" for a period one — so a reader never has to guess
 * which of the two a number is.
 */
export function Card({
  title,
  label,
  note,
  action,
  children,
}: {
  title: string
  label?: string
  note?: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="rounded-xl bg-base-200/40 p-5 ring-1 ring-base-300/60">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-xs font-semibold tracking-wide text-base-content/65 uppercase">
          {title}
          {label && (
            <span className="ml-2 rounded bg-base-300/50 px-1.5 py-0.5 text-[10px] font-medium tracking-normal text-base-content/60 normal-case">
              {label}
            </span>
          )}
        </h3>
        {action}
      </div>
      <div className="mt-3">{children}</div>
      {note && (
        <p className="mt-4 text-xs leading-relaxed text-base-content/65">
          {note}
        </p>
      )}
    </div>
  )
}

export function Section({
  id,
  title,
  lede,
  action,
  children,
}: {
  id: string
  title: string
  lede?: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section
      id={id}
      aria-labelledby={`${id}-heading`}
      className="scroll-mt-6 space-y-3"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 id={`${id}-heading`} className="text-base font-semibold">
            {title}
          </h2>
          {lede && <p className="text-sm text-base-content/60">{lede}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

export function Big({ children }: { children: ReactNode }) {
  return <p className="text-3xl font-bold tabular-nums">{children}</p>
}

export function Row({ label, value }: { label: ReactNode; value: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
      <span className="truncate text-base-content/60">{label}</span>
      <span className="font-semibold tabular-nums">{value}</span>
    </div>
  )
}

/** A labelled figure inside a card, for the four-up support buckets. */
export function Stat({
  label,
  value,
  sub,
}: {
  label: string
  value: ReactNode
  sub?: ReactNode
}) {
  return (
    <div>
      <p className="text-sm text-base-content/70">{label}</p>
      <p className="text-2xl font-bold tabular-nums">{value}</p>
      {sub && <p className="mt-1 text-xs text-base-content/65">{sub}</p>}
    </div>
  )
}

/** The house style for "we do not have this number." */
export function Unmeasurable({ note }: { note?: string }) {
  return (
    <div className="flex items-start gap-2">
      <AlertTriangle
        size={16}
        className="mt-0.5 shrink-0 text-warning"
        aria-hidden="true"
      />
      <p className="text-sm leading-relaxed text-base-content/70">
        {note ?? 'Not measurable.'}
      </p>
    </div>
  )
}

/**
 * A Measured or Metric as the big number — or its note. `available: false`
 * is never a number here, not even zero.
 */
export function MetricValue({
  metric,
  format,
  size = 'big',
  children,
}: {
  metric: Measured | undefined
  format?: (value: number) => string
  size?: 'big' | 'inline'
  /** Rendered under the number, only when there is one. */
  children?: ReactNode
}) {
  const value = measuredValue(metric, format)
  if (value.display === null) return <Unmeasurable note={value.note} />
  if (size === 'inline') {
    return <span className="font-semibold tabular-nums">{value.display}</span>
  }
  return (
    <>
      <Big>{value.display}</Big>
      {children}
      {value.note && (
        <p className="mt-1 text-xs text-base-content/60">{value.note}</p>
      )}
    </>
  )
}

/**
 * A change against the previous window, rendered honestly: a delta only when
 * the API said it is comparable, a percentage only when it sent one, and the
 * reason in every other case. Up is coloured as good; every figure that
 * carries one today is one where up is good.
 */
export function DeltaBadge({
  comparison,
  format,
  goodIsDown = false,
}: {
  comparison: Comparison | undefined
  format?: (value: number) => string
  goodIsDown?: boolean
}) {
  const c = comparisonDisplay(comparison, format)
  if (c.delta === null) {
    return <span className="text-xs text-base-content/65">{c.note}</span>
  }
  const good = goodIsDown ? c.direction === 'down' : c.direction === 'up'
  const tone =
    c.direction === 'flat'
      ? 'text-base-content/65'
      : good
        ? 'text-success'
        : 'text-warning'
  return (
    <span
      className={`inline-flex items-center gap-1 font-mono text-xs font-semibold tabular-nums ${tone}`}
      title="Change against the previous equal-length window"
    >
      {c.direction === 'up' ? (
        <ArrowUp size={12} aria-hidden />
      ) : c.direction === 'down' ? (
        <ArrowDown size={12} aria-hidden />
      ) : null}
      {c.delta}
      {c.pct && <span className="font-normal">({c.pct})</span>}
      <span className="sr-only">versus the previous period</span>
      {c.note && (
        <span className="font-mono text-[10px] font-normal text-base-content/70">
          {c.note}
        </span>
      )}
    </span>
  )
}

// ── Charts ────────────────────────────────────────────────────────

const SPARK_W = 240
const SPARK_H = 56

/** Buckets as an area sparkline. Nothing is summed here — it draws. */
export function Sparkline({
  buckets,
  step,
  label,
  className = 'h-14',
  tone = 'text-primary',
}: {
  buckets: Array<Bucket> | null | undefined
  step: string
  label: string
  className?: string
  tone?: string
}) {
  const points = bucketPoints(buckets, step)
  const chart = sparkline(points, SPARK_W, SPARK_H, 4)
  if (!chart || points.length === 0) {
    return (
      <p className="text-sm text-base-content/60">
        No observations in this window.
      </p>
    )
  }
  const partial = (buckets ?? []).some((b) => b.partial)
  return (
    <figure className="min-w-0">
      <svg
        viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
        preserveAspectRatio="none"
        className={`w-full ${tone} ${className}`}
        role="img"
        aria-label={`${label}: ${points.map((p) => `${p.day} ${p.count}`).join(', ')}`}
      >
        <path d={chart.area} fill="currentColor" opacity={0.12} />
        <path
          d={chart.line}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
        <line
          x1={chart.last.x}
          y1={chart.last.y}
          x2={chart.last.x}
          y2={SPARK_H - 4}
          stroke="currentColor"
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      <figcaption className="mt-1 flex justify-between gap-2 font-mono text-[10px] text-base-content/65">
        <span>{points[0].day}</span>
        <span>
          peak {chart.peak.toLocaleString()}
          {partial ? ' · edge buckets partial' : ''}
        </span>
        <span>{points[points.length - 1].day}</span>
      </figcaption>
    </figure>
  )
}

/** Buckets as bars — for counts per bucket, where a bar is the honest shape. */
export function Bars({
  buckets,
  step,
  label,
  tone = 'text-primary',
  className = 'h-14',
}: {
  buckets: Array<Bucket> | null | undefined
  step: string
  label: string
  tone?: string
  className?: string
}) {
  const rows = buckets ?? []
  if (rows.length === 0) {
    return (
      <p className="text-sm text-base-content/60">
        No observations in this window.
      </p>
    )
  }
  // A real zero baseline: net earnings can be negative in a bucket (a
  // refund-heavy day), and a bar with a negative height is simply not drawn,
  // which would make that day look like nothing happened.
  const peak = Math.max(...rows.map((b) => b.value), 0)
  const min = Math.min(...rows.map((b) => b.value), 0)
  const range = peak - min || 1
  const yOf = (v: number) => SPARK_H - 2 - ((v - min) / range) * (SPARK_H - 4)
  const y0 = yOf(0)
  const partial = rows.some((b) => b.partial)
  // Past ~120 buckets a 1px gap leaves no room for the bars themselves, and
  // past 240 the width would go negative and the chart would draw nothing.
  const gap = rows.length > SPARK_W / 2 ? 0 : 1
  const w = (SPARK_W - gap * (rows.length - 1)) / rows.length
  return (
    <figure className="min-w-0">
      <svg
        viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
        preserveAspectRatio="none"
        className={`w-full ${tone} ${className}`}
        role="img"
        aria-label={`${label}: ${rows.map((b) => `${bucketLabel(b.start, step)} ${b.value}`).join(', ')}`}
      >
        {rows.map((b, i) => {
          const y1 = yOf(b.value)
          return (
            <rect
              key={b.start}
              x={i * (w + gap)}
              y={Math.min(y0, y1)}
              width={w}
              height={Math.abs(y1 - y0)}
              fill="currentColor"
              className={b.value < 0 ? 'text-warning' : undefined}
              opacity={b.partial ? 0.45 : 0.85}
              data-negative={b.value < 0 ? '' : undefined}
            />
          )
        })}
        {min < 0 && (
          <line
            x1={0}
            x2={SPARK_W}
            y1={y0}
            y2={y0}
            stroke="currentColor"
            strokeWidth={0.5}
            opacity={0.6}
          />
        )}
      </svg>
      <figcaption className="mt-1 flex justify-between gap-2 font-mono text-[10px] text-base-content/65">
        <span>{bucketLabel(rows[0].start, step)}</span>
        <span>
          peak {peak.toLocaleString()}
          {min < 0 ? ` · low ${min.toLocaleString()}` : ''}
          {partial ? ' · edge buckets partial' : ''}
        </span>
        <span>{bucketLabel(rows[rows.length - 1].start, step)}</span>
      </figcaption>
    </figure>
  )
}

// ── Controls ──────────────────────────────────────────────────────

export function Selector<T extends string | number>({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: ReadonlyArray<{ value: T; label: string }>
  value: T
  onChange: (value: T) => void
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="admin-segmented flex rounded-lg ring-1 ring-base-300"
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          onClick={() => onChange(option.value)}
          aria-pressed={value === option.value}
          className={`min-h-10 cursor-pointer px-3 text-sm font-medium first:rounded-l-lg last:rounded-r-lg focus-visible:outline-2 focus-visible:outline-primary ${
            value === option.value
              ? 'bg-base-200 text-base-content'
              : 'text-base-content/60 hover:bg-base-200/60'
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

/** The one selector every historical card reads. "Now" cards ignore it. */
export function PeriodSelector({
  value,
  onChange,
}: {
  value: Period
  onChange: (period: Period) => void
}) {
  return (
    <Selector
      label="Time window"
      options={PERIODS.map((p) => ({ value: p, label: periodShort(p) }))}
      value={value}
      onChange={onChange}
    />
  )
}

export function RefreshButton({
  onClick,
  loading,
  label = 'Refresh',
  focusableWhileLoading = false,
}: {
  onClick?: () => void
  loading?: boolean
  label?: string
  /**
   * Stay in the tab order while loading (`aria-disabled`, clicks ignored)
   * instead of `disabled`. A browser drops focus to the page when the focused
   * button becomes disabled, so a page that sends focus here needs this.
   */
  focusableWhileLoading?: boolean
}) {
  const inert = focusableWhileLoading && loading
  return (
    <button
      type="button"
      disabled={focusableWhileLoading ? undefined : loading}
      aria-disabled={inert || undefined}
      onClick={inert ? undefined : onClick}
      title={label}
      className="admin-refresh inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-lg px-3 text-sm font-semibold ring-1 ring-base-300 transition-colors hover:bg-base-200 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary disabled:cursor-wait disabled:opacity-60 aria-disabled:cursor-wait aria-disabled:opacity-60 aria-disabled:hover:bg-transparent"
    >
      {loading ? (
        <Loader2 size={14} className="animate-spin" aria-hidden />
      ) : (
        <RefreshCw size={14} aria-hidden />
      )}
      <span className="refresh-label">{label}</span>
    </button>
  )
}

// ── Disclosure and badges ─────────────────────────────────────────

/** A definition, a source, a coverage note — folded away, one click from view. */
export function DefinitionDisclosure({
  summary = 'Definition',
  children,
}: {
  summary?: string
  children: ReactNode
}) {
  return (
    <details className="mt-3 border-t border-base-300/60 pt-2 text-xs text-base-content/70">
      <summary className="cursor-pointer py-1 font-semibold focus-visible:outline-2 focus-visible:outline-primary">
        {summary}
      </summary>
      <div className="mt-2 space-y-2 leading-relaxed">{children}</div>
    </details>
  )
}

/** Coverage, only when it has something to say. */
export function CoverageNote({ coverage }: { coverage: Coverage | undefined }) {
  if (!coverage) return null
  const from = coverage.from
    ? `Measured since ${coverage.from.slice(0, 10)}.`
    : null
  if (!coverage.partial && !coverage.note && !from) return null
  return (
    <p className="text-xs leading-relaxed text-base-content/65">
      {coverage.partial && (
        <span className="mr-1 font-semibold text-warning">
          Partial history —
        </span>
      )}
      {[coverage.note, from].filter(Boolean).join(' ')}
    </p>
  )
}

export function StaffExcludedBadge() {
  return (
    <Link
      to="/admin/settings"
      className="inline-flex items-center gap-1.5 rounded-full bg-base-200 px-2.5 py-1 text-xs font-medium text-base-content/70 ring-1 ring-base-300/60 hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary"
      title="Staff and test accounts are excluded from audience and usage figures. Change this in Settings."
    >
      <UserX size={12} aria-hidden /> Staff excluded
    </Link>
  )
}

export function Stamp({ at, children }: { at: string; children?: ReactNode }) {
  return (
    <p className="text-xs text-base-content/70">
      As of {new Date(at).toLocaleString()}
      {children}
    </p>
  )
}

/**
 * Verdict colours as whole class strings, shared by every console page that
 * renders one.
 *
 * Never built by interpolation: a Tailwind class assembled at runtime is not
 * in the source, so it compiles to nothing and the pill silently loses its
 * colour. `number` is empty for the calm tones on purpose — a figure is only
 * coloured when its colour is telling the reader something.
 */
export const VERDICT_TONE: Record<
  VerdictTone,
  { dot: string; label: string; number: string; tint: string; chart: string }
> = {
  good: {
    dot: 'bg-primary',
    label: 'text-primary',
    number: '',
    tint: 'bg-primary/10 text-primary',
    chart: 'text-primary',
  },
  warn: {
    dot: 'bg-warning',
    label: 'text-warning',
    number: 'text-warning',
    tint: 'bg-warning/10 text-warning',
    chart: 'text-warning',
  },
  bad: {
    dot: 'bg-error',
    label: 'text-error',
    number: 'text-error',
    tint: 'bg-error/10 text-error',
    chart: 'text-error',
  },
  none: {
    dot: 'bg-base-400',
    label: 'text-base-content/70',
    number: '',
    tint: 'bg-base-300/50 text-base-content/70',
    chart: 'text-primary/55',
  },
}

/** A verdict as a pill: the dot, then the two words. */
export function VerdictPill({ verdict }: { verdict: Verdict }) {
  const tone = VERDICT_TONE[verdict.tone]
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold ${tone.tint}`}
    >
      <span
        className={`size-2 shrink-0 rounded-full ${tone.dot}`}
        aria-hidden
      />
      {verdict.label}
    </span>
  )
}

export const num = (value: number) => value.toLocaleString()
export const pct = (value: number) => `${Math.round(value * 100)}%`
