import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { MonitorMap, monitorLabel, type MonitorInfo } from "./MonitorMap";

// Brandon's desk as `list_monitors` reports it (REL-203): two 3440×1440
// at 100 % and a 3840×2160 at 300 % to the right. Logically DISPLAY3 is
// 1280 wide at x≈1147 — inside DISPLAY1.
const mon = (
  name: string,
  [px, py, pw, ph]: [number, number, number, number],
  scale: number,
  isPrimary = false,
): MonitorInfo => ({
  name,
  x: px / scale,
  y: py / scale,
  width: pw / scale,
  height: ph / scale,
  scaleFactor: scale,
  isPrimary,
  physicalX: px,
  physicalY: py,
  physicalWidth: pw,
  physicalHeight: ph,
});
const DESK = [
  mon("\\\\.\\DISPLAY1", [0, 0, 3440, 1440], 1, true),
  mon("\\\\.\\DISPLAY2", [-3440, 0, 3440, 1440], 1),
  mon("\\\\.\\DISPLAY3", [3440, 0, 3840, 2160], 3),
];

// Names hold backslashes, so index the <g>s rather than select by attribute.
const groupAt = (el: HTMLElement, i: number) => el.querySelectorAll("g[data-monitor]")[i];
const rectOf = (el: HTMLElement, i: number) => {
  const r = groupAt(el, i).querySelector("rect")!;
  const n = (a: string) => Number(r.getAttribute(a));
  return { x: n("x"), y: n("y"), w: n("width"), h: n("height") };
};

describe("MonitorMap", () => {
  it("draws physical rects, so mixed-DPI screens sit side by side without overlap", () => {
    const { container } = render(<MonitorMap monitors={DESK} on={new Set()} />);
    const rects = DESK.map((_, i) => rectOf(container, i));
    expect(rects[2]).toEqual({ x: 3440, y: 0, w: 3840, h: 2160 });
    for (const a of rects) {
      for (const b of rects) {
        if (a === b) continue;
        const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
        expect(overlap).toBe(false);
      }
    }
    // 2 | 1 | 3 left to right, top-aligned
    expect(rects.map((r) => r.x).sort((p, q) => p - q)).toEqual([-3440, 0, 3440]);
    expect(rects.every((r) => r.y === 0)).toBe(true);
  });

  it("numbers screens in list order, matching Identify and the row labels", () => {
    const { container } = render(<MonitorMap monitors={DESK} on={new Set()} />);
    const texts = Array.from(container.querySelectorAll("text")).map((t) => t.textContent);
    expect(texts).toEqual(["1", "2", "3"]);
    expect(monitorLabel(2, DESK[2])).toBe("Display 3 · 3840 × 2160");
  });

  it("click toggles a screen, except the last one on", () => {
    const onToggle = vi.fn();
    const on = new Set([DESK[0].name]);
    const { container } = render(<MonitorMap monitors={DESK} on={on} onToggle={onToggle} />);
    fireEvent.click(groupAt(container, 2));
    expect(onToggle).toHaveBeenCalledWith(DESK[2].name, true);
    fireEvent.click(groupAt(container, 0));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

// SCROLLR-405: a bar that could not be placed is hidden, so this page shows the failure and retries.
describe("MonitorsRows placement failures", () => {
  it("names the display, retries once however often it is clicked, and clears when the bar is placed", async () => {
    const handlers: Record<string, (e: { payload: unknown }) => void> = {};
    const windows = ["main", "ticker", "ticker-2"];
    vi.resetModules();
    const invoke = vi.fn(async (cmd: string) => (cmd === "list_monitors" ? DESK : null));
    vi.doMock("@tauri-apps/api/core", () => ({ invoke }));
    vi.doMock("@tauri-apps/api/event", () => ({
      emit: vi.fn(async () => {}),
      listen: vi.fn(async (name: string, fn: (e: { payload: unknown }) => void) => {
        handlers[name] = fn;
        return () => {};
      }),
    }));
    vi.doMock("@tauri-apps/api/window", () => ({
      getAllWindows: async () => windows.map((label) => ({ label })),
    }));
    const { MonitorsRows } = await import("./MonitorMap");
    const { render: r, screen, act, fireEvent: fe, waitFor } = await import("@testing-library/react");
    r(<MonitorsRows chosen={[DESK[0].name, DESK[1].name]} onChange={() => {}} displays={{}} onDisplayChange={() => {}} />);
    await screen.findByText("Display 1 · 3440 × 1440");
    expect(screen.queryByText(/Couldn.t place the bar/)).toBeNull();

    act(() => handlers["ticker-placement"]({ payload: { label: "ticker-2", monitor: DESK[1].name, failed: true } }));
    expect(await screen.findByText("Couldn’t place the bar on Display 2")).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Try again" });
    fe.click(button);
    fe.click(screen.getByRole("button", { name: "Trying again…" }));
    expect(invoke.mock.calls.filter(([c]) => c === "sync_ticker_windows")).toEqual([
      ["sync_ticker_windows", { monitors: [DESK[0].name, DESK[1].name], displays: {} }],
    ]);

    act(() => handlers["ticker-placement"]({ payload: { label: "ticker-2", monitor: DESK[1].name, failed: false } }));
    expect(screen.queryByText(/Couldn.t place the bar/)).toBeNull();

    // D2-7: a failure from a window that no longer exists (its last report
    // arrived after it was destroyed) does not linger.
    act(() => handlers["ticker-placement"]({ payload: { label: "ticker-3", monitor: DESK[2].name, failed: true } }));
    await waitFor(() => expect(screen.queryByText(/Couldn.t place the bar/)).toBeNull());
    vi.doUnmock("@tauri-apps/api/core");
    vi.doUnmock("@tauri-apps/api/event");
    vi.doUnmock("@tauri-apps/api/window");
  });
});

// v1.9.0: more screens and Fill are Unlimited on Free, but nothing saved is taken away.
describe("Free-tier screens and Fill", () => {
  it("freeMonitorChoice moves the bar on Free instead of adding a screen", async () => {
    const { freeMonitorChoice, fillLocked } = await import("./MonitorMap");
    const one = new Set(["A"]);
    expect(freeMonitorChoice(one, "B", true, true)).toBe("move");
    expect(freeMonitorChoice(one, "B", true, false)).toBe("toggle"); // paid
    expect(freeMonitorChoice(new Set(["A", "B"]), "C", true, true)).toBe("block"); // grandfathered: keep, never grow
    expect(freeMonitorChoice(new Set(["A", "B"]), "C", true, false)).toBe("toggle"); // paid
    expect(freeMonitorChoice(new Set(["A", "B"]), "B", false, true)).toBe("toggle"); // turning off is free
    expect(fillLocked(true, { mode: "docked", readingSize: 100 } as never)).toBe(true);
    expect(fillLocked(true, { mode: "grid", readingSize: 100 } as never)).toBe(false); // a saved Fill stays
    expect(fillLocked(false, { mode: "docked", readingSize: 100 } as never)).toBe(false);
  });

  async function renderRows(props: Record<string, unknown>) {
    vi.resetModules();
    vi.doMock("@tauri-apps/api/core", () => ({
      invoke: vi.fn(async (cmd: string) => (cmd === "list_monitors" ? DESK : null)),
    }));
    vi.doMock("@tauri-apps/api/event", () => ({
      emit: vi.fn(async () => {}),
      listen: vi.fn(async () => () => {}),
    }));
    vi.doMock("@tauri-apps/api/window", () => ({ getAllWindows: async () => [] }));
    const { MonitorsRows } = await import("./MonitorMap");
    const rtl = await import("@testing-library/react");
    const onChange = vi.fn();
    const onDisplayChange = vi.fn();
    const onUpgrade = vi.fn();
    rtl.render(
      <MonitorsRows
        chosen={[]}
        onChange={onChange}
        displays={{}}
        onDisplayChange={onDisplayChange}
        freeTier
        onUpgrade={onUpgrade}
        upgradeLabel="Try free for 14 days"
        {...props}
      />,
    );
    await rtl.screen.findByText("Display 1 · 3440 × 1440");
    return { ...rtl, onChange, onDisplayChange, onUpgrade };
  }

  it("keeps a saved second screen and a saved Fill display on Free", async () => {
    const { screen, onChange, onDisplayChange } = await renderRows({
      chosen: [DESK[0].name, DESK[1].name],
      displays: { [DESK[1].name]: { mode: "grid", readingSize: 100 } },
    });
    const switches = screen.getAllByRole("switch");
    expect(switches[0]).toHaveAttribute("aria-checked", "true");
    expect(switches[1]).toHaveAttribute("aria-checked", "true");
    const mode2 = screen.getByRole("radiogroup", { name: "Display 2 mode" });
    expect(mode2.querySelector("[aria-checked=true]")?.textContent).toBe("Fill this display");
    expect(onChange).not.toHaveBeenCalled();
    expect(onDisplayChange).not.toHaveBeenCalled();
    vi.doUnmock("@tauri-apps/api/core");
    vi.doUnmock("@tauri-apps/api/event");
    vi.doUnmock("@tauri-apps/api/window");
  });

  it("a grandfathered two-screen Free account cannot add a third, but can turn one off", async () => {
    const { screen, fireEvent, onChange, onUpgrade } = await renderRows({
      chosen: [DESK[0].name, DESK[1].name],
    });
    const switches = screen.getAllByRole("switch");
    fireEvent.click(switches[2]);
    expect(onChange).not.toHaveBeenCalled();
    expect(onUpgrade).not.toHaveBeenCalled(); // asks, never starts the trial on its own
    fireEvent.click(switches[1]);
    expect(onChange).toHaveBeenCalledWith([DESK[0].name]);
    vi.doUnmock("@tauri-apps/api/core");
    vi.doUnmock("@tauri-apps/api/event");
    vi.doUnmock("@tauri-apps/api/window");
  });

  it("the gate toasts offer See Uplink, which opens the plan page and never starts the trial", async () => {
    const toast = vi.fn();
    vi.doMock("sonner", () => ({ toast }));
    const onSeePlans = vi.fn();
    const { screen, fireEvent, onUpgrade } = await renderRows({
      chosen: [DESK[0].name, DESK[1].name],
      onSeePlans,
    });
    fireEvent.click(screen.getAllByRole("switch")[2]);
    const mode1 = screen.getByRole("radiogroup", { name: "Display 1 mode" });
    fireEvent.click([...mode1.querySelectorAll("[role=radio]")].find((r) => r.textContent === "Fill this display")!);
    expect(toast.mock.calls.map(([msg]) => msg)).toEqual([
      "More screens are part of Scrollr Uplink. Turn one off to use this screen instead.",
      "Fill this display is part of Scrollr Uplink.",
    ]);
    for (const [, opts] of toast.mock.calls) {
      expect(opts.action.label).toBe("See Uplink");
      opts.action.onClick();
    }
    expect(onSeePlans).toHaveBeenCalledTimes(2);
    expect(onUpgrade).not.toHaveBeenCalled();
    vi.doUnmock("sonner");
    vi.doUnmock("@tauri-apps/api/core");
    vi.doUnmock("@tauri-apps/api/event");
    vi.doUnmock("@tauri-apps/api/window");
  });

  it("on Free with one screen, a second one moves the bar and Fill asks to upgrade", async () => {
    const { screen, fireEvent, onChange, onDisplayChange, onUpgrade } = await renderRows({
      chosen: [DESK[0].name],
    });
    fireEvent.click(screen.getAllByRole("switch")[1]);
    expect(onChange).toHaveBeenCalledWith([DESK[1].name]);

    const mode1 = screen.getByRole("radiogroup", { name: "Display 1 mode" });
    fireEvent.click([...mode1.querySelectorAll("[role=radio]")].find((r) => r.textContent === "Fill this display")!);
    // A setting click never starts the trial on its own; the row below does.
    expect(onUpgrade).not.toHaveBeenCalled();
    expect(onDisplayChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Try free for 14 days" }));
    expect(onUpgrade).toHaveBeenCalledTimes(1);
    vi.doUnmock("@tauri-apps/api/core");
    vi.doUnmock("@tauri-apps/api/event");
    vi.doUnmock("@tauri-apps/api/window");
  });
});
