/**
 * Utilities stop while this window's bar is hidden or suspended (SCROLLR-407,
 * SCROLLR-463 PF-5): no System Monitor probe every 2 s for a bar nobody sees,
 * and one immediate refresh when it comes back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { UnitsPrefs, WidgetPrefs } from "../preferences";

const h = vi.hoisted(() => ({ visible: true, probes: 0, visibleChecks: 0 }));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isVisible: async () => {
      h.visibleChecks++;
      return h.visible;
    },
  }),
}));
vi.mock("./useSysmonData", () => ({
  fetchSysmonData: vi.fn(async () => {
    h.probes++;
    return {};
  }),
}));
vi.mock("../lib/store", () => ({
  getStore: vi.fn((_k: string, fallback: unknown) => fallback),
  onStoreChange: vi.fn(() => vi.fn()),
  setStore: vi.fn(),
}));

import { useWidgetTickerData } from "./useWidgetTickerData";
import { fetchSysmonData } from "./useSysmonData";

const UNITS: UnitsPrefs = { temperature: "fahrenheit", timeFormat: "12h" };
const prefs = {
  enabledWidgets: ["sysmon"],
  sidebarOrder: [],
  widgetsOnTicker: ["sysmon"],
  pins: [],
  timer: { pomodoro: { workMins: 25, shortBreakMins: 5, longBreakMins: 15, longBreakEvery: 4 } },
  sysmon: { ticker: { cpu: false, memory: false, gpu: false, gpuPower: false } },
  uptime: { url: "" },
  github: { repos: [], quietHours: { on: false, from: "22:00", to: "08:00" }, flash: true },
} as unknown as WidgetPrefs;

describe("utilities on a hidden bar", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.visible = true;
    h.probes = 0;
    h.visibleChecks = 0;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("stops polling the System Monitor while hidden and refreshes once on return", async () => {
    renderHook(() => useWidgetTickerData(prefs, UNITS));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    const running = h.probes;
    expect(running).toBeGreaterThanOrEqual(3); // the first read plus a poll every 2 s

    h.visible = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100); // the next visibility check sees it
    });
    const atHide = h.probes;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(h.probes, "no probe while hidden").toBe(atHide);

    h.visible = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    expect(h.probes - atHide, "one immediate refresh on return, then the poll resumes").toBeGreaterThanOrEqual(1);
  });

  it("skips overlapping 2s sysmon polls while a previous fetch is still in flight", async () => {
    let release!: () => void;
    vi.mocked(fetchSysmonData).mockImplementation(() => {
      h.probes++;
      return new Promise((resolve) => {
        release = () => resolve({} as never);
      });
    });

    try {
      renderHook(() => useWidgetTickerData(prefs, UNITS));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_500);
      });
      // Initial fetch is still pending; the 2s interval must not stack more calls.
      expect(h.probes).toBe(1);

      await act(async () => {
        release();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(h.probes).toBe(2);
    } finally {
      vi.mocked(fetchSysmonData).mockImplementation(async () => {
        h.probes++;
        return {} as never;
      });
    }
  });
});

/**
 * The bar the app itself turned off (Show ticker off, or a suspended display):
 * App passes `active` false. Unlike the fullscreen case above there is nothing
 * to ask the OS, so the pause is immediate and total, the visibility probe
 * included, and turning the bar back on repaints in the same breath.
 */
describe("utilities on a bar that is off or suspended (SCROLLR-407)", () => {
  const all = { ...prefs, enabledWidgets: ["clock", "timer", "sysmon"], widgetsOnTicker: ["clock", "timer", "sysmon"] } as WidgetPrefs;
  const NINE = new Date(2026, 0, 5, 9, 0, 0);

  function mount(active: boolean) {
    let renders = 0;
    const hook = renderHook(
      ({ on }: { on: boolean }) => {
        renders++;
        return useWidgetTickerData(all, UNITS, on);
      },
      { initialProps: { on: active } },
    );
    return { ...hook, renders: () => renders };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NINE);
    h.visible = true;
    h.probes = 0;
    h.visibleChecks = 0;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("a bar that starts off schedules nothing: no tick, no System Monitor probe, no visibility probe", async () => {
    const { renders } = mount(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(vi.getTimerCount(), "no interval or timeout is pending").toBe(0);
    const settled = renders();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(h.probes, "System Monitor probes").toBe(0);
    expect(h.visibleChecks, "visibility probes").toBe(0);
    expect(renders() - settled, "commits in a minute").toBe(0);
  });

  it("turning the bar off clears every timer at once and nothing ticks for as long as it is off", async () => {
    const { rerender, renders, result } = mount(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(h.probes).toBeGreaterThanOrEqual(3);
    expect(result.current.clock[0].value).toBe("9:00 AM");
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    rerender({ on: false });
    // No wait for the next 2 s visibility check: the effect cleanup is the pause.
    expect(vi.getTimerCount(), "timers left after the pause").toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0); // let anything already in flight land
    });
    const atPause = { probes: h.probes, checks: h.visibleChecks, renders: renders() };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000); // three hours hidden
    });
    expect(h.probes - atPause.probes, "System Monitor probes while off").toBe(0);
    expect(h.visibleChecks - atPause.checks, "visibility probes while off").toBe(0);
    expect(renders() - atPause.renders, "commits while off").toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("turning it back on repaints the clock and probes System Monitor immediately, then polling resumes", async () => {
    const { rerender, result } = mount(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    rerender({ on: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    });
    expect(result.current.clock[0].value, "frozen while off, by design").toBe("9:00 AM");
    const atResume = h.probes;

    rerender({ on: true });
    // Before a single timer has fired: the time is right and the probe is out.
    expect(result.current.clock[0].value).toBe("12:00 PM");
    expect(h.probes - atResume).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(result.current.clock[0].value).toBe("12:01 PM");
    expect(h.probes - atResume, "the 2 s poll is back").toBeGreaterThanOrEqual(30);
  });

  it("a bar that comes back on after the OS had hidden it does not wait for the next visibility check", async () => {
    const { rerender, result } = mount(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    h.visible = false; // a fullscreen app took the screen
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    rerender({ on: false }); // then the user turned the bar off
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60 * 60_000);
    });
    h.visible = true;
    const atResume = h.probes;
    rerender({ on: true });
    expect(result.current.clock[0].value).toBe("10:00 AM");
    expect(h.probes - atResume).toBe(1);
  });

  it("a bar turned off and on during a slow System Monitor read joins that read instead of stacking another", async () => {
    const { rerender, result } = mount(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    let release!: () => void;
    vi.mocked(fetchSysmonData).mockImplementation(() => {
      h.probes++;
      return new Promise((resolve) => {
        release = () => resolve({} as never);
      });
    });
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000); // the next poll goes out and hangs
      });
      const slow = h.probes;
      for (let i = 0; i < 5; i++) {
        rerender({ on: false });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10 * 60_000);
        });
        rerender({ on: true });
      }
      expect(h.probes - slow, "reads started while one is still out").toBe(0);
      // The bar did not wait for it either: every resume repainted the clock.
      expect(result.current.clock[0].value).toBe("9:50 AM");

      await act(async () => {
        release();
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(h.probes - slow, "polling carries on once it lands").toBe(1);
    } finally {
      vi.mocked(fetchSysmonData).mockImplementation(async () => {
        h.probes++;
        return {} as never;
      });
    }
  });

  // A sensor call that never answers must not hold anything else back: not
  // on a cold start, and not on a resume that joins the same stuck call.
  it("a first System Monitor read that hangs does not hold back the clock, at launch or across hide and return", async () => {
    let release!: (info: unknown) => void;
    vi.mocked(fetchSysmonData).mockImplementationOnce(() => {
      h.probes++;
      return new Promise((resolve) => {
        release = (info) => resolve(info as never);
      });
    });
    const cpu = { ...all, sysmon: { ticker: { cpu: true, memory: false, gpu: false, gpuPower: false } } } as WidgetPrefs;
    const { rerender, result } = renderHook(({ on }: { on: boolean }) => useWidgetTickerData(cpu, UNITS, on), {
      initialProps: { on: true },
    });
    // Cold launch, the read still out: the clock is already drawn.
    expect(result.current.clock[0].value).toBe("9:00 AM");
    expect(result.current.sysmon).toEqual([]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000); // ticking by itself meanwhile
    });
    expect(result.current.clock[0].value).toBe("9:05 AM");

    rerender({ on: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(55 * 60_000);
    });
    rerender({ on: true });
    // The read was never released: the resume joined it and drew the rest anyway.
    expect(h.probes, "still the one read").toBe(1);
    expect(result.current.clock[0].value).toBe("10:00 AM");
    expect(result.current.sysmon).toEqual([]);

    // System Monitor arrives by itself when its read finally lands.
    await act(async () => {
      release({ cpuUsage: 42, components: [] });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.sysmon).toMatchObject([{ id: "sysmon-cpu", value: "42%" }]);
    expect(result.current.clock[0].value).toBe("10:00 AM");
  });

  it("unmounting leaves no timer behind", async () => {
    const { unmount } = mount(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
