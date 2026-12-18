/**
 * Desktop API client — uses `fetch` from `@tauri-apps/plugin-http`
 * to bypass browser CORS (Rust reqwest under the hood).
 *
 * Two request helpers:
 *   - `request<T>()` — unauthenticated (public endpoints)
 *   - `authFetch<T>()` — automatically attaches Bearer token via getValidToken()
 */
import { getValidToken, isSignedOut, notifySessionExpired } from "../auth";
import { fetchWithTimeout } from "./fetchWithTimeout";
import type { Widget, HealthResponse, UserPreferences } from "../types/api.generated";

// ── Constants ────────────────────────────────────────────────────

import { API_BASE } from "../config";

// ── Request helpers ─────────────────────────────────────────────

/**
 * Error thrown by `request()` / `authFetch()` on non-2xx responses.
 * Preserves the HTTP status code so callers can react to specific
 * failures (e.g. 429 rate-limiting) without string-matching on the
 * message.
 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Parse error body and throw — shared by request() and authFetch(). */
async function handleResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const error = await response
      .json()
      .catch(() => ({ error: "Request failed" }));
    throw new ApiError(
      response.status,
      (error as { error?: string }).error || "Request failed",
    );
  }

  return response.json() as Promise<T>;
}

/** Unauthenticated request — use for public endpoints. */
export async function request<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  return fetchWithTimeout(
    `${API_BASE}${path}`,
    { ...options, headers: options.headers },
    (response) => handleResponse<T>(response),
  );
}

// ── Widget catalog ──────────────────────────────────────────────

/**
 * GET /catalog — the server-authoritative widget catalog (VISION §4.2).
 *
 * Public, like /tier-limits: the catalog is identical for everyone and a
 * first-run desktop with no session still has to render the Library.
 */
export async function fetchCatalog(): Promise<import("../types").CatalogPayload> {
  return request<import("../types").CatalogPayload>("/catalog");
}

/**
 * POST /catalog/requests — "I looked for X and it isn't here". One row per
 * (user, query) server-side, so the count that comes back is people, not
 * clicks. Authenticated: the row is the hook for a later "it shipped" note.
 */
export async function requestCatalogWidget(
  query: string,
): Promise<import("../types/api.generated").CatalogRequestResponse> {
  return authFetch("/catalog/requests", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
}

// ── Health ──────────────────────────────────────────────────────

/** Core's own view of its dependencies (public — no auth). Generated. */
export type { HealthResponse };

/**
 * GET /health — deliberately does NOT go through `request()`.
 *
 * Core answers 503 whenever any dependency is degraded (it doubles as
 * the k8s readiness probe, see api/core/server.go), but the body is
 * still the full, useful report naming exactly what's down. Routing it
 * through `handleResponse` would throw on precisely the case the
 * status page exists to show. Only a failed request or an unparseable
 * body is a real error here.
 */
export async function fetchHealth(): Promise<HealthResponse> {
  return fetchWithTimeout(
    `${API_BASE}/health`,
    {},
    (response) => response.json() as Promise<HealthResponse>,
  );
}

/**
 * Authenticated request — resolves a valid token via getValidToken()
 * (handles silent refresh) and attaches it as a Bearer header.
 *
 * On 401, forces a token refresh and retries the request once.
 */
export async function authFetch<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const token = await getValidToken();
  const headers: HeadersInit = { ...options.headers };

  if (token) {
    (headers as Record<string, string>)["Authorization"] = `Bearer ${token}`;
  } else if (import.meta.env.DEV) {
    console.debug(
      "[authFetch] Token unavailable for authed endpoint; proceeding unauthenticated (may 401):",
      path,
    );
  }

  // The body is read under the same deadline as the headers (RC-7), so the
  // outcome is settled inside it and the 401 check reads the ApiError.
  const send = (init: RequestInit) =>
    fetchWithTimeout(`${API_BASE}${path}`, init, handleResponse<T>).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
  const unwrap = (r: { value: T } | { error: unknown }): T => {
    if ("error" in r) throw r.error;
    return r.value;
  };
  const is401 = (r: { value: T } | { error: unknown }) =>
    "error" in r && r.error instanceof ApiError && r.error.status === 401;

  const response = await send({ ...options, headers });

  // 401: force a token refresh and retry the request once.
  //
  // Two REL-238 bugs lived here. The retry used to require a token
  // DIFFERENT from the one that just failed, so a refresh handing back
  // the same string — which `doRefresh` does on both of its race
  // short-circuits — fell straight through to the throw. And when no
  // token could be had at all, the 401 surfaced as whatever the caller
  // called the action ("Couldn't hide Crypto") while nothing told the
  // user their session was over: `fetchDashboard` swallows its own 401
  // and falls back to /public/feed, so reads kept the app looking
  // healthy and only writes failed.
  //
  // Now: retry on ANY token we manage to obtain, and if we end up with
  // no stored auth at all, say so once so the sign-in banner appears.
  if (is401(response)) {
    // Passing the refused token spends a refresh only if nobody has (D3-6).
    const newToken = token ? await getValidToken(true, token) : null;
    if (newToken) {
      const retryResponse = await send({
        ...options,
        headers: { ...options.headers, Authorization: `Bearer ${newToken}` },
      });
      if (is401(retryResponse) && isSignedOut()) notifySessionExpired();
      return unwrap(retryResponse);
    }
    // No token. `isSignedOut()` separates "the refresh was refused and
    // clearAuth() ran" from "the refresh call failed on the network" —
    // the latter keeps the refresh token and the proactive timer retries
    // every 30s, so it is not a session to declare dead.
    if (isSignedOut()) notifySessionExpired();
  }

  return unwrap(response);
}

export interface ProductAnalyticsConsent {
  enabled: boolean;
  enrolled_at?: string;
}

export type ProductActivityCategory =
  | "sports"
  | "markets"
  | "news"
  | "utilities";

export function setProductAnalyticsConsent(
  enabled: boolean,
): Promise<ProductAnalyticsConsent> {
  return authFetch("/users/me/product-analytics", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
}

export function recordProductActivity(
  categories: ProductActivityCategory[],
  signal?: AbortSignal,
): Promise<unknown> {
  return authFetch("/users/me/product-activity", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ categories }),
    signal,
  });
}

export type PostHogAnalyticsDecision = "unknown" | "enabled" | "declined";

export interface PostHogAnalyticsConsent {
  decision: PostHogAnalyticsDecision;
  deletion_status?: "not_requested" | "pending" | "requested";
}

export function getPostHogAnalyticsConsent(): Promise<PostHogAnalyticsConsent> {
  return authFetch("/users/me/posthog-analytics");
}

export function setPostHogAnalyticsConsent(
  decision: Exclude<PostHogAnalyticsDecision, "unknown">,
): Promise<PostHogAnalyticsConsent> {
  return authFetch("/users/me/posthog-analytics", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ decision }),
  });
}

export type PostHogDesktopEvent =
  | { event: "desktop_app_opened" | "desktop_app_running" | "desktop_presence" }
  | { event: "desktop_feature_configured"; feature: ProductActivityCategory };

export function recordPostHogDesktopEvent(
  event: PostHogDesktopEvent,
): Promise<unknown> {
  return authFetch("/users/me/posthog-event", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(event),
  });
}

// ── Widget row types ──────────────────────────────────────────────────

/**
 * A widget id from the catalog ("sports_nfl", "news_bbc").
 *
 * Deliberately an open string, not a union. This used to be
 * `"finance" | "sports" | "rss"` — the SOURCES, not widget ids — which
 * stopped being true at the widget split and survived only because call
 * sites cast to it. Widget ids are defined by the server catalog and new
 * ones must appear without a client release (VISION §4.2), so the client
 * cannot enumerate them.
 */
export type WidgetId = string;

export type PlanCohort = "founding_1000" | "standard_v2";

export interface FoundingEntitlement {
  plan_cohort: PlanCohort;
  free_widget_limit: number;
}

export function claimFoundingSlot(): Promise<FoundingEntitlement> {
  return authFetch("/users/me/founding-claim", { method: "POST" });
}

/** A row of user_widgets. Generated from the Go struct (VISION §4.6). */
export type DataWidgetRow = Widget;

/**
 * Read the ticker-enabled flag, defaulting to `true` when absent so a
 * freshly-added widget appears on the ticker.
 *
 * The `visible` alias this used to tolerate is gone: the server now emits
 * only `ticker_enabled` (VISION §4.4).
 */
export function isWidgetTickerEnabled(w: {
  ticker_enabled?: boolean;
}): boolean {
  return typeof w.ticker_enabled === "boolean" ? w.ticker_enabled : true;
}

export interface RssWidgetConfig {
  feeds?: Array<{ name: string; url: string; is_custom?: boolean }>;
}

// ── Widgets API ────────────────────────────────────────────────

export const dataWidgetsApi = {
  keep: (keep: Array<WidgetId>) =>
    authFetch<FoundingEntitlement & { kept: string[]; disabled: string[] }>(
      "/users/me/widgets/keep",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keep }),
      },
    ),

  getAll: () =>
    authFetch<{ widgets: Array<DataWidgetRow> }>("/users/me/widgets"),

  create: (
    widgetType: WidgetId,
    config: Record<string, unknown> = {},
    localWidgets?: number,
  ) =>
    authFetch<DataWidgetRow>("/users/me/widgets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        widget_type: widgetType,
        config,
        // Report the enabled utility-widget count so the server slot gate
        // counts every widget — utilities live only in local preferences.
        ...(localWidgets !== undefined ? { local_widgets: localWidgets } : {}),
      }),
    }),

  /**
   * The first-run set (SCROLLR-283): the server flips default_widgets_applied
   * and creates NPR + Stocks in one transaction. `applied: false` = nothing
   * to do (already offered, or the account already has widgets).
   */
  applyStarter: () =>
    authFetch<{ applied: boolean; widgets: Array<DataWidgetRow> }>(
      "/users/me/widgets/starter",
      { method: "POST" },
    ),

  update: (
    widgetType: WidgetId,
    data: {
      enabled?: boolean;
      ticker_enabled?: boolean;
      config?: Record<string, unknown>;
    },
  ) =>
    authFetch<DataWidgetRow>(`/users/me/widgets/${widgetType}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    }),

  delete: (widgetType: WidgetId) =>
    authFetch<{ status: string; message: string }>(
      `/users/me/widgets/${widgetType}`,
      { method: "DELETE" },
    ),
};

// ── DataWidgetRow ticker toggle ───────────────────────────────────────

/**
 * Toggle whether a widget's chips appear on the ticker (and optionally
 * mark the widget itself enabled). Returns a promise that resolves
 * when the API call completes. Callers are responsible for invalidating
 * queries afterward.
 *
 * The wire field is `ticker_enabled` — the only name the server accepts.
 */
export async function toggleDataWidgetVisibility(
  widgetType: WidgetId,
  tickerEnabled: boolean,
  enabled?: boolean,
): Promise<void> {
  const payload: { ticker_enabled: boolean; enabled?: boolean } = {
    ticker_enabled: tickerEnabled,
  };
  if (enabled !== undefined) payload.enabled = enabled;
  await dataWidgetsApi.update(widgetType, payload);
}

// ── Preferences API ────────────────────────────────────────────

/**
 * The generic `/users/me/preferences` row (shared with the website's feed
 * overlay). The desktop app only ever writes `default_widgets_applied`
 * here — the once-only marker for the first-sign-in default widget
 * (SCROLLR-246) — and tolerates the other fields being feed-overlay ones
 * it never reads.
 */
export function updatePreferences(data: Partial<UserPreferences>) {
  return authFetch<UserPreferences>("/users/me/preferences", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
}

// ── Subscription Types & API ────────────────────────────────────

export interface SubscriptionInfo {
  plan: string;
  status: "none" | "active" | "trialing" | "canceling" | "canceled" | "past_due";
  current_period_end?: string;
  lifetime: boolean;
  pending_downgrade_plan?: string;
  scheduled_change_at?: string;
  amount?: number;
  currency?: string;
  interval?: string;
  trial_end?: number;
  had_prior_sub: boolean;
  /** May start the cardless 14-day trial (v1.9.0). */
  trial_eligible?: boolean;
  /** "trialing" is the cardless trial: no card, nothing to cancel. */
  cardless_trial?: boolean;
}

export async function fetchSubscription(): Promise<SubscriptionInfo> {
  return authFetch<SubscriptionInfo>("/users/me/subscription");
}

// ── User Overview ───────────────────────────────────────────────

/**
 * Aggregated account view returned by `GET /users/me/overview`.
 *
 * The `subscription` field here is DB-only (no live Stripe enrichment) —
 * it carries plan/status/period/lifetime flags but NOT amount/currency/
 * interval/trial_end. Callers needing live billing detail must still hit
 * `fetchSubscription()` against `/users/me/subscription`.
 */
export interface UserOverview {
  entitlements?: FoundingEntitlement;
  identity: {
    sub: string;
    email: string;
    name: string;
    username: string;
  };
  tier: {
    current: string;
    is_super_user: boolean;
    label: string;
    limits: {
      max_widgets?: number | null;
      symbols: number;
      feeds: number;
      custom_feeds: number;
      max_ticker_rows: number;
      max_ticker_customization: boolean;
    };
  };
  subscription: SubscriptionInfo | null;
  widgets: {
    total: number;
    enabled: number;
    by_type: Array<{
      type: string;
      counts_toward_limit?: boolean;
      enabled: boolean;
      ticker_enabled: boolean;
    }>;
  };
  gdpr: {
    deletion_status: "none" | "pending" | "canceled" | "purged";
    requested_at: string | null;
    purge_at: string | null;
  };
  links: {
    logto_account: string;
  };
}

export async function fetchOverview(): Promise<UserOverview> {
  return authFetch<UserOverview>("/users/me/overview");
}

// ── Account self-service ────────────────────────────────────────
//
// Update display name and/or primary email via Logto Management API
// (proxied through our own `/users/me/profile` so we don't ship the
// M2M secret to the desktop client). Username is intentionally not
// exposed — the server rejects it with 403.

export interface UpdateProfileResponse {
  status: string;
  name?: string;
  email?: string;
}

export async function updateProfile(payload: {
  name?: string;
  email?: string;
}): Promise<UpdateProfileResponse> {
  return authFetch<UpdateProfileResponse>("/users/me/profile", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

const EXPORT_TIMEOUT_MS = 60_000;

/**
 * Raw authenticated request with a single 401 token-refresh retry and a
 * caller-supplied response reader run inside `fetchWithTimeout`'s deadline
 * (`RES-M15`). Used for non-JSON endpoints (204 No Content, ZIP Blob).
 */
async function authRawFetch<T>(
  path: string,
  options: RequestInit,
  read: (response: Response) => Promise<T>,
  errorPrefix: string,
  timeoutMs?: number,
): Promise<T> {
  const run = async (
    token: string | null,
  ): Promise<{ error: ApiError } | { value: T }> => {
    const headers: Record<string, string> = { ...(options.headers as Record<string, string> | undefined) };
    if (token) headers["Authorization"] = `Bearer ${token}`;
    return fetchWithTimeout(
      `${API_BASE}${path}`,
      { ...options, headers },
      async (response) => {
        if (!response.ok) {
          throw new ApiError(response.status, `${errorPrefix}: ${response.status}`);
        }
        return { value: await read(response) };
      },
      timeoutMs,
    ).catch((error: unknown) => {
      if (error instanceof ApiError) return { error };
      throw error;
    });
  };

  const token = await getValidToken();
  const first = await run(token);
  if ("error" in first && first.error.status === 401) {
    const refreshed = await getValidToken(true, token ?? undefined);
    if (refreshed) {
      const retry = await run(refreshed);
      if ("error" in retry) throw retry.error;
      return retry.value;
    }
  }
  if ("error" in first) throw first.error;
  return first.value;
}

/**
 * Trigger a password-reset email. The server emails the user a link
 * to the Logto sign-in page where they can use the standard "Forgot
 * password?" affordance — we don't reveal a token client-side.
 *
 * `authFetch` parses JSON; this endpoint returns 204 No Content, so
 * use `authRawFetch` to preserve 401 refresh-and-retry.
 */
export async function requestPasswordReset(): Promise<void> {
  await authRawFetch(
    "/users/me/password/reset",
    { method: "POST" },
    async () => undefined,
    "password reset failed",
  );
}

/**
 * Fetch the GDPR data export ZIP. Uses `authRawFetch` with a 60s timeout
 * covering both headers and `.blob()` body streaming, plus 401 refresh-retry.
 */
export async function exportUserData(): Promise<Blob> {
  return authRawFetch(
    "/users/me/export",
    { method: "GET" },
    (response) => response.blob(),
    "export failed",
    EXPORT_TIMEOUT_MS,
  );
}

// ── RSS Types & API ─────────────────────────────────────────────

export interface TrackedFeed {
  url: string;
  name: string;
  category: string;
  is_default: boolean;
  consecutive_failures: number;
  last_error?: string;
  last_success_at?: string;
}

export const rssApi = {
  /**
   * Fetch the per-user feed catalog. The catalog returns curated
   * default feeds plus the requesting user's own custom feeds — never
   * other users' custom feeds.
   *
   * Endpoint is now Auth: true on the gateway (was Auth: false before
   * the multi-tenant fix); use authFetch so the X-User-Sub header is
   * applied. Pass includeFailing to see broken feeds (used by My
   * Feeds for health badges on already-subscribed feeds).
   */
  getCatalog: (opts?: { includeFailing?: boolean }) => {
    const params = opts?.includeFailing ? "?include_failing=true" : "";
    return authFetch<Array<TrackedFeed>>(`/rss/feeds${params}`);
  },

  /** Delete a custom (non-default) feed from the catalog */
  deleteFeed: (url: string) =>
    authFetch<{ status: string; message: string }>("/rss/feeds", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    }),
};

// ── GitHub (SCROLLR-304) ────────────────────────────────────────

/** One repo's latest workflow run, as core serves it from GitHub. */
export interface GitHubRunRow {
  repo: string;
  available: boolean;
  status?: string;
  conclusion?: string;
  name?: string;
  html_url?: string;
  head_branch?: string;
  run_started_at?: string;
  updated_at?: string;
  commit_message?: string;
  /** GitHub's rate limit is spent; this is the last good answer. */
  stale?: boolean;
}

export interface GitHubRunsResponse {
  /** Answered with the user's own GitHub token. */
  connected: boolean;
  /** Offer Connect (or Reconnect) GitHub. */
  connect?: boolean;
  login?: string;
  reason?: string;
  runs: GitHubRunRow[];
}

export interface GitHubStatus {
  connected: boolean;
  login?: string;
  since?: string;
  /** Set when GitHub stopped accepting the connection. */
  reason?: string;
}

/** One of the connected user's repos, for the widget's picker (SCROLLR-307). */
export interface GitHubRepoRow {
  full_name: string;
  private: boolean;
  pushed_at?: string;
  default_branch?: string;
  /** A workflow run in the last 30 days (checked for the 30 freshest). */
  active: boolean;
  last_run_at?: string;
}

export interface GitHubReposResponse {
  connected: boolean;
  login?: string;
  repos: GitHubRepoRow[];
  /** GitHub's rate limit is spent; this is the last good list. */
  stale?: boolean;
}

/** One open pull request, as core serves it (SCROLLR-308). */
export interface GitHubPRRow {
  number: number;
  title: string;
  html_url: string;
  author: string;
  is_mine: boolean;
  review_requested: boolean;
  /** "" past core's 20-PR detail cap. */
  review_state: "approved" | "changes_requested" | "none" | "";
  draft: boolean;
  head_branch: string;
  head_sha: string;
  updated_at: string;
  checks: { total: number; passed: number; failed: number; running: number };
  checks_state: "passing" | "failing" | "running" | "none" | "unknown";
}

/** One of a repo's workflows, for the widget's checklist (SCROLLR-312). */
export interface GitHubWorkflowRow {
  name: string;
  path: string;
  /** Its latest run on the default branch. */
  last: "passing" | "failing" | "running" | "none";
  last_at?: string;
  /** Ran on the default branch in the last 30 days: ticked by default. */
  ran_recently: boolean;
}

export interface GitHubWorkflowsResponse {
  connected: boolean;
  connect?: boolean;
  available: boolean;
  default_branch?: string;
  workflows: GitHubWorkflowRow[];
  stale?: boolean;
}

/** A watched workflow's latest run on the default branch, or another CI's failing check there. */
export interface GitHubBoardRun {
  name: string;
  state: "passing" | "failing" | "running" | "none";
  at?: string;
  url?: string;
  /** The run's commit (first line) and who pushed it; absent for other CI's checks. */
  commit?: string;
  actor?: string;
  by_you?: boolean;
}

export interface GitHubBoardIssue {
  number: number;
  title: string;
  url: string;
  created_at: string;
}

/** One tracked repo's cell (SCROLLR-312). `prs` / `issues` are absent when that mode is off. */
export interface GitHubBoardRepo {
  repo: string;
  available: boolean;
  stale?: boolean;
  workflows: GitHubBoardRun[];
  /** Failing checks on the default branch's head from CI other than Actions. */
  checks?: GitHubBoardRun[];
  /** mine: the PRs that need you; all: every open PR, those first. */
  prs?: { count: number; needs_you: number; items: GitHubPRRow[] };
  /** `error: "permission"` until the install approves Issues: read. */
  issues?: { count: number; items: GitHubBoardIssue[]; error?: string };
}

export interface GitHubBoardResponse {
  connected: boolean;
  connect?: boolean;
  login?: string;
  reason?: string;
  repos: GitHubBoardRepo[];
  /** Open PRs that need you in every repo the app can see (SCROLLR-312's page fill). Absent from an older core. */
  queue?: GitHubBoardItem[];
  /** PRs merged in the tracked repos in the last 24 h. Absent from an older core. */
  shipped?: GitHubBoardItem[];
}

/** One PR from core's GitHub search: a review queue entry or one that shipped. */
export interface GitHubBoardItem {
  /** "owner/name". */
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  /** You wrote it. */
  mine?: boolean;
  /** review (asked of you), changes (yours, changes requested), checks (yours, failing), merged. */
  kind: "review" | "changes" | "checks" | "merged";
  /** Last updated (queue) or merged (shipped). */
  at?: string;
}

/**
 * Core brokers the Scrollr Desktop GitHub App and holds the token; the app
 * only ever sees what core reads. Unconnected accounts still get their
 * public repos' latest run through core's shared fallback (`runs`).
 */
export const githubApi = {
  /** The connected user's repos. 409 when not connected. */
  repos: () => authFetch<GitHubReposResponse>("/github/repos"),
  /** Every tracked repo and what it watches, in one call. Connected accounts only. */
  board: (repos: Array<{ repo: string; workflows?: string[]; prs: string; issues: string }>) =>
    authFetch<GitHubBoardResponse>("/github/board", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repos }),
    }),
  /** A repo's workflows with their last result, for the checklist. */
  workflows: (repo: string) =>
    authFetch<GitHubWorkflowsResponse>(`/github/workflows?repo=${encodeURIComponent(repo)}`),
  runs: (repos: string[]) =>
    authFetch<GitHubRunsResponse>(
      `/github/runs?repos=${encodeURIComponent(repos.join(","))}`,
    ),
  status: () => authFetch<GitHubStatus>("/github/status"),
  /** The GitHub authorize URL to open in the system browser. */
  connect: () => authFetch<{ url: string }>("/github/connect"),
  disconnect: () =>
    authFetch<GitHubStatus>("/github/connection", { method: "DELETE" }),
};


