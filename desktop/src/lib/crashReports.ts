import { invoke } from "@tauri-apps/api/core";

let crashReports = true;
let storeUnavailable = false;
let onChange: ((enabled: boolean) => void) | null = null;

export function registerCrashReportSink(handler: (enabled: boolean) => void): void {
  onChange = handler;
  handler(crashReports);
}

export function isCrashReportsEnabled(): boolean {
  return crashReports;
}

// The UI can start with default preferences when the store fails to open.
// Those defaults must never override a saved opt-out in this window.
export function onStoreLoadFailure(error: unknown): void {
  console.error("[Scrollr] Store init failed:", error);
  storeUnavailable = true;
  setCrashReports(false);
}

/**
 * Mirror of the `privacy.sendCrashReports` preference (REL-209). Kept in a
 * zero-Sentry module so `App.tsx` and the `/bar/` website embed do not pull
 * `@sentry/react` into bundles that never initialize Sentry (SCROLLR-497).
 */
export function setCrashReports(enabled: boolean): void {
  if (storeUnavailable && enabled) return;
  crashReports = enabled;
  onChange?.(enabled);
  invoke("set_crash_reports", { enabled }).catch(() => {});
}
