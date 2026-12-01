import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { recordProductActivity } from "../api/client";
import { DEMO } from "../config";
import { isPrimaryTicker } from "../lib/windowRole";
import type { ProductActivityCategory } from "../api/client";

const TICK_MS = 1_000;
const MAX_CONTINUOUS_GAP_MS = 2_500;
const QUALIFY_MS = 30_000;

export interface QualificationState {
  day: string;
  lastMs: number;
  elapsedMs: number;
  attempts: number;
  sent: boolean;
  ready: boolean;
}

export function initialQualification(day: string, nowMs: number): QualificationState {
  return { day, lastMs: nowMs, elapsedMs: 0, attempts: 0, sent: false, ready: false };
}

export function advanceQualification(
  state: QualificationState,
  tick: { nowMs: number; utcDay: string; eligible: boolean },
): QualificationState {
  if (tick.utcDay !== state.day) return initialQualification(tick.utcDay, tick.nowMs);
  const gap = tick.nowMs - state.lastMs;
  if (!tick.eligible || gap <= 0 || gap > MAX_CONTINUOUS_GAP_MS) {
    return { ...state, lastMs: tick.nowMs, elapsedMs: 0, ready: false };
  }
  if (state.sent || state.attempts >= 2) return { ...state, lastMs: tick.nowMs };
  const elapsedMs = state.elapsedMs + gap;
  return { ...state, lastMs: tick.nowMs, elapsedMs, ready: elapsedMs >= QUALIFY_MS };
}

const categoryMap: Record<string, ProductActivityCategory | undefined> = {
  sports: "sports",
  finance: "markets",
  markets: "markets",
  rss: "news",
  news: "news",
  utility: "utilities",
  utilities: "utilities",
};

export function categoriesForTicker(
  widgetIds: string[],
  resolveCategory: (id: string) => string | undefined,
): ProductActivityCategory[] {
  const categories = new Set<ProductActivityCategory>();
  for (const id of widgetIds) {
    const category = categoryMap[resolveCategory(id) ?? ""];
    if (category) categories.add(category);
  }
  return [...categories];
}

export function useProductActivity({
  authenticated,
  optedIn,
  widgetIds,
  resolveCategory,
  production = import.meta.env.PROD && !DEMO,
}: {
  authenticated: boolean;
  optedIn: boolean;
  widgetIds: string[];
  resolveCategory: (id: string) => string | undefined;
  production?: boolean;
}): void {
  useEffect(() => {
    if (!production || !isPrimaryTicker() || !authenticated || !optedIn || widgetIds.length === 0) {
      return;
    }
    let state = initialQualification(new Date().toISOString().slice(0, 10), performance.now());
    let checkingVisibility = false;
    let stopped = false;
    let request: AbortController | null = null;
    const tickerWindow = getCurrentWindow();

    const tick = async () => {
      if (checkingVisibility || stopped) return;
      const nowMs = performance.now();
      const utcDay = new Date().toISOString().slice(0, 10);
      // Short-circuit BEFORE awaiting Tauri `isVisible()` IPC when today's
      // activity has already been recorded or the document isn't visible.
      if (state.sent && utcDay === state.day) {
        state = { ...state, lastMs: nowMs };
        return;
      }
      if (document.visibilityState !== "visible") {
        if (request) request.abort();
        state = advanceQualification(state, { nowMs, utcDay, eligible: false });
        return;
      }
      const categories = categoriesForTicker(widgetIds, resolveCategory);
      if (categories.length === 0) {
        if (request) request.abort();
        state = advanceQualification(state, { nowMs, utcDay, eligible: false });
        return;
      }
      checkingVisibility = true;
      try {
        const visible = await tickerWindow.isVisible().catch(() => false);
        if (stopped) return;
        const postNowMs = performance.now();
        const postUtcDay = new Date().toISOString().slice(0, 10);
        const eligible =
          authenticated && optedIn && visible && document.visibilityState === "visible" && categories.length > 0;
        const gap = postNowMs - state.lastMs;
        if (request && (postUtcDay !== state.day || gap <= 0 || gap > MAX_CONTINUOUS_GAP_MS)) {
          request.abort();
        }
        state = advanceQualification(state, {
          nowMs: postNowMs,
          utcDay: postUtcDay,
          eligible,
        });
        if (!eligible) request?.abort();
        if (state.ready && !request) {
          state = { ...state, ready: false, attempts: state.attempts + 1 };
          const controller = new AbortController();
          request = controller;
          void recordProductActivity(categories, controller.signal)
            .then(() => {
              if (!stopped && request === controller && !controller.signal.aborted) {
                state = { ...state, sent: true, ready: false };
              }
            })
            .catch(() => {
              // One retry is allowed by attempts < 2. Measurement never reaches UI.
            })
            .finally(() => {
              if (request === controller) request = null;
            });
        }
      } finally {
        checkingVisibility = false;
      }
    };

    const timer = globalThis.setInterval(() => void tick(), TICK_MS);
    return () => {
      stopped = true;
      request?.abort();
      globalThis.clearInterval(timer);
    };
  }, [authenticated, optedIn, production, resolveCategory, widgetIds]);
}
