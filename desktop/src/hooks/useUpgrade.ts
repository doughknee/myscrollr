/**
 * One-click Scrollr Uplink for an inline Upgrade button (v1.9.0): starts the
 * cardless trial when the account may still take it, else opens the Uplink
 * plan page (both intervals), or checkout when there is no shell to navigate.
 * Reads the shell context without requiring it, so a settings page rendered
 * on its own (tests) still works: it just reads as Free and signed out.
 */
import { useCallback, useContext, useRef } from "react";
import { toast } from "sonner";
import { ShellContext } from "../shell-context";
import { openCheckout, startTrial } from "../lib/upgrade";
import type { SubscriptionTier } from "../auth";

export interface UpgradeAction {
  tier: SubscriptionTier;
  trialEligible: boolean;
  /** Button text: the trial when eligible, else Upgrade. */
  label: string;
  upgrade: () => Promise<void>;
  /** Open the Scrollr Uplink plan page; absent outside the app shell. */
  seePlans?: () => void;
}

export function useUpgrade(): UpgradeAction {
  const shell = useContext(ShellContext);
  const authenticated = shell?.authenticated ?? false;
  const trialEligible = authenticated && shell?.subscriptionInfo?.trial_eligible === true;
  const refresh = shell?.refreshEntitlement;
  const seePlans = shell?.onNavigateToUplink;
  const inFlightRef = useRef(false);

  const upgrade = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      if (trialEligible) {
        let started = false;
        try {
          await startTrial();
          started = true;
        } catch {
          // Refused or offline: checkout is still a way forward.
        }
        if (started) {
          // A failed refresh is retried by the shell's focus/poll checks.
          const refreshed = (await refresh?.().catch(() => false)) ?? false;
          if (!refreshed) {
            toast("Your trial has started. Scrollr Uplink turns on here in a moment.");
          }
          return;
        }
      }
      if (seePlans) {
        seePlans();
        return;
      }
      const via = await openCheckout("annual", authenticated);
      if (via === "failed") {
        toast.error("Couldn't open your browser. Try again in a moment.");
        return;
      }
      toast(via === "checkout"
        ? "Checkout opened in your browser. Scrollr Uplink turns on here as soon as you pay."
        : "Plans opened in your browser.");
    } finally {
      inFlightRef.current = false;
    }
  }, [trialEligible, authenticated, refresh, seePlans]);

  return {
    tier: shell?.tier ?? "free",
    trialEligible,
    label: trialEligible ? "Try free for 14 days" : "Upgrade",
    upgrade,
    seePlans,
  };
}
