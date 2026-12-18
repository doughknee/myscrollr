import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { Check, KeyRound, Loader2, Pencil, X } from 'lucide-react'
import type {
  KeepWidgetsResponse,
  UserOverview,
  UserOverviewWidgetRow,
} from '@/api/client'
import type {
  ActiveWidgetItem,
  PlanCohort,
} from '@/components/FoundingDowngradeModal'
import FoundingDowngradeModal, {
  keepLimit,
} from '@/components/FoundingDowngradeModal'
import { CATALOG_SNAPSHOT } from '@/lib/catalog'
import { useScrollrAuth } from '@/hooks/useScrollrAuth'
import LoadingSpinner from '@/components/LoadingSpinner'
import { userApi } from '@/api/client'
import { useGetToken } from '@/hooks/useGetToken'
import SubscriptionStatus from '@/components/billing/SubscriptionStatus'
import AccountDangerZone from '@/components/account/AccountDangerZone'

const CATALOG_BY_ID = new Map(CATALOG_SNAPSHOT.map((w) => [w.id, w]))

/** A widget's display name: the catalog's, or its id made readable. */
export function formatWidgetName(type: string): string {
  const known = CATALOG_BY_ID.get(type)
  if (known) return known.name
  const words = type.replace(/[_-]+/g, ' ').trim()
  return words ? words.replace(/\b[a-z]/g, (c) => c.toUpperCase()) : type
}

const widgetCount = (n: number) => `${n} ${n === 1 ? 'widget' : 'widgets'}`

interface FreeAllowance {
  /** Null when the API sent no entitlements (a build older than Founding 1,000). */
  cohort: PlanCohort | null
  /** Widgets this account keeps switched on while on Free. */
  limit: number
  onFree: boolean
  /** Switched-on widgets that use a plan slot. */
  enabled: Array<ActiveWidgetItem>
  overLimit: boolean
}

/**
 * The overview as it can really arrive: one from an older API build, or
 * cached mid-deploy, can lack `entitlements`, `tier.limits` or `widgets`.
 */
interface LooseOverview {
  entitlements?: UserOverview['entitlements']
  tier?: { current?: string; limits?: { max_widgets?: number | null } }
  widgets?: { by_type?: UserOverview['widgets']['by_type'] }
}

/**
 * Whether a widget uses one of the plan's widget slots. The API says so
 * when it can. Otherwise only a widget the catalog knows, and that is not
 * a free-slot one (Clock, Weather), counts: a retired widget still on the
 * account is never counted and never offered in the picker.
 */
export function countsTowardLimit(row: UserOverviewWidgetRow): boolean {
  if (typeof row.counts_toward_limit === 'boolean') {
    return row.counts_toward_limit
  }
  const known = CATALOG_BY_ID.get(row.type)
  return known !== undefined && !known.free_slot
}

/**
 * The overview as it stands right after a successful save, built from the
 * save's own response, so the page is right even if the refresh that
 * follows fails. `sent` is what was asked for, used where the response
 * leaves something out.
 */
export function applyKeepResult(
  overview: UserOverview,
  result: KeepWidgetsResponse,
  sent: Array<string>,
): UserOverview {
  const { kept, disabled, plan_cohort, free_widget_limit } =
    result as Partial<KeepWidgetsResponse>
  const on = new Set(Array.isArray(kept) ? kept : sent)
  const off = Array.isArray(disabled) ? new Set(disabled) : null
  const rows = ((overview as LooseOverview).widgets?.by_type ?? []).map(
    (row) => {
      if (on.has(row.type)) return { ...row, enabled: true }
      // The API switches off every other widget that uses a slot.
      const switchedOff = off ? off.has(row.type) : countsTowardLimit(row)
      return switchedOff
        ? { ...row, enabled: false, ticker_enabled: false }
        : row
    },
  )
  const knownCohort =
    plan_cohort === 'founding_1000' || plan_cohort === 'standard_v2'
  const knownLimit =
    typeof free_widget_limit === 'number' && Number.isFinite(free_widget_limit)
  const entitlements =
    knownCohort && knownLimit
      ? { plan_cohort, free_widget_limit }
      : overview.entitlements
  return {
    ...overview,
    ...(entitlements ? { entitlements } : {}),
    widgets: {
      ...overview.widgets,
      total: rows.length,
      enabled: rows.filter((row) => row.enabled).length,
      by_type: rows,
    },
  }
}

/** Work out what the account keeps on Free and whether it is over that. */
export function freeAllowance(overview: UserOverview): FreeAllowance {
  const { entitlements, tier, widgets } = overview as LooseOverview
  const cohort = entitlements?.plan_cohort ?? null
  const limit = keepLimit(
    cohort ?? 'standard_v2',
    entitlements?.free_widget_limit ?? tier?.limits?.max_widgets ?? 3,
  )
  const enabled = (widgets?.by_type ?? [])
    .filter((w) => w.enabled && countsTowardLimit(w))
    .map((w) => ({
      id: w.type,
      name: formatWidgetName(w.type),
      category: CATALOG_BY_ID.get(w.type)?.category,
    }))
  const onFree = tier?.current === 'free'
  return {
    cohort,
    limit,
    onFree,
    enabled,
    overLimit: onFree && enabled.length > limit,
  }
}

export function AccountHub() {
  const { isAuthenticated, isLoading, signIn, signOut } = useScrollrAuth()
  const getToken = useGetToken()
  const navigate = useNavigate()
  const [overview, setOverview] = useState<UserOverview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const fetchOverview = useCallback(async () => {
    setRefreshing(true)
    setError(null)
    try {
      setOverview(await userApi.overview(getToken))
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not load your account.',
      )
    } finally {
      setRefreshing(false)
    }
  }, [getToken])
  useEffect(() => {
    if (!isAuthenticated) {
      setOverview(null)
      return
    }
    let current = true
    // Claim a Founding 1,000 spot before the first read, so someone who has
    // just verified their email sees the badge without a reload. Best
    // effort: the account loads the same whether or not the claim worked.
    void (async () => {
      try {
        await userApi.claimFoundingSlot(getToken)
      } catch {
        // The site-wide gate retries; nothing to show here.
      }
      if (current) await fetchOverview()
    })()
    return () => {
      current = false
    }
  }, [isAuthenticated, fetchOverview, getToken])
  // Choosing which widgets stay on after a move to Free. The picker opens
  // by itself when the account is over its limit; once closed it stays
  // closed until the banner's button reopens it.
  const [pickerDismissed, setPickerDismissed] = useState(false)
  const [keepError, setKeepError] = useState<string | null>(null)
  const [keeping, setKeeping] = useState(false)
  const keepInFlight = useRef(false)
  // Stable, so the dialog does not re-run its focus-on-open while saving.
  const closePicker = useCallback(() => setPickerDismissed(true), [])
  const handleKeep = async (keepIds: Array<string>) => {
    if (keepInFlight.current) return
    keepInFlight.current = true
    setKeeping(true)
    setKeepError(null)
    let result: KeepWidgetsResponse
    try {
      result = await userApi.keepWidgets(keepIds, getToken)
    } catch (err) {
      // The picker stays open with the selection intact so they can retry.
      setKeepError(
        `Your widgets were not changed. ${
          err instanceof Error && err.message
            ? err.message
            : 'Try again in a minute.'
        }`,
      )
      keepInFlight.current = false
      setKeeping(false)
      return
    }
    // The save worked: show its result now, then confirm it with a fresh
    // read. If that read fails the page is still right.
    setOverview((prev) => prev && applyKeepResult(prev, result, keepIds))
    await fetchOverview()
    setPickerDismissed(true)
    keepInFlight.current = false
    setKeeping(false)
  }
  // Connect GitHub (SCROLLR-304) ends here: core redirects the browser to
  // /account?github=connected|error after the desktop app opened GitHub.
  // That browser may not be signed in to the website, so this answers
  // before any session check. Read in an effect: the shell is SSR-built.
  const [github, setGithub] = useState<string | null>(null)
  useEffect(() => {
    setGithub(new URLSearchParams(window.location.search).get('github'))
  }, [])
  if (github === 'connected' || github === 'error')
    return (
      <section className="mx-auto max-w-lg px-6 py-20 text-center">
        <h1 className="text-3xl font-bold">
          {github === 'connected'
            ? 'GitHub is connected'
            : 'GitHub was not connected'}
        </h1>
        <p className="mt-3 text-base-content/65">
          {github === 'connected'
            ? 'Head back to Scrollr. The GitHub widget picks it up within a few seconds.'
            : 'Head back to Scrollr and press Connect GitHub in the GitHub widget to try again.'}
        </p>
      </section>
    )
  if (isLoading)
    return <LoadingSpinner variant="spin" label="Checking your session" />
  if (!isAuthenticated)
    return (
      <section className="mx-auto max-w-lg px-6 py-20 text-center">
        <h1 className="text-3xl font-bold">Your Scrollr account</h1>
        <p className="mt-3 text-base-content/65">
          Sign in to manage your profile, subscription, and privacy settings.
        </p>
        <button
          type="button"
          onClick={() => signIn('/account')}
          className="mt-6 rounded-lg bg-primary px-5 py-3 font-semibold text-primary-content"
        >
          Sign in
        </button>
      </section>
    )
  const card = 'rounded-xl border border-hairline bg-base-100 p-5 sm:p-6'
  const allowance = overview ? freeAllowance(overview) : null
  const pickerOpen = Boolean(allowance?.overLimit) && !pickerDismissed
  return (
    <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6 sm:py-12">
      <header className="mb-8 flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="font-mono text-xs uppercase tracking-widest text-primary">
            Account
          </p>
          <h1 className="mt-2 text-3xl font-bold tracking-tight">
            {overview?.identity.name ||
              overview?.identity.username ||
              'Your account'}
          </h1>
          <p className="mt-2 text-sm text-base-content/65">
            Your profile, plan, and privacy controls in one place.
          </p>
        </div>
        <button
          type="button"
          onClick={() => signOut(window.location.origin)}
          className="rounded-lg border border-hairline px-4 py-2 text-sm font-semibold hover:bg-base-200"
        >
          Sign out
        </button>
      </header>
      {error && (
        <div
          role="alert"
          className="mb-6 rounded-lg border border-error/30 bg-error/5 p-4"
        >
          <p className="font-semibold">Could not load your account</p>
          <p className="mt-1 text-sm text-base-content/65">{error}</p>
          <div className="mt-3 flex gap-4">
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void fetchOverview()}
              className="text-sm font-semibold text-primary"
            >
              Try again
            </button>
            <button
              type="button"
              onClick={() => signIn('/account')}
              className="text-sm font-semibold underline"
            >
              Sign in again
            </button>
          </div>
        </div>
      )}
      {!overview && !error && (
        <LoadingSpinner variant="spin" label="Loading your account" />
      )}
      {overview && (
        <>
          <div className="grid items-start gap-6 lg:grid-cols-2">
            <section className={card} aria-labelledby="account-profile-heading">
              <h2
                id="account-profile-heading"
                className="mb-5 text-lg font-bold"
              >
                Profile & security
              </h2>
              <IdentityEditor
                getToken={getToken}
                overview={overview}
                onUpdated={fetchOverview}
              />
              {overview.links.logto_account && (
                <a
                  href={overview.links.logto_account}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-5 inline-flex text-sm font-semibold text-primary"
                >
                  Password, two-step verification & linked accounts ↗
                </a>
              )}
              {overview.identity.username && (
                <Link
                  to="/u/$username"
                  params={{ username: overview.identity.username }}
                  className="mt-4 block text-sm text-base-content/65 underline"
                >
                  View public profile
                </Link>
              )}
            </section>
            <div className="space-y-6">
              <section className={card} aria-labelledby="account-plan-heading">
                <div className="mb-5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <h2 id="account-plan-heading" className="text-lg font-bold">
                    Plan & billing
                  </h2>
                  {allowance?.cohort === 'founding_1000' ? (
                    <p
                      data-cohort="founding_1000"
                      className="m-0 inline-flex min-h-7 items-center gap-2 rounded-[4px] border border-hairline px-2 font-mono text-xs leading-snug text-base-content"
                    >
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-1.5 shrink-0 bg-primary"
                      />
                      <span className="tabular-nums">
                        {`Founding 1,000 · ${allowance.limit} free widgets`}
                      </span>
                    </p>
                  ) : allowance?.cohort === 'standard_v2' &&
                    allowance.onFree ? (
                    <p
                      data-cohort="standard_v2"
                      className="m-0 font-mono text-xs tabular-nums leading-snug text-base-content/70"
                    >
                      {`${allowance.limit} free ${allowance.limit === 1 ? 'widget' : 'widgets'}`}
                    </p>
                  ) : null}
                </div>
                {allowance?.overLimit && (
                  <div
                    data-banner="over-free-limit"
                    className="mb-5 rounded-[4px] border border-hairline bg-base-200/60 p-4"
                  >
                    <p className="m-0 font-mono text-xs uppercase tracking-[0.1em] text-base-content/70">
                      Over your Free limit
                    </p>
                    <p className="mt-2 text-sm font-semibold text-base-content">
                      {`${widgetCount(allowance.enabled.length)} switched on. ${
                        allowance.cohort === 'founding_1000'
                          ? 'As a Founding 1,000 member, Free'
                          : 'Free'
                      } keeps ${allowance.limit} active.`}
                    </p>
                    <p className="mt-1 text-sm leading-relaxed text-base-content/70">
                      Choose which stay on. The rest are switched off, never
                      deleted.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setKeepError(null)
                        setPickerDismissed(false)
                      }}
                      className="mt-4 inline-flex min-h-11 cursor-pointer items-center justify-center rounded-[4px] bg-primary px-4 text-sm font-semibold text-primary-content transition-[filter] duration-150 hover:brightness-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    >
                      Choose widgets to keep
                    </button>
                    {/* While the picker is open it covers this card and
                        shows the same message itself. */}
                    {keepError && !pickerOpen && (
                      <p role="alert" className="mt-3 text-sm text-error">
                        {keepError}
                      </p>
                    )}
                  </div>
                )}
                <SubscriptionStatus
                  getToken={getToken}
                  tier={overview.tier.current}
                  freeWidgetLimit={allowance?.limit}
                />
                <Link
                  to="/uplink"
                  search={{ session_id: undefined }}
                  className="mt-5 inline-flex text-sm font-semibold text-primary"
                >
                  Compare plans →
                </Link>
              </section>
              <section className={card} aria-labelledby="account-app-heading">
                <h2 id="account-app-heading" className="text-lg font-bold">
                  Desktop app
                </h2>
                <p className="mt-2 text-sm text-base-content/65">
                  Manage your ticker, widgets, and app analytics preferences in
                  Scrollr.
                </p>
                <div className="mt-4 flex flex-wrap gap-4 text-sm font-semibold">
                  <Link to="/download" className="text-primary">
                    Download Scrollr →
                  </Link>
                  <Link to="/support" className="text-base-content/65">
                    Get help
                  </Link>
                  <Link to="/status" className="text-base-content/65">
                    Service status
                  </Link>
                </div>
              </section>
            </div>
          </div>
          <AccountDangerZone
            getToken={getToken}
            deletionStatus={overview.gdpr.deletion_status}
            purgeAt={overview.gdpr.purge_at}
            purgeStartedAt={overview.gdpr.purge_started_at}
            onDeletionChange={fetchOverview}
          />
          {allowance && (
            <FoundingDowngradeModal
              open={pickerOpen}
              planCohort={allowance.cohort ?? 'standard_v2'}
              freeWidgetLimit={allowance.limit}
              activeWidgets={allowance.enabled}
              onConfirmKeep={(keepIds) => void handleKeep(keepIds)}
              onResubscribe={() =>
                void navigate({
                  to: '/uplink',
                  search: { session_id: undefined },
                })
              }
              onClose={closePicker}
              busy={keeping}
              error={keepError}
            />
          )}
        </>
      )}
    </div>
  )
}

// ── Identity Editor ─────────────────────────────────────────────
//
// Inline-edit pattern for display name + primary email, plus a
// password-reset trigger. The reset button doesn't reveal a token —
// it asks the API to email the user a link to the Logto sign-in page
// where they can use the standard "Forgot password?" flow. The
// username row is read-only (immutable).

interface IdentityEditorProps {
  getToken: () => Promise<string | null>
  overview: UserOverview | null
  onUpdated: () => void | Promise<void>
}

function IdentityEditor({
  getToken,
  overview,
  onUpdated,
}: IdentityEditorProps) {
  const [resetState, setResetState] = useState<
    'idle' | 'sending' | 'sent' | 'error'
  >('idle')
  const [resetError, setResetError] = useState<string | null>(null)

  // Auto-reset the "sent" confirmation back to idle after 30s so the
  // button becomes actionable again (e.g. for users who don't receive
  // the email or want to re-trigger).
  useEffect(() => {
    if (resetState !== 'sent') return
    const timer = setTimeout(() => setResetState('idle'), 30_000)
    return () => clearTimeout(timer)
  }, [resetState])

  async function handleSendReset() {
    try {
      setResetState('sending')
      setResetError(null)
      await userApi.requestPasswordReset(getToken)
      setResetState('sent')
    } catch (err) {
      setResetError(err instanceof Error ? err.message : 'Failed to send')
      setResetState('error')
    }
  }

  return (
    <div className="space-y-4">
      <EditableField
        label="Display name"
        value={overview?.identity.name ?? ''}
        placeholder="Add a display name"
        onSave={async (next) => {
          await userApi.updateProfile({ name: next }, getToken)
          await onUpdated()
        }}
      />
      <EditableField
        label="Email"
        type="email"
        value={overview?.identity.email ?? ''}
        placeholder="you@example.com"
        onSave={async (next) => {
          await userApi.updateProfile({ email: next }, getToken)
          await onUpdated()
        }}
      />
      <div className="flex items-center justify-between gap-3 py-2">
        <div className="min-w-0">
          <div className="text-xs uppercase tracking-wide text-base-content/40 mb-1">
            Username
          </div>
          <div className="text-sm text-base-content/70 font-mono truncate">
            {overview?.identity.username || '—'}
          </div>
        </div>
        <span className="text-[10px] uppercase tracking-wider text-base-content/30 px-2 py-1 rounded-md bg-base-content/5 shrink-0">
          Cannot be changed
        </span>
      </div>

      <div className="pt-3 border-t border-base-300/30">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xs uppercase tracking-wide text-base-content/40 mb-1">
              Password
            </div>
            <div className="text-sm text-base-content/60 leading-relaxed">
              We&apos;ll email you a link to reset it from the sign-in page.
            </div>
          </div>
          <button
            onClick={handleSendReset}
            disabled={resetState === 'sending' || resetState === 'sent'}
            className="shrink-0 flex items-center gap-1.5 px-3 py-2 text-xs font-semibold border border-base-content/10 rounded-lg text-base-content/60 hover:text-primary hover:border-primary/30 disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
          >
            {resetState === 'sending' ? (
              <>
                <Loader2 size={12} className="animate-spin" /> Sending…
              </>
            ) : resetState === 'sent' ? (
              <>
                <Check size={12} /> Email sent
              </>
            ) : (
              <>
                <KeyRound size={12} /> Send reset email
              </>
            )}
          </button>
        </div>
        {resetState === 'error' && resetError && (
          <p className="mt-2 text-xs text-error/80">{resetError}</p>
        )}
      </div>
    </div>
  )
}

interface EditableFieldProps {
  label: string
  value: string
  placeholder?: string
  type?: 'text' | 'email'
  onSave: (next: string) => Promise<void>
}

function EditableField({
  label,
  value,
  placeholder,
  type = 'text',
  onSave,
}: EditableFieldProps) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(value)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Keep the draft in sync if the parent re-fetches the overview while
  // we're not editing.
  useEffect(() => {
    if (!editing) setDraft(value)
  }, [value, editing])

  async function handleSave() {
    const trimmed = draft.trim()
    if (!trimmed || trimmed === value) {
      setEditing(false)
      setError(null)
      return
    }
    if (type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      setError('Please enter a valid email address')
      return
    }
    try {
      setSaving(true)
      setError(null)
      await onSave(trimmed)
      setEditing(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="py-2">
      <div className="text-xs uppercase tracking-wide text-base-content/40 mb-1.5">
        {label}
      </div>
      {editing ? (
        <div className="flex items-center gap-2">
          <input
            type={type}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={placeholder}
            disabled={saving}
            autoFocus
            className="flex-1 px-3 py-2 text-sm bg-base-300/50 border border-base-300/60 rounded-lg text-base-content focus:outline-none focus:border-primary/50 disabled:opacity-60"
          />
          <button
            onClick={handleSave}
            disabled={saving}
            aria-label="Save"
            className="p-2 rounded-lg border border-primary/30 text-primary hover:bg-primary/10 disabled:opacity-60 transition-colors"
          >
            {saving ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Check size={14} />
            )}
          </button>
          <button
            onClick={() => {
              setDraft(value)
              setEditing(false)
              setError(null)
            }}
            disabled={saving}
            aria-label="Cancel"
            className="p-2 rounded-lg border border-base-content/10 text-base-content/40 hover:text-base-content/70 disabled:opacity-60 transition-colors"
          >
            <X size={14} />
          </button>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3">
          <div className="text-sm text-base-content/80 truncate min-w-0">
            {value || (
              <span className="text-base-content/30 italic">
                {placeholder ?? 'Not set'}
              </span>
            )}
          </div>
          <button
            onClick={() => setEditing(true)}
            className="shrink-0 flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-base-content/40 hover:text-base-content/70 rounded-md transition-colors"
          >
            <Pencil size={12} /> Edit
          </button>
        </div>
      )}
      {error && <p className="mt-1.5 text-xs text-error/80">{error}</p>}
    </div>
  )
}
