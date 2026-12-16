import { describe, expect, it, vi } from "vitest";
import { applyStudioSync, fromController, mergeStudioSettings, validChannel } from "./studioBridge";

describe("Studio bridge", () => {
  it("requires a known non-null source and the exact origin", () => {
    const origin = "https://example.test";
    const host = { location: { origin }, parent: {}, opener: {} } as Window;
    const accepts = (source: unknown, url = origin) =>
      fromController({ source, origin: url } as MessageEvent, host);
    expect(accepts(host.parent)).toBe(true);
    expect(accepts(host.opener)).toBe(true);
    expect(accepts(host.parent, origin + ".evil")).toBe(false);
    expect(accepts({})).toBe(false);
    host.opener = null;
    expect(accepts(null)).toBe(false);
  });

  it("bounds channel names", () => {
    for (const name of [null, "", "a:b", "a b", "a".repeat(65)]) expect(validChannel(name)).toBe(false);
    expect(validChannel("Ab-9_")).toBe(true);
    expect(validChannel("x".repeat(64))).toBe(true);
  });

  it("preserves desktop defaults when a partial update contains invalid values", () => {
    const base = { appearance: { themeFamily: "nord" }, ticker: { onHover: "keep" }, widgets: { pins: [] } };
    expect(mergeStudioSettings(base, {
      appearance: { themeFamily: "unknown" }, ticker: { onHover: false }, widgets: { pins: null },
    })).toEqual(base);
  });

  it("replaces snapshots and arrays while preserving nested settings", () => {
    const key = "scrollr:settings";
    const store = new Map<string, unknown>([[key, {
      appearance: { themeMode: "light", units: { timeFormat: "12h" } },
      ticker: { showTicker: true }, widgets: { pins: [1] },
    }]]);
    const host = { store, resourceId: 1, deliver: vi.fn(), setDashboard: vi.fn(), dataset: {} };
    const dashboard = { widgets: [], preferences: {}, data: { sports: [] } };
    applyStudioSync({ type: "other", dashboard }, host);
    expect(host.deliver).not.toHaveBeenCalled();
    applyStudioSync({
      type: "scrollr-studio:sync", dashboard,
      settings: { appearance: { themeFamily: "one", units: { temperature: "celsius" } },
        ticker: { tickerSpeed: 40 }, widgets: { pins: [] } },
      weatherCities: [], clockTimezones: ["Asia/Tokyo"],
    }, host);
    expect(host.setDashboard).toHaveBeenCalledWith(dashboard);
    expect(host.deliver).toHaveBeenCalledWith("dashboard:snapshot", dashboard);
    expect(host.dataset).toEqual({ theme: "one-light", mode: "light" });
    expect(store.get(key)).toEqual({
      appearance: { themeFamily: "one", themeMode: "light", units: { temperature: "celsius", timeFormat: "12h" } },
      ticker: { showTicker: true, tickerSpeed: 40 }, widgets: { pins: [] },
    });
    expect(store.get("scrollr:widget:weather:cities")).toEqual([]);
    expect(store.get("scrollr:widget:clock:timezones")).toEqual(["Asia/Tokyo"]);
    for (const [key, value] of store) {
      expect(host.deliver).toHaveBeenCalledWith("store://change", { key, value, resourceId: 1, exists: true });
    }
  });

  it("rejects malformed dashboards, invalid pins, and out-of-range ticker speeds", () => {
    const store = new Map<string, unknown>([
      ["scrollr:settings", { ticker: { tickerSpeed: 40 }, widgets: { pins: [] } }],
    ]);
    const host = { store, resourceId: 1, deliver: vi.fn(), setDashboard: vi.fn(), dataset: {} };
    applyStudioSync(
      {
        type: "scrollr-studio:sync",
        dashboard: { widgets: [{}], preferences: {}, data: { sports: [null], finance: "bad" } },
        settings: {
          ticker: { tickerSpeed: 1e9 },
          widgets: { pins: [null, { widget: "sports_nfl" }] },
        },
      },
      host,
    );
    expect(host.setDashboard).not.toHaveBeenCalled();
    expect(store.get("scrollr:settings")).toEqual({
      appearance: {},
      ticker: { tickerSpeed: 40 },
      widgets: { pins: [] },
    });
  });
});
