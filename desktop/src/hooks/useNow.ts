/**
 * Shared "now" ticker — single app-wide interval for relative-time labels.
 *
 * Why subscribe instead of calling Date.now() at render:
 *   A pure `timeAgo(...)` only advances when the row itself re-renders, which
 *   is driven by a CDC event or a poll refetch. In SSE mode that made labels
 *   jump "now → now → now"; in polling mode they often stuck at "now".
 *   Subscribing forces a re-render once per second so the label counts up.
 *
 * One module-level interval serves every subscriber, started on the first
 * subscribe and stopped on the last unsubscribe — screens with no timestamps
 * pay nothing.
 */
import { useSyncExternalStore } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

const subscribers = new Set<() => void>();
let interval: ReturnType<typeof setInterval> | null = null;
let listenersBound = false;
let nativeVisible = true;
let ticksSinceVisCheck = 0;
let visGen = 0;
let now = Date.now();

/** Check native Tauri window visibility periodically while ticking so a window
 *  hidden without a `blur` event (e.g. closing an unfocused window to tray)
 *  still pauses within a few seconds without adding a second timer. */
const NATIVE_VIS_CHECK_EVERY_TICKS = 5;

function isHidden(): boolean {
  return !nativeVisible || (typeof document !== "undefined" && document.hidden);
}

function notify() {
  now = Date.now();
  for (const fn of subscribers) fn();
  ticksSinceVisCheck += 1;
  if (ticksSinceVisCheck >= NATIVE_VIS_CHECK_EVERY_TICKS) {
    ticksSinceVisCheck = 0;
    checkNativeVisibility();
  }
}

function startInterval() {
  if (interval || isHidden()) return;
  interval = setInterval(notify, 1000);
}

function stopInterval() {
  if (!interval) return;
  clearInterval(interval);
  interval = null;
}

function syncVisibility() {
  if (subscribers.size === 0) return;
  if (isHidden()) {
    stopInterval();
  } else {
    if (!interval) notify();
    startInterval();
  }
}

function checkNativeVisibility() {
  if (subscribers.size === 0) return;
  const gen = ++visGen;
  try {
    void getCurrentWindow()
      .isVisible()
      .then((visible) => {
        if (gen !== visGen || subscribers.size === 0) return;
        const next = visible !== false;
        if (next === nativeVisible) return;
        nativeVisible = next;
        syncVisibility();
      })
      .catch(() => {});
  } catch {
    /* no native window (tests, plain browser) */
  }
}

function onVisibilityChange() {
  checkNativeVisibility();
  syncVisibility();
}

function onWindowFocusOrBlur() {
  checkNativeVisibility();
}

function subscribe(onChange: () => void): () => void {
  const wasEmpty = subscribers.size === 0;
  subscribers.add(onChange);
  if (wasEmpty) {
    // Resync on the 0→1 transition: `now` has been frozen since the last
    // unsubscribe, which may have been minutes ago on another route.
    now = Date.now();
    nativeVisible = true;
    ticksSinceVisCheck = 0;
    startInterval();
    checkNativeVisibility();
    if (!listenersBound && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
      if (typeof window !== "undefined") {
        window.addEventListener("focus", onWindowFocusOrBlur);
        window.addEventListener("blur", onWindowFocusOrBlur);
      }
      listenersBound = true;
    }
  }
  return () => {
    subscribers.delete(onChange);
    if (subscribers.size === 0) {
      visGen += 1;
      nativeVisible = true;
      ticksSinceVisCheck = 0;
      stopInterval();
      if (listenersBound && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
        if (typeof window !== "undefined") {
          window.removeEventListener("focus", onWindowFocusOrBlur);
          window.removeEventListener("blur", onWindowFocusOrBlur);
        }
        listenersBound = false;
      }
    }
  };
}

/**
 * Returns the current epoch-ms "now", refreshed once per second.
 *
 * Call this at the level that owns a list, not per row, and pass `now` down
 * as a prop — then all visible rows re-render together in one commit.
 */
export function useNow(): number {
  return useSyncExternalStore(subscribe, () => now);
}
