import { useContext, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Settings, Sparkles } from "lucide-react";
import clsx from "clsx";
import { openExternal } from "../../lib/openExternal";
import { toast } from "sonner";
import { isAuthenticated } from "../../auth";
import { authFetch } from "../../api/client";
import Disclosure from "./Disclosure";
import { BILLING_FAQ } from "./support-content";
import { ShellContext } from "../../shell-context";

export default function BillingHelpSection() {
  const [expandedIndex, setExpandedIndex] = useState<number | null>(null);
  const [portalLoading, setPortalLoading] = useState(false);
  const navigate = useNavigate();
  const authenticated = isAuthenticated();
  // The Stripe portal only has something to show for a Stripe subscription:
  // not for Free, not for Lifetime, and not for the cardless trial.
  const sub = useContext(ShellContext)?.subscriptionInfo ?? null;
  const cardlessTrial = sub?.cardless_trial === true;
  const isLifetime = sub?.lifetime === true;
  const hasStripeSub = sub !== null && sub.plan !== "free" && !cardlessTrial && !isLifetime;

  async function handleManageSubscription() {
    setPortalLoading(true);
    try {
      const res = await authFetch<{ url: string }>(
        "/users/me/subscription/portal",
        { method: "POST" },
      );
      await openExternal(res.url);
    } catch (err) {
      toast.error("Failed to open subscription portal", {
        description: (err as Error).message,
      });
    } finally {
      setPortalLoading(false);
    }
  }

  // The plans live in the app now: both intervals, the trial, live unlock.
  function handleViewPlans() {
    void navigate({ to: "/uplink" });
  }

  function toggleFaq(index: number) {
    setExpandedIndex((prev) => (prev === index ? null : index));
  }

  return (
    <div className="space-y-5">
      {/* Quick Actions */}
      <div className="grid grid-cols-2 gap-3">
        {/* Manage Subscription */}
        {authenticated && hasStripeSub ? (
          <button
            onClick={handleManageSubscription}
            disabled={portalLoading}
            className="flex items-start gap-3 rounded-xl border border-edge/35 bg-base-150/35 p-4 text-left hover:bg-base-150/55 disabled:opacity-50 cursor-pointer"
          >
            <Settings size={18} className="mt-0.5 shrink-0 text-accent" />
            <div className="min-w-0">
              <p className="text-ui-body font-semibold">
                {portalLoading ? "Opening..." : "Manage Subscription"}
              </p>
              <p className="mt-0.5 text-ui-meta">
                Update payment, cancel, or change plan
              </p>
            </div>
          </button>
        ) : (
          <div className="flex items-start gap-3 rounded-xl border border-edge/35 bg-base-150/35 p-4">
            <Settings size={18} className="mt-0.5 shrink-0 text-fg-3" />
            <div className="min-w-0">
              <p className="text-ui-body font-semibold">
                {authenticated ? "No subscription to manage" : "Manage Subscription"}
              </p>
              <p className="mt-0.5 text-ui-meta">
                {!authenticated
                  ? "Sign in to manage your subscription"
                  : isLifetime
                    ? "Lifetime access — no recurring billing to manage"
                    : cardlessTrial
                      ? "Your 14-day trial needs no card and ends on its own"
                      : "Nothing is billed on Free"}
              </p>
            </div>
          </div>
        )}

        {/* View Plans */}
        <button
          onClick={handleViewPlans}
          className="flex items-start gap-3 rounded-xl border border-edge/35 bg-base-150/35 p-4 text-left hover:bg-base-150/55 cursor-pointer"
        >
          <Sparkles size={18} className="mt-0.5 shrink-0 text-accent" />
          <div className="min-w-0">
            <p className="text-ui-body font-semibold">View Plans</p>
            <p className="mt-0.5 text-ui-meta">Compare Free and Scrollr Uplink</p>
          </div>
        </button>
      </div>

      {/* Billing FAQ — wrapped in a single dense panel to match the
          FAQ section's chrome. */}
      <div>
        <p className="mb-3 text-ui-section">Common Questions</p>
        <div className="rounded-xl border border-edge/35 bg-base-150/35 overflow-hidden">
          {BILLING_FAQ.map((item, i) => (
            <div
              key={i}
              className={clsx(i > 0 && "border-t border-edge/35")}
            >
              <Disclosure
                open={expandedIndex === i}
                onToggle={() => toggleFaq(i)}
                className="justify-between"
                header={
                  <span className="text-ui-body font-medium">
                    {item.question}
                  </span>
                }
              >
                <p className="px-4 pb-4 pt-1 text-ui-meta">
                  {item.answer}
                </p>
              </Disclosure>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
