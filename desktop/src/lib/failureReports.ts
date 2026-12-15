import { isCrashReportsEnabled } from "./crashReports";

// The shared ticker (including /bar/) knows nothing about the SDK. Only
// desktop entry points install a sink. No original error crosses this seam.
export interface FailureReport {
  message: string;
  tags: Record<string, string>;
  fingerprint: string[];
}

let sink: ((report: FailureReport) => void) | undefined;
const REPEAT_MS = 30_000;
const lastSent = new Map<string, number>();

export function registerFailureSink(handler: typeof sink): void {
  sink = handler;
  lastSent.clear();
}

// A rejected request may surface again in React or as an unhandled rejection.
// Keep identity only, including for failures we deliberately suppress.
const handled = new WeakSet<object>();

export function markHandled(error: unknown): void {
  if (error !== null && typeof error === "object") handled.add(error);
}

export function shouldSkipFailure(error: unknown): boolean {
  if (!isCrashReportsEnabled() || globalThis.navigator?.onLine === false) return true;
  if (!error || typeof error !== "object") return false;
  if (handled.has(error) || ("name" in error && error.name === "AbortError")) return true;
  return "status" in error && typeof error.status === "number" && error.status >= 400 && error.status < 500;
}

function capture(error: unknown, report: FailureReport): void {
  if (!sink) return;
  try {
    const skip = shouldSkipFailure(error);
    markHandled(error);
    if (skip) return;
    const key = report.fingerprint.join("\0");
    const now = Date.now();
    const prev = lastSent.get(key);
    if (prev !== undefined && now - prev < REPEAT_MS) return;
    lastSent.set(key, now);
    if (lastSent.size > 100) {
      for (const [k, ts] of lastSent) {
        if (now - ts >= REPEAT_MS) lastSent.delete(k);
      }
    }
    sink(report);
  } catch {
    // Diagnostics must never replace the original failure.
  }
}

const commands = new Set([
  "auth_get_session", "auth_save_tokens", "auth_clear_tokens", "auth_refresh_tokens",
  "start_auth_server", "stop_auth_server", "start_sse", "stop_sse", "open_external",
  "sync_tray_ticker", "show_app_window", "report_screen_state", "quit_app",
  "sync_ticker_windows", "configure_presence", "ticker_display", "set_ticker_visible",
  "pin_window", "position_ticker", "set_hide_on_fullscreen", "get_system_info",
  "list_monitors", "identify_monitors", "collect_diagnostics",
  "check_update_channel", "prepare_stable_recovery", "initializing", "selecting",
  "checking", "downloading", "installing", "restarting", "close", "save_session",
]);

export function reportFailure(
  error: unknown,
  source: "ipc" | "updater" | "auth-refresh" | "react-caught" | "react-uncaught",
  command?: string,
): void {
  const safeCommand = command && commands.has(command) ? command : "unknown";
  capture(error, {
    message: `Desktop ${source} failure`,
    tags: command ? { source, command: safeCommand } : { source },
    fingerprint: command ? [source, safeCommand] : [source],
  });
}

// Match complete routes. Replacing only numeric IDs or UUIDs would leak
// handles, email addresses, feed slugs and arbitrary third-party URL paths.
const routes = new Set([
  "/health", "/catalog", "/catalog/requests", "/dashboard", "/public/feed",
  "/extension/token", "/extension/token/refresh", "/app/min-version",
  "/sports", "/sports/teams", "/sports/standings", "/finance/symbols", "/finance/public",
  "/rss/feeds", "/github/repos", "/github/board", "/github/workflows", "/github/runs",
  "/github/status", "/github/connect", "/github/connection",
  "/support/ticket", "/support/ticket/public", "/users/me/widgets",
  "/users/me/preferences", "/users/me/subscription", "/users/me/overview",
  "/users/me/profile", "/users/me/password/reset", "/users/me/export",
  "/users/me/product-analytics", "/users/me/product-activity", "/users/me/posthog-analytics",
  "/users/me/posthog-event", "/users/me/trial/start", "/users/me/subscription/desktop-checkout",
  "/users/me/subscription/portal", "/v1/search", "/v1/forecast",
]);

function normalizedRoute(url: string, method: string): string {
  try {
    const { pathname } = new URL(url, "https://localhost");
    if (routes.has(pathname)) return pathname;
    if (method === "POST" && pathname === "/users/me/widgets/starter") return pathname;
    if (/^\/users\/me\/widgets\/[^/]+$/.test(pathname)) return "/users/me/widgets/:id";
    if (/^\/repos\/[^/]+\/[^/]+\/actions\/runs$/.test(pathname)) return "/repos/:owner/:repo/actions/runs";
    if (/^\/repos\/[^/]+\/[^/]+\/releases$/.test(pathname)) return "/repos/:owner/:repo/releases";
    if (/^\/api\/status-page\/heartbeat\/[^/]+$/.test(pathname)) return "/api/status-page/heartbeat/:slug";
    if (/^\/api\/status-page\/[^/]+$/.test(pathname)) return "/api/status-page/:slug";
  } catch {
    // Never fall back to input, even for malformed URLs.
  }
  return "/unknown";
}

export function reportHttpFailure(
  error: unknown,
  url: string,
  rawMethod: string | undefined,
  status: number,
): void {
  if (!Number.isInteger(status) || status < 0 || status > 599 || (status >= 400 && status < 500)) {
    markHandled(error);
    return;
  }
  const verb = rawMethod?.toUpperCase() ?? "GET";
  const method = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(verb) ? verb : "OTHER";
  const endpoint = normalizedRoute(url, method);
  const source = status === 0 ? "http-network" : status >= 500 ? "http-server" : "http-parse";
  capture(error, {
    message: `Desktop ${source} failure`,
    tags: { source, endpoint, status: String(status) },
    fingerprint: ["http-client", method, endpoint, String(status)],
  });
}
