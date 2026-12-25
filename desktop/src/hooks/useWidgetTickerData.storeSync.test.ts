/**
 * A hidden bar still follows the shared stores (SCROLLR-407).
 *
 * `lib/store` copies another window's write into this window's cache only for
 * a key somebody here subscribed to, and never replays what it missed. So the
 * utility hook may stop drawing while the bar is off, but it may not stop
 * listening: a ticker that launches hidden would otherwise come back showing
 * what was on disk at launch, e.g. the previous account's GitHub pull requests
 * after a sign-out in the main window.
 *
 * The real store runs here; only the Tauri plugin underneath it is stood in
 * for, so "another window wrote this key" is the plugin's own change event.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UnitsPrefs, WidgetPrefs } from "../preferences";

const h = vi.hoisted(() => ({ keys: new Map<string, (value: unknown) => void>() }));

vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: class {
    async entries() { return []; }
    async get() { return undefined; }
    async set() {}
    async delete() {}
    async save() {}
    async onKeyChange(key: string, cb: (value: unknown) => void) {
      h.keys.set(key, cb);
      return () => {};
    }
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ isVisible: async () => true }),
}));
vi.mock("./useSysmonData", () => ({ fetchSysmonData: vi.fn(async () => ({})) }));

import gh from "../dev/__fixtures__/github.board.json";
import { LS_CLOCK_TIMEZONES, LS_GITHUB_BOARD, LS_TIMER_STATE } from "../constants";

const UNITS: UnitsPrefs = { temperature: "fahrenheit", timeFormat: "12h" };
const prefs = {
  enabledWidgets: ["clock", "timer", "github"],
  sidebarOrder: [],
  widgetsOnTicker: ["clock", "timer", "github"],
  pins: [],
  timer: { pomodoro: { workMins: 25, shortBreakMins: 5, longBreakMins: 15, longBreakEvery: 4 } },
  sysmon: { ticker: { cpu: false, memory: false, gpu: false, gpuPower: false } },
  uptime: { url: "" },
  github: { repos: gh.config, quietHours: { on: false, from: "22:00", to: "08:00" }, flash: true },
} as unknown as WidgetPrefs;

/** Account A's board, as the ticker window loaded it from disk at launch. */
const boardOfA = { repos: gh.repos, queue: gh.queue, shipped: gh.shipped };

let unmountAll = () => {};

/**
 * A ticker window that has just launched: its own fresh copy of the store
 * module (what it subscribed to is module state, and the bug is about a
 * window that never subscribed), holding account A's board from disk.
 */
async function launch(active: boolean) {
  vi.resetModules();
  h.keys.clear();
  // `/pure`: this is imported inside a test, where the auto-cleanup hook cannot register.
  const rtl = await import("@testing-library/react/pure");
  const store = await import("../lib/store");
  const { useWidgetTickerData } = await import("./useWidgetTickerData");
  store.setStore(LS_GITHUB_BOARD, boardOfA);
  unmountAll = rtl.cleanup;
  const hook = rtl.renderHook(({ on }: { on: boolean }) => useWidgetTickerData(prefs, UNITS, on), {
    initialProps: { on: active },
  });
  return {
    ...hook,
    /** What another window writing (or deleting) a key looks like from here: the plugin's change event, if this window asked for it. */
    otherWindowWrites: (key: string, value: unknown) => rtl.act(() => h.keys.get(key)?.(value)),
  };
}

describe("a bar that is off still follows the shared stores (SCROLLR-407)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(gh._captured_at));
  });
  afterEach(() => {
    unmountAll();
    vi.useRealTimers();
  });

  it("control: turned on with nothing changed, it shows the board it launched with", async () => {
    const { rerender, result } = await launch(false);
    expect(result.current.github).toEqual([]); // off: nothing drawn
    rerender({ on: true });
    expect(result.current.github.map((c) => c.label)).toContain("myscrollr");
    expect(result.current.githubThings.length).toBeGreaterThan(0);
  });

  it("launched off, then a sign-out in the main window: turning the bar on shows none of the previous account's GitHub", async () => {
    const { rerender, result, otherWindowWrites } = await launch(false);
    // forgetAccountData in the main window deletes the board; the plugin
    // reports a deleted key to every window as undefined.
    otherWindowWrites(LS_GITHUB_BOARD, undefined);
    expect(result.current.github, "still off: no state update for a bar nobody sees").toEqual([]);

    rerender({ on: true });
    expect(result.current.github).toEqual([]);
    expect(result.current.githubThings).toEqual([]);
    expect(JSON.stringify(result.current)).not.toContain("Sample:"); // no PR title of account A anywhere
  });

  it("launched off, then another account signs in: turning the bar on shows the new account's board only", async () => {
    const { rerender, result, otherWindowWrites } = await launch(false);
    otherWindowWrites(LS_GITHUB_BOARD, { repos: [gh.repos[3]], queue: [], shipped: [] });
    rerender({ on: true });
    expect(result.current.github.map((c) => c.label)).toEqual(["infra"]);
    expect(JSON.stringify(result.current.githubThings)).not.toContain("sample/myscrollr");
  });

  it("launched off, then a world clock and a timer change in the main window: both are there when it turns on", async () => {
    const { rerender, result, otherWindowWrites } = await launch(false);
    otherWindowWrites(LS_CLOCK_TIMEZONES, ["Asia/Tokyo"]);
    otherWindowWrites(LS_TIMER_STATE, { mode: "stopwatch", startedAt: null, bankedMs: 65_000, targetSecs: 0 });

    rerender({ on: true });
    expect(result.current.clock.map((c) => c.id)).toEqual(["clock-local", "clock-Asia/Tokyo"]);
    expect(result.current.timer).toMatchObject([{ id: "timer", value: "01:05", paused: true }]);
  });

  it("a utility that is not on the bar yet is followed too: added later, it opens on current data", async () => {
    vi.resetModules();
    h.keys.clear();
    const rtl = await import("@testing-library/react/pure");
    const { useWidgetTickerData } = await import("./useWidgetTickerData");
    unmountAll = rtl.cleanup;
    const clockOnly = { ...prefs, widgetsOnTicker: ["clock"] } as WidgetPrefs;
    const { rerender, result } = rtl.renderHook(({ p }: { p: WidgetPrefs }) => useWidgetTickerData(p, UNITS, true), {
      initialProps: { p: clockOnly },
    });
    rtl.act(() => h.keys.get(LS_TIMER_STATE)?.({ mode: "stopwatch", startedAt: null, bankedMs: 5_000, targetSecs: 0 }));
    rerender({ p: { ...prefs, widgetsOnTicker: ["clock", "timer"] } as WidgetPrefs });
    expect(result.current.timer).toMatchObject([{ id: "timer", value: "00:05" }]);
  });

  it("a write that lands while the bar is shown still draws at once", async () => {
    const { result, otherWindowWrites } = await launch(true);
    expect(result.current.clock.map((c) => c.id)).toEqual(["clock-local"]);
    otherWindowWrites(LS_CLOCK_TIMEZONES, ["Europe/Paris"]);
    expect(result.current.clock.map((c) => c.id)).toEqual(["clock-local", "clock-Europe/Paris"]);
  });
});
