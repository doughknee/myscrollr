import { useId, useLayoutEffect, useRef, useState } from "react";
import clsx from "clsx";
import { X } from "lucide-react";
import { motion } from "motion/react";
import { overlaySurfaceMotion } from "../lib/motion";
import { resolveFreeWidgetLimit } from "../tierLimits";
import type { PlanCohort } from "../api/client";

export interface FoundingDowngradeModalProps {
  open: boolean;
  planCohort: PlanCohort;
  freeWidgetLimit: number;
  activeWidgets: Array<{ id: string; name: string; category?: string }>;
  busy?: boolean;
  error?: string | null;
  onConfirmKeep: (keepIds: Array<string>) => void;
  onResubscribe: () => void;
  onClose?: () => void;
}

export default function FoundingDowngradeModal({
  open,
  planCohort,
  freeWidgetLimit,
  activeWidgets,
  busy = false,
  error,
  onConfirmKeep,
  onResubscribe,
  onClose,
}: FoundingDowngradeModalProps) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const limit = resolveFreeWidgetLimit(planCohort, freeWidgetLimit);
  const visible = open && activeWidgets.length > limit;

  // A dashboard refresh can remove a selection or change the allowance.
  // Forget dropped choices even if that widget later returns.
  const selected = visible
    ? picked.filter((id) => activeWidgets.some((widget) => widget.id === id)).slice(0, limit)
    : [];
  if (selected.length !== picked.length) setPicked(selected);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!visible || !dialog) return;
    const previous = document.activeElement;
    // The native top layer keeps the shell inert and contains Tab navigation.
    dialog.showModal();
    dialog.querySelector<HTMLInputElement>("input:enabled")?.focus();
    return () => {
      dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [visible]);

  if (!visible) return null;

  const title = planCohort === "founding_1000"
    ? `As a Founding 1,000 member, choose ${limit} widgets to keep active`
    : `Choose ${limit} widget${limit === 1 ? "" : "s"} to keep active`;

  function toggle(id: string) {
    if (selected.includes(id)) setPicked(selected.filter((other) => other !== id));
    else if (limit === 1) setPicked([id]);
    else if (selected.length < limit) setPicked([...selected, id]);
  }

  return (
    <motion.dialog
      ref={dialogRef}
      role="dialog"
      tabIndex={-1}
      data-blocks-shortcuts="true"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        // Keep Escape from also navigating the route behind the dialog.
        event.stopPropagation();
        event.preventDefault();
        if (!busy) onClose?.();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose?.();
      }}
      onClose={() => {
        const dialog = dialogRef.current;
        // Ignore a delayed close from effect cleanup after a reopen.
        if (!visible || !dialog || dialog.open) return;
        if (busy) {
          dialog.showModal();
          dialog.focus();
        } else {
          onClose?.();
        }
      }}
      variants={overlaySurfaceMotion}
      initial="hidden"
      animate="visible"
      className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md flex-col gap-4 overflow-y-auto rounded-xl border border-edge bg-surface p-5 text-fg shadow-soft-md open:flex backdrop:bg-surface/60 backdrop:backdrop-blur-sm"
    >
      <div className="flex items-start gap-3">
        <h2 id={titleId} className="flex-1 text-base font-semibold leading-snug">{title}</h2>
        {onClose && (
          <button
            type="button"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
            className="flex size-9 shrink-0 items-center justify-center rounded-lg text-fg-4 transition-colors hover:bg-surface-hover hover:text-fg disabled:opacity-50"
          >
            <X size={18} aria-hidden />
          </button>
        )}
      </div>
      <p id={descriptionId} className="text-ui-body text-fg-2">
        On Free, the rest are switched off, never deleted. Re-subscribe to Uplink to turn them all back on.
      </p>

      <ul className="min-h-16 divide-y divide-edge overflow-y-auto rounded-lg border border-edge bg-surface-raised">
        {activeWidgets.map(({ id, name, category }) => {
          const checked = selected.includes(id);
          const blocked = !checked && limit > 1 && selected.length >= limit;
          return (
            <li key={id}>
              <label className={clsx(
                "flex min-h-12 items-center gap-3 px-3 py-2 transition-colors",
                checked && "bg-accent/10",
                busy ? "cursor-progress" : blocked ? "cursor-not-allowed text-fg-3" : "cursor-pointer hover:bg-surface-hover",
              )}>
                <input
                  type="checkbox"
                  className="size-4 shrink-0 cursor-inherit accent-accent"
                  checked={checked}
                  disabled={busy || blocked}
                  onChange={() => toggle(id)}
                />
                <span className="min-w-0 flex-1 wrap-anywhere text-sm font-medium">{name}</span>
                {category && <span className="text-ui-meta text-fg-2 capitalize">{category}</span>}
              </label>
            </li>
          );
        })}
      </ul>

      <div className="flex justify-between gap-3 text-ui-meta text-fg-2">
        <span aria-live="polite">Selected {selected.length} / {limit}</span>
        {busy && <span role="status">Saving…</span>}
      </div>
      {error && !busy && <p role="alert" className="text-ui-body wrap-anywhere text-error">{error}</p>}
      <div className="flex flex-col gap-2 text-ui-body font-semibold sm:flex-row">
        <button
          type="button"
          disabled={busy || !selected.length}
          onClick={() => onConfirmKeep(selected)}
          className="min-h-11 flex-1 rounded-lg bg-accent px-3 py-2 text-surface transition-opacity enabled:hover:opacity-90 disabled:opacity-50"
        >
          Keep selected
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onResubscribe}
          className="min-h-11 flex-1 rounded-lg border border-edge px-3 py-2 transition-colors enabled:hover:bg-surface-hover disabled:opacity-50"
        >
          Re-subscribe to keep all {activeWidgets.length}
        </button>
      </div>
    </motion.dialog>
  );
}
