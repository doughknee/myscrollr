/**
 * SEC 01 ／ THE CATALOG — the featured-widget picker that drives the
 * live bar (LiveBar, the app's real ticker). Toggling a pill writes the
 * shared `scrollr-marketing-demo` state, so the bar at the edge of the
 * page reloads with that widget on it. Each widget is a page on the bar;
 * past 3 pages the meter flips amber and the Uplink upsell strip appears —
 * adding is never blocked. Clock and Weather sit on the bar's edge and
 * take no page.
 */

import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { AnimatePresence, motion } from 'motion/react'
import type { CatalogWidget } from '@/lib/catalog'
import { EASE } from '@/lib/animations'
import { SectionRow, TerminalContainer } from '@/components/terminal'
import {
  CATEGORY_ORDER,
  categoryCounts,
  useCatalog,
  widgetAccent,
} from '@/lib/catalog'
import { useBar } from '@/hooks/useBar'
import { CountUp } from '@/components/CountUp'

const FEATURED_IDS = [
  'finance_stocks',
  'finance_crypto',
  'sports_nfl',
  'sports_nba',
  'news_bbc',
  'news_hackernews',
  'weather',
]

/** Compact category labels for the count line (mockup: "14 SPORTS · 11
 *  NEWS · … · UTILITIES" — singular categories drop the number). Order
 *  mirrors CATEGORY_ORDER. */
const COUNT_LINE_LABELS: ReadonlyArray<[string, string]> = [
  ['sports', 'SPORTS'],
  ['news', 'NEWS'],
  ['finance', 'FINANCE'],
  ['utility', 'UTILITIES'],
]

export function CatalogPicker() {
  const widgets = useCatalog()
  const { active, toggle } = useBar()
  const [expanded, setExpanded] = useState(false)

  const counts = categoryCounts(widgets)
  // Clock and Weather sit on the edge and never take a page.
  const freeIds = new Set(widgets.filter((w) => w.free_slot).map((w) => w.id))
  const used = active.filter((id) => !freeIds.has(id)).length
  const featured = FEATURED_IDS.map((id) =>
    widgets.find((w) => w.id === id),
  ).filter((w): w is CatalogWidget => w != null)
  const moreCount = widgets.length - featured.length

  const countLine = COUNT_LINE_LABELS.filter(([id]) => (counts[id] ?? 0) > 0)
    .map(([id, label]) =>
      (counts[id] ?? 0) > 1 ? `${counts[id]} ${label}` : label,
    )
    .join(' · ')

  return (
    <section id="catalog" className="scroll-mt-32 border-b border-hairline">
      <TerminalContainer>
        <SectionRow
          tag={
            <>
              {'SEC 01 ／ THE CATALOG — '}
              <CountUp value={widgets.length} />
              {' WIDGETS & COUNTING'}
            </>
          }
          stat={
            // Crossfade between the free-pages meter and the amber
            // over-limit stat instead of hard-swapping mid-glance.
            <AnimatePresence mode="wait" initial={false}>
              {used <= 3 ? (
                <motion.span
                  key="free"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.18, ease: EASE }}
                  className="inline-block font-semibold text-primary-ink"
                >
                  {`PAGES ${'▓'.repeat(used)}${'░'.repeat(3 - used)} `}
                  <CountUp value={used} />
                  {'/3 FREE'}
                </motion.span>
              ) : (
                <motion.span
                  key="over"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.18, ease: EASE }}
                  className="inline-block font-semibold text-amber-800 dark:text-warning"
                >
                  <CountUp value={used} />
                  {' PAGES · UPLINK TERRITORY'}
                </motion.span>
              )}
            </AnimatePresence>
          }
        />
        <motion.div
          initial={{ opacity: 0, y: 24 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.6, ease: EASE }}
          className="flex flex-wrap items-end justify-between gap-8 pb-2 pt-12"
        >
          <h2 className="type-display m-0 text-[32px] sm:text-[48px]">
            Pick widgets.
            <br />
            <span className="text-primary-ink">Watch the bar change.</span>
          </h2>
          <p className="m-0 mb-1.5 max-w-[400px] text-base text-base-content/75 [text-wrap:pretty]">
            Start with the hits. The full catalog is one click away. Everything
            you add shows up in the bar below, immediately.
          </p>
        </motion.div>
        <div className="pb-3 pt-6 font-mono text-xs uppercase tracking-[0.1em] text-base-content/70">
          {countLine}
        </div>
        <nav
          aria-label="Explore ticker use cases"
          className="mb-5 flex flex-wrap gap-x-5 gap-y-0 font-mono text-xs tracking-[0.08em]"
        >
          <Link
            to="/sports"
            className="inline-flex min-h-[36px] items-center py-1.5 font-semibold text-primary-ink hover:underline"
          >
            LIVE SPORTS TICKER →
          </Link>
          <Link
            to="/markets"
            className="inline-flex min-h-[36px] items-center py-1.5 font-semibold text-primary-ink hover:underline"
          >
            STOCK & CRYPTO TICKER →
          </Link>
          <Link
            to="/news"
            className="inline-flex min-h-[36px] items-center py-1.5 font-semibold text-primary-ink hover:underline"
          >
            NEWS & RSS TICKER →
          </Link>
        </nav>
        {/* sync mode (no "wait"): the leaving block collapses while the
            entering one expands, so the section's total height morphs
            smoothly instead of snapping — the sections below glide. */}
        <AnimatePresence initial={false}>
          {!expanded ? (
            <motion.div
              key="featured"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.4, ease: EASE }}
              className="overflow-hidden"
            >
              {/* Padding lives on this inner div, NOT the animated one:
                  border-box height can't go below its own padding, so a
                  padded container "finishes" 20px tall and snaps away
                  on unmount — the end-of-animation bump. */}
              <div className="flex flex-wrap gap-2 pb-5">
                {featured.map((w) => (
                  <WidgetPill
                    key={w.id}
                    widget={w}
                    on={active.includes(w.id)}
                    onToggle={toggle}
                  />
                ))}
                <button
                  type="button"
                  aria-expanded={false}
                  onClick={() => setExpanded(true)}
                  className="inline-flex min-h-[40px] cursor-pointer items-center gap-2 whitespace-nowrap rounded-[4px] border border-dashed border-base-content/30 bg-transparent px-4 py-2 font-mono text-xs tracking-[0.08em] text-base-content/75 transition-colors duration-150 hover:border-primary-ink hover:text-primary-ink"
                >
                  ＋ {moreCount} MORE ▾
                </button>
              </div>
            </motion.div>
          ) : (
            <motion.div
              key="full"
              initial="hidden"
              animate="show"
              exit="exit"
              variants={{
                hidden: { opacity: 0, height: 0 },
                show: {
                  opacity: 1,
                  height: 'auto',
                  transition: {
                    duration: 0.4,
                    ease: EASE,
                    staggerChildren: 0.05,
                  },
                },
                exit: {
                  opacity: 0,
                  height: 0,
                  transition: { duration: 0.3, ease: EASE },
                },
              }}
              className="overflow-hidden"
            >
              {/* Same padding-inside pattern as the featured block */}
              <div className="pb-2">
                {CATEGORY_ORDER.filter((c) => (counts[c.id] ?? 0) > 0).map(
                  (c) => (
                    <motion.div
                      key={c.id}
                      variants={{
                        hidden: { opacity: 0, y: 14 },
                        show: {
                          opacity: 1,
                          y: 0,
                          transition: { duration: 0.35, ease: EASE },
                        },
                      }}
                      className="pb-[22px]"
                    >
                      <div className="pb-2.5 font-mono text-xs tracking-[0.12em] text-base-content/70">
                        {`${c.label} — ${counts[c.id]}`}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {widgets
                          .filter((w) => w.category === c.id)
                          .map((w) => (
                            <WidgetPill
                              key={w.id}
                              widget={w}
                              on={active.includes(w.id)}
                              onToggle={toggle}
                            />
                          ))}
                      </div>
                    </motion.div>
                  ),
                )}
                <motion.button
                  type="button"
                  aria-expanded
                  onClick={() => setExpanded(false)}
                  variants={{
                    hidden: { opacity: 0, y: 14 },
                    show: {
                      opacity: 1,
                      y: 0,
                      transition: { duration: 0.35, ease: EASE },
                    },
                  }}
                  className="mb-5 inline-flex min-h-[40px] cursor-pointer items-center rounded-[4px] border border-dashed border-base-content/30 bg-transparent px-4 py-2 font-mono text-xs tracking-[0.08em] text-base-content/75 transition-colors duration-150 hover:border-primary-ink hover:text-primary-ink"
                >
                  SHOW LESS ▴
                </motion.button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
        {/* The upsell strip unfolds instead of popping into existence */}
        <AnimatePresence initial={false}>
          {used > 3 && (
            <motion.div
              key="upsell"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.35, ease: EASE }}
              className="overflow-hidden"
            >
              <div className="mb-7 flex flex-wrap items-center gap-3.5 rounded-[4px] border border-dashed border-amber-700/40 px-4 py-3.5 dark:border-warning/40">
                <span className="font-mono text-xs font-semibold tracking-[0.1em] text-amber-800 dark:text-warning">
                  {used} PAGES ▓ UPLINK TERRITORY
                </span>
                <span className="min-w-0 flex-[1_1_260px] text-sm text-base-content/75">
                  Your bar has room for 3 pages on Free · Uplink fits 6, Pro 12,
                  Ultimate unlimited. From $6.67/mo, 7-day free trial.
                </span>
                <Link
                  to="/uplink"
                  className="ml-auto inline-flex min-h-[36px] items-center py-1.5 font-mono text-xs font-semibold tracking-[0.1em] text-amber-800 hover:underline dark:text-warning"
                >
                  SEE UPLINK →
                </Link>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </TerminalContainer>
    </section>
  )
}

function WidgetPill({
  widget,
  on,
  onToggle,
}: {
  widget: CatalogWidget
  on: boolean
  onToggle: (id: string) => void
}) {
  return (
    <motion.button
      type="button"
      title={widget.description}
      aria-pressed={on}
      onClick={() => onToggle(widget.id)}
      whileTap={{ scale: 0.96 }}
      transition={{ type: 'spring', stiffness: 500, damping: 30 }}
      className={`inline-flex min-h-[40px] cursor-pointer items-center gap-2 rounded-[4px] border px-4 py-2 transition-colors duration-150 hover:border-primary-ink ${
        on ? 'border-primary-ink/50 bg-primary/10' : 'border-hairline bg-panel'
      }`}
    >
      <span
        aria-hidden="true"
        className="h-[7px] w-[7px] shrink-0 rounded-[2px]"
        style={{ background: widgetAccent(widget) }}
      />
      <span className="whitespace-nowrap text-sm font-semibold text-base-content">
        {widget.name}
      </span>
      {/* The ●/＋ pops on toggle — the pill echoes the bar updating.
          Fixed-width box: ● and fullwidth ＋ have different advances,
          and letting the pill resize reflows the whole wrap row. */}
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={on ? 'on' : 'off'}
          aria-hidden="true"
          initial={{ scale: 0.4, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          exit={{ scale: 0.4, opacity: 0 }}
          transition={{ duration: 0.12 }}
          className={`inline-block w-3.5 text-center font-mono text-xs ${on ? 'text-primary-ink' : 'text-base-content/70'}`}
        >
          {on ? '●' : '＋'}
        </motion.span>
      </AnimatePresence>
    </motion.button>
  )
}
