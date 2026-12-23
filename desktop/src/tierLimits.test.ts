import { describe, it, expect } from "vitest";
import snapshot from "../../api/internal/widgets/tier_limits.json";
import {
  TIER_LIMITS,
  getMaxWidgets,
  pagesRoomLine,
  resolveFreeWidgetLimit,
} from "./tierLimits";
import type { SubscriptionTier } from "./auth";

// ── getMaxWidgets ───────────────────────────────────────────────

describe("getMaxWidgets", () => {
  it.each<[SubscriptionTier, number]>([
    ["free", 3],
    ["uplink", Infinity],
    ["uplink_pro", Infinity],
    ["uplink_ultimate", Infinity],
    ["super_user", Infinity],
  ])("returns %s = %d", (tier, expected) => {
    expect(getMaxWidgets(tier)).toBe(expected);
    expect(getMaxWidgets(tier, 1)).toBe(tier === "free" ? 1 : expected);
  });

  it.each([0, -1, 0.5, NaN, Infinity])("rejects an invalid override of %s", (limit) => {
    expect(getMaxWidgets("free", limit)).toBe(3);
  });

  it("uses only whole pages", () => {
    expect(getMaxWidgets("free", 1.9)).toBe(1);
  });
});

describe("resolveFreeWidgetLimit", () => {
  it("preserves the legacy cap until the account reports an allowance", () => {
    expect(resolveFreeWidgetLimit()).toBe(3);
    expect(resolveFreeWidgetLimit(undefined, NaN)).toBe(3);
    expect(resolveFreeWidgetLimit(undefined, 1)).toBe(1);
  });

  it.each([undefined, NaN, Infinity, -1, 0, 1])("protects cohort minimums for %s", (limit) => {
    expect(resolveFreeWidgetLimit("standard_v2", limit)).toBe(1);
    expect(resolveFreeWidgetLimit("founding_1000", limit)).toBe(3);
  });

  it("honors larger allowances on either cohort", () => {
    expect(resolveFreeWidgetLimit("founding_1000", 4.7)).toBe(4);
    expect(resolveFreeWidgetLimit("standard_v2", 2.5)).toBe(2);
  });
});

// ── TIER_LIMITS sanity ─────────────────────────────────────────

describe("TIER_LIMITS table", () => {
  it("covers every known subscription tier", () => {
    const tiers: SubscriptionTier[] = [
      "free",
      "uplink",
      "uplink_pro",
      "uplink_ultimate",
      "super_user",
    ];
    for (const tier of tiers) {
      expect(TIER_LIMITS[tier]).toBeDefined();
    }
  });

  // Cross-language drift guard. api/internal/widgets/tier_limits.json is the shared
  // snapshot of the backend's DefaultTierLimits (api/internal/widgets/tier_limits.go);
  // a Go test pins the Go map to it and a myscrollr.com test pins the
  // pricing page's FALLBACK_LIMITS to it. This test closes the loop for
  // the desktop mirror. Infinity here corresponds to null on the wire.
  it("matches the shared snapshot api/internal/widgets/tier_limits.json exactly", () => {
    const toWire = (n: number) => (n === Infinity ? null : n);
    const wire = Object.fromEntries(
      Object.entries(TIER_LIMITS).map(([tier, l]) => [
        tier,
        {
          max_widgets: toWire(l.maxWidgets),
          symbols: toWire(l.maxSymbols),
        },
      ])
    );
    const live = Object.fromEntries(
      Object.entries(snapshot.tiers).map(([tier, t]) => [
        tier,
        {
          max_widgets: t.max_widgets,
          symbols: t.symbols,
        },
      ])
    );
    expect(wire).toEqual(live);
  });

  // The ticker-row caps left the mirror when the multi-row ticker was
  // removed. The backend still sends max_ticker_rows /
  // max_ticker_customization and nothing here reads them, so they are no
  // longer compared — same treatment the retired depth caps got.

  // The desktop mirror dropped the retired depth caps (REL-60). It may only
  // do that while the backend keeps sending them as "unlimited" — if a cap
  // ever comes back, this fires and the field has to be mirrored again.
  it("the retired depth caps are still null on every tier in the snapshot", () => {
    for (const [tier, t] of Object.entries(snapshot.tiers)) {
      for (const key of ["feeds", "custom_feeds", "leagues"] as const) {
        expect(t[key], `${tier}.${key}`).toBeNull();
      }
    }
  });

  it("super_user matches or exceeds every other tier on every numeric key", () => {
    const keys = ["maxWidgets", "maxSymbols"] as const;
    const tiers: SubscriptionTier[] = ["free", "uplink", "uplink_pro", "uplink_ultimate"];
    for (const key of keys) {
      const superVal = TIER_LIMITS.super_user[key];
      for (const tier of tiers) {
        const tierVal = TIER_LIMITS[tier][key];
        expect(superVal >= tierVal).toBe(true);
      }
    }
  });
});

// ── pagesRoomLine ──────────────────────────────────────────────

describe("pagesRoomLine", () => {
  const labels: Record<SubscriptionTier, string> = {
    free: "Free",
    uplink: "Uplink",
    uplink_pro: "Uplink Pro",
    uplink_ultimate: "Uplink Ultimate",
    super_user: "Super User",
  };

  it("uses singular copy for one page and leaves Uplink unlimited", () => {
    expect(pagesRoomLine("free", labels, 1)).toBe("Your bar has room for 1 page on Free · Uplink fits unlimited");
    expect(pagesRoomLine("free", labels, 3)).toContain("3 pages on Free");
    expect(pagesRoomLine("uplink", labels, 1)).toBe("Your bar has no page limit on Uplink");
  });

  it.each<[SubscriptionTier, string]>([
    ["free", "Your bar has room for 3 pages on Free · Uplink fits unlimited"],
    ["uplink", "Your bar has no page limit on Uplink"],
    ["uplink_pro", "Your bar has no page limit on Uplink Pro"],
    ["uplink_ultimate", "Your bar has no page limit on Uplink Ultimate"],
    ["super_user", "Your bar has no page limit on Super User"],
  ])("%s", (tier, expected) => {
    expect(pagesRoomLine(tier, labels)).toBe(expected);
  });
});
