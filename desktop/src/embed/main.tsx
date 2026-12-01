/**
 * Slim embed entry for the website `/bar/` iframe (SCROLLR-497).
 *
 * Mounts the shared ticker `App` without `@sentry/react`, `dev/bus`,
 * `jumpDetector`, or `liveSim`.
 */
import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { MotionConfig } from "motion/react";
import "../api/fetchOverride";
import { initStore } from "../lib/store";
import { fontsReady } from "../lib/fonts";
import { createQueryClient } from "../query";
import App from "../App";
import "../style.css";

const queryClient = createQueryClient();

Promise.all([
  initStore().catch((err) => console.error("[Scrollr] Store init failed:", err)),
  fontsReady(),
]).then(() => {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <MotionConfig reducedMotion="user">
        <QueryClientProvider client={queryClient}>
          <App />
        </QueryClientProvider>
      </MotionConfig>
    </StrictMode>,
  );
});
