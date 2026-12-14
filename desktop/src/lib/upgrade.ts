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

/** Scrollr Uplink pricing as the app shows it. Stripe holds the real amounts. */
export const UNLIMITED_PRICE = {
  annual: "$59/yr",
  annualPerMonth: "$4.92/mo",
  monthly: "$6.99/mo",
  /** Annual against twelve months of monthly ($59 vs $83.88). */
  annualSaving: "30%",
} as const;

/** The plan's price as one button label reads it: "$59/yr" or "$6.99/mo". */
export function planPrice(plan: CheckoutPlan): string {
  return plan === "annual" ? UNLIMITED_PRICE.annual : UNLIMITED_PRICE.monthly;
}

export type CheckoutPlan = "annual" | "monthly";

const WATCH_MS = 30 * 60_000;
const SESSION_REUSE_MS = 15 * 60_000;
let checkoutOpenedAt = 0;
let cachedSession: { plan: CheckoutPlan; url: string; createdAt: number } | null = null;
let pendingSession: { plan: CheckoutPlan; promise: Promise<string | null> } | null = null;

/** True for half an hour after a checkout was opened from the app. */
export function upgradeWatchActive(now = Date.now()): boolean {
  return checkoutOpenedAt > 0 && now - checkoutOpenedAt < WATCH_MS;
}

/** Test hook. */
export function resetUpgradeWatch(): void {
  checkoutOpenedAt = 0;
  cachedSession = null;
  pendingSession = null;
}

async function fetchDesktopCheckoutUrl(plan: CheckoutPlan): Promise<string | null> {
  const now = Date.now();
  if (cachedSession && cachedSession.plan === plan && now - cachedSession.createdAt < SESSION_REUSE_MS) {
    return cachedSession.url;
  }
  if (pendingSession && pendingSession.plan === plan) {
    return pendingSession.promise;
  }
  const promise = authFetch<{ url?: string }>("/users/me/subscription/desktop-checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ plan }),
  })
    .then((res) => {
      // Only ever hand the browser an https URL from this response.
      if (typeof res?.url === "string" && res.url.startsWith("https://")) {
        cachedSession = { plan, url: res.url, createdAt: Date.now() };
        return res.url;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      if (pendingSession?.promise === promise) pendingSession = null;
    });
  pendingSession = { plan, promise };
  return promise;
}

/**
 * Open checkout for `plan`. Resolves to "checkout" when the browser got a
 * Stripe URL for this account, "website" when it fell back to the plan page,
 * or "failed" when the OS browser could not be launched.
 */
export async function openCheckout(
  plan: CheckoutPlan = "annual",
  authenticated = true,
): Promise<"checkout" | "website" | "failed"> {
  const fallbackUrl = `${UPGRADE_URL}?plan=${plan}`;
  let url = fallbackUrl;
  let isStripeSession = false;
  if (authenticated) {
    const sessionUrl = await fetchDesktopCheckoutUrl(plan);
    if (sessionUrl) {
      url = sessionUrl;
      isStripeSession = true;
    }
  }
  try {
    await openExternal(url);
  } catch {
    return "failed";
  }
  checkoutOpenedAt = Date.now();
  return isStripeSession ? "checkout" : "website";
}

/** Open the Stripe billing portal for a paid subscription. Throws on failure. */
export async function openBillingPortal(): Promise<void> {
  const { url } = await authFetch<{ url: string }>("/users/me/subscription/portal", {
    method: "POST",
  });
  await openExternal(url);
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

/** Whole days left in a trial ending at `trialEnd` (Unix seconds). */
export function trialDaysRemaining(trialEnd: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((trialEnd * 1000 - now) / 86_400_000));
}

/**
 * Where the account stands, for the page's one decision: can it buy?
 * Free, the cardless trial and a canceled plan can; anything Stripe bills
 * (active, Stripe trial, canceling, past due), Lifetime and staff cannot,
 * so they get the membership card and no second buy button.
 */
export function uplinkState(
  tier: SubscriptionTier,
  sub: SubscriptionInfo | null,
): "free" | "cardless" | "canceled" | "member" {
  if (tier === "super_user" || sub?.lifetime) return "member";
  if (sub?.cardless_trial) return "cardless";
  const status = sub?.status ?? "none";
  if (status === "active" || status === "trialing" || status === "canceling" || status === "past_due") {
    return "member";
  }
  if (status === "canceled") return "canceled";
  // A paid tier with no subscription loaded yet is still a member.
  return tier === "free" ? "free" : "member";
}

/** The plan pill: the account's state in two or three words. */
export function planPill(tier: SubscriptionTier, sub: SubscriptionInfo | null): string {
  if (tier === "super_user") return "Super User";
  if (sub?.lifetime) return "Lifetime";
  const days = sub?.trial_end ? trialDaysRemaining(sub.trial_end) : null;
  if (sub?.cardless_trial) {
    return days === null ? "14-day trial" : `14-day trial · ${days} day${days === 1 ? "" : "s"} left`;
  }
  switch (sub?.status) {
    case "trialing":
      return days === null ? "Trial" : `Trial · ${days} day${days === 1 ? "" : "s"} left`;
    case "past_due":
      return "Payment due";
    case "canceling":
      return "Canceling";
    case "active":
      return "Uplink active";
    case "canceled":
      return "Free plan";
  }
  return tier === "free" ? "Free plan" : "Uplink active";
}
