/**
 * The upgrade moment (v1.9.0, Direction 1B): a Free account at its page
 * limit asked for one more widget. Named after the widget they clicked, with
 * its real brand tile, so the choice reads as "keep what I have and add
 * this", not as a paywall.
 *
 *   - trial-eligible: start the cardless 14-day Uplink trial (and add the
 *     widget right away), or pay now, Annual or Monthly;
 *   - not eligible: pay, annual by default with a monthly toggle.
 *
 * Both offer the way out that costs nothing (replace a widget instead) and
 * the full plan page (Compare Free vs Uplink). Opened with no widget (a
 * generic Upgrade button) it reads the same, minus the name.
 */
import { useEffect, useRef, useState } from "react";
import { motion } from "motion/react";
import { ArrowRight, X } from "lucide-react";
import type { CatalogItem } from "../../marketplace";
import { UNLIMITED_PRICE } from "../../lib/upgrade";
import { LogoTile } from "./CatalogCard";
import type { CheckoutPlan } from "../../lib/upgrade";
import { backdropMotion, overlaySurfaceMotion } from "../../lib/motion";
import { Segmented } from "../widget-bar/Segmented";

const PRIMARY =
  "flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg bg-accent px-4 py-2.5 text-ui-meta font-semibold text-surface hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-60";
const SECONDARY =
  "flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg border border-edge bg-surface-raised px-4 py-2.5 text-ui-meta font-semibold text-fg hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-60";

const UNLOCKS = [
  "Unlimited widget pages",
  "50 symbols / watchlist",
  "Multi-monitor ticker",
  "Fill This Display grid",
];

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
  /** Open the full plan page. Omitted: no Compare link. */
  onComparePlans?: () => void;
}

export default function UpgradeModal({
  item,
  trialEligible,
  planLine,
  onClose,
  onTrial,
  onCheckout,
  onReplace,
  onComparePlans,
}: UpgradeModalProps) {
  const [plan, setPlan] = useState<CheckoutPlan>("annual");
  const [busy, setBusy] = useState<"trial" | "checkout" | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && busy === null) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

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
      ? `Upgrade to Uplink — ${UNLIMITED_PRICE.annual} (${UNLIMITED_PRICE.annualPerMonth})`
      : `Upgrade to Uplink — ${UNLIMITED_PRICE.monthly}`;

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
        onClick={() => {
          if (busy === null) onClose();
        }}
      />
      <motion.div
        ref={dialogRef}
        tabIndex={-1}
        variants={overlaySurfaceMotion}
        className="relative mx-6 w-full max-w-md rounded-xl border border-edge bg-surface-2 p-7 shadow-xl outline-none"
      >
        <button
          type="button"
          onClick={onClose}
          disabled={busy !== null}
          aria-label="Close"
          className="absolute top-3 right-3 cursor-pointer rounded-md p-1.5 text-fg-3 hover:bg-surface-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
        >
          <X size={16} />
        </button>

        <div className="flex items-start gap-3 pr-6">
          {item && <LogoTile item={item} size={40} radius="rounded-lg" />}
          <div className="min-w-0">
            <h2 id="upgrade-modal-title" className="text-lg leading-snug font-bold text-fg">
              {title}
            </h2>
            <p className="mt-1 text-ui-meta text-fg-3">{planLine}</p>
          </div>
        </div>

        <ul aria-label="Scrollr Uplink unlocks" className="mt-5 mb-5 grid grid-cols-2 gap-2">
          {UNLOCKS.map((u) => (
            <li
              key={u}
              className="flex items-center gap-2 rounded-lg border border-edge bg-surface px-3 py-2 text-ui-meta font-medium text-fg-2"
            >
              <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-hidden />
              {u}
            </li>
          ))}
        </ul>

        {trialEligible ? (
          <>
            <button
              type="button"
              className={PRIMARY}
              disabled={busy !== null}
              onClick={() => run("trial", onTrial)}
            >
              {busy === "trial"
                ? "Starting your trial…"
                : `Try Uplink free for 14 days${item ? ` — add ${item.name} now` : ""}`}
            </button>
            <p className="mt-2 mb-4 text-center text-ui-chip text-fg-4">
              No card needed.{item ? ` ${item.name} goes on your bar right away.` : ""}
            </p>
            <div className="grid grid-cols-2 gap-2">
              {(["annual", "monthly"] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  className={SECONDARY}
                  disabled={busy !== null}
                  onClick={() => {
                    setPlan(p);
                    run("checkout", () => onCheckout(p));
                  }}
                >
                  {busy === "checkout" && plan === p
                    ? "Opening checkout…"
                    : p === "annual"
                      ? `Buy Annual · ${UNLIMITED_PRICE.annual}`
                      : `Buy Monthly · ${UNLIMITED_PRICE.monthly}`}
                </button>
              ))}
            </div>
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
              Checkout opens in your browser. Uplink turns on here as soon as you pay.
            </p>
          </>
        )}

        <div className="mt-5 flex items-center justify-between gap-3 border-t border-edge/60 pt-4">
          <button
            type="button"
            onClick={onReplace}
            disabled={busy !== null}
            className="cursor-pointer text-ui-meta font-medium text-fg-3 hover:text-fg hover:underline disabled:cursor-not-allowed disabled:opacity-60"
          >
            Replace a widget instead
          </button>
          {onComparePlans && (
            <button
              type="button"
              onClick={onComparePlans}
              disabled={busy !== null}
              className="flex cursor-pointer items-center gap-1 text-ui-meta font-semibold text-accent hover:underline disabled:cursor-not-allowed disabled:opacity-60"
            >
              Compare Free vs Uplink <ArrowRight size={13} aria-hidden />
            </button>
          )}
        </div>
      </motion.div>
    </motion.div>
  );
}
