/**
 * Scrollr Uplink — the in-app plan page (Direction 1A, "Live Upgrade Lab").
 *
 * One place every in-app Upgrade lands: the sidebar, Settings → Profile,
 * the Catalog modal's "Compare", the display gates and Billing help.
 *
 *   - header: the account's real state ("Your bar is at 3/3 Free pages ·
 *     2 displays connected") and a plan pill;
 *   - left: what Uplink unlocks;
 *   - right: the billing card. Free, cardless-trial and canceled accounts
 *     pick Annual or Monthly and start the trial or pay; paying members
 *     see their membership and the Stripe portal instead.
 *
 * No backend of its own: the trial, the 1-click checkout and the portal are
 * the same calls the rest of the app makes (lib/upgrade.ts), and a purchase
 * unlocks live through the shell's entitlement checks.
 */
import { useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { toast } from "sonner";
import clsx from "clsx";
import { Infinity as InfinityIcon, LayoutGrid, LifeBuoy, ListPlus, MonitorSmartphone } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import PageLayout from "../components/layout/PageLayout";
import RouteError from "../components/RouteError";
import { useMonitors } from "../components/settings/MonitorMap";
import { useSlotUsage } from "../components/SlotMeter";
import {
  STATUS_CONFIG,
  formatAmount,
  formatDate,
} from "../components/settings/pages/ProfilePlanPage";
import { useShell } from "../shell-context";
import { ApiError } from "../api/client";
import { resolveFreeWidgetLimit, TIER_LIMITS } from "../tierLimits";
import {
  UNLIMITED_PRICE,
  openBillingPortal,
  openCheckout,
  planPill,
  planPrice,
  startTrial,
  trialDaysRemaining,
  uplinkState,
} from "../lib/upgrade";
import type { CheckoutPlan } from "../lib/upgrade";
import type { SubscriptionInfo } from "../api/client";
import type { SubscriptionTier } from "../auth";

export const Route = createFileRoute("/uplink")({
  component: UplinkPage,
  errorComponent: RouteError,
});

const PRIMARY =
  "flex w-full cursor-pointer items-center justify-center rounded-lg bg-accent px-4 py-2.5 text-ui-body font-semibold text-surface hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-60";
const SECONDARY =
  "flex w-full cursor-pointer items-center justify-center rounded-lg border border-edge bg-surface-raised px-4 py-2.5 text-ui-body font-semibold text-fg hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-60";
const CAPTION = "text-center text-ui-chip text-fg-4";

const UNLOCKS: { icon: LucideIcon; title: string; body: string }[] = [
  {
    icon: LayoutGrid,
    title: "Fill This Display",
    body: "Turn a spare monitor or wall screen into a full-screen, multi-row live grid.",
  },
  {
    icon: MonitorSmartphone,
    title: "Every monitor",
    body: "Run synced tickers across all your displays at once, not just one screen.",
  },
  {
    icon: ListPlus,
    title: `${TIER_LIMITS.uplink_ultimate.maxSymbols} symbols / watchlist`,
    body: `5× deeper Stocks and Crypto watchlists (vs ${TIER_LIMITS.free.maxSymbols} on Free).`,
  },
  {
    icon: LifeBuoy,
    title: "Priority support & early builds",
    body: "Talk to the developer directly, and get beta builds and new widgets first.",
  },
];

function UplinkPage() {
  const { tier, subscriptionInfo: sub, authenticated, refreshEntitlement, planCohort, freeWidgetLimit } = useShell();
  const freePages = resolveFreeWidgetLimit(planCohort, freeWidgetLimit);
  const slots = useSlotUsage();
  const displays = useMonitors().length;
  const state = uplinkState(tier, sub);

  const status = (
    <>
      {slots.finite ? (
        <>
          Your bar is at{" "}
          <strong className="font-semibold text-fg">
            {slots.used}/{slots.max} Free page{slots.max === 1 ? "" : "s"}
          </strong>
        </>
      ) : (
        <>
          <strong className="font-semibold text-fg">
            {slots.used} widget{slots.used === 1 ? "" : "s"}
          </strong>{" "}
          on your bar, no page limit
        </>
      )}
      {displays > 1 && (
        <>
          {" · "}
          <strong className="font-semibold text-fg">{displays} displays</strong> connected
        </>
      )}
    </>
  );

  return (
    <PageLayout title="Scrollr Uplink" width="wide">
      <div className="@container">
        <header className="mb-5 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-xl leading-tight font-bold text-fg">
              {state === "member" ? "Your Scrollr Uplink" : "Upgrade to Scrollr Uplink"}
            </h1>
            <p data-testid="uplink-status" className="mt-1 text-ui-body text-fg-3">
              {status}
            </p>
          </div>
          <span className="mt-1 shrink-0 rounded-md border border-accent/40 bg-accent/10 px-2.5 py-1 font-mono text-ui-chip font-bold tracking-wider text-accent uppercase">
            {planPill(tier, sub)}
          </span>
        </header>

        <div className="grid gap-4 @2xl:grid-cols-[minmax(0,1fr)_300px] @2xl:items-start">
          <section aria-label="What Scrollr Uplink unlocks" className="flex flex-col gap-3">
            <div className="rounded-lg border border-accent/40 bg-accent/8 p-4">
              <h2 className="flex items-center gap-2 text-ui-title font-semibold text-fg">
                <InfinityIcon size={18} className="text-accent" aria-hidden />
                Unlimited widget pages
              </h2>
              <p className="mt-1 text-ui-meta text-fg-3">
                Run every sport, stock, crypto and news widget together without swapping slots.
                {slots.used > 0 &&
                  ` Keep your ${slots.used} widget${slots.used === 1 ? "" : "s"} and add as many more as you like.`}
              </p>
            </div>
            <ul className="grid gap-3 @md:grid-cols-2">
              {UNLOCKS.map(({ icon: Icon, title, body }) => (
                <li key={title} className="rounded-lg border border-edge bg-surface-2 p-4">
                  <h3 className="flex items-center gap-2 text-ui-body font-semibold text-fg">
                    <Icon size={16} className="shrink-0 text-accent" aria-hidden />
                    {title}
                  </h3>
                  <p className="mt-1 text-ui-meta text-fg-3">{body}</p>
                </li>
              ))}
            </ul>
          </section>

          <aside className="@2xl:sticky @2xl:top-0">
            {state === "member" ? (
              <MembershipCard tier={tier} sub={sub} />
            ) : (
              <BuyCard
                state={state}
                sub={sub}
                authenticated={authenticated}
                trialEligible={authenticated && sub?.trial_eligible === true}
                refreshEntitlement={refreshEntitlement}
              />
            )}
          </aside>
        </div>

        <p className="mt-6 border-t border-edge/60 pt-4 text-ui-meta text-fg-4">
          Free always includes {freePages} page{freePages === 1 ? "" : "s"}
          {planCohort === "founding_1000" && " (Founding 1,000)"}, {TIER_LIMITS.free.maxSymbols}{" "}
          symbols, Clock, Weather, all themes and pinning.
        </p>
      </div>
    </PageLayout>
  );
}

// ── Buy card (Free, cardless trial, canceled) ──────────────────

function BuyCard({
  state,
  sub,
  authenticated,
  trialEligible,
  refreshEntitlement,
}: {
  state: "free" | "cardless" | "canceled";
  sub: SubscriptionInfo | null;
  authenticated: boolean;
  trialEligible: boolean;
  refreshEntitlement?: () => Promise<boolean>;
}) {
  const [plan, setPlan] = useState<CheckoutPlan>("annual");
  const [busy, setBusy] = useState<"trial" | "checkout" | null>(null);
  // The server can still refuse a trial the subscription said was open, or
  // start it while the follow-up token refresh fails — either way, never
  // re-enable the trial button once consumed.
  const [trialRefused, setTrialRefused] = useState(false);
  const [trialStarted, setTrialStarted] = useState(false);
  const annualRef = useRef<HTMLButtonElement>(null);
  const monthlyRef = useRef<HTMLButtonElement>(null);
  const offerTrial = state === "free" && trialEligible && !trialRefused && !trialStarted;
  const upgradeLabel = `Upgrade to Scrollr Uplink — ${planPrice(plan)}`;

  const run = (kind: "trial" | "checkout", fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind);
    void fn().finally(() => setBusy(null));
  };

  const trial = async () => {
    try {
      await startTrial();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setTrialRefused(true);
        toast.error("Your free trial has already been used.");
      } else {
        toast.error("Couldn't start your trial. Try again in a moment.");
      }
      return;
    }
    setTrialStarted(true);
    // The shell announces the unlock once the new tier is in the token.
    const refreshed = (await refreshEntitlement?.().catch(() => false)) ?? false;
    if (!refreshed) toast("Your trial has started. Scrollr Uplink turns on here in a moment.");
  };

  const checkout = async () => {
    const via = await openCheckout(plan, authenticated);
    if (via === "failed") {
      toast.error("Couldn't open your browser. Try again in a moment.");
      return;
    }
    toast(via === "checkout"
      ? "Checkout opened in your browser. Scrollr Uplink turns on here as soon as you pay."
      : "Plans opened in your browser.");
  };

  const selectWithKey = (next: CheckoutPlan) => {
    setPlan(next);
    (next === "annual" ? annualRef : monthlyRef).current?.focus();
  };

  const days = sub?.trial_end ? trialDaysRemaining(sub.trial_end) : null;

  return (
    <div className="rounded-lg border border-edge bg-surface-2 p-4">
      <p id="uplink-billing" className="mb-2 font-mono text-ui-chip tracking-wider text-fg-4 uppercase">
        Choose billing
      </p>
      <div role="radiogroup" aria-labelledby="uplink-billing" className="flex flex-col gap-2">
        <PlanOption
          buttonRef={annualRef}
          selected={plan === "annual"}
          onSelect={() => setPlan("annual")}
          onArrow={() => selectWithKey("monthly")}
          name="Annual"
          badge={`Save ${UNLIMITED_PRICE.annualSaving}`}
          detail={`${UNLIMITED_PRICE.annual.split("/")[0]} billed yearly`}
          price={UNLIMITED_PRICE.annualPerMonth}
        />
        <PlanOption
          buttonRef={monthlyRef}
          selected={plan === "monthly"}
          onSelect={() => setPlan("monthly")}
          onArrow={() => selectWithKey("annual")}
          name="Monthly"
          detail="Cancel anytime"
          price={UNLIMITED_PRICE.monthly}
        />
      </div>

      {state === "cardless" && (
        <p role="status" className="mt-3 rounded-lg border border-info/30 bg-info/10 px-3 py-2 text-ui-meta text-info">
          {days === null ? "Trial running" : `${days} day${days === 1 ? "" : "s"} remaining`} · no card on file
        </p>
      )}

      <div className="mt-4 flex flex-col gap-2">
        {offerTrial ? (
          <>
            <button type="button" className={PRIMARY} disabled={busy !== null} onClick={() => run("trial", trial)}>
              {busy === "trial" ? "Starting your trial…" : "Start 14-day free trial (no card)"}
            </button>
            <p className={CAPTION}>Unlocks right now. Ends cleanly on its own.</p>
            <button type="button" className={SECONDARY} disabled={busy !== null} onClick={() => run("checkout", checkout)}>
              {busy === "checkout" ? "Opening checkout…" : `Or buy now — ${planPrice(plan)} via Stripe`}
            </button>
          </>
        ) : (
          <button type="button" className={PRIMARY} disabled={busy !== null} onClick={() => run("checkout", checkout)}>
            {busy === "checkout" ? "Opening checkout…" : upgradeLabel}
          </button>
        )}
        <p className={CAPTION}>Unlocks live in this app as soon as you pay — no restart needed.</p>
      </div>
    </div>
  );
}

function PlanOption({
  buttonRef,
  selected,
  onSelect,
  onArrow,
  name,
  badge,
  detail,
  price,
}: {
  buttonRef: React.RefObject<HTMLButtonElement | null>;
  selected: boolean;
  onSelect: () => void;
  onArrow: () => void;
  name: string;
  badge?: string;
  detail: string;
  price: string;
}) {
  const [amount, unit] = price.split("/");
  return (
    <button
      ref={buttonRef}
      type="button"
      role="radio"
      aria-checked={selected}
      tabIndex={selected ? 0 : -1}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (
          e.key === "ArrowDown" ||
          e.key === "ArrowUp" ||
          e.key === "ArrowLeft" ||
          e.key === "ArrowRight"
        ) {
          e.preventDefault();
          onArrow();
        }
      }}
      className={clsx(
        "flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg border px-3.5 py-3 text-left",
        selected ? "border-accent bg-accent/8" : "border-edge bg-surface hover:bg-surface-hover",
      )}
    >
      <span className="min-w-0">
        <span className="flex items-center gap-2 text-ui-body font-semibold text-fg">
          {name}
          {badge && (
            <span className="rounded bg-accent px-1.5 py-px font-mono text-ui-chip font-bold text-surface uppercase">
              {badge}
            </span>
          )}
        </span>
        <span className="block font-mono text-ui-chip text-fg-4">{detail}</span>
      </span>
      <span className="shrink-0 text-ui-title font-bold text-fg tabular-nums">
        {amount}
        <span className="text-ui-chip font-normal text-fg-4">/{unit}</span>
      </span>
    </button>
  );
}

// ── Membership card (already paying) ──────────────────────────

function MembershipCard({ tier, sub }: { tier: SubscriptionTier; sub: SubscriptionInfo | null }) {
  const [opening, setOpening] = useState(false);
  const status = sub?.status ?? "none";
  const cfg =
    tier === "super_user"
      ? { label: "Super User", color: "text-accent", bg: "bg-accent/10" }
      : sub?.lifetime
        ? { label: "Lifetime", color: "text-success", bg: "bg-success/10" }
        : sub === null
          ? STATUS_CONFIG.active
          : (STATUS_CONFIG[status] ?? STATUS_CONFIG.active);
  const pastDue = status === "past_due";
  // Lifetime and staff have nothing billed to manage.
  const hasPortal = tier !== "super_user" && !sub?.lifetime && sub !== null && status !== "none";

  const rows: [string, string][] = [];
  if (sub?.lifetime) rows.push(["Billing", "Lifetime access"]);
  else if (sub?.amount && sub.currency) {
    const per = sub.interval === "month" ? "/mo" : sub.interval === "year" ? "/yr" : "";
    rows.push(["Billing", `${formatAmount(sub.amount, sub.currency)}${per}`]);
  }
  if (status === "active" && sub?.current_period_end && !sub.lifetime) {
    rows.push(["Renews", formatDate(sub.current_period_end)]);
  }
  if (status === "trialing" && sub?.trial_end) {
    rows.push(["Trial ends", formatDate(new Date(sub.trial_end * 1000).toISOString())]);
  }
  if (status === "canceling" && sub?.current_period_end) {
    rows.push(["Access until", formatDate(sub.current_period_end)]);
  }

  const portal = async () => {
    if (opening) return;
    setOpening(true);
    try {
      await openBillingPortal();
    } catch {
      toast.error("Couldn't open the billing portal. Try again in a moment.");
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="rounded-lg border border-edge bg-surface-2 p-4">
      <div className="flex items-center justify-between gap-3">
        <p className="font-mono text-ui-chip tracking-wider text-fg-4 uppercase">Membership</p>
        <span className={clsx("rounded-full px-2 py-0.5 text-ui-chip font-semibold tracking-wide uppercase", cfg.color, cfg.bg)}>
          {cfg.label}
        </span>
      </div>
      {rows.length > 0 && (
        <dl className="mt-3 flex flex-col gap-1.5">
          {rows.map(([k, v]) => (
            <div key={k} className="flex justify-between gap-3 text-ui-meta">
              <dt className="text-fg-3">{k}</dt>
              <dd className="text-fg-2 tabular-nums">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {pastDue && (
        <p className="mt-3 text-ui-meta text-error">Your last payment failed. Update your card to keep your plan.</p>
      )}
      {hasPortal && (
        <button
          type="button"
          className={clsx(pastDue ? PRIMARY : SECONDARY, "mt-4")}
          disabled={opening}
          onClick={() => void portal()}
        >
          {opening ? "Opening…" : pastDue ? "Update payment method" : "Manage subscription"}
        </button>
      )}
    </div>
  );
}
