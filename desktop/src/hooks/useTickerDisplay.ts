import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "../lib/invoke";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useTauriListener } from "./useTauriListener";
import { DEFAULT_DISPLAY } from "../lib/tickerDisplay";
import { PLACEMENT_ASK, reportPlacement } from "../lib/tickerPlacement";
import type { Placement } from "../lib/tickerPlacement";
import { TICKER_HEIGHT } from "../preferences";
import type { AppPreferences } from "../preferences";
import type { TickerDisplay } from "../lib/tickerDisplay";

/**
 * Waits before each automatic retry of a failed placement (SCROLLR-405). A
 * window placed while its monitor or the compositor is still settling fails
 * once and is placed on a later try. Five tries end inside eight seconds;
 * after that the failure is shown, here and on the main window's monitors
 * page, and the next try is the user's (Try again) or a monitor change.
 */
export const PLACEMENT_RETRY_MS = [250, 500, 1000, 2000, 4000];
/**
 * A request from outside (a monitor event, a pref change) starts the waits
 * again from the shortest. A screen that keeps flapping would do that
 * forever, so however many requests arrive, a run of failures is given up
 * on, and shown, once it is this old.
 */
export const PLACEMENT_GIVE_UP_MS = 20_000;
/**
 * A retry that starts this long after it was due was not waiting: the
 * machine was asleep, or the clock was set. The age of the run of failures
 * is then meaningless, and waking is exactly when screens are still
 * settling, so the run starts over instead of being given up on. Measured
 * on the wait only, not on how long a try takes, so a slow try cannot look
 * like sleep. Well past a hidden webview's one-second timer throttling.
 */
export const PLACEMENT_STALL_MS = 5000;
const LONGEST_WAIT_MS = Math.max(...PLACEMENT_RETRY_MS);
/** A waiting retry is far overdue (sleep), or due further ahead than any wait (clock set back). */
const clockJumped = (due: number, now: number) =>
  now - due > PLACEMENT_STALL_MS || due - now > LONGEST_WAIT_MS + PLACEMENT_STALL_MS;

const PLACEMENT_ERROR = "Could not place this display. Open Scrollr to choose a display again.";

/** One serialized geometry owner per window; data connections remain process-wide. */
export function useTickerDisplay(prefs: AppPreferences) {
  const [display, setDisplay] = useState<TickerDisplay>({
    ...DEFAULT_DISPLAY,
    monitor: "",
    suspended: false,
    pageLeader: getCurrentWindow().label === "ticker",
  });
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(prefs);
  latest.current = prefs;
  const pending = useRef(Promise.resolve());
  const label = getCurrentWindow().label;
  // The last placement result, for the main window's monitors page (SCROLLR-405).
  const placement = useRef<Placement>({ label, monitor: "", failed: false });
  const report = (patch: Partial<Placement>) => {
    placement.current = { ...placement.current, ...patch };
    reportPlacement(placement.current);
  };
  const mounted = useRef(true);
  // Retry state. `queued`: a run is waiting its turn, and reads the newest
  // prefs when it starts, so a second request adds nothing. `fresh`: the
  // next run was asked for from outside, so it gets the full set of tries.
  const queued = useRef(false);
  const fresh = useRef(false);
  const tries = useRef(0);
  const failingSince = useRef<number | null>(null);
  const retryTimer = useRef<number | undefined>(undefined);
  // When the waiting retry is due, by the clock; null when none is waiting.
  const retryDue = useRef<number | null>(null);
  // The mode and screen the failure state above belongs to.
  const assignment = useRef<string | null>(null);
  // Fill is the mode that must never be seen on the wrong screen.
  const filled = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.clearTimeout(retryTimer.current);
    };
  }, []);
  const enqueue = useCallback(() => {
    if (queued.current) return;
    queued.current = true;
    const run = async () => {
      queued.current = false;
      if (!mounted.current) return;
      const startOver = () => {
        tries.current = 0;
        failingSince.current = null;
      };
      // This run stands in for any retry still waiting.
      window.clearTimeout(retryTimer.current);
      const due = retryDue.current;
      retryDue.current = null;
      if (due !== null && clockJumped(due, Date.now())) startOver();
      if (fresh.current) tries.current = 0;
      fresh.current = false;
      const win = getCurrentWindow();
      try {
        const p = latest.current;
        // A host with no native display (null) gets the docked bar.
        const next =
          (await invoke<TickerDisplay | null>("ticker_display")) ?? {
            ...DEFAULT_DISPLAY,
            monitor: "",
            suspended: false,
            pageLeader: getCurrentWindow().label === "ticker",
          };
        if (!mounted.current) return;
        // Another screen, or another mode on this one, owes nothing to the
        // failures of the last: it gets its own tries and its own twenty
        // seconds, and a failure shown for the old one is taken down.
        const assigned = `${next.mode}\n${next.monitor}`;
        if (assigned !== assignment.current) {
          assignment.current = assigned;
          startOver();
          setError(null);
          if (placement.current.failed) report({ monitor: next.monitor, failed: false });
        }
        placement.current.monitor = next.monitor;
        filled.current = next.mode !== "docked";
        setDisplay(next);
        const visible = p.ticker.showTicker && !next.suspended;
        await invoke("set_ticker_visible", { visible });
        if (!visible) {
          await win.hide();
          startOver();
          report({ failed: false });
          return;
        }
        // Fullscreen remains a normal focusable window so Settings can open above it.
        await invoke("pin_window", {
          pinned: next.mode === "docked" && p.window.pinned,
        });
        const args = {
          position: p.window.tickerPosition,
          height: Math.round((TICKER_HEIGHT * p.appearance.tickerScale) / 100),
        };
        await invoke("position_ticker", args);
        await win.show();
        // Again once it is on screen: the first call placed a hidden window,
        // and this one finds out if its screen went away in between.
        await invoke("position_ticker", args);
        startOver();
        if (mounted.current) setError(null);
        report({ failed: false });
      } catch {
        // A filled display that was not placed is not left showing wherever
        // it happens to be: hidden until a try puts it on its own screen.
        // The native side refuses any other screen (`placement_target`).
        if (filled.current) {
          try {
            await win.hide();
          } catch {
            // Still not placed: retried or reported below either way.
          }
        }
        if (!mounted.current) return;
        const now = Date.now();
        failingSince.current ??= now;
        const wait = PLACEMENT_RETRY_MS[tries.current];
        if (wait !== undefined && now - failingSince.current < PLACEMENT_GIVE_UP_MS) {
          tries.current += 1;
          retryDue.current = now + wait;
          retryTimer.current = window.setTimeout(enqueue, wait);
          return;
        }
        // Shown now. The next request from outside starts a new run of tries.
        failingSince.current = null;
        report({ failed: true });
        setError(PLACEMENT_ERROR);
      }
    };
    // The chain never rejects: one run that threw must not stop every later one.
    pending.current = pending.current.then(run).catch(() => {});
  }, []);
  // A pref change, a monitor change, or Try again on the monitors page.
  const place = useCallback(() => {
    fresh.current = true;
    enqueue();
  }, [enqueue]);
  const key = JSON.stringify([
    prefs.window,
    prefs.ticker.showTicker,
    prefs.appearance.tickerScale,
  ]);
  useEffect(place, [place, key]);
  useTauriListener("ticker-reposition", place);
  useTauriListener(PLACEMENT_ASK, () => reportPlacement(placement.current));
  useEffect(() => {
    void invoke("set_hide_on_fullscreen", {
      value: prefs.window.hideOnFullscreen,
    }).catch(() => {});
  }, [prefs.window.hideOnFullscreen]);
  return { display, error };
}
