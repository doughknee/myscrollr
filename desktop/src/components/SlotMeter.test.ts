/**
 * SlotMeter pure-logic tests — the slot math + copy shared by the
 * Catalog header and the Account page (v1.1.2).
 */
import { describe, expect, it } from "vitest";
import { billableWidgets, computeSlotUsage, slotHeadline, slotSubline } from "./SlotMeter";
import type { DataWidgetRow } from "../api/client";
import { catalogItemById, catalogWidgets, refreshCatalog, catalogVersion } from "../marketplace";

describe("billableWidgets", () => {
  it("includes a newly catalogued source even without a local renderer", async () => {
    const original = { version: catalogVersion(), widgets: catalogWidgets() };
    const future = { ...original.widgets[0], id: "future_score", name: "Future Score",
      source: "future_source", category: "sports", free_slot: false };
    try {
      await refreshCatalog(async () => ({ version: "future", widgets: [future] }));
      expect(catalogItemById(future.id)).toBeUndefined();
      expect(billableWidgets([{ widget_type: future.id, enabled: true } as DataWidgetRow]))
        .toEqual([{ id: future.id, name: future.name, category: "Sports" }]);
    } finally {
      await refreshCatalog(async () => original);
    }
  });

  it("counts only enabled, known, non-exempt rows and sends catalog IDs to the picker", () => {
    const row = (widget_type: string, enabled = true) =>
      ({ id: 42, widget_type, enabled } as DataWidgetRow);
    expect(billableWidgets([
      row("sports_nfl"), row("clock"), row("weather"), row("unknown"), row("sports_nba", false),
    ])).toEqual([{ id: "sports_nfl", name: "NFL", category: "Sports" }]);
  });
});

describe("computeSlotUsage", () => {
  it("sums enabled widgets and enabled local widgets", () => {
    const u = computeSlotUsage(2, 1, 6);
    expect(u).toEqual({ used: 3, max: 6, finite: true, atCapacity: false });
  });

  it("flags capacity at exactly the cap", () => {
    expect(computeSlotUsage(4, 2, 6).atCapacity).toBe(true);
  });

  it("stays at-capacity for grandfathered over-cap users", () => {
    // Downgrade prune disables newest over-cap rows, but a race or a
    // legacy state can leave used > max — still "at capacity", never
    // negative-open or crashing.
    const u = computeSlotUsage(5, 3, 6);
    expect(u.used).toBe(8);
    expect(u.atCapacity).toBe(true);
  });

  it("treats Infinity as unlimited (never at capacity)", () => {
    const u = computeSlotUsage(20, 5, Infinity);
    expect(u.finite).toBe(false);
    expect(u.atCapacity).toBe(false);
  });

  it("zero slots used on a fresh install", () => {
    const u = computeSlotUsage(0, 0, 3);
    expect(u.used).toBe(0);
    expect(u.atCapacity).toBe(false);
  });
});

describe("slotHeadline", () => {
  it("uses singular copy before and at the standard cap", () => {
    expect(slotHeadline(computeSlotUsage(0, 0, 1))).toBe("0 of 1 page on your bar used");
    const full = computeSlotUsage(1, 0, 1);
    expect(full.atCapacity).toBe(true);
    expect(slotHeadline(full)).toBe("Your 1 Free page is in use");
    expect(slotSubline(full)).toMatch(/Remove a widget to free a page/);
    expect(computeSlotUsage(2, 0, 3).atCapacity).toBe(false);
    expect(computeSlotUsage(3, 0, 3).atCapacity).toBe(true);
  });

  it("counts against the cap on finite plans", () => {
    expect(slotHeadline(computeSlotUsage(2, 1, 6))).toBe(
      "3 of 6 pages on your bar used",
    );
  });

  it("announces a full plan", () => {
    expect(slotHeadline(computeSlotUsage(3, 0, 3))).toBe(
      "All 3 pages on your bar in use",
    );
  });

  it("counts widgets (with pluralization) on unlimited plans", () => {
    expect(slotHeadline(computeSlotUsage(1, 0, Infinity))).toBe(
      "1 widget added",
    );
    expect(slotHeadline(computeSlotUsage(4, 3, Infinity))).toBe(
      "7 widgets added",
    );
  });
});

describe("slotSubline", () => {
  it("invites a first add on a fresh install", () => {
    expect(slotSubline(computeSlotUsage(0, 0, 3))).toMatch(/Fresh start/);
  });

  it("counts open slots with singular/plural forms", () => {
    expect(slotSubline(computeSlotUsage(2, 0, 3))).toBe(
      "1 open page — room for more.",
    );
    expect(slotSubline(computeSlotUsage(2, 0, 6))).toBe(
      "4 open pages — room for more.",
    );
  });

  it("teaches the swap at capacity", () => {
    expect(slotSubline(computeSlotUsage(3, 0, 3))).toMatch(
      /Remove a widget to free a page/,
    );
  });

  it("celebrates unlimited plans", () => {
    expect(slotSubline(computeSlotUsage(9, 0, Infinity))).toMatch(/Unlimited/);
  });
});
