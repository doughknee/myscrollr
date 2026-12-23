import { useEffect, useRef, useState } from 'react'
import { Check, X } from 'lucide-react'
import { Modal } from '@/components/Modal'

export type PlanCohort = 'founding_1000' | 'standard_v2'

export interface ActiveWidgetItem {
  id: string
  name: string
  category?: string
}

export interface FoundingDowngradeModalProps {
  open: boolean
  planCohort: PlanCohort
  freeWidgetLimit: number
  activeWidgets: Array<ActiveWidgetItem>
  onConfirmKeep: (keepIds: Array<string>) => void
  onResubscribe: () => void
  onClose?: () => void
  /** A save is in flight: the selection and Keep selected are locked. */
  busy?: boolean
  /** Why the last save failed, shown inside the dialog. */
  error?: string | null
}

/** Founding 1,000 members always keep at least this many widgets on Free. */
const FOUNDING_FREE_WIDGET_LIMIT = 3

const TITLE_ID = 'founding-downgrade-modal-title'

const MODAL_DIALOG = '[role="dialog"][aria-modal="true"]'
const TAB_STOPS =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function sameIds(a: Array<string>, b: Array<string>): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index])
}

/**
 * How many widgets this account keeps on Free. A Founding 1,000 member is
 * never shown less than their 3, whatever limit the caller passes.
 */
export function keepLimit(
  planCohort: PlanCohort,
  freeWidgetLimit: number,
): number {
  const limit = Number.isFinite(freeWidgetLimit)
    ? Math.max(1, Math.floor(freeWidgetLimit))
    : 1
  return planCohort === 'founding_1000'
    ? Math.max(limit, FOUNDING_FREE_WIDGET_LIMIT)
    : limit
}

/**
 * Shown when an account moves to Free with more widgets switched on than
 * Free keeps. The member picks which ones stay on; nothing is deleted.
 * Renders nothing when the account already fits within its limit.
 */
export default function FoundingDowngradeModal({
  open,
  planCohort,
  freeWidgetLimit,
  activeWidgets,
  onConfirmKeep,
  onResubscribe,
  onClose,
  busy = false,
  error = null,
}: FoundingDowngradeModalProps) {
  const [picked, setPicked] = useState<Array<string>>([])
  const titleRef = useRef<HTMLHeadingElement>(null)

  const limit = keepLimit(planCohort, freeWidgetLimit)
  const visible = open && activeWidgets.length > limit

  // The selection only ever holds widgets that are in the list right now,
  // in the list's order, and never more than the limit. Closing the modal
  // empties it. Writing the trimmed list back means a widget that leaves
  // the list and later returns does not come back already ticked.
  const selected = visible
    ? activeWidgets
        .filter((widget) => picked.includes(widget.id))
        .map((widget) => widget.id)
        .slice(0, limit)
    : []
  if (!sameIds(selected, picked)) setPicked(selected)

  // While the modal is up: Tab and Shift+Tab cycle inside it, and when it
  // goes away focus returns to whatever had it before.
  useEffect(() => {
    if (!visible) return
    const returnTo = document.activeElement
    // Modal owns the dialog element; reach it from the title inside it.
    const dialog = titleRef.current?.closest<HTMLElement>(MODAL_DIALOG) ?? null

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || dialog === null) return
      const active = document.activeElement
      // A second modal opened on top (checkout, say) manages its own focus.
      const owner = active?.closest(MODAL_DIALOG)
      if (owner && owner !== dialog) return

      const stops = Array.from(dialog.querySelectorAll<HTMLElement>(TAB_STOPS))
      if (stops.length === 0) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = stops[0]
      const last = stops[stops.length - 1]
      // Step in only where the browser would carry focus out of the dialog;
      // moves between controls inside it are left to the browser.
      const leaving =
        !dialog.contains(active) ||
        (event.shiftKey
          ? active === first || active === dialog
          : active === last)
      if (!leaving) return
      event.preventDefault()
      const next = event.shiftKey ? last : first
      next.focus()
    }

    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      // Give focus back only if it was left stranded by the dialog going
      // away, not if something else has already taken it.
      const active = document.activeElement
      const stranded =
        active === null ||
        active === document.body ||
        !active.isConnected ||
        dialog?.contains(active) === true
      if (
        stranded &&
        returnTo instanceof HTMLElement &&
        returnTo !== document.body &&
        returnTo.isConnected
      ) {
        returnTo.focus()
      }
    }
  }, [visible])

  if (!visible) return null

  const atLimit = selected.length >= limit
  const canConfirm = selected.length >= 1 && selected.length <= limit

  const toggle = (id: string) => {
    if (busy) return
    if (selected.includes(id)) {
      setPicked(selected.filter((other) => other !== id))
    } else if (limit === 1) {
      // One slot: picking another widget swaps the choice.
      setPicked([id])
    } else if (!atLimit) {
      setPicked([...selected, id])
    }
  }

  const noun = limit === 1 ? 'widget' : 'widgets'
  const title =
    planCohort === 'founding_1000'
      ? `As a Founding 1,000 member, choose ${limit} ${noun} to keep active`
      : `Choose ${limit} ${noun} to keep active`

  return (
    <Modal
      ariaLabelledBy={TITLE_ID}
      onClose={busy ? undefined : onClose}
      panelClassName="relative mx-4 flex max-h-[calc(100dvh-2rem)] w-full max-w-md flex-col gap-4 rounded-lg border border-base-content/10 bg-base-200 p-6 outline-none"
    >
      <div className="flex items-start justify-between gap-4">
        <h2
          ref={titleRef}
          id={TITLE_ID}
          className="text-base font-semibold leading-snug text-base-content"
        >
          {title}
        </h2>
        {onClose && (
          <button
            type="button"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
            className="-mr-2 -mt-2 inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-base-content/60 transition-colors hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-40"
          >
            <X size={18} aria-hidden="true" />
          </button>
        )}
      </div>

      <p className="text-sm leading-relaxed text-base-content/70">
        {`Your account is on the Free plan, which keeps ${limit} ${noun} active. The rest are switched off, never deleted. Re-subscribe to turn them all back on.`}
      </p>

      <ul className="-mx-1 flex min-h-0 flex-col gap-1.5 overflow-y-auto px-1 py-1">
        {activeWidgets.map((widget) => {
          const checked = selected.includes(widget.id)
          const blocked = !checked && atLimit && limit > 1
          return (
            <li key={widget.id}>
              <label
                className={`flex min-h-12 items-center gap-3 rounded-lg border px-3 py-2.5 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-primary ${
                  checked
                    ? `${busy ? 'cursor-progress' : 'cursor-pointer'} border-primary/60 bg-primary/10`
                    : blocked
                      ? 'cursor-not-allowed border-base-content/10 opacity-50'
                      : busy
                        ? 'cursor-progress border-base-content/10'
                        : 'cursor-pointer border-base-content/10 hover:border-base-content/30 hover:bg-base-content/5'
                }`}
              >
                <input
                  type="checkbox"
                  className="sr-only"
                  checked={checked}
                  disabled={blocked || busy}
                  onChange={() => toggle(widget.id)}
                />
                <span
                  aria-hidden="true"
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] border transition-colors ${
                    checked
                      ? 'border-primary bg-primary text-primary-content'
                      : 'border-base-content/40'
                  }`}
                >
                  {checked && <Check size={14} strokeWidth={3} />}
                </span>
                <span className="min-w-0 flex-1 break-words text-sm font-medium text-base-content">
                  {widget.name}
                </span>
                {widget.category && (
                  <span className="shrink-0 font-mono text-xs uppercase tracking-[0.08em] text-base-content/60">
                    {widget.category}
                  </span>
                )}
              </label>
            </li>
          )
        })}
      </ul>

      {/* The save status shares the count's row, so it appears without
          moving anything. */}
      <div className="flex items-center justify-between gap-4">
        <p
          aria-live="polite"
          className="font-mono text-xs tabular-nums text-base-content/70"
        >
          {`Selected ${selected.length} / ${limit}`}
        </p>
        {busy && (
          <p role="status" className="font-mono text-xs text-base-content/70">
            Saving…
          </p>
        )}
      </div>

      {error && !busy && (
        <p
          role="alert"
          className="rounded-[4px] border border-error/50 px-3 py-2 text-sm leading-relaxed text-base-content"
        >
          {error}
        </p>
      )}

      <div className="flex flex-col gap-2 sm:flex-row">
        <button
          type="button"
          data-action="confirm-keep"
          disabled={!canConfirm || busy}
          onClick={() => onConfirmKeep(selected)}
          className="inline-flex min-h-11 flex-1 cursor-pointer items-center justify-center rounded-lg border border-primary bg-primary px-4 py-2.5 text-sm font-semibold text-primary-content transition-[filter,opacity] hover:brightness-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:brightness-100"
        >
          Keep selected
        </button>
        <button
          type="button"
          data-action="resubscribe"
          disabled={busy}
          onClick={onResubscribe}
          className="inline-flex min-h-11 flex-1 cursor-pointer items-center justify-center rounded-lg border border-primary/40 px-4 py-2.5 text-sm font-semibold text-primary-ink transition-colors hover:bg-primary/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-40"
        >
          {`Re-subscribe to keep all ${activeWidgets.length}`}
        </button>
      </div>
    </Modal>
  )
}
