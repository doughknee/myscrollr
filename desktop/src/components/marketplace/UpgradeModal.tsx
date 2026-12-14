/**
 * The upgrade moment (v1.9.0): a Free account at its page limit asked for
 * one more widget. Named after the widget they clicked, so the choice reads
 * as "keep what I have and add this", not as a paywall.
 *
 *   - trial-eligible: start the cardless 14-day Unlimited trial (and add the
 *     widget right away), or pay now;
 *   - not eligible: pay, annual by default with a monthly toggle.
 *
 * Both offer the way out that costs nothing: replace a widget instead.
 * Opened with no widget (a generic Upgrade button) it reads the same,
 * minus the name.
 */
import { useEffect, useState } from "react";
import { motion } from "motion/react";
import { X } from "lucide-react";
import type { CatalogItem } from "../../marketplace";
import { UNLIMITED_PRICE } from "../../lib/upgrade";
import type { CheckoutPlan } from "../../lib/upgrade";
import { backdropMotion, overlaySurfaceMotion } from "../../lib/motion";
import { Segmented } from "../widget-bar/Segmented";

const PRIMARY =
  "flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg bg-accent px-4 py-2.5 text-ui-meta font-semibold text-surface hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-60";
const SECONDARY =
  "flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border border-edge bg-surface-raised px-4 py-2.5 text-ui-meta font-semibold text-fg hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-60";

export interface UpgradeModalProps {
  /** The widget they tried to add; null for a generic Upgrade button. */
  item: CatalogItem | null;
  /** The account may start the cardless trial. */
  trialEligible: boolean;
  /** "Your bar has room for 3 pages on Free · …" */
  planLine: string;
  onClose: () => void;
  /** Start the trial (and add `item`). Rejects when it could not start. */
  onTrial: () => Promise<void>;
  onCheckout: (plan: CheckoutPlan) => Promise<void>;
  onReplace: () => void;
}

export default function UpgradeModal({
  item,
  trialEligible,
  planLine,
  onClose,
  onTrial,
  onCheckout,
  onReplace,
}: UpgradeModalProps) {
  const [plan, setPlan] = useState<CheckoutPlan>("annual");
  const [busy, setBusy] = useState<"trial" | "checkout" | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const run = (kind: "trial" | "checkout", fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind);
    void fn().finally(() => setBusy(null));
  };

  const title = item
    ? `Keep your current widgets — add ${item.name} too`
    : "Keep your current widgets — add as many as you like";
  const payLabel =
    plan === "annual"
      ? `Upgrade now — ${UNLIMITED_PRICE.annual} (${UNLIMITED_PRICE.annualPerMonth})`
      : `Upgrade now — ${UNLIMITED_PRICE.monthly}`;

  return (
    <motion.div
      role="dialog"
      aria-modal="true"
      aria-labelledby="upgrade-modal-title"
      initial="hidden"
      animate="visible"
      exit="exit"
      className="fixed inset-0 z-50 flex items-center justify-center"
    >
      <motion.div
        variants={backdropMotion}
        className="absolute inset-0 bg-surface/80 backdrop-blur-sm"
        onClick={onClose}
      />
      <motion.div
        variants={overlaySurfaceMotion}
        className="relative mx-6 w-full max-w-md rounded-xl border border-edge bg-surface-2 p-7 shadow-xl"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="absolute top-3 right-3 cursor-pointer rounded-md p-1.5 text-fg-3 hover:bg-surface-hover hover:text-fg"
        >
          <X size={16} />
        </button>

        {item && (
          <div
            className="mb-4 h-1.5 w-12 rounded-full"
            style={{ backgroundColor: item.hex }}
            aria-hidden="true"
          />
        )}
        <h2 id="upgrade-modal-title" className="pr-6 text-lg leading-snug font-bold text-fg">
          {title}
        </h2>
        <p className="mt-1.5 mb-6 text-ui-meta text-fg-3">{planLine}</p>

        {trialEligible ? (
          <>
            <button
              type="button"
              className={PRIMARY}
              disabled={busy !== null}
              onClick={() => run("trial", onTrial)}
            >
              {busy === "trial" ? "Starting your trial…" : "Try Unlimited free for 14 days"}
            </button>
            <p className="mt-2 mb-4 text-center text-ui-chip text-fg-4">
              No card needed.{item ? ` ${item.name} goes on your bar right away.` : ""}
            </p>
            <button
              type="button"
              className={SECONDARY}
              disabled={busy !== null}
              onClick={() => run("checkout", () => onCheckout("annual"))}
            >
              {busy === "checkout"
                ? "Opening checkout…"
                : `Upgrade now — ${UNLIMITED_PRICE.annual} (${UNLIMITED_PRICE.annualPerMonth})`}
            </button>
          </>
        ) : (
          <>
            <div className="mb-3 flex justify-center">
              <Segmented<CheckoutPlan>
                ariaLabel="Billing"
                value={plan}
                onChange={setPlan}
                options={[
                  { value: "annual", label: `Annual · ${UNLIMITED_PRICE.annual}` },
                  { value: "monthly", label: `Monthly · ${UNLIMITED_PRICE.monthly}` },
                ]}
              />
            </div>
            <button
              type="button"
              className={PRIMARY}
              disabled={busy !== null}
              onClick={() => run("checkout", () => onCheckout(plan))}
            >
              {busy === "checkout" ? "Opening checkout…" : payLabel}
            </button>
            <p className="mt-2 text-center text-ui-chip text-fg-4">
              Checkout opens in your browser. Unlimited turns on here as soon as you pay.
            </p>
          </>
        )}

        <button
          type="button"
          onClick={onReplace}
          className="mx-auto mt-5 block cursor-pointer text-ui-meta font-medium text-fg-3 hover:text-fg hover:underline"
        >
          Replace a widget instead
        </button>
      </motion.div>
    </motion.div>
  );
}
