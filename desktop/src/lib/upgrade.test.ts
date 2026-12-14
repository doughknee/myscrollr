import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  authFetch: vi.fn(),
  openExternal: vi.fn(async () => {}),
}));
vi.mock("../api/client", () => ({ authFetch: m.authFetch }));
vi.mock("./openExternal", () => ({ openExternal: m.openExternal }));

import {
  UPGRADE_URL,
  expectedTier,
  isEntitlementEvent,
  openCheckout,
  resetUpgradeWatch,
  tokenGrantsExpectedTier,
  upgradeWatchActive,
} from "./upgrade";
import type { SubscriptionInfo } from "../api/client";

beforeEach(() => {
  m.authFetch.mockReset();
  m.openExternal.mockClear();
  resetUpgradeWatch();
});

describe("openCheckout", () => {
  it("opens the account's Stripe checkout", async () => {
    m.authFetch.mockResolvedValue({ url: "https://checkout.stripe.com/c/pay/cs_1" });
    await expect(openCheckout("monthly")).resolves.toBe("checkout");
    expect(m.authFetch).toHaveBeenCalledWith(
      "/users/me/subscription/desktop-checkout",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ plan: "monthly" }) }),
    );
    expect(m.openExternal).toHaveBeenCalledWith("https://checkout.stripe.com/c/pay/cs_1");
    expect(upgradeWatchActive()).toBe(true);
  });

  it("falls back to the website when the endpoint fails", async () => {
    m.authFetch.mockRejectedValue(new Error("503"));
    await expect(openCheckout()).resolves.toBe("website");
    expect(m.openExternal).toHaveBeenCalledWith(UPGRADE_URL);
  });

  it("never opens a non-https URL from the response", async () => {
    m.authFetch.mockResolvedValue({ url: "javascript:alert(1)" });
    await expect(openCheckout()).resolves.toBe("website");
    expect(m.openExternal).toHaveBeenCalledWith(UPGRADE_URL);
  });

  it("signed out goes straight to the website", async () => {
    await expect(openCheckout("annual", false)).resolves.toBe("website");
    expect(m.authFetch).not.toHaveBeenCalled();
    expect(m.openExternal).toHaveBeenCalledWith(UPGRADE_URL);
  });

  it("the focus watch lasts half an hour", async () => {
    expect(upgradeWatchActive()).toBe(false);
    m.authFetch.mockResolvedValue({ url: "https://checkout.stripe.com/x" });
    await openCheckout();
    expect(upgradeWatchActive(Date.now() + 29 * 60_000)).toBe(true);
    expect(upgradeWatchActive(Date.now() + 31 * 60_000)).toBe(false);
  });
});

describe("expectedTier", () => {
  const sub = (plan: string, status: SubscriptionInfo["status"], lifetime = false): SubscriptionInfo => ({
    plan, status, lifetime, had_prior_sub: false,
  });
  it.each([
    [sub("free", "none"), "free"],
    [sub("free", "trialing"), "uplink_ultimate"], // the cardless trial
    [sub("annual", "active"), "uplink_ultimate"],
    [sub("monthly", "canceling"), "uplink_ultimate"],
    [sub("ultimate_monthly", "active"), "uplink_ultimate"], // legacy
    [sub("pro_annual", "past_due"), "uplink_ultimate"], // legacy
    [sub("lifetime", "active", true), "uplink_ultimate"],
  ])("%o → %s", (s, tier) => {
    expect(expectedTier(s)).toBe(tier);
  });
});

describe("isEntitlementEvent", () => {
  it("matches core's entitlement record only", () => {
    expect(isEntitlementEvent({ data: [{ action: "update", record: {}, metadata: { table_name: "entitlement" } }] })).toBe(true);
    expect(isEntitlementEvent({ data: [{ metadata: { table_name: "user_widgets" } }] })).toBe(false);
    expect(isEntitlementEvent({ data: [null] })).toBe(false);
    expect(isEntitlementEvent(null)).toBe(false);
    expect(isEntitlementEvent({})).toBe(false);
  });
});

describe("tokenGrantsExpectedTier", () => {
  // An unsigned JWT is enough: only the payload's roles are read.
  const jwt = (roles: string[]) =>
    `h.${btoa(JSON.stringify({ roles })).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}.s`;
  const trial: SubscriptionInfo = { plan: "free", status: "trialing", lifetime: false, had_prior_sub: true, cardless_trial: true };
  const paid: SubscriptionInfo = { plan: "annual", status: "active", lifetime: false, had_prior_sub: true };

  it("accepts a refreshed token carrying the new tier", () => {
    expect(tokenGrantsExpectedTier(jwt(["uplink_ultimate"]), trial)).toBe(true);
    expect(tokenGrantsExpectedTier(jwt(["uplink_ultimate"]), paid)).toBe(true);
  });

  it("rejects a refreshed token that still carries free, and a failed refresh", () => {
    expect(tokenGrantsExpectedTier(jwt([]), trial)).toBe(false);
    expect(tokenGrantsExpectedTier(jwt([]), paid)).toBe(false);
    expect(tokenGrantsExpectedTier(null, paid)).toBe(false);
  });
});
