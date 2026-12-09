/**
 * Shared "terminal editorial" building blocks for the marketing pages
 * (design_handoff_marketing_site/README.md — the design system).
 *
 * Row vocabulary:
 *  - <SectionRow>    full-width hairline + mono tag row that opens every
 *                    section: `SEC NN ／ NAME` left, optional stat right.
 *  - <PageHeader>    two-part uppercase headline (payoff line outlined),
 *                    radial emerald glow, riseIn entrance stagger.
 *  - <DeparturesRow> full-width link row: `↳ NN` index, big uppercase
 *                    label, emerald mono action right, hover tint.
 *  - <StepsGrid>     ghost-numeral step sequence (01/02/03).
 */

import { Link } from '@tanstack/react-router'
import { motion } from 'motion/react'
import type { ReactNode } from 'react'
import { EASE, riseIn } from '@/lib/animations'

/** Max-width wrapper matching the mockups' 1280px content column. */
export function TerminalContainer({
  children,
  className = '',
}: {
  children: ReactNode
  className?: string
}) {
  return (
    <div className={`mx-auto max-w-[1280px] px-5 sm:px-8 ${className}`}>
      {children}
    </div>
  )
}

/** Mono section tag row with the full-width hairline above it. */
export function SectionRow({
  tag,
  stat,
}: {
  tag: ReactNode
  stat?: ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 border-b border-hairline py-4 font-mono text-xs uppercase tracking-[0.12em] text-base-content/70">
      <span>{tag}</span>
      {stat != null && <span className="text-right">{stat}</span>}
    </div>
  )
}

/**
 * Page header: mono eyebrow row, two-line uppercase display headline
 * with the payoff line outlined, then a sub row (left paragraph +
 * right-hand actions). Sections stagger in via riseIn.
 */
export function PageHeader({
  eyebrowLeft,
  eyebrowRight,
  line1,
  line2,
  sub,
  actions,
  size = 'md',
}: {
  eyebrowLeft: ReactNode
  eyebrowRight?: ReactNode
  line1: ReactNode
  line2: ReactNode
  sub: ReactNode
  actions?: ReactNode
  /** 'lg' = landing-hero scale, 'md' = interior pages. */
  size?: 'md' | 'lg'
}) {
  const headline =
    size === 'lg'
      ? 'text-[36px] sm:text-[56px] lg:text-[96px] max-sm:[font-stretch:100%]'
      : 'text-[32px] sm:text-[48px] lg:text-[72px] max-sm:[font-stretch:100%]'
  return (
    <section className="relative overflow-hidden border-b border-hairline px-5 pb-10 pt-8 sm:px-8 sm:pb-12 sm:pt-12">
      {/* Soft accent radial glow behind the header — follows the active
          theme family's primary. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -top-[220px] left-[45%] h-[480px] w-[720px]"
        style={{
          background:
            'radial-gradient(ellipse at center, color-mix(in srgb, var(--color-primary) 9%, transparent), transparent 65%)',
        }}
      />
      <div className="relative mx-auto max-w-[1280px]">
        <motion.div
          {...riseIn(0)}
          className="mb-5 flex flex-wrap justify-between gap-x-4 gap-y-1 font-mono text-xs uppercase tracking-[0.06em] text-base-content/70 sm:mb-8 sm:tracking-[0.12em]"
        >
          <span>{eyebrowLeft}</span>
          {eyebrowRight != null && <span>{eyebrowRight}</span>}
        </motion.div>
        <motion.h1 {...riseIn(1)} className={`type-display m-0 ${headline}`}>
          {line1}
          <br />
          <span className="type-outline">{line2}</span>
        </motion.h1>
        <motion.div
          {...riseIn(3)}
          className="mt-6 flex flex-wrap items-end justify-between gap-6 sm:mt-8 sm:gap-10"
        >
          <p className="m-0 max-w-[480px] text-base leading-relaxed text-base-content/75 [text-wrap:pretty]">
            {sub}
          </p>
          {actions != null && <div className="min-w-0">{actions}</div>}
        </motion.div>
      </div>
    </section>
  )
}

/** One departures-board row. Pass `to` for internal or `href` for external. */
export function DeparturesRow({
  index,
  label,
  meta,
  tag,
  action,
  to,
  href,
  onClick,
  labelClassName = 'text-2xl',
}: {
  index: string
  label: ReactNode
  /** Muted inline detail next to the label. */
  meta?: ReactNode
  /** Small bordered tag (e.g. YOURS). */
  tag?: ReactNode
  /** Right-hand emerald mono action, e.g. 'DOWNLOAD ↓'. */
  action: ReactNode
  to?: string
  href?: string
  onClick?: () => void
  labelClassName?: string
}) {
  const inner = (
    <>
      <span className="flex flex-wrap items-baseline gap-5">
        <span className="font-mono text-xs text-base-content/70">
          ↳ {index}
        </span>
        <span
          className={`font-display font-bold uppercase tracking-[0.01em] ${labelClassName}`}
        >
          {label}
        </span>
        {tag != null && (
          // Tags (YOURS) mount client-side after platform detection —
          // pop in with a spring instead of blinking into place.
          <motion.span
            initial={{ opacity: 0, scale: 0.5 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ type: 'spring', stiffness: 420, damping: 20 }}
            className="rounded-[3px] border border-primary-ink/40 px-2 py-0.5 font-mono text-xs font-semibold tracking-[0.1em] text-primary-ink"
          >
            {tag}
          </motion.span>
        )}
        {meta != null && (
          <span className="text-xs text-base-content/70">{meta}</span>
        )}
      </span>
      <span className="whitespace-nowrap font-mono text-sm font-semibold text-primary-ink transition-transform duration-150 group-hover:translate-x-1">
        {action}
      </span>
    </>
  )
  // max-sm:flex-wrap lets the nowrap action drop below the label on
  // phones instead of crushing it into a one-word-per-line column or
  // clipping off-screen; text-left neutralizes the UA's centered
  // <button> text for the onClick variant.
  const className =
    'group flex max-sm:flex-wrap items-center justify-between gap-5 border-t border-hairline px-3 py-6 text-left text-base-content transition-colors duration-150 hover:bg-primary/5 hover:opacity-100'
  if (to) {
    return (
      <Link to={to} className={className}>
        {inner}
      </Link>
    )
  }
  if (href) {
    const external = href.startsWith('http')
    return (
      <a
        href={href}
        className={className}
        target={external ? '_blank' : undefined}
        rel={external ? 'noopener noreferrer' : undefined}
      >
        {inner}
      </a>
    )
  }
  return (
    <button type="button" onClick={onClick} className={`w-full ${className}`}>
      {inner}
    </button>
  )
}

export interface TerminalStep {
  num: string
  title: string
  body: ReactNode
}

/** Ghost-numeral step sequence (01 / 02 / 03), cascading in on view. */
export function StepsGrid({ steps }: { steps: Array<TerminalStep> }) {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-3">
      {steps.map((s, i) => (
        <motion.div
          key={s.num}
          initial={{ opacity: 0, y: 24 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-60px' }}
          transition={{ duration: 0.55, ease: EASE, delay: i * 0.12 }}
          className="steps-cell border-hairline-minor px-8 pb-12 pt-10 lg:border-r lg:last:border-r-0"
        >
          <div className="type-display type-ghost mb-4 text-[72px] leading-none">
            {s.num}
          </div>
          <div className="mb-2.5 text-xl font-bold uppercase tracking-[0.02em]">
            {s.title}
          </div>
          <div className="max-w-[340px] text-sm leading-relaxed text-base-content/75 [text-wrap:pretty]">
            {s.body}
          </div>
        </motion.div>
      ))}
    </div>
  )
}
