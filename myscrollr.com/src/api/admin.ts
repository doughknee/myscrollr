/**
 * Staff console API client (REL-260).
 *
 * Deliberately its own module rather than another section of `client.ts`:
 * `client.ts` is imported by marketing routes, so anything added there ships
 * to every visitor. Nothing here is reachable except from the lazily-loaded
 * `/admin` chunk.
 *
 * The API gate is the real boundary — every endpoint below is behind
 * `LogtoAuth + RequireAdmin` and returns 403 to anyone not on the admin list.
 * Keeping the code out of the public bundle is about not shipping internal UI
 * to visitors, not about security.
 */

import {
  ADMIN_SESSION_EXPIRED,
  AdminApiError,
  boundedAdminRequest,
} from './adminRequest'
import type { TokenGetter } from '@/hooks/useGetToken'
import type { GitHubHealth } from '@/types/api.generated'
import { API_BASE } from '@/api/client'
import { refreshTokenAfter401 } from '@/hooks/useGetToken'
import { reportHttpFailure } from '@/lib/errorReport'

export { AdminApiError } from './adminRequest'

async function adminFetch<T>(
  path: string,
  getToken: TokenGetter,
  options: RequestInit = {},
): Promise<T> {
  const isRead = !options.method || options.method === 'GET'
  return boundedAdminRequest(
    getToken,
    path,
    'Request failed',
    isRead
      ? 'This request took too long. Please retry.'
      : 'The request timed out. Its outcome is unknown. Refresh this record before trying the action again.',
    options,
  )
}

// ── Overview ──────────────────────────────────────────────────────

/**
 * A number plus whether it means what its label says. `available: false` is
 * not an error — it is the dashboard admitting the number does not exist.
 */
export interface Measured {
  value: number
  available: boolean
  note?: string
}

export interface DailyCount {
  day: string
  count: number
}

/**
 * A figure with Logto's own change against the previous comparable period.
 * `available: false` means Logto could not be reached — neither number may be
 * rendered then, the same promise `Measured` makes. A delta of 0 is as much a
 * claim as a count of 0 (REL-269).
 */
export interface Trend {
  value: number
  delta: number
  available: boolean
  note?: string
}

/**
 * Two counts, because they answer two questions. `total` is accounts, read
 * from Logto. `set_up` is how many of them ever saved a preference locally.
 * The gap between them is 83 people who signed up and never set the app up —
 * the most interesting number on the page (REL-265).
 *
 * `source` is 'local' when Logto could not be reached; `total` then falls back
 * to `set_up` and must be labelled as the local number, never as accounts.
 */
export interface AccountsTile {
  total: number
  set_up: number
  source: 'logto' | 'local'
  note?: string
  new_today: Trend
  new_7d: Trend
}

/**
 * Who actually used Scrollr, which is a different question from how many
 * accounts exist — and the only one of the two that can go down.
 *
 * `curve` is Logto's daily-active series, about a month deep, computed by
 * Logto rather than stored here. With Logto unreachable it is empty and `note`
 * says so; it is never reconstructed from something that only resembles it.
 */
export interface ActiveTile {
  dau: Trend
  wau: Trend
  mau: Trend
  curve: Array<DailyCount> | null
  note?: string
}

export interface PlanRow {
  plan: string
  status: string
  lifetime: boolean
  count: number
}

/** `paying` excludes plan='free', so a free row in Stripe cannot inflate it. */
export interface PlansTile {
  paying: number
  rows: Array<PlanRow> | null
}

export interface ReleaseCount {
  tag: string
  name: string
  published_at: string
  downloads: number
  prerelease: boolean
}

export interface DownloadsTile {
  total: number
  releases: Array<ReleaseCount> | null
  stale: boolean
  error?: string
}

export interface ConnectedTile {
  count: number
  /** How many core-api replicas reported. See the tile's own caveat. */
  replicas: number
}

export interface CatalogRequestRow {
  query: string
  people: number
}

export interface DemandTile {
  catalog_requests: Array<CatalogRequestRow> | null
  business_leads: number
  leads_unreplied: number
}

export interface IngestRow {
  table: string
  last_update?: string
  age_seconds: number
  has_data: boolean
}

export interface AdminOverview {
  generated_at: string
  accounts: AccountsTile
  active: ActiveTile
  plans: PlansTile
  downloads: DownloadsTile
  installs: Measured
  connected_now: ConnectedTile
  demand: DemandTile
  ingest: Array<IngestRow> | null
  /** Connect GitHub fleet (SCROLLR-304); absent when unreadable. */
  github?: GitHubHealth
}

// ── Accounts (read-only) ──────────────────────────────────────────

export interface AccountRow {
  logto_sub: string
  email: string | null
  name: string | null
  plan: string
  status: string
  lifetime: boolean
  widgets: number
  on_ticker: number
  tickets: number
  /** From Logto. When they created the account. */
  signed_up_at: string | null
  /** From Logto. When they last authenticated. */
  last_sign_in_at: string | null
  /** Local. When the app last wrote a preference — not the same as last seen. */
  last_used_app: string | null
  /** Whether they have a user_preferences row at all. */
  set_up: boolean
  suspended: boolean
  deletion_state: string | null
}

export interface TicketSearchPage {
  rows: Array<{
    ticket_number: string
    subject: string
    name: string
    user_email: string
    status: string
    console_status: string
    updated_at: string
    legacy: boolean
  }>
  next_cursor?: string
}

export interface AccountsPage {
  accounts: Array<AccountRow>
  /** Accounts in Logto, or — when source is 'local' — accounts with local data. */
  total: number
  /** How many accounts have ever set the app up. Global, not per page. */
  set_up: number
  page: number
  page_size: number
  source: 'logto' | 'local'
  note?: string
}

export interface AccountWidget {
  type: string
  enabled: boolean
  ticker_enabled: boolean
  updated_at: string
}

export interface AccountCase {
  ticket_number: string
  subject: string
  status: string
  category: string | null
  opened_at: string
}

export interface AccountDetail {
  account: AccountRow
  widgets: Array<AccountWidget>
  cases: Array<AccountCase>
}

// ── Support console (read-only, REL-263) ──────────────────

export type QueueGroup = 'needs_you' | 'waiting' | 'handled'

/** The pipeline's switch position. Every countdown is meaningless without it. */
export interface AutoSendState {
  armed: boolean
  paused: boolean
  enabled: boolean
  hold_minutes: number
  note: string
}

/**
 * A hold, as the server computed it. `remaining_seconds` is Measured because
 * the number is only a countdown while the pipeline is armed — an unavailable
 * one must render as `note`, never as a time.
 */
export interface AdminHold {
  until: string
  remaining_seconds: Measured
  verb: string
  expired: boolean
  note: string
}

/** The proven-fix answer plus the reasoning that produced it. */
export interface AdminFix {
  issue_key?: string
  proven: boolean
  version?: string
  release_url?: string
  merged_at?: string
  reason: string
}

/**
 * The four sections the page reads in, in order (REL-266).
 *
 * `paying` is a SECTION and not a sort key: priority support is something we
 * sold, so nothing a reader picks in the sort controls may push a paying
 * customer below somebody who did not pay.
 */
export type QueueSection = 'paying' | 'open' | 'answered' | 'resolved'

export type QueueSort = 'last_wrote' | 'waiting' | 'tickets' | 'plan' | 'name'

export type QueueDir = 'asc' | 'desc'
export type QueueRowsMode = 'person' | 'ticket'
export type RequesterIdentityState =
  | 'unknown_contact'
  | 'contact_only'
  | 'confirmed_account'
  | 'ambiguous_association'

export interface QueueQuery {
  state?: string
  sort?: QueueSort
  dir?: QueueDir
  rows?: QueueRowsMode
  q?: string
}

export interface QueueRow {
  ticket_number: string
  subject: string
  user_email?: string
  category?: string
  priority?: string
  status: string
  summary?: string
  os?: string
  /** Empty when the ticket carried no name. Never invented. */
  name?: string
  contact_source?: string
  identity_state: RequesterIdentityState
  account_established: boolean
  subscription_present: boolean
  /** The CURRENT subscription, empty when there is no Stripe row. */
  plan?: string
  paying: boolean
  person_key: string
  group: QueueGroup
  group_reason: string
  section: QueueSection
  /** Who sent the last reply. The server decided this; do not re-derive it. */
  provenance?: 'bot' | 'edited' | 'person'
  provenance_label?: string
  draft_id?: number
  draft_status?: string
  disposition?: string
  disposition_reason?: string
  last_user_message_at?: string
  waiting_hours: Measured
  hold?: AdminHold
  fix?: AdminFix
  opened_at: string
  updated_at: string
}

/** One row of the queue: a person, and the tickets they wrote. */
export interface QueuePerson {
  key: string
  email?: string
  name?: string
  plan?: string
  paying: boolean
  plan_note?: string
  contact_source?: string
  identity_state: RequesterIdentityState
  account_established: boolean
  subscription_present: boolean
  section: QueueSection
  tickets: number
  needs_you: number
  waiting: number
  handled: number
  headline?: string
  headline_ticket?: string
  provenance?: 'bot' | 'edited' | 'person'
  provenance_label?: string
  last_user_message_at?: string
  waiting_hours: Measured
  ticket_numbers: Array<string> | null
}

/**
 * The caption under the paying section, and the sentence that explains it
 * when it is empty. In production `cases_with_account` is 1 of 59: almost
 * every ticket arrives with no signed-in user, so there is nothing to join a
 * subscription to.
 */
export interface QueueAccounts {
  paying: number
  cases_with_account: number
  cases: number
  note: string
}

export interface SupportQueue {
  generated_at: string
  autosend: AutoSendState
  /**
   * Keyed by group and by section. The values are optional because an
   * arbitrary key is not a promise the server made — `counts.needs_you ?? 0`
   * is how a caller says what an absent key should read as.
   */
  counts: Record<string, number | undefined>
  sections: Record<string, number | undefined>
  state: string
  sort: QueueSort
  dir: QueueDir
  rows_mode: QueueRowsMode
  search?: string
  accounts: QueueAccounts
  rows: Array<QueueRow> | null
  people: Array<QueuePerson> | null
}

export interface CaseMessage {
  kind: 'user' | 'ai_draft' | 'sent' | 'note'
  body: string
  superseded: boolean
  draft_id?: number
  created_at: string
}

/** Every field the pipeline wrote about one draft. */
export interface CaseDraft {
  id: number
  status: string
  body: string
  edited_body?: string
  summary?: string
  category?: string
  priority?: string
  confidence?: string
  duplicate_of?: string
  sentiment?: string
  drafter_category?: string
  grounded_in?: string
  unknowns?: string
  ask_user_for?: string
  internal_note?: string
  needs_info: boolean
  should_close: boolean
  disposition?: string
  disposition_reason?: string
  intervened: boolean
  created_at: string
  decided_at?: string
  sent_at?: string
}

export interface CaseContext {
  tier: string
  app_version?: string
  current_version?: string
  version_state: 'unknown' | 'behind' | 'current'
  os?: string
  monitors_attached: number
  monitors_chosen: number
  widgets: Array<{ type: string; on_ticker: boolean }> | null
  has_diagnostics: boolean
  note: string
}

export interface SimilarCase {
  ticket_number: string
  subject: string
  user_wrote: string
  we_sent: string
}

export interface CaseDetail {
  console_status?: '' | 'dismissed' | 'review'
  ticket_number: string
  subject: string
  user_email?: string
  user_name?: string
  logto_sub?: string
  contact_source?: string
  identity_state: RequesterIdentityState
  account_established: boolean
  subscription_present: boolean
  status: string
  category?: string
  priority?: string
  summary?: string
  linear_issue_key?: string
  discord_thread_id?: string
  discord_url?: string
  opened_at: string
  updated_at: string
  closed_at?: string
  group: QueueGroup
  group_reason: string
  /**
   * The CURRENT subscription — a different question from `context.tier`,
   * which is tier_at_open, the plan the model was told about on the day the
   * ticket opened.
   */
  plan?: string
  paying: boolean
  plan_note?: string
  messages: Array<CaseMessage> | null
  draft: CaseDraft | null
  draft_note?: string
  context: CaseContext
  fix: AdminFix
  autosend: AutoSendState
  hold?: AdminHold
  stale_days: number
  stale_after: number
  similar: Array<SimilarCase> | null
  known_issues?: string
  evidence_note: string
}

// ── Support console, the verbs (REL-261) ─────────────────────────

/** What filing a bug did. `link_saved: false` is the one that matters. */
export interface FiledBug {
  issue_key: string
  url: string
  already_filed: boolean
  link_saved: boolean
}

export interface FiledBugResult {
  filed: FiledBug
  case: CaseDetail
}

/**
 * One support event off the SSE hub. It names the ticket that moved and what
 * happened to it, and carries no case: the page re-reads from the same
 * handlers it read the first time, so a socket can never disagree with the
 * endpoint about what a case looks like.
 */
export interface SupportEvent {
  type: 'support'
  event:
    | 'drafted'
    | 'decided'
    | 'sent'
    | 'failed'
    | 'skipped'
    | 'held'
    | 'linked'
    | 'unlinked'
    | 'autosend'
  ticket_number?: string
  disposition?: string
  at: string
}

// ── Admins ────────────────────────────────────────────────────────

export interface AdminRow {
  id: number
  email: string
  /** True once this admin has signed in and their Logto sub was pinned. */
  claimed: boolean
  added_by: string | null
  added_at: string
  last_seen_at: string | null
  note: string | null
  /** True for the row belonging to the signed-in admin. Cannot be removed. */
  self: boolean
}

// ── Versions (REL-271) ─────────────────────────────────────

/**
 * One build's slice of desktop API traffic, and how much of it failed.
 *
 * `share` is a share of REQUESTS, not of installs. Nothing per-user is stored
 * — that is the point of the counters — so an install count is not available
 * here and must never be implied by a label. Every install polls on the same
 * timer, so traffic share tracks adoption closely; it is still a proxy and the
 * page says so.
 */
export interface VersionRow {
  version: string
  requests: number
  /** 0..1, over desktop traffic only. */
  share: number
  client_errors: number
  server_errors: number
  /** 0..1. The number that scopes a bug report to a build. */
  error_rate: number
}

export interface PlatformRow {
  platform: string
  requests: number
  share: number
}

export interface AdminVersions {
  generated_at: string
  days: number
  /** Newest build seen calling the API in the window, not the newest tagged. */
  current_release: string
  current_share: number
  versions: Array<VersionRow>
  platforms: Array<PlatformRow>
  desktop_total: number
  /**
   * Requests whose user agent was not a Scrollr build: the website, curl, k8s
   * probes. Shown rather than hidden — if the desktop header ever stops
   * arriving, this is the only place it would be visible.
   */
  unrecognized: number
}

// ── Dashboard settings (SCROLLR-210) ──────────────────────────────

/** One server-backed toggle as the dashboard reads it. */
export interface Setting {
  value: boolean
  default: boolean
  updated_at?: string
  updated_by?: string
}

export const EXCLUDE_STAFF_SETTING = 'exclude_staff_from_analytics'

export interface AdminSettings {
  settings: Record<string, Setting | undefined>
}

type Token = TokenGetter

export const adminApi = {
  /** The gate. Resolves with the acting admin's email, or throws 403. */
  me: (getToken: Token, signal?: AbortSignal) =>
    adminFetch<{ email: string }>('/admin/me', getToken, { signal }),

  overview: (getToken: Token) =>
    adminFetch<AdminOverview>('/admin/overview', getToken),

  /** Version adoption, platform mix and error rate by version (REL-271). */
  versions: (getToken: Token, days: number, signal?: AbortSignal) =>
    adminFetch<AdminVersions>(`/admin/versions?days=${days}`, getToken, {
      signal,
    }),

  accounts: (
    getToken: Token,
    query: string,
    page: number,
    signal?: AbortSignal,
  ) =>
    adminFetch<AccountsPage>(
      `/admin/accounts?q=${encodeURIComponent(query)}&page=${page}`,
      getToken,
      { signal },
    ),

  account: (getToken: Token, sub: string, signal?: AbortSignal) =>
    adminFetch<AccountDetail>(
      `/admin/accounts/${encodeURIComponent(sub)}`,
      getToken,
      { signal },
    ),

  /**
   * The queue, sorted and searched BY THE SERVER (REL-266).
   *
   * Every knob here is a query parameter for the same reason: one read is
   * capped at 500 cases, so a browser reordering whatever arrived would show a
   * sorted page while calling it a sorted queue.
   */
  supportQueue: (
    getToken: Token,
    opts: QueueQuery = {},
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams({
      state: opts.state ?? 'all',
      sort: opts.sort ?? 'last_wrote',
      dir: opts.dir ?? 'desc',
      rows: opts.rows ?? 'person',
    })
    if (opts.q?.trim()) params.set('q', opts.q.trim())
    return adminFetch<SupportQueue>(
      `/admin/support/queue?${params.toString()}`,
      getToken,
      { signal },
    )
  },

  searchTickets: (
    getToken: Token,
    query: string,
    cursor = '',
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams({ q: query })
    if (cursor) params.set('cursor', cursor)
    return adminFetch<TicketSearchPage>(
      `/admin/support/search?${params}`,
      getToken,
      { signal },
    )
  },

  supportCase: (getToken: Token, ticket: string, signal?: AbortSignal) =>
    adminFetch<CaseDetail>(
      `/admin/support/case/${encodeURIComponent(ticket)}`,
      getToken,
      { signal },
    ),

  admins: (getToken: Token, signal?: AbortSignal) =>
    adminFetch<{ admins: Array<AdminRow> }>('/admin/admins', getToken, {
      signal,
    }),

  addAdmin: (getToken: Token, email: string, note: string) =>
    adminFetch<{ status: string; id: number }>('/admin/admins', getToken, {
      method: 'POST',
      body: JSON.stringify({ email, note }),
    }),

  removeAdmin: (getToken: Token, id: number) =>
    adminFetch<{ status: string }>(`/admin/admins/${id}`, getToken, {
      method: 'DELETE',
    }),

  // Every verb answers with the case as it now stands, so nothing below
  // returns a status for the page to interpret — it returns the truth.
  sendDraft: (getToken: Token, draftId: number) =>
    draftAction<CaseDetail>(getToken, draftId, 'send'),

  editAndSend: (getToken: Token, draftId: number, body: string) =>
    draftAction<CaseDetail>(getToken, draftId, 'edit', { body }),

  askUser: (getToken: Token, draftId: number, question: string) =>
    draftAction<CaseDetail>(getToken, draftId, 'ask', { question }),

  dismissCase: (getToken: Token, ticket: string) =>
    adminFetch<CaseDetail>(
      `/admin/support/case/${encodeURIComponent(ticket)}/dismiss`,
      getToken,
      { method: 'POST' },
    ),
  prepareReply: (
    getToken: Token,
    ticket: string,
    body: string,
    expectedDraftId: number,
  ) =>
    adminFetch<CaseDetail>(
      `/admin/support/case/${encodeURIComponent(ticket)}/reply`,
      getToken,
      {
        method: 'POST',
        body: JSON.stringify({ body, expected_draft_id: expectedDraftId }),
      },
    ),
  restoreCase: (getToken: Token, ticket: string) =>
    adminFetch<CaseDetail>(
      `/admin/support/case/${encodeURIComponent(ticket)}/restore`,
      getToken,
      { method: 'POST' },
    ),

  skipDraft: (getToken: Token, draftId: number) =>
    draftAction<CaseDetail>(getToken, draftId, 'skip'),

  holdDraft: (getToken: Token, draftId: number) =>
    draftAction<CaseDetail>(getToken, draftId, 'hold'),

  fileAsBug: (getToken: Token, draftId: number) =>
    draftAction<FiledBugResult>(getToken, draftId, 'bug'),

  linkIssue: (getToken: Token, ticket: string, issueKey: string) =>
    adminFetch<CaseDetail>(
      `/admin/support/case/${encodeURIComponent(ticket)}/link`,
      getToken,
      { method: 'POST', body: JSON.stringify({ issue_key: issueKey }) },
    ),

  unlinkIssue: (getToken: Token, ticket: string) =>
    adminFetch<CaseDetail>(
      `/admin/support/case/${encodeURIComponent(ticket)}/link`,
      getToken,
      { method: 'DELETE' },
    ),

  setAutoSendPaused: (getToken: Token, paused: boolean) =>
    adminFetch<AutoSendState>('/admin/support/autosend', getToken, {
      method: 'POST',
      body: JSON.stringify({ paused }),
    }),

  settings: (getToken: Token, signal?: AbortSignal) =>
    adminFetch<AdminSettings>('/admin/settings', getToken, { signal }),

  /** Answers with every setting as it now stands, the same shape as a read. */
  saveSettings: (getToken: Token, body: Record<string, boolean>) =>
    adminFetch<AdminSettings>('/admin/settings', getToken, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
}

function draftAction<T>(
  getToken: Token,
  draftId: number,
  verb: string,
  body?: unknown,
): Promise<T> {
  return adminFetch<T>(`/admin/support/draft/${draftId}/${verb}`, getToken, {
    method: 'POST',
    body: JSON.stringify(body ?? {}),
  })
}

/** SSE frames are separated by a blank line (LF or CRLF); fields by a single line. */
const FRAME_SEPARATOR = /\r?\n\r?\n/
const LINE_SEPARATOR = /\r?\n/
/** Drop and reconnect if no bytes (including heartbeats) arrive within 60 s. */
const STREAM_IDLE_TIMEOUT_MS = 60_000
/** Cap buffered incomplete frame data to 1 MiB to prevent unbounded growth. */
const MAX_SSE_BUFFER_CHARS = 1024 * 1024

function jitteredBackoff(baseMs: number): number {
  return Math.round(baseMs * (0.8 + Math.random() * 0.4))
}

function streamRetryAfter(value: string | null): number {
  if (!value) return 0
  const delay = /^\d+$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - Date.now()
  // Avoid overflowing the browser's signed 32-bit timeout.
  return Number.isFinite(delay)
    ? Math.max(0, Math.min(delay, 2_147_483_647))
    : 0
}

function waitForStreamRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

/**
 * Subscribe to the console's SSE stream. Returns a function that closes it.
 *
 * `fetch` rather than `EventSource` for one reason: EventSource cannot send an
 * Authorization header, and the alternative is a JWT in the query string,
 * which puts a credential in every proxy log between here and the API. The
 * body is the same `data: {json}` frames either way, and the parsing below is
 * the whole cost of not doing that.
 *
 * Transient failures back off from 3 to 30 seconds (with +/-20% jitter); a
 * server Retry-After can extend that wait. A connection lasting 30 seconds
 * resets the backoff.
 */
export function subscribeToSupportEvents(
  getToken: TokenGetter,
  onEvent: (event: SupportEvent) => void,
  onStatus?: (connected: boolean) => void,
): () => void {
  // The abort signal is the only "should I stop" flag. A second boolean beside
  // it would be written from the returned closure, which control-flow analysis
  // cannot see — so every check of it reads as dead code.
  const controller = new AbortController()
  // A function, not a property read: TypeScript narrows a property to false
  // after the loop condition tests it, which makes every later check read as
  // dead code even though abort() flips it from outside.
  const stopped = () => controller.signal.aborted

  const run = async () => {
    let backoff = 3000
    while (!stopped()) {
      let retryAfter = 0
      let connectedAt: number | null = null
      const attemptController = new AbortController()
      const forwardAbort = () => attemptController.abort()
      controller.signal.addEventListener('abort', forwardAbort, { once: true })
      try {
        const openStream = (token: string | null) =>
          fetch(`${API_BASE}/admin/support/stream`, {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            credentials: 'include',
            signal: attemptController.signal,
          })

        const token = await getToken()
        if (stopped()) return
        let response = await openStream(token)
        if (response.status === 401) {
          const freshToken = await refreshTokenAfter401(getToken, token)
          if (stopped()) return
          if (freshToken) {
            await response.body?.cancel().catch(() => {})
            response = await openStream(freshToken)
          }
        }
        if (response.status === 401 || response.status === 403) {
          if (response.status === 401 && typeof window !== 'undefined') {
            window.dispatchEvent(new Event(ADMIN_SESSION_EXPIRED))
          }
          onStatus?.(false)
          await response.body?.cancel().catch(() => {})
          return
        }
        if (response.status >= 500) {
          reportHttpFailure(
            'GET',
            '/admin/support/stream',
            response.status,
            'http',
          )
        }
        if (!response.ok || !response.body) {
          retryAfter = streamRetryAfter(response.headers.get('Retry-After'))
          await response.body?.cancel().catch(() => {})
          throw new AdminApiError('stream refused', response.status)
        }
        connectedAt = Date.now()
        onStatus?.(true)

        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        const readWithIdleTimeout = () =>
          new Promise<ReadableStreamReadResult<Uint8Array>>(
            (resolve, reject) => {
              if (attemptController.signal.aborted) {
                reject(new DOMException('Aborted', 'AbortError'))
                return
              }
              const onAbort = () => {
                clearTimeout(idleTimer)
                void reader.cancel().catch(() => {})
                reject(new DOMException('Aborted', 'AbortError'))
              }
              const idleTimer = setTimeout(() => {
                attemptController.signal.removeEventListener('abort', onAbort)
                attemptController.abort()
                void reader.cancel().catch(() => {})
                reject(new Error('stream idle timeout'))
              }, STREAM_IDLE_TIMEOUT_MS)
              attemptController.signal.addEventListener('abort', onAbort, {
                once: true,
              })
              reader.read().then(
                (result) => {
                  clearTimeout(idleTimer)
                  attemptController.signal.removeEventListener('abort', onAbort)
                  resolve(result)
                },
                (err) => {
                  clearTimeout(idleTimer)
                  attemptController.signal.removeEventListener('abort', onAbort)
                  reject(err)
                },
              )
            },
          )

        for (;;) {
          const { done, value } = await readWithIdleTimeout()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          if (buffer.length > MAX_SSE_BUFFER_CHARS) {
            await reader.cancel().catch(() => {})
            throw new Error('stream buffer exceeded')
          }
          const frames = buffer.split(FRAME_SEPARATOR)
          // The trailing piece is a frame still arriving, not a frame.
          buffer = frames.pop() ?? ''
          for (const frame of frames) {
            for (const line of frame.split(LINE_SEPARATOR)) {
              // Anything that is not a data line — the retry hint, the
              // heartbeat comment — carries nothing for this page.
              if (!line.startsWith('data:')) continue
              try {
                onEvent(JSON.parse(line.slice(5).trim()) as SupportEvent)
              } catch {
                // A frame we cannot parse is a frame we ignore; the page
                // catches up on the next one.
              }
            }
          }
        }
      } catch {
        if (stopped()) return
      } finally {
        controller.signal.removeEventListener('abort', forwardAbort)
        attemptController.abort()
      }
      onStatus?.(false)
      if (stopped()) return
      if (connectedAt !== null && Date.now() - connectedAt >= 30_000) {
        backoff = 3000
      }
      const delay = Math.max(jitteredBackoff(backoff), retryAfter)
      backoff = Math.min(backoff * 2, 30_000)
      await waitForStreamRetry(delay, controller.signal)
    }
  }
  void run()

  return () => controller.abort()
}
