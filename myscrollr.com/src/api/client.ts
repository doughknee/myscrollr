// API client for the Scrollr API

import type { TokenGetter } from '@/hooks/useGetToken'
import { refreshTokenAfter401 } from '@/hooks/useGetToken'
import { isExpected, judged, reportHttpFailure } from '@/lib/errorReport'

export const API_BASE = import.meta.env.VITE_API_URL || ''

export interface AnalyticsPolicyResponse {
  policy?: unknown
}

// ── Shared Types ──────────────────────────────────────────────────

export interface UserPreferences {
  feed_mode: 'comfort' | 'compact'
  feed_position: 'top' | 'bottom'
  feed_behavior: 'overlay' | 'push'
  feed_enabled: boolean
  enabled_sites: Array<string>
  disabled_sites: Array<string>
  subscription_tier:
    'free' | 'uplink' | 'uplink_pro' | 'uplink_ultimate' | 'super_user'
  updated_at: string
}

type RequestOptions = RequestInit

/**
 * fetch() that turns a transport failure ("Failed to fetch") into a
 * sentence a visitor can act on. Every request below routes through it.
 */
async function send(
  path: string,
  init: RequestInit,
  timeoutMs = 30_000,
): Promise<Response> {
  // Same 30 s default bound as the staff console's requests: a hung API ends in an
  // error the screen can offer a retry for, never in a spinner.
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetch(`${API_BASE}${path}`, { ...init, signal })
  } catch (error) {
    if (timeout.aborted) {
      reportHttpFailure(init.method, path, 0, 'timeout')
      throw judged(
        new Error(
          'Scrollr is taking too long to answer. Try again in a minute.',
        ),
      )
    }
    // The caller walking away is not a failure.
    if (!init.signal?.aborted && !isExpected(error)) {
      reportHttpFailure(init.method, path, 0, 'network')
    }
    throw judged(
      new Error(
        'Could not reach Scrollr. Check your connection and try again in a moment.',
      ),
    )
  }
  if (response.status >= 500) {
    reportHttpFailure(init.method, path, response.status, 'http')
  }
  return response
}

/** Read a successful body. JSON we cannot parse is the server's fault. */
export async function readJson<T>(
  response: Response,
  method: string | undefined,
  path: string,
  signal?: AbortSignal | null,
): Promise<T> {
  try {
    return await response.json()
  } catch (err) {
    if (!signal?.aborted && !isExpected(err)) {
      if (err instanceof SyntaxError) {
        reportHttpFailure(method, path, response.status, 'parse')
      } else {
        reportHttpFailure(method, path, 0, 'network')
      }
    }
    throw judged(err)
  }
}

/** Check a body's shape, and report one that parsed but is not what we use. */
const shaped =
  <T>(path: string, parse: (body: unknown) => T) =>
  (body: unknown) => {
    try {
      return parse(body)
    } catch (err) {
      reportHttpFailure('GET', path, 200, 'parse')
      throw judged(err)
    }
  }

/** Throw the server's own message for a failed response, or a plain one. */
async function failFrom(response: Response): Promise<never> {
  if (response.status === 429) {
    throw judged(
      new Error(
        'Too many attempts just now. Wait a few minutes and try again.',
      ),
    )
  }
  const body = await response.json().catch(() => null)
  const sent = typeof body?.error === 'string' ? body.error : ''
  if (sent && response.status < 500) throw judged(new Error(sent))
  throw judged(
    new Error(
      response.status >= 500
        ? 'Something went wrong on our side. Try again in a minute.'
        : 'Request failed',
    ),
  )
}

async function request<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const { ...fetchOptions } = options

  const headers: HeadersInit = {
    ...options.headers,
  }

  const response = await send(path, {
    ...fetchOptions,
    headers,
    credentials: 'include',
  })

  if (!response.ok) await failFrom(response)

  return readJson(response, options.method, path, options.signal)
}

export const analyticsPolicyApi = {
  get: () => request<AnalyticsPolicyResponse>('/public/analytics-policy'),
}

// Authenticated API caller - use this inside components with useLogto
export async function authenticatedFetch<T>(
  path: string,
  options: RequestInit = {},
  getToken: TokenGetter,
): Promise<T> {
  const attempt = async (token: string | null) => {
    const headers: HeadersInit = {
      ...options.headers,
    }
    if (token) {
      ;(headers as Record<string, string>)['Authorization'] = `Bearer ${token}`
    }
    return send(path, {
      ...options,
      headers,
      credentials: 'include',
    })
  }

  const token = await getToken()
  let response = await attempt(token)

  if (response.status === 401) {
    const freshToken = await refreshTokenAfter401(getToken, token)
    if (freshToken) {
      response = await attempt(freshToken)
    }
  }

  if (!response.ok) await failFrom(response)

  return readJson(response, options.method, path, options.signal)
}

// ── Widget Catalog ───────────────────────────────────────────────
//
// GET /catalog is the single authority for what widgets exist
// (api/internal/widgets/catalog.go). Unauthenticated; CDN-cached 5 min.
// The marketing site renders the catalog from this response and only
// falls back to the bundled snapshot in src/lib/catalog.ts when the
// network is unavailable.

export interface CatalogWidget {
  id: string
  name: string
  description: string
  source?: string
  category: string
  color: string
  logo_url?: string
  logo_light?: boolean
  required_tier: string
  order?: number
  /** Never uses a plan slot (Clock, Weather). */
  free_slot?: boolean
  /** Off the app's add grid; still resolves for anyone who has it. */
  hidden?: boolean
}

export interface CatalogResponse {
  version: string
  widgets: Array<CatalogWidget>
}

const isText = (v: unknown): v is string => typeof v === 'string' && v !== ''

/** A catalog this page cannot render is the same as no catalog. */
export function parseCatalog(body: unknown): CatalogResponse {
  const widgets = (body as Partial<CatalogResponse> | null)?.widgets
  if (
    !Array.isArray(widgets) ||
    !widgets.every(
      (w) =>
        isText(w.id) &&
        isText(w.name) &&
        isText(w.category) &&
        typeof w.description === 'string' &&
        typeof w.color === 'string',
    )
  ) {
    throw new Error('Unexpected catalog response')
  }
  return body as CatalogResponse
}

export const catalogApi = {
  /**
   * Fetch the widget catalog. Cached by the CDN for 5 min. A malformed
   * body rejects, and callers fall back to the bundled snapshot.
   */
  get: () =>
    request<unknown>('/catalog').then(shaped('/catalog', parseCatalog)),
}

// ── Tier Limits ──────────────────────────────────────────────────
//
// Source of truth lives in api/core/tier_limits.go (DefaultTierLimits).
// Null means "unlimited" for that cap.

export type TierKey =
  'free' | 'uplink' | 'uplink_pro' | 'uplink_ultimate' | 'super_user'

export interface WidgetLimits {
  /** Widget-slot cap — how many widgets a tier runs at once. null = unlimited. */
  max_widgets: number | null
  symbols: number | null
  feeds: number | null
  custom_feeds: number | null
  leagues: number | null
  max_ticker_rows: number
  max_ticker_customization: boolean
}

export interface TierLimitsResponse {
  tiers: Record<TierKey, WidgetLimits>
}

const TIER_KEYS: Array<TierKey> = [
  'free',
  'uplink',
  'uplink_pro',
  'uplink_ultimate',
]

/** Pages index every tier by key, so a body missing one is unusable. */
export function parseTierLimits(body: unknown): TierLimitsResponse {
  const tiers = (body as { tiers?: Partial<Record<TierKey, WidgetLimits>> })
    .tiers
  for (const key of TIER_KEYS) {
    const limit = tiers?.[key]?.max_widgets
    if (limit !== null && typeof limit !== 'number') {
      throw new Error('Unexpected tier-limits response')
    }
  }
  return body as TierLimitsResponse
}

export const tierLimitsApi = {
  /**
   * Fetch tier limits from the backend. Cached by the CDN for 5 min. A
   * malformed body rejects, and callers keep the bundled fallback.
   */
  get: () =>
    request<unknown>('/tier-limits').then(
      shaped('/tier-limits', parseTierLimits),
    ),
}

// ── Preferences API ───────────────────────────────────────────────

export async function getPreferences(
  getToken: () => Promise<string | null>,
): Promise<UserPreferences> {
  return authenticatedFetch<UserPreferences>(
    '/users/me/preferences',
    {},
    getToken,
  )
}

export function updatePreferences(
  prefs: Partial<UserPreferences>,
  getToken: () => Promise<string | null>,
): Promise<UserPreferences> {
  return authenticatedFetch<UserPreferences>(
    '/users/me/preferences',
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(prefs),
    },
    getToken,
  )
}

// ── Billing Types & API ────────────────────────────────────────────

export interface CheckoutResponse {
  client_secret: string
  session_id: string
  publishable_key: string
}

export interface SubscriptionStatus {
  plan:
    | 'free'
    | 'monthly'
    | 'annual'
    | 'lifetime'
    | 'pro_monthly'
    | 'pro_annual'
    | 'ultimate_monthly'
    | 'ultimate_annual'
  status: 'none' | 'active' | 'trialing' | 'canceling' | 'canceled' | 'past_due'
  current_period_end?: string
  lifetime: boolean
  pending_downgrade_plan?: string
  scheduled_change_at?: string
  amount?: number
  currency?: string
  interval?: string
  trial_end?: number
  had_prior_sub: boolean
  /** The account may start the 14-day cardless trial (desktop app). */
  trial_eligible?: boolean
  /** "trialing" comes from the cardless trial: plan is free and there is no
   *  Stripe subscription to manage, cancel or bill. */
  cardless_trial?: boolean
}

export interface CheckoutReturnStatus {
  status: string
  session_id?: string
}

export interface SetupIntentResponse {
  client_secret: string
  plan: string
  has_trial: boolean
  trial_days: number
  amount: number
  currency: string
  interval: string
  publishable_key: string
}

export interface SubscribeResponse {
  subscription_id: string
  status: string
  trial_end?: number
  plan: string
}

export interface PaymentIntentResponse {
  client_secret: string
  amount: number
  currency: string
  publishable_key: string
}

export const billingApi = {
  /** Create a subscription checkout session (monthly/annual) */
  createCheckoutSession: (
    priceId: string,
    getToken: () => Promise<string | null>,
  ) =>
    authenticatedFetch<CheckoutResponse>(
      '/checkout/session',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ price_id: priceId }),
      },
      getToken,
    ),

  /** Create a lifetime checkout session */
  createLifetimeCheckout: (getToken: () => Promise<string | null>) =>
    authenticatedFetch<CheckoutResponse>(
      '/checkout/lifetime',
      { method: 'POST' },
      getToken,
    ),

  /** Create a SetupIntent for subscription checkout (PaymentElement flow) */
  createSetupIntent: (
    priceId: string,
    getToken: () => Promise<string | null>,
  ) =>
    authenticatedFetch<SetupIntentResponse>(
      '/checkout/setup-intent',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ price_id: priceId }),
      },
      getToken,
    ),

  /** Confirm subscription after SetupIntent is confirmed */
  confirmSubscription: (
    setupIntentId: string,
    priceId: string,
    getToken: () => Promise<string | null>,
    /** What the card form showed: true = it promised a free trial ($0.00
     *  today). The API refuses (409) rather than charge if that trial is gone. */
    expectTrial?: boolean,
  ) =>
    authenticatedFetch<SubscribeResponse>(
      '/checkout/subscribe',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          setup_intent_id: setupIntentId,
          price_id: priceId,
          expect_trial: expectTrial,
        }),
      },
      getToken,
    ),

  /** Create a PaymentIntent for lifetime purchase (PaymentElement flow) */
  createPaymentIntent: (getToken: () => Promise<string | null>) =>
    authenticatedFetch<PaymentIntentResponse>(
      '/checkout/payment-intent',
      { method: 'POST' },
      getToken,
    ),

  /** Get checkout session return status */
  getCheckoutReturn: (
    sessionId: string,
    getToken: () => Promise<string | null>,
  ) =>
    authenticatedFetch<CheckoutReturnStatus>(
      `/checkout/return?session_id=${sessionId}`,
      {},
      getToken,
    ),

  /** Get current subscription status */
  getSubscription: (getToken: () => Promise<string | null>) =>
    authenticatedFetch<SubscriptionStatus>(
      '/users/me/subscription',
      {},
      getToken,
    ),

  /** Preview the proration cost of a plan change */
  previewPlanChange: (
    priceId: string,
    getToken: () => Promise<string | null>,
  ) =>
    authenticatedFetch<{
      amount_due: number
      currency: string
      proration_date: number
      is_downgrade: boolean
      scheduled_date: number
      is_trial_change?: boolean
      trial_end?: number
    }>(
      `/users/me/subscription/preview?price_id=${encodeURIComponent(priceId)}`,
      {},
      getToken,
    ),

  /** Change subscription plan (upgrade/downgrade with proration) */
  changePlan: (
    priceId: string,
    prorationDate: number,
    getToken: () => Promise<string | null>,
  ) =>
    authenticatedFetch<SubscriptionStatus>(
      '/users/me/subscription/plan',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          price_id: priceId,
          proration_date: prorationDate,
        }),
      },
      getToken,
    ),

  /** Cancel subscription at period end */
  cancelSubscription: (getToken: () => Promise<string | null>) =>
    authenticatedFetch<{
      status: string
      current_period_end: string
      message: string
    }>('/users/me/subscription/cancel', { method: 'POST' }, getToken),

  /** Create a Stripe Customer Portal session */
  createPortalSession: (getToken: () => Promise<string | null>) =>
    authenticatedFetch<{ url: string }>(
      '/users/me/subscription/portal',
      { method: 'POST' },
      getToken,
    ),
}

// ── User Overview API ─────────────────────────────────────────────
//
// Single round-trip read shape for the /account hub. Replaces the
// fan-out across claims + channels + deletion-status. Live billing
// detail (Amount/Interval/TrialEnd) is returned in `subscription` when
// the DB has it cached, but components that render those exact fields
// should keep using billingApi.getSubscription (which is Stripe-backed
// and authoritative). Backed server-side by a 30s Redis cache and
// invalidation hooks on every mutating endpoint that touches this shape.

export interface UserOverviewIdentity {
  sub: string
  email: string
  name: string
  username: string
}

export interface UserOverviewTier {
  current: string
  is_super_user: boolean
  label: string
  limits: WidgetLimits
}

export interface UserOverviewWidgetRow {
  type: string
  enabled: boolean
  ticker_enabled: boolean
  /**
   * Whether this widget uses one of the plan's widget slots. Absent from
   * API builds older than Founding 1,000.
   */
  counts_toward_limit?: boolean
}

export interface UserOverviewWidgets {
  total: number
  enabled: number
  by_type: Array<UserOverviewWidgetRow>
}

export interface UserOverviewGDPR {
  deletion_status: 'none' | 'pending' | 'canceled' | 'purged'
  requested_at: string | null
  purge_at: string | null
  /** Set once the purge has begun and can no longer be canceled. */
  purge_started_at?: string | null
}

export interface UserOverviewLinks {
  logto_account: string
}

/**
 * What the account keeps on Free, whatever plan it is on right now. A
 * Founding 1,000 member on Uplink still reports `founding_1000` here.
 */
export interface UserOverviewEntitlements {
  plan_cohort: 'founding_1000' | 'standard_v2'
  free_widget_limit: number
}

export interface KeepWidgetsResponse {
  kept: Array<string>
  disabled: Array<string>
  free_widget_limit: number
  plan_cohort: 'founding_1000' | 'standard_v2'
}

export interface UserOverview {
  identity: UserOverviewIdentity
  tier: UserOverviewTier
  /** Absent from API builds older than Founding 1,000. */
  entitlements?: UserOverviewEntitlements
  subscription: SubscriptionStatus | null
  widgets: UserOverviewWidgets
  gdpr: UserOverviewGDPR
  links: UserOverviewLinks
}

export interface UpdateProfileResponse {
  status: string
  name?: string
  email?: string
}

export const userApi = {
  /** Unified read for the /account hub — identity, tier, widgets, GDPR. */
  overview: (getToken: () => Promise<string | null>) =>
    authenticatedFetch<UserOverview>('/users/me/overview', {}, getToken),

  /** Update display name and/or primary email via Logto Management API. */
  updateProfile: (
    payload: { name?: string; email?: string },
    getToken: () => Promise<string | null>,
  ) =>
    authenticatedFetch<UpdateProfileResponse>(
      '/users/me/profile',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      getToken,
    ),

  /** Trigger a password-reset email pointing at the Logto sign-in page. */
  requestPasswordReset: async (getToken: () => Promise<string | null>) => {
    const token = await getToken()
    const headers: HeadersInit = {}
    if (token) {
      headers['Authorization'] = `Bearer ${token}`
    }
    const response = await send('/users/me/password/reset', {
      method: 'POST',
      headers,
      credentials: 'include',
    })
    if (!response.ok) await failFrom(response)
  },

  /** Claim a Founding 1,000 spot for this account, if any are left. */
  claimFoundingSlot: (getToken: () => Promise<string | null>) =>
    authenticatedFetch<UserOverviewEntitlements>(
      '/users/me/founding-claim',
      { method: 'POST' },
      getToken,
    ),

  /**
   * Choose which widgets stay switched on. The rest are switched off,
   * never deleted.
   */
  keepWidgets: (keep: Array<string>, getToken: () => Promise<string | null>) =>
    authenticatedFetch<KeepWidgetsResponse>(
      '/users/me/widgets/keep',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keep }),
      },
      getToken,
    ),
}

// ── Invite API ───────────────────────────────────────────────────

export interface CompleteInviteRequest {
  email: string
  token: string
  password: string
  birthday: string
  gender: string
  username: string
  first_name: string
  last_name: string
}

export interface CompleteInviteResponse {
  success: boolean
  username: string
}

export interface CheckUsernameResponse {
  available: boolean
  reason?: 'invalid' | 'taken'
}

export const inviteApi = {
  completeInvite: (data: CompleteInviteRequest) =>
    request<CompleteInviteResponse>('/invite/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }),

  checkUsernameAvailable: (email: string, token: string, username: string) =>
    request<CheckUsernameResponse>('/invite/username-available', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, token, username }),
    }),
}

// ── Support API ───────────────────────────────────────────────────
//
// Two endpoints, identical wire shape:
//   - /support/ticket          (LogtoAuth required)
//   - /support/ticket/public   (anonymous, per-IP rate-limited 5/hour)
//
// The marketing site contact form picks the right one based on whether
// the visitor is signed in. Anonymous tickets MUST include `email` so
// support can reply; authenticated tickets carry it implicitly via the
// JWT but we send it anyway for forwards-compatibility with OS Ticket.

export type SupportCategory = 'bug' | 'feature' | 'billing' | 'feedback'

export interface SupportTicketPayload {
  email: string
  category: SupportCategory
  subject: string
  message: string
  name?: string
}

export interface SupportTicketResponse {
  status: string
  message: string
}

export const supportApi = {
  /**
   * Submit a ticket as an authenticated user. Token required.
   *
   * The authed `/support/ticket` endpoint expects `description` (or
   * `what_went_wrong`) — NOT `message`. Map our marketing-side
   * `message` field to both so the server validator accepts it
   * regardless of which legacy field it prefers.
   */
  submitTicket: (
    payload: SupportTicketPayload,
    getToken: () => Promise<string | null>,
  ) =>
    authenticatedFetch<SupportTicketResponse>(
      '/support/ticket',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...payload,
          // Authed handler legacy field names — keep both for safety:
          description: payload.message,
          what_went_wrong: payload.message,
        }),
      },
      getToken,
    ),

  /**
   * Submit a ticket anonymously. Per-IP rate-limited (5/hour) on the
   * server. Throws on validation/transport failure.
   */
  submitTicketPublic: (payload: SupportTicketPayload) =>
    request<SupportTicketResponse>('/support/ticket/public', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
}

// ── Business Leads API ────────────────────────────────────────────
//
// Anonymous lead-capture endpoint backing the marketing /business
// page. Server (api/core/handlers_business_leads.go) persists every
// accepted submission to `business_leads` as the source of truth, then
// best-effort dispatches a Resend notification to enterprise@ plus an
// auto-reply to the lead. Per-IP rate-limited 5/hour.
//
// `use_case` values must match the keys in allowedBusinessUseCases on
// the server. Drift is a 400 from the validator.

export type BusinessUseCase =
  'sports-bars' | 'brokerages' | 'sportsbooks' | 'crypto' | 'news' | 'other'

export interface BusinessLeadPayload {
  name: string
  email: string
  company: string
  use_case: BusinessUseCase
  message: string
}

export interface BusinessLeadResponse {
  status: string
  message: string
}

export const businessApi = {
  /**
   * Submit a B2B inquiry. Per-IP rate-limited (5/hour). Throws on
   * validation or transport failure; the caller should surface the
   * thrown message and let the user retry.
   */
  submit: (payload: BusinessLeadPayload) =>
    request<BusinessLeadResponse>('/business-leads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
}

// ── GDPR Account Export + Delete ──────────────────────────────────
//
// 30-day soft-delete grace window. Users can cancel from the Account
// page at any point before the purge runs. Export returns a JSON
// download with everything we store about the user, minus security-
// sensitive tokens and server-internal IDs.

export type AccountDeletionStatus =
  | { status: 'none' }
  | {
      status: 'pending'
      requested_at: string
      purge_at: string
      purge_started_at?: string
      canceled_at?: string
      purged_at?: string
    }
  | {
      status: 'canceled'
      requested_at: string
      purge_at: string
      canceled_at: string
      purged_at?: string
    }
  | {
      status: 'purged'
      requested_at: string
      purge_at: string
      canceled_at?: string
      purged_at: string
    }

export interface RequestDeletionResponse {
  status: 'pending'
  requested_at: string
  purge_at: string
}

export const gdprApi = {
  /**
   * Fetch and trigger browser download of a user-data archive.
   * Resolves once the blob is saved; rejects on network / auth error.
   */
  exportData: async (getToken: TokenGetter) => {
    const fetchArchive = (token: string | null) =>
      send(
        '/users/me/export',
        {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          credentials: 'include',
        },
        60_000,
      )

    const token = await getToken()
    let response = await fetchArchive(token)
    if (response.status === 401) {
      const freshToken = await refreshTokenAfter401(getToken, token)
      if (freshToken) {
        response = await fetchArchive(freshToken)
      }
    }
    if (!response.ok) {
      const error = await response
        .json()
        .catch(() => ({ error: 'Export failed' }))
      throw new Error(error.error || 'Export failed')
    }
    let blob: Blob
    try {
      blob = await response.blob()
    } catch {
      throw new Error(
        'Scrollr is taking too long to prepare your export. Try again in a minute.',
      )
    }
    // Infer filename from Content-Disposition; fall back to a sensible default.
    const disposition = response.headers.get('Content-Disposition') || ''
    const match = disposition.match(/filename="?([^";]+)"?/)
    const filename = match?.[1] ?? `myscrollr-export-${Date.now()}.json`
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    URL.revokeObjectURL(url)
  },

  /** Schedule account deletion (30-day grace period). */
  requestDeletion: (getToken: () => Promise<string | null>) =>
    authenticatedFetch<RequestDeletionResponse>(
      '/users/me/delete',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'DELETE MY ACCOUNT' }),
      },
      getToken,
    ),

  /** Cancel a pending deletion request. */
  cancelDeletion: (getToken: () => Promise<string | null>) =>
    authenticatedFetch<{ status: 'canceled'; canceled_at: string }>(
      '/users/me/delete/cancel',
      { method: 'POST' },
      getToken,
    ),

  /** Current deletion request state — drives the pending banner. */
  getDeletionStatus: (getToken: () => Promise<string | null>) =>
    authenticatedFetch<AccountDeletionStatus>(
      '/users/me/delete/status',
      {},
      getToken,
    ),
}
