import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'

interface ModalProps {
  children: ReactNode
  onClose?: () => void
  ariaLabel?: string
  ariaLabelledBy?: string
  panelClassName?: string
}

/**
 * Accessible modal overlay wrapper with dialog ARIA semantics, Escape-to-close,
 * and focus-on-open (with properly cancelled rAF on unmount).
 */
export function Modal({
  children,
  onClose,
  ariaLabel,
  ariaLabelledBy,
  panelClassName,
}: ModalProps) {
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const frameId = requestAnimationFrame(() => panelRef.current?.focus())
    if (!onClose) {
      return () => cancelAnimationFrame(frameId)
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      cancelAnimationFrame(frameId)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        tabIndex={-1}
        className={panelClassName}
      >
        {children}
      </div>
    </div>
  )
}
