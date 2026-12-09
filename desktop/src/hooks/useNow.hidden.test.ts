import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";

const h = vi.hoisted(() => ({ visible: true }));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ isVisible: async () => h.visible }),
}));

import { useNow } from "./useNow";

describe("useNow native Tauri window visibility", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.visible = true;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("pauses the interval when the Tauri window is hidden and resyncs on focus", async () => {
    vi.setSystemTime(1_000_000);
    const { result } = renderHook(() => useNow());
    await act(async () => {
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(1);

    // Hide the native window (e.g. closed to tray) and fire blur.
    h.visible = false;
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(0);

    const pausedAt = result.current;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(result.current).toBe(pausedAt);

    // Re-opening the window from tray shows + focuses it.
    h.visible = true;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(1);
    expect(result.current).toBe(1_015_000);
  });

  it("also pauses within a few ticks if hidden without a blur event", async () => {
    vi.setSystemTime(2_000_000);
    renderHook(() => useNow());
    await act(async () => {
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(1);

    h.visible = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
