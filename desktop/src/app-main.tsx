import { StrictMode } from "react";
import * as Sentry from "@sentry/react";
import ReactDOM from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { MotionConfig } from "motion/react";
import "./api/fetchOverride";
import { initSentry, SentryFallback } from "./sentry";
import { onStoreLoadFailure } from "./lib/crashReports";
import { loadPrefs } from "./preferences";
import { initStore } from "./lib/store";
import { updateController } from "./lib/updateController";
import { createQueryClient } from "./query";
import { createAppRouter } from "./router";
import { startDevBus } from "./dev/bus";
import "./style.css";
// Sonner CSS must ship in the entry bundle, not a code-split route chunk,
// so toasts fired during/right after first paint are styled correctly.
import "sonner/dist/styles.css";

const queryClient = createQueryClient();

initStore().catch(onStoreLoadFailure).then(async () => {
  // Respect the persisted opt-out before startup work or the first render.
  const handlers = initSentry("app", loadPrefs().privacy.sendCrashReports);
  // Capture first-install defaults before autostart consumes its marker.
  await updateController.initialize();
  const router = createAppRouter(queryClient);
  startDevBus("main", { qc: queryClient, router });

  ReactDOM.createRoot(document.getElementById("root")!, handlers).render(
    <StrictMode>
      <Sentry.ErrorBoundary fallback={SentryFallback}>
        <MotionConfig reducedMotion="user">
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </MotionConfig>
      </Sentry.ErrorBoundary>
    </StrictMode>,
  );
});
