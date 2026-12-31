/**
 * A host with no native display (the website's embed answered null for
 * `ticker_display`, SCROLLR-451) gets the docked bar, not a crash in App.
 *
 * SCROLLR-405: a placement that fails is tried again a bounded number of
 * times; only a failure that outlasts them is shown, and sent to the main
 * window, because a hidden window cannot show its own error. A filled display
 * is hidden while it is not placed and is never put on another monitor.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

const { win, handlers } = vi.hoisted(() => ({
  win: { label: "ticker", show: vi.fn(async () => {}), hide: vi.fn(async () => {}) },
  handlers: {} as Record<string, () => void>,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn(async () => {}), listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => win }));
vi.mock("./useTauriListener", () => ({
  useTauriListener: (event: string, handler: () => void) => {
    handlers[event] = handler;
  },
}));

import { PLACEMENT_GIVE_UP_MS, PLACEMENT_RETRY_MS, PLACEMENT_STALL_MS, useTickerDisplay } from "./useTickerDisplay";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";

const prefs = {
  window: { tickerPosition: "top", pinned: true, hideOnFullscreen: false },
  ticker: { showTicker: true },
  appearance: { tickerScale: 100 },
} as never;

const DOCKED = { monitor: "DISPLAY2", mode: "docked", readingSize: 100, suspended: false, pageLeader: true };
const FILL = { monitor: "WALL", mode: "grid", readingSize: 100, suspended: false, pageLeader: true };
const ALL_RETRIES = PLACEMENT_RETRY_MS.reduce((a, b) => a + b, 0);

/** The native side: `position` decides whether each `position_ticker` call works. */
function host(display: unknown, position: () => void) {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "ticker_display") return display as never;
    if (cmd === "position_ticker") position();
    return null as never;
  });
}
const failing = () => {
  throw "no such monitor";
};
/** Fails the first `n` calls, then works. */
const failingFirst = (n: number) => () => {
  if (n-- > 0) failing();
};
const calls = (cmd: string) => vi.mocked(invoke).mock.calls.filter(([c]) => c === cmd);
const reports = () =>
  vi
    .mocked(emit)
    .mock.calls.filter(([name]) => name === "ticker-placement")
    .map(([, payload]) => payload);
/** Let queued placement work finish, after moving the clock on by `ms`. */
const tick = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null as never);
  vi.mocked(emit).mockClear();
  win.show.mockClear();
  win.hide.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("useTickerDisplay", () => {
  // The rest of this file reads the schedule from the hook; this pins it.
  it("retries five times inside eight seconds and gives up on a run of failures after twenty", () => {
    expect(PLACEMENT_RETRY_MS).toEqual([250, 500, 1000, 2000, 4000]);
    expect(ALL_RETRIES).toBe(7750);
    expect(PLACEMENT_GIVE_UP_MS).toBe(20_000);
    // How late a waiting retry may start before the clock is taken to have jumped.
    expect(PLACEMENT_STALL_MS).toBe(5000);
  });

  it("falls back to the docked display when the host returns null", async () => {
    const { result } = renderHook(() => useTickerDisplay(prefs));
    await tick();
    expect(invoke).toHaveBeenCalledWith("position_ticker", expect.anything());
    expect(result.current.display).toMatchObject({ mode: "docked", suspended: false, pageLeader: true });
    expect(result.current.error).toBeNull();
    expect(emit).toHaveBeenCalledWith("ticker-placement", { label: "ticker", monitor: "", failed: false });
  });

  it("places a window whose first placement failed on the next try, without ever showing a failure", async () => {
    host(DOCKED, failingFirst(1));
    const { result } = renderHook(() => useTickerDisplay(prefs));
    await tick();
    expect(calls("position_ticker")).toHaveLength(1);
    expect(win.show).not.toHaveBeenCalled();
    expect(result.current.error).toBeNull();

    await tick(PLACEMENT_RETRY_MS[0] - 1);
    expect(calls("position_ticker")).toHaveLength(1);
    await tick(1);
    // The second try: placed, shown, placed again once it is on screen.
    expect(calls("position_ticker")).toHaveLength(3);
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
    expect(reports()).toEqual([{ label: "ticker", monitor: "DISPLAY2", failed: false }]);

    // Recovered: nothing is left waiting to try again.
    await tick(ALL_RETRIES * 2);
    expect(calls("position_ticker")).toHaveLength(3);
  });

  it("recovers from a race that takes several tries", async () => {
    host(DOCKED, failingFirst(4));
    const { result } = renderHook(() => useTickerDisplay(prefs));
    await tick(PLACEMENT_RETRY_MS.slice(0, 4).reduce((a, b) => a + b, 0));
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
    expect(reports()).toEqual([{ label: "ticker", monitor: "DISPLAY2", failed: false }]);
  });

  it("stops after the last retry, then tells the main window, and a reposition recovers it", async () => {
    let broken = true;
    host(DOCKED, () => {
      if (broken) failing();
    });
    const { result } = renderHook(() => useTickerDisplay(prefs));
    await tick(ALL_RETRIES - 1);
    expect(result.current.error).toBeNull();
    expect(reports()).toEqual([]);

    await tick(1);
    expect(calls("position_ticker")).toHaveLength(1 + PLACEMENT_RETRY_MS.length);
    expect(result.current.error).toMatch(/Could not place this display/);
    expect(reports()).toEqual([{ label: "ticker", monitor: "DISPLAY2", failed: true }]);

    // Bounded: a stable failure is not retried forever.
    await tick(60_000);
    expect(calls("position_ticker")).toHaveLength(1 + PLACEMENT_RETRY_MS.length);
    expect(reports()).toHaveLength(1);

    // Try again on the monitors page re-syncs, which sends `ticker-reposition`.
    broken = false;
    act(() => handlers["ticker-reposition"]());
    await tick();
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
    expect(reports().at(-1)).toEqual({ label: "ticker", monitor: "DISPLAY2", failed: false });
  });

  it("gives a reposition that still fails the full set of tries again, and no more", async () => {
    host(DOCKED, failing);
    renderHook(() => useTickerDisplay(prefs));
    await tick(ALL_RETRIES);
    const before = calls("position_ticker").length;
    act(() => handlers["ticker-reposition"]());
    await tick(60_000);
    expect(calls("position_ticker")).toHaveLength(before + 1 + PLACEMENT_RETRY_MS.length);
    expect(reports()).toEqual([
      { label: "ticker", monitor: "DISPLAY2", failed: true },
      { label: "ticker", monitor: "DISPLAY2", failed: true },
    ]);
  });

  it("runs once for a burst of requests, and a request replaces a waiting retry", async () => {
    host(DOCKED, failing);
    renderHook(() => useTickerDisplay(prefs));
    await tick();
    expect(calls("ticker_display")).toHaveLength(1);

    // Part way through the first wait, three monitor events in a row: one run.
    await tick(100);
    act(() => {
      handlers["ticker-reposition"]();
      handlers["ticker-reposition"]();
      handlers["ticker-reposition"]();
    });
    await tick();
    expect(calls("ticker_display")).toHaveLength(2);

    // The retry that was waiting before the burst was due at 250 ms. It does
    // not run; the one the burst's run asked for does, 250 ms after that run.
    await tick(PLACEMENT_RETRY_MS[0] - 100);
    expect(calls("ticker_display")).toHaveLength(2);
    await tick(99);
    expect(calls("ticker_display")).toHaveLength(2);
    await tick(1);
    expect(calls("ticker_display")).toHaveLength(3);
  });

  it("shows the failure even when monitor events never stop arriving", async () => {
    host(DOCKED, failing);
    const { result } = renderHook(() => useTickerDisplay(prefs));
    await tick();
    // Each event restarts the waits, so the retries alone would never run out.
    for (let t = 0; t < PLACEMENT_GIVE_UP_MS; t += 200) {
      act(() => handlers["ticker-reposition"]());
      await tick(200);
    }
    expect(result.current.error).toBeNull();
    expect(reports()).toEqual([]);

    // The first failure after the run of failures is twenty seconds old.
    act(() => handlers["ticker-reposition"]());
    await tick();
    expect(result.current.error).toMatch(/Could not place this display/);
    expect(reports()).toEqual([{ label: "ticker", monitor: "DISPLAY2", failed: true }]);
  });

  it("starts the tries over after the machine sleeps part way through them", async () => {
    host(DOCKED, failing);
    const { result } = renderHook(() => useTickerDisplay(prefs));
    await tick(750);
    // Failed at 0, 250 and 750 ms; the next try is a second away.
    expect(calls("position_ticker")).toHaveLength(3);

    // Asleep for an hour: the clock moves on, the waiting retry does not.
    vi.setSystemTime(Date.now() + 3_600_000);
    await tick(1000);
    // It fires on waking and fails, with the run now an hour old by the clock.
    expect(calls("position_ticker")).toHaveLength(4);
    expect(result.current.error).toBeNull();
    expect(reports()).toEqual([]);

    // A new run from the shortest wait, with every try in it.
    await tick(PLACEMENT_RETRY_MS[0] - 1);
    expect(calls("position_ticker")).toHaveLength(4);
    await tick(1);
    expect(calls("position_ticker")).toHaveLength(5);
    await tick(ALL_RETRIES - PLACEMENT_RETRY_MS[0] - 1);
    expect(reports()).toEqual([]);
    await tick(1);
    expect(calls("position_ticker")).toHaveLength(4 + PLACEMENT_RETRY_MS.length);
    expect(reports()).toEqual([{ label: "ticker", monitor: "DISPLAY2", failed: true }]);
  });

  it("starts the tries over when the clock is set back", async () => {
    host(DOCKED, failing);
    renderHook(() => useTickerDisplay(prefs));
    await tick(750);
    vi.setSystemTime(Date.now() - 3_600_000);
    await tick(1000 + ALL_RETRIES - 1);
    expect(reports()).toEqual([]);
    await tick(1);
    expect(reports()).toEqual([{ label: "ticker", monitor: "DISPLAY2", failed: true }]);
  });

  it("starts the tries over when a monitor event arrives first on waking", async () => {
    host(DOCKED, failing);
    const { result } = renderHook(() => useTickerDisplay(prefs));
    await tick(750);
    vi.setSystemTime(Date.now() + 3_600_000);
    // Waking re-lists the monitors, and that request gets in before the retry.
    act(() => handlers["ticker-reposition"]());
    await tick();
    expect(calls("position_ticker")).toHaveLength(4);
    expect(result.current.error).toBeNull();
    expect(reports()).toEqual([]);
    await tick(ALL_RETRIES - 1);
    expect(reports()).toEqual([]);
    await tick(1);
    expect(reports()).toEqual([{ label: "ticker", monitor: "DISPLAY2", failed: true }]);
  });

  it("still gives up when every try is slow to fail", async () => {
    // A try that hangs for 2.5 s is not the machine sleeping.
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "ticker_display") return DOCKED as never;
      if (cmd === "position_ticker") {
        await new Promise((done) => setTimeout(done, 2500));
        failing();
      }
      return null as never;
    });
    const { result } = renderHook(() => useTickerDisplay(prefs));
    await tick(6 * 2500 + ALL_RETRIES - 1);
    expect(reports()).toEqual([]);
    await tick(1);
    expect(calls("position_ticker")).toHaveLength(1 + PLACEMENT_RETRY_MS.length);
    expect(result.current.error).toMatch(/Could not place this display/);
    expect(reports()).toEqual([{ label: "ticker", monitor: "DISPLAY2", failed: true }]);
    await tick(120_000);
    expect(calls("position_ticker")).toHaveLength(1 + PLACEMENT_RETRY_MS.length);
  });

  describe("a window given another display or mode", () => {
    const DISPLAY3 = { ...DOCKED, monitor: "DISPLAY3" };

    it("takes down the old failure at once and gets every try for the new one", async () => {
      host(DOCKED, failing);
      const { result } = renderHook(() => useTickerDisplay(prefs));
      await tick(ALL_RETRIES);
      expect(result.current.error).toMatch(/Could not place this display/);
      expect(reports()).toEqual([{ label: "ticker", monitor: "DISPLAY2", failed: true }]);

      // The sync moves this window to DISPLAY3, which fails as well for now.
      host(DISPLAY3, failing);
      act(() => handlers["ticker-reposition"]());
      await tick();
      expect(result.current.error).toBeNull();
      expect(reports().at(-1)).toEqual({ label: "ticker", monitor: "DISPLAY3", failed: false });

      await tick(ALL_RETRIES - 1);
      expect(result.current.error).toBeNull();
      expect(reports()).toHaveLength(2);
      await tick(1);
      expect(result.current.error).toMatch(/Could not place this display/);
      expect(reports().at(-1)).toEqual({ label: "ticker", monitor: "DISPLAY3", failed: true });
    });

    it("clears a failure when the same display changes mode", async () => {
      host(DOCKED, failing);
      const { result } = renderHook(() => useTickerDisplay(prefs));
      await tick(ALL_RETRIES);
      expect(reports()).toEqual([{ label: "ticker", monitor: "DISPLAY2", failed: true }]);

      // Now a filled display, and that does not place yet either.
      host({ ...DOCKED, mode: "grid" }, failing);
      act(() => handlers["ticker-reposition"]());
      await tick();
      expect(result.current.error).toBeNull();
      expect(reports().at(-1)).toEqual({ label: "ticker", monitor: "DISPLAY2", failed: false });
    });

    it("does not inherit the twenty seconds the last display used up", async () => {
      const storm = async (ms: number) => {
        for (let t = 0; t < ms; t += 200) {
          act(() => handlers["ticker-reposition"]());
          await tick(200);
        }
      };
      host(DOCKED, failing);
      renderHook(() => useTickerDisplay(prefs));
      await tick();
      // Nineteen seconds of failures on DISPLAY2, kept alive by monitor events.
      await storm(19_000);
      expect(reports()).toEqual([]);

      // Moved to DISPLAY3. Its twenty seconds start now, not nineteen ago.
      host(DISPLAY3, failing);
      await storm(PLACEMENT_GIVE_UP_MS);
      expect(reports()).toEqual([]);

      act(() => handlers["ticker-reposition"]());
      await tick();
      expect(reports()).toEqual([{ label: "ticker", monitor: "DISPLAY3", failed: true }]);
    });
  });

  it("keeps placing after a run that threw outside its own handling", async () => {
    let broken = true;
    host(DOCKED, () => {
      if (broken) failing();
    });
    const { result } = renderHook(() => useTickerDisplay(prefs));
    // The report of the failure itself throws: that run ends badly.
    vi.mocked(emit).mockImplementationOnce(() => {
      throw new Error("event bridge gone");
    });
    await tick(ALL_RETRIES);
    expect(reports()).toHaveLength(1);

    broken = false;
    act(() => handlers["ticker-reposition"]());
    await tick();
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
    expect(reports().at(-1)).toEqual({ label: "ticker", monitor: "DISPLAY2", failed: false });
  });

  it("stops retrying when the window goes away", async () => {
    host(DOCKED, failing);
    const { unmount } = renderHook(() => useTickerDisplay(prefs));
    await tick();
    unmount();
    await tick(60_000);
    expect(calls("position_ticker")).toHaveLength(1);
    expect(reports()).toEqual([]);
  });

  describe("a filled display that cannot be placed", () => {
    // What this window can be held to. Which screen a placement lands on is
    // decided natively: `placement_target` and its tests in window.rs.
    it("stays hidden, and never asks for another monitor or another plan", async () => {
      host(FILL, failing);
      const { result } = renderHook(() => useTickerDisplay(prefs));
      await tick(ALL_RETRIES + 60_000);

      expect(win.show).not.toHaveBeenCalled();
      expect(win.hide).toHaveBeenCalledTimes(1 + PLACEMENT_RETRY_MS.length);
      // Every try asks for the same thing, this window's own display: the
      // hook names no monitor, and it does not re-plan the windows.
      for (const [, args] of calls("position_ticker")) expect(args).toEqual({ position: "top", height: expect.any(Number) });
      expect(calls("sync_ticker_windows")).toEqual([]);
      expect(calls("pin_window").every(([, args]) => (args as { pinned: boolean }).pinned === false)).toBe(true);
      // It stays a filled display on the same monitor, and says so.
      expect(result.current.display).toMatchObject({ mode: "grid", monitor: "WALL" });
      expect(reports()).toEqual([{ label: "ticker", monitor: "WALL", failed: true }]);
    });

    it("is taken off screen if its display goes away between being placed and being shown", async () => {
      // First call works, the window is shown, the second call finds the
      // display gone (the native side refuses to place it anywhere else).
      let n = 0;
      host(FILL, () => {
        if (++n === 2) failing();
      });
      renderHook(() => useTickerDisplay(prefs));
      await tick();
      expect(win.show).toHaveBeenCalledTimes(1);
      expect(win.hide).toHaveBeenCalledTimes(1);
      expect(win.hide.mock.invocationCallOrder[0]).toBeGreaterThan(win.show.mock.invocationCallOrder[0]);

      // The retry places it on its own display and shows it again.
      await tick(PLACEMENT_RETRY_MS[0]);
      expect(win.show).toHaveBeenCalledTimes(2);
      expect(win.hide).toHaveBeenCalledTimes(1);
      expect(reports()).toEqual([{ label: "ticker", monitor: "WALL", failed: false }]);
    });

    it("leaves a docked bar where it is: only Fill is hidden", async () => {
      host(DOCKED, failing);
      renderHook(() => useTickerDisplay(prefs));
      await tick(ALL_RETRIES);
      expect(win.hide).not.toHaveBeenCalled();
    });
  });
});
