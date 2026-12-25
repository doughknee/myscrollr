/**
 * SCROLLR-405 across both windows: the ticker window's placement hook and the
 * main window's monitors page, joined by the events they really exchange
 * (`ticker-placement`, `ticker-placement:ask`, `ticker-reposition`).
 *
 * A filled display that cannot be placed stays hidden, shows up on the
 * monitors page under its own display once the automatic retries are spent,
 * and Try again recovers it. Neither window asks for another monitor or
 * rewrites the user's choice of displays. The native side is a stand-in
 * here; which screen a placement lands on is `placement_target` in
 * window.rs, with its own tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";

const native = vi.hoisted(() => {
  type Handler = (e: { payload: unknown }) => void;
  const listeners: Record<string, Set<Handler>> = {};
  const emit = async (name: string, payload?: unknown) => {
    for (const fn of [...(listeners[name] ?? [])]) fn({ payload });
  };
  const listen = async (name: string, fn: Handler) => {
    (listeners[name] ??= new Set()).add(fn);
    return () => listeners[name].delete(fn);
  };
  return {
    emit,
    listen,
    listeners,
    /** While true, the OS refuses to place the window. */
    state: { broken: true },
    win: { label: "ticker-2", show: vi.fn(async () => {}), hide: vi.fn(async () => {}) },
  };
});

const monitor = (name: string, x: number, isPrimary = false) => ({
  name,
  x,
  y: 0,
  width: 3440,
  height: 1440,
  scaleFactor: 1,
  isPrimary,
  physicalX: x,
  physicalY: 0,
  physicalWidth: 3440,
  physicalHeight: 1440,
});
const DESK = [monitor("DISPLAY1", 0, true), monitor("DISPLAY2", 3440)];
const CHOSEN = ["DISPLAY1", "DISPLAY2"];
const DISPLAYS = { DISPLAY2: { mode: "grid" as const, readingSize: 100 as const } };

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    switch (cmd) {
      case "list_monitors":
        return DESK;
      case "ticker_display":
        return { monitor: "DISPLAY2", mode: "grid", readingSize: 100, suspended: false, pageLeader: true };
      case "position_ticker":
        if (native.state.broken) throw "fill display: not ready";
        return null;
      case "sync_ticker_windows":
        // What the native sync does for a window that already exists.
        await native.emit("ticker-reposition", null);
        return ["ticker", "ticker-2"];
      default:
        return null;
    }
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({ emit: native.emit, listen: native.listen }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => native.win,
  getAllWindows: async () => [{ label: "main" }, { label: "ticker" }, { label: "ticker-2" }],
}));

import { invoke } from "@tauri-apps/api/core";
import { PLACEMENT_RETRY_MS, useTickerDisplay } from "../../hooks/useTickerDisplay";
import { MonitorsRows } from "./MonitorMap";

const ALL_RETRIES = PLACEMENT_RETRY_MS.reduce((a, b) => a + b, 0);
const prefs = {
  window: { tickerPosition: "top", pinned: true, hideOnFullscreen: false },
  ticker: { showTicker: true },
  appearance: { tickerScale: 100 },
} as never;
const calls = (cmd: string) => vi.mocked(invoke).mock.calls.filter(([c]) => c === cmd);
const tick = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const failedRow = () => screen.queryByText(/Couldn.t place the bar/);

beforeEach(() => {
  vi.useFakeTimers();
  native.state.broken = true;
  native.win.show.mockClear();
  native.win.hide.mockClear();
  vi.mocked(invoke).mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a filled display that cannot be placed", () => {
  it("is shown under its display on the monitors page, and Try again recovers it without asking for another", async () => {
    const onChange = vi.fn();
    const onDisplayChange = vi.fn();
    render(<MonitorsRows chosen={CHOSEN} onChange={onChange} displays={DISPLAYS} onDisplayChange={onDisplayChange} />);
    renderHook(() => useTickerDisplay(prefs));
    await tick();
    expect(screen.getByText("Display 2 · 3440 × 1440")).toBeInTheDocument();

    // Still retrying on its own: nothing to act on yet, so nothing is shown.
    await tick(ALL_RETRIES - 1);
    expect(failedRow()).toBeNull();

    await tick(1);
    expect(screen.getByText("Couldn’t place the bar on Display 2")).toBeInTheDocument();
    expect(screen.queryByText("Couldn’t place the bar on Display 1")).toBeNull();
    expect(native.win.show).not.toHaveBeenCalled();
    expect(native.win.hide).toHaveBeenCalled();

    // Try again while it is still broken: one re-sync, another bounded set of tries, still shown.
    const tries = calls("position_ticker").length;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await tick();
    expect(calls("sync_ticker_windows")).toEqual([["sync_ticker_windows", { monitors: CHOSEN, displays: DISPLAYS }]]);
    expect(calls("position_ticker")).toHaveLength(tries + 1);
    await tick(ALL_RETRIES);
    expect(calls("position_ticker")).toHaveLength(tries + 1 + PLACEMENT_RETRY_MS.length);
    expect(screen.getByText("Couldn’t place the bar on Display 2")).toBeInTheDocument();
    expect(native.win.show).not.toHaveBeenCalled();

    // The display comes good. Try again places the window and the row goes.
    native.state.broken = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await tick();
    expect(failedRow()).toBeNull();
    expect(native.win.show).toHaveBeenCalledTimes(1);

    // Each try asked for the window's own display, each re-sync sent the
    // displays exactly as chosen, and the choice was never edited.
    for (const [, args] of calls("position_ticker")) expect(args).not.toHaveProperty("monitor");
    for (const [, args] of calls("sync_ticker_windows")) expect(args).toEqual({ monitors: CHOSEN, displays: DISPLAYS });
    expect(onChange).not.toHaveBeenCalled();
    expect(onDisplayChange).not.toHaveBeenCalled();
  });

  it("is never shown as failed when a later automatic try places it", async () => {
    render(<MonitorsRows chosen={CHOSEN} onChange={() => {}} displays={DISPLAYS} onDisplayChange={() => {}} />);
    renderHook(() => useTickerDisplay(prefs));
    await tick(PLACEMENT_RETRY_MS[0] + PLACEMENT_RETRY_MS[1] - 1);
    native.state.broken = false;
    await tick(1);
    expect(native.win.show).toHaveBeenCalledTimes(1);
    expect(failedRow()).toBeNull();
    expect(calls("sync_ticker_windows")).toEqual([]);
  });
});
