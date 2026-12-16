import { describe, it, expect } from "vitest";
import snapshot from "../../api/internal/widgets/tier_limits.json";
import {
  TIER_LIMITS,
  getMaxWidgets,
  pagesRoomLine,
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
