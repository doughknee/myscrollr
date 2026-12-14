/**
 * Upgrading from inside the app (v1.9.0).
 *
 * One place for every Upgrade button: ask core for a Stripe Checkout URL for
 * the signed-in account and open it, so nobody has to sign in again on the
 * website. Anything that goes wrong (signed out, the endpoint not live yet,
 * offline) opens the website's plan page instead: an Upgrade button never
 * does nothing.
 *
 * After a checkout opens, the main window re-checks the subscription every
 * time it regains focus for a while (`upgradeWatchActive`), and core also
 * pushes an `entitlement` SSE event when a purchase lands, so Unlimited
 * turns on without a restart.
 */
import { authFetch } from "../api/client";
import type { SubscriptionInfo } from "../api/client";
import { extractTierFromJwt } from "../auth";
import type { SubscriptionTier } from "../auth";
import { openExternal } from "./openExternal";

export const UPGRADE_URL = "https://myscrollr.com/uplink";

/** Unlimited pricing as the app shows it. Stripe holds the real amounts. */
export const UNLIMITED_PRICE = {
  annual: "$59/yr",
  annualPerMonth: "$4.92/mo",
  monthly: "$6.99/mo",
} as const;

export type CheckoutPlan = "annual" | "monthly";

const WATCH_MS = 30 * 60_000;
let checkoutOpenedAt = 0;

/** True for half an hour after a checkout was opened from the app. */
export function upgradeWatchActive(now = Date.now()): boolean {
  return checkoutOpenedAt > 0 && now - checkoutOpenedAt < WATCH_MS;
}

/** Test hook. */
export function resetUpgradeWatch(): void {
  checkoutOpenedAt = 0;
}

/**
 * Open checkout for `plan`. Resolves to "checkout" when the browser got a
 * Stripe URL for this account, "website" when it fell back to the plan page.
 */
export async function openCheckout(
  plan: CheckoutPlan = "annual",
  authenticated = true,
): Promise<"checkout" | "website"> {
  checkoutOpenedAt = Date.now();
  let url = UPGRADE_URL;
  if (authenticated) {
    try {
      const res = await authFetch<{ url?: string }>(
        "/users/me/subscription/desktop-checkout",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ plan }),
        },
      );
      // Only ever hand the browser an https URL from this response.
      if (typeof res?.url === "string" && res.url.startsWith("https://")) url = res.url;
    } catch {
      // Fall back to the website below.
    }
  }
  await openExternal(url).catch(() => {});
  return url === UPGRADE_URL ? "website" : "checkout";
}

/** Start the one-per-account 14-day cardless trial. Throws on refusal. */
export function startTrial(): Promise<{ trial_ends_at: string; tier: string }> {
  return authFetch("/users/me/trial/start", { method: "POST" });
}

/**
 * The tier the account's JWT should carry for this subscription. A
 * mismatch means the token predates a change and must be refreshed.
 */
export function expectedTier(sub: SubscriptionInfo): SubscriptionTier {
  if (sub.lifetime || sub.status === "trialing") return "uplink_ultimate";
  if (sub.plan === "free" || sub.status === "none") return "free";
  // Every paid plan, legacy ones included, grants Ultimate (tierForPlan in
  // api/internal/billing/stripe_webhook_decisions.go).
  return "uplink_ultimate";
}

/**
 * Whether a freshly refreshed token carries the tier the subscription
 * grants. Logto can hand back a token minted before the role change landed;
 * a new token still saying "free" is no upgrade, so nothing may announce
 * Unlimited or retry a capped add on it.
 */
export function tokenGrantsExpectedTier(token: string | null, sub: SubscriptionInfo): boolean {
  return token !== null && extractTierFromJwt(token) === expectedTier(sub);
}

/** True for core's `entitlement` SSE event (a purchase, cancel or trial). */
export function isEntitlementEvent(payload: unknown): boolean {
  const data = (payload as { data?: unknown } | null)?.data;
  return (
    Array.isArray(data) &&
    data.some(
      (r) => (r as { metadata?: { table_name?: string } } | null)?.metadata?.table_name === "entitlement",
    )
  );
}
