import { StrictMode } from "react";
import * as Sentry from "@sentry/react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { QueryClientProvider } from "@tanstack/react-query";
import { MotionConfig } from "motion/react";
import "./api/fetchOverride";
import { initSentry, SentryFallback } from "./sentry";
import { onStoreLoadFailure } from "./lib/crashReports";
import { loadPrefs } from "./preferences";
import { initStore } from "./lib/store";
import { fontsReady } from "./lib/fonts";
import { createQueryClient } from "./query";
import App from "./App";
import { startDevBus } from "./dev/bus";
import "./style.css";

const queryClient = createQueryClient();
// This entry serves every ticker window ("ticker", "ticker-2", …); the
// dev bus addresses each by its own label.
startDevBus(getCurrentWindow().label, { qc: queryClient });

// SCROLLR-254 + PERF-23: load store and bundled fonts in parallel, then mount once.
Promise.all([
  initStore().catch(onStoreLoadFailure),
  fontsReady(),
]).then(() => {
  // Respect the persisted opt-out before startup work or the first render.
  const handlers = initSentry("ticker", loadPrefs().privacy.sendCrashReports);
  // SCROLLR-255: dev-only ticker jump detector. Dynamic import behind DEV so
  // a release bundle contains none of it.
  if (import.meta.env.DEV) void import("./dev/jumpDetector").then((m) => m.startJumpDetector(getCurrentWindow().label));
  // SCROLLR-272: ?live=1 in the ticker shim moves the data every 4 s.
  if (import.meta.env.DEV && new URLSearchParams(location.search).get("live") === "1") {
    void import("./dev/liveSim").then((m) => m.startLiveSim(queryClient));
  }
  ReactDOM.createRoot(document.getElementById("root")!, handlers).render(
    <StrictMode>
      <Sentry.ErrorBoundary fallback={SentryFallback}>
        <MotionConfig reducedMotion="user">
          <QueryClientProvider client={queryClient}>
            <App />
          </QueryClientProvider>
        </MotionConfig>
      </Sentry.ErrorBoundary>
    </StrictMode>,
  );
});
