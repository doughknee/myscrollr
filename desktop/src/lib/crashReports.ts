import { invoke } from "@tauri-apps/api/core";

let crashReports = true;
let onChange: ((enabled: boolean) => void) | null = null;

export function registerCrashReportSink(handler: (enabled: boolean) => void): void {
  onChange = handler;
  handler(crashReports);
}

export function isCrashReportsEnabled(): boolean {
  return crashReports;
}

/**
 * Mirror of the `privacy.sendCrashReports` preference (REL-209). Kept in a
 * zero-Sentry module so `App.tsx` and the `/bar/` website embed do not pull
 * `@sentry/react` into bundles that never initialize Sentry (SCROLLR-497).
 */
export function setCrashReports(enabled: boolean): void {
  crashReports = enabled;
  onChange?.(enabled);
  invoke("set_crash_reports", { enabled }).catch(() => {});
}
