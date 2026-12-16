/** The studio's small shared controls. Styles live in studio.css. */

import { useState } from 'react'
import { ArrowDown, ArrowUp, Copy, Trash2 } from 'lucide-react'
import type { InputHTMLAttributes, ReactNode } from 'react'

export function Field({
  label,
  className = '',
  children,
}: {
  label: string
  className?: string
  children: ReactNode
}) {
  return (
    <label className={`flex min-w-0 flex-col gap-1.5 ${className}`}>
      <span className="st-label">{label}</span>
      {children}
    </label>
  )
}

/** A labelled row for controls that are not a single input. */
export function Setting({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: ReactNode
}) {
  return (
    <div className="flex min-h-14 flex-wrap items-center justify-between gap-x-6 gap-y-2 py-2.5">
      <div className="min-w-0">
        <p className="text-sm font-semibold">{label}</p>
        {hint && <p className="text-[13px] text-base-content/70">{hint}</p>}
      </div>
      {children}
    </div>
  )
}

export function SectionHeader({
  title,
  detail,
  children,
}: {
  title: string
  detail?: string
  children?: ReactNode
}) {
  return (
    <div className="mb-3 flex flex-col gap-1 sm:mb-4">
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <h2 className="text-base font-bold tracking-tight">{title}</h2>
          {detail && (
            <p className="hidden text-[13px] text-base-content/70 sm:block">
              {detail}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">{children}</div>
      </div>
      {detail && (
        <p className="text-[13px] text-base-content/70 sm:hidden">{detail}</p>
      )}
    </div>
  )
}

export function Segmented<TValue extends string | number>({
  label,
  value,
  options,
  onChange,
  disabled,
  className = '',
}: {
  label: string
  value: TValue
  options: ReadonlyArray<{ value: TValue; label: ReactNode; title?: string }>
  onChange: (value: TValue) => void
  disabled?: boolean
  className?: string
}) {
  return (
    <div role="group" aria-label={label} className={`st-seg ${className}`}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          title={option.title}
          aria-pressed={option.value === value}
          disabled={disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

export function Toggle({
  label,
  checked,
  onChange,
  title,
}: {
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
  title?: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      title={title}
      className="st-toggle"
      onClick={() => onChange(!checked)}
    >
      <span className="st-switch" aria-hidden="true" />
      {label}
    </button>
  )
}

/**
 * A number field that only hands back numbers the state can hold. While the
 * text is mid-edit ("", "-", "1.") the last good value stays in the state.
 */
export function NumberInput({
  value,
  onCommit,
  min,
  max,
  integer,
  className = '',
  ...rest
}: {
  value: number
  onCommit: (value: number) => void
  min?: number
  max?: number
  integer?: boolean
} & Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'value' | 'onChange' | 'min' | 'max' | 'type'
>) {
  const [draft, setDraft] = useState<string | null>(null)
  const accepts = (text: string) => {
    const n = Number(text)
    return (
      text.trim() !== '' &&
      Number.isFinite(n) &&
      (!integer || Number.isInteger(n)) &&
      (min === undefined || n >= min) &&
      (max === undefined || n <= max)
    )
  }
  // A cue or a market tick can change the value under an open draft.
  const stale = draft !== null && accepts(draft) && Number(draft) !== value
  return (
    <input
      {...rest}
      type="number"
      inputMode={integer ? 'numeric' : 'decimal'}
      min={min}
      max={max}
      step={integer ? 1 : 'any'}
      className={`st-input font-mono tabular-nums ${className}`}
      value={draft === null || stale ? String(value) : draft}
      aria-invalid={draft !== null && !stale && !accepts(draft)}
      onChange={(event) => {
        const text = event.target.value
        setDraft(text)
        if (accepts(text)) onCommit(Number(text))
      }}
      onBlur={() => setDraft(null)}
    />
  )
}

export function RowActions({
  name,
  index,
  count,
  onMove,
  onDuplicate,
  onDelete,
}: {
  name: string
  index: number
  count: number
  onMove: (by: -1 | 1) => void
  onDuplicate: () => void
  onDelete: () => void
}) {
  return (
    <div className="flex flex-none items-center">
      <button
        type="button"
        className="st-btn st-btn-quiet st-btn-small"
        aria-label={`Move ${name} up`}
        title="Move up"
        disabled={index === 0}
        onClick={() => onMove(-1)}
      >
        <ArrowUp size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="st-btn st-btn-quiet st-btn-small"
        aria-label={`Move ${name} down`}
        title="Move down"
        disabled={index === count - 1}
        onClick={() => onMove(1)}
      >
        <ArrowDown size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="st-btn st-btn-quiet st-btn-small"
        aria-label={`Duplicate ${name}`}
        title="Duplicate"
        onClick={onDuplicate}
      >
        <Copy size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="st-btn st-btn-quiet st-btn-small"
        aria-label={`Delete ${name}`}
        title="Delete"
        onClick={onDelete}
      >
        <Trash2 size={16} aria-hidden="true" />
      </button>
    </div>
  )
}
