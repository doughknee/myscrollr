import { useEffect, useRef } from "react";
import clsx from "clsx";
import { AnimatePresence, motion } from "motion/react";
import {
  backdropMotion,
  overlaySurfaceMotion,
} from "../lib/motion";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  /** Use when an asynchronous action replaced the original trigger element. */
  restoreFocus?: () => HTMLElement | null;
}

export default function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  destructive = false,
  onConfirm,
  onCancel,
  restoreFocus,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    restoreRef.current = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    dialog?.showModal();
    cancelRef.current?.focus();
    // AnimatePresence keeps the element in the top layer while it animates
    // out, and everything behind a modal dialog is inert, so focus handed
    // back at the end of the exit went nowhere (the Stable recovery cancel
    // case). End the modal as soon as `open` turns false; the exit still plays.
    return () => dialog?.close();
  }, [open]);

  const focusRafRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (focusRafRef.current !== null) cancelAnimationFrame(focusRafRef.current);
    };
  }, []);

  return (
    <AnimatePresence
      onExitComplete={() => {
        // The modal must leave the top layer before outside controls can focus.
        if (focusRafRef.current !== null) cancelAnimationFrame(focusRafRef.current);
        focusRafRef.current = requestAnimationFrame(() => {
          focusRafRef.current = null;
          (restoreFocus?.() ?? restoreRef.current)?.focus();
        });
      }}
    >
      {open && (
        <motion.dialog
          ref={dialogRef}
          aria-label={title}
          onCancel={(e) => {
            e.preventDefault();
            onCancel();
          }}
          initial="hidden"
          animate="visible"
          exit="exit"
          className="fixed inset-0 z-[100] m-0 flex h-full max-h-none w-full max-w-none items-center justify-center border-0 bg-transparent p-0 backdrop:bg-transparent"
        >
          <motion.div
            variants={backdropMotion}
            className="absolute inset-0 bg-surface/60 backdrop-blur-sm"
            onClick={onCancel}
          />
          <motion.div
            variants={overlaySurfaceMotion}
            className="relative w-full max-w-sm mx-4 p-5 rounded-xl bg-surface-2 border border-edge shadow-soft-md"
          >
            <h3 className="text-sm font-semibold text-fg">{title}</h3>
            <p className="text-xs text-fg-3 mt-1.5 leading-relaxed">
              {description}
            </p>

            <div className="flex items-center justify-end gap-2 mt-5">
              <button
                ref={cancelRef}
                onClick={onCancel}
                className="px-3 py-1.5 rounded-lg text-xs font-medium text-fg-3 hover:text-fg-2 hover:bg-surface-hover cursor-pointer"
              >
                {cancelLabel}
              </button>
              <button
                onClick={onConfirm}
                className={clsx(
                  "px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer",
                  destructive
                    ? "bg-error/10 text-error hover:bg-error/20"
                    : "bg-accent/10 text-accent hover:bg-accent/20",
                )}
              >
                {confirmLabel}
              </button>
            </div>
          </motion.div>
        </motion.dialog>
      )}
    </AnimatePresence>
  );
}
