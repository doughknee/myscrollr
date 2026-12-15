import * as Sentry from "@sentry/react";
import {
  isCrashReportsEnabled,
  registerCrashReportSink,
  setCrashReports,
} from "./lib/crashReports";
import { registerFailureSink, reportFailure, shouldSkipFailure } from "./lib/failureReports";
import type { FailureReport } from "./lib/failureReports";
import type { RootOptions } from "react-dom/client";

declare const __APP_VERSION__: string;

export { setCrashReports };

const reactErrorHandlers: RootOptions = {
  onCaughtError(error, info) {
    // The outer boundary captures in componentDidCatch. Nested boundaries
    // (e.g. the router) would otherwise swallow the error entirely.
    if (info.errorBoundary instanceof Sentry.ErrorBoundary) return;
    reportFailure(error, "react-caught");
  },
  onUncaughtError(error) {
    reportFailure(error, "react-uncaught");
  },
};

// Trust the built document's own module list, never arbitrary stack basenames.
function bundledScripts(): Map<string, string> {
  const assets = new Map<string, string>();
  const modules = document.querySelectorAll<HTMLScriptElement | HTMLLinkElement>(
    'script[type="module"][src], link[rel="modulepreload"][href]',
  );
  for (const element of modules) {
    const url = new URL("src" in element ? element.src : element.href);
    if (url.protocol !== location.protocol || url.host !== location.host) continue;
    if (!/^\/assets\/[\w.$-]+-[\w-]{8}\.js$/.test(url.pathname)) continue;
    assets.set(url.href, url.pathname.slice("/assets/".length));
  }
  return assets;
}

/** Only desktop webviews with a production DSN install the SDK and root hooks. */
export function initSentry(window: "ticker" | "app", enabled = isCrashReportsEnabled()): RootOptions | undefined {
  if (!import.meta.env.VITE_SENTRY_DSN || !import.meta.env.PROD) return;
  if (!enabled) setCrashReports(false);
  // An SDK initialized disabled skips installing its automatic integrations.
  // Defer initialization altogether until the first opt-in.
  let initialized = false;
  registerCrashReportSink((active) => {
    if (!initialized && active) {
      startClient(window);
      initialized = true;
    }
    const client = Sentry.getClient();
    if (client) client.getOptions().enabled = active;
  });
  return reactErrorHandlers;
}

function startClient(window: "ticker" | "app") {
  const reports = new WeakMap<Error, FailureReport>();
  const assets = bundledScripts();
  const release = `scrollr-desktop@${__APP_VERSION__}`;
  const client = Sentry.init({
    dsn: import.meta.env.VITE_SENTRY_DSN,
    environment: "production",
    release,
    sendDefaultPii: false,
    attachStacktrace: true,
    maxBreadcrumbs: 0,
    beforeBreadcrumb: () => null,

    initialScope: {
      tags: { runtime: "webview", window },
    },

    tracesSampleRate: 0,
    tracePropagationTargets: [/^https:\/\/api\.myscrollr\./],

    beforeSend(event, hint) {
      const original = hint.originalException;
      if (shouldSkipFailure(original)) return null;
      const report = original instanceof Error ? reports.get(original) : undefined;

      // Rebuild from a closed list. Automatic errors can carry arbitrary
      // messages, linked causes, React context, scope tags and stack URLs.
      // Only our synthetic exceptions may supply grouping or labels.
      delete hint.attachments;
      const frames = event.exception?.values?.at(-1)?.stacktrace?.frames?.map(frame => ({
        filename: assets.get(frame.filename?.split(/[?#]/, 1)[0] ?? "") ?? "app.js",
        lineno: Number.isSafeInteger(frame.lineno) ? frame.lineno : undefined,
        colno: Number.isSafeInteger(frame.colno) ? frame.colno : undefined,
      }));
      return {
        type: undefined,
        event_id: event.event_id && /^[a-f0-9]{32}$/.test(event.event_id) ? event.event_id : undefined,
        timestamp: Number.isFinite(event.timestamp) ? event.timestamp : undefined,
        environment: "production",
        release,
        level: "error",
        tags: { runtime: "webview", window, ...(report?.tags ?? { source: "automatic" }) },
        fingerprint: report?.fingerprint,
        exception: { values: [{
          type: "Error",
          value: report?.message ?? "Desktop application error",
          stacktrace: frames?.length ? { frames } : undefined,
        }] },
      };
    },
  });

  // Sentry's own processing exceptions bypass beforeSend. Drop them before
  // that branch rather than allowing an unsanitized fallback event.
  client?.addEventProcessor((event, hint) => hint.data?.__sentry__ ? null : event);
  registerFailureSink((report) => {
    const error = new Error(report.message);
    reports.set(error, report);
    Sentry.captureException(error, { tags: report.tags, fingerprint: report.fingerprint });
  });
}

/**
 * Error-boundary fallback for both window entry points. Deliberately
 * inline-styled: the boundary catches render crashes that may predate
 * (or be caused by) the stylesheet, so it can't rely on app CSS.
 */
export const SentryFallback = (
  <div style={{ padding: 24, fontFamily: "system-ui" }}>
    <h1 style={{ fontSize: 20, fontWeight: 600 }}>Something went wrong</h1>
    <p style={{ marginTop: 8, opacity: 0.7 }}>
      Reload to recover. The team has been notified.
    </p>
  </div>
);
