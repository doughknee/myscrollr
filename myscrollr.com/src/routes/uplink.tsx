import { ClientOnly, Link, createFileRoute } from '@tanstack/react-router'
import { AnimatePresence, motion } from 'motion/react'
import { AnimateNumber } from 'motion-plus/react'
import { Suspense, lazy, useEffect, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Loader2,
  ShieldAlert,
} from 'lucide-react'

import type { ReactNode } from 'react'
import type { SubscriptionStatus, TierLimitsResponse } from '@/api/client'
import type { TokenGetter } from '@/hooks/useGetToken'
import type { SubLookup, UplinkCta } from '@/lib/uplinkCta'
import { seo } from '@/lib/seo'
import { faqPage, organization, productOffers } from '@/lib/structured-data'
import { EASE, riseIn } from '@/lib/animations'
import { FALLBACK_LIMITS } from '@/lib/fallbackTierLimits'
import { uplinkCta } from '@/lib/uplinkCta'
import { useScrollrAuth } from '@/hooks/useScrollrAuth'
import { useGetToken } from '@/hooks/useGetToken'
import { billingApi, tierLimitsApi, userApi } from '@/api/client'
import { reportCaught } from '@/lib/errorReport'
import { Modal } from '@/components/Modal'
import FoundingCounterPill from '@/components/FoundingCounterPill'
import { keepLimit } from '@/components/FoundingDowngradeModal'
import { UplinkCapabilityLab } from '@/components/billing/UplinkCapabilityLab'
import {
  DeparturesRow,
  SectionRow,
  TerminalContainer,
} from '@/components/terminal'

const CheckoutModal = lazy(() => import('@/components/billing/CheckoutModal'))

// ── Price IDs (from Stripe via env vars) ───────────────────────
const UPLINK_PRICE_IDS = {
  monthly: import.meta.env.VITE_STRIPE_PRICE_MONTHLY || '',
  annual: import.meta.env.VITE_STRIPE_PRICE_ANNUAL || '',
} as const

type PlanKey = 'monthly' | 'annual'

// ── Pricing ────────────────────────────────────────────────────

const UPLINK_PRICING: Record<PlanKey, { price: number; perMonth: number }> = {
  monthly: { price: 6.99, perMonth: 6.99 },
  annual: { price: 59, perMonth: 4.92 },
}

const MONTHLY_LABEL = `$${UPLINK_PRICING.monthly.price}/MO`
const ANNUAL_LABEL = `$${UPLINK_PRICING.annual.price}/YR`
const ANNUAL_DISCOUNT = '-30%'
// What a year of monthly billing costs over the annual plan.
const ANNUAL_SAVINGS = (
  UPLINK_PRICING.monthly.price * 12 -
  UPLINK_PRICING.annual.price
).toFixed(2)

// Motion+ AnimateNumber rolls the monthly price when the billing switch
// flips. Fixed 2dp format keeps cent values (6.99, 4.92) exact through the
// roll. Client-only: the prerender passes the price as plain text instead.
// The vertical-align nudge matches CountUp's: the digit strips' internal
// line-height sags the inline-flex baseline.
function AnimatedPrice({ value }: { value: number }) {
  return (
    <AnimateNumber
      format={{ minimumFractionDigits: 2, maximumFractionDigits: 2 }}
      locales="en-US"
      style={{ verticalAlign: '0.055em' }}
      transition={{
        y: { type: 'spring', visualDuration: 0.4, bounce: 0.15 },
        layout: { duration: 0.25 },
      }}
    >
      {value}
    </AnimateNumber>
  )
}

// ── What Free includes ─────────────────────────────────────────
//
// Free keeps 1 page. Founding 1,000 accounts keep 3 for life. /tier-limits
// reports a single number for everyone, so the two are spelled out here.

const STANDARD_FREE_PAGES = 1
const FOUNDING_FREE_PAGES = 3

/**
 * Who the Free column is written for. `public` is a signed-out visitor, the
 * prerender, and any account whose allowance could not be read.
 */
type FreeAllowance =
  | { cohort: 'public' }
  | { cohort: 'founding_1000' | 'standard_v2'; pages: number }

const PUBLIC_ALLOWANCE: FreeAllowance = { cohort: 'public' }

const pageCount = (pages: number) =>
  `${pages} ${pages === 1 ? 'page' : 'pages'}`

/**
 * Read an account's Free allowance from the `entitlements` of its overview.
 * Anything missing or unrecognized falls back to the public wording.
 */
export function freeAllowanceFor(entitlements: unknown): FreeAllowance {
  if (typeof entitlements !== 'object' || entitlements === null) {
    return PUBLIC_ALLOWANCE
  }
  const { plan_cohort, free_widget_limit } = entitlements as Record<
    string,
    unknown
  >
  if (plan_cohort !== 'founding_1000' && plan_cohort !== 'standard_v2') {
    return PUBLIC_ALLOWANCE
  }
  const limit =
    typeof free_widget_limit === 'number' ? free_widget_limit : Number.NaN
  return { cohort: plan_cohort, pages: keepLimit(plan_cohort, limit) }
}

function freePagesLabel(allowance: FreeAllowance): string {
  if (allowance.cohort === 'founding_1000') {
    return `${pageCount(allowance.pages)} (Founding 1,000)`
  }
  if (allowance.cohort === 'standard_v2') return pageCount(allowance.pages)
  return `${pageCount(STANDARD_FREE_PAGES)} (${FOUNDING_FREE_PAGES} for Founding 1,000)`
}

// ── Free vs Uplink ledger ──────────────────────────────────────

interface ComparisonRow {
  label: string
  /** null = not on this plan. */
  free: string | null
  /**
   * Other wordings the Free cell can show for a different viewer. The cell
   * keeps room for all of them at once, so the row is the same height at
   * every width before and after a signed-in account's own number arrives.
   */
  freeHold?: Array<string>
  uplink: string
  /** Uplink gives more than Free on this row. */
  uplinkUp?: boolean
}

// Older /tier-limits responses can still have null watchlist limits.
function symbolLimit(limits: TierLimitsResponse, tier: 'free' | 'uplink') {
  return limits.tiers[tier].symbols ?? FALLBACK_LIMITS.tiers[tier].symbols ?? 0
}

export function buildComparison(
  limits: TierLimitsResponse,
  allowance: FreeAllowance = PUBLIC_ALLOWANCE,
): Array<ComparisonRow> {
  const freePages = freePagesLabel(allowance)
  // What a signed-out visitor reads, and what they may read a moment after
  // signing in. Neither is always the taller: which one wraps onto more
  // lines changes with the column's width.
  const otherWordings = [
    freePagesLabel(PUBLIC_ALLOWANCE),
    freePagesLabel({ cohort: 'founding_1000', pages: FOUNDING_FREE_PAGES }),
  ].filter((wording) => wording !== freePages)
  return [
    {
      label: 'Widget pages on your bar',
      free: freePages,
      freeHold: otherWordings,
      uplink: 'Unlimited',
      uplinkUp: true,
    },
    {
      label: 'Symbols per watchlist',
      free: String(symbolLimit(limits, 'free')),
      uplink: String(symbolLimit(limits, 'uplink')),
      uplinkUp: true,
    },
    {
      label: 'Monitors',
      free: 'Any 1 screen',
      uplink: 'Every screen',
      uplinkUp: true,
    },
    {
      label: 'Fill This Display',
      free: null,
      uplink: 'Included',
      uplinkUp: true,
    },
    {
      label: 'Clock, Weather, themes & pinning',
      free: 'Included',
      uplink: 'Included',
    },
    {
      label: 'Live updates',
      free: 'Instant',
      uplink: 'Instant',
    },
    {
      label: 'Priority support & early access',
      free: null,
      uplink: 'Included',
      uplinkUp: true,
    },
  ]
}

// ── Questions (also the faqPage JSON-LD) ───────────────────────

export function buildUplinkFAQ(
  limits: TierLimitsResponse,
): Array<{ question: string; answer: string }> {
  return [
    {
      question: 'What are widgets and pages, and how many do I get?',
      answer: `Each widget, such as NFL scores or a Stocks watchlist, takes one page on your bar. Free includes ${pageCount(STANDARD_FREE_PAGES)} — or ${pageCount(FOUNDING_FREE_PAGES)} for life for Founding 1,000 accounts. Uplink gives you unlimited pages. Clock and Weather sit on the edge and use no pages.`,
    },
    {
      question: 'Can I run Scrollr on more than one monitor?',
      answer:
        'Free docks the bar on any one screen. Uplink puts it on every screen you choose, showing the same pages in sync. Uplink also includes Fill This Display, which turns a spare monitor into a full-screen board of live tiles.',
    },
    {
      question: 'How many symbols fit in a watchlist?',
      answer: `Each Stocks or Crypto watchlist holds up to ${symbolLimit(limits, 'free')} symbols on Free and ${symbolLimit(limits, 'uplink')} on Uplink. News feeds and sports scores have no cap on either plan. If your saved watchlist is already longer, you can keep it or shorten it.`,
    },
    {
      question: 'How fast are live updates?',
      answer:
        'Every plan uses the same live streaming connection, so changes appear automatically when Scrollr receives them. Upstream timing, corrections, outages, and your connection can affect arrival time. Both plans get the same speed.',
    },
    {
      question: 'What happens right after I upgrade, and if I cancel?',
      answer:
        'Scrollr Desktop unlocks on its own a few seconds after checkout, with no license key and no restart. You can cancel any time from the billing portal. If your checkout includes the 7-day free trial, your card is billed when it ends unless you cancel first. After you cancel, nothing is deleted: pages over the Free limit are paused until you come back, and Free stays free.',
    },
  ]
}

// Static JSON-LD source data for the /uplink route. Kept module-scope
// so it serializes cleanly inside head() during prerender. Pricing
// mirrors UPLINK_PRICING. The FAQ uses the same limits as first paint.
const STATIC_TIERS = [
  {
    name: 'Uplink',
    description:
      'Unlimited widget pages, Fill This Display, the bar on every monitor, 50-symbol watchlists, priority support, and early builds.',
    priceMonthly: UPLINK_PRICING.monthly.price,
    priceAnnual: UPLINK_PRICING.annual.price,
  },
]

const STATIC_FAQ = buildUplinkFAQ(FALLBACK_LIMITS)

// ── Hooks ──────────────────────────────────────────────────────

function useTierLimits(): TierLimitsResponse {
  const [limits, setLimits] = useState<TierLimitsResponse>(FALLBACK_LIMITS)
  useEffect(() => {
    let cancelled = false
    tierLimitsApi
      .get()
      .then((data) => {
        if (!cancelled) setLimits(data)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])
  return limits
}

const FOUNDING_CLAIM_RETRY_MS = 2000

/**
 * Work out what a signed-in account keeps on Free, and hand each answer to
 * `show`.
 *
 * The Founding 1,000 spot is claimed first, as the account page does:
 * someone who has just signed up from this page must not be told 1 page a
 * moment before their spot lands. Asking again is harmless. If the claim
 * fails, the account is read anyway, the claim is tried once more a little
 * later, and the account is read again once it goes through, so the page
 * does not stay on the smaller allowance.
 *
 * An account that cannot be read gets the public wording. `stillWanted`
 * turns false once the answer is no longer needed (signed out, page left).
 */
export async function loadFreeAllowance(
  api: {
    claim: () => Promise<unknown>
    overview: () => Promise<{ entitlements?: unknown }>
  },
  show: (allowance: FreeAllowance) => void,
  stillWanted: () => boolean,
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  const claim = () =>
    api.claim().then(
      () => true,
      () => false,
    )
  const read = () =>
    api.overview().then(
      (overview) => freeAllowanceFor(overview.entitlements),
      () => null,
    )

  const claimed = await claim()
  if (!stillWanted()) return
  const first = await read()
  if (!stillWanted()) return
  show(first ?? PUBLIC_ALLOWANCE)
  if (claimed) return

  await wait(FOUNDING_CLAIM_RETRY_MS)
  if (!stillWanted() || !(await claim()) || !stillWanted()) return
  const second = await read()
  // A failed second read keeps what the first one showed.
  if (second && stillWanted()) show(second)
}

/**
 * What the signed-in account keeps on Free. Public wording until the answer
 * arrives, and again if it never does: the page does not wait on this.
 */
function useFreeAllowance(
  isAuthenticated: boolean,
  getToken: TokenGetter,
): FreeAllowance {
  const [allowance, setAllowance] = useState<FreeAllowance>(PUBLIC_ALLOWANCE)
  useEffect(() => {
    if (!isAuthenticated) {
      setAllowance(PUBLIC_ALLOWANCE)
      return
    }
    let wanted = true
    void loadFreeAllowance(
      {
        claim: () => userApi.claimFoundingSlot(getToken),
        overview: () => userApi.overview(getToken),
      },
      setAllowance,
      () => wanted,
    )
    return () => {
      wanted = false
    }
  }, [isAuthenticated, getToken])
  return allowance
}

// ── The page, as markup ────────────────────────────────────────
//
// One view for both renders. The prerender shows it in the signed-out
// state with inert handlers, and UplinkPage shows it again with live auth
// and billing state, so the HTML crawlers read is the page people see and
// nothing jumps when the client takes over.

const LABEL =
  'm-0 font-mono text-xs font-normal uppercase tracking-[0.1em] text-base-content/70'

const BULLETS = (
  freeSymbols: number,
  uplinkSymbols: number,
): Array<[string, string]> => [
  ['Unlimited widget pages', ' for sports, stocks, crypto and news together'],
  ['Fill This Display', ' turns any monitor into a full-screen live grid'],
  ['Every monitor', ' shows the same bar, in sync'],
  [
    `${uplinkSymbols} symbols per watchlist`,
    `, up from ${freeSymbols} on Free`,
  ],
  ['Priority support & early builds', ', straight from the developer'],
]

const PROOF_CARDS = [
  {
    title: 'Instant unlock in Scrollr Desktop',
    body: 'No license key, no restart. When checkout finishes, the desktop app gets a live update and unlocks within seconds.',
    business: false,
  },
  {
    title: 'Your Free setup is never held hostage',
    body: 'Cancel and nothing is deleted. Pages over the Free limit pause until you turn Uplink back on, and Free stays free forever.',
    business: false,
  },
  {
    title: 'Running office TVs or team wallboards?',
    body: 'Scrollr for Business is set up for shared screens in offices, bars and venues.',
    business: true,
  },
]

interface UplinkViewProps {
  limits: TierLimitsResponse
  /** Omitted for a signed-out visitor and in the prerender. */
  freeAllowance?: FreeAllowance
  billingPeriod: PlanKey
  onBillingPeriod: (plan: PlanKey) => void
  /** The per-month price digits, without the dollar sign. */
  price: ReactNode
  cta: UplinkCta
  /** Overrides the CTA's own label while something is in flight. */
  ctaLabel?: string
  ctaBusy?: boolean
  onCta?: () => void
  pastDue?: boolean
  /** Set only for an account on a Stripe trial it can cancel. */
  onCancelTrial?: () => void
  trialCanceling?: boolean
  /** Static prerender renders visible immediately (no opacity:0 initial state). */
  staticRender?: boolean
}

function UplinkView({
  limits,
  freeAllowance = PUBLIC_ALLOWANCE,
  billingPeriod,
  onBillingPeriod,
  price,
  cta,
  ctaLabel,
  ctaBusy = false,
  onCta,
  pastDue = false,
  onCancelTrial,
  trialCanceling = false,
  staticRender = false,
}: UplinkViewProps) {
  const [openFaq, setOpenFaq] = useState<number | null>(null)
  const heroMotion = (step: number) =>
    staticRender ? { initial: false as const } : riseIn(step)

  const freePages =
    freeAllowance.cohort === 'public'
      ? STANDARD_FREE_PAGES
      : freeAllowance.pages
  const freeSymbols = symbolLimit(limits, 'free')
  const uplinkSymbols = symbolLimit(limits, 'uplink')
  const comparisonRows = buildComparison(limits, freeAllowance)
  const faq = buildUplinkFAQ(limits)
  const periodLabel = billingPeriod === 'annual' ? ANNUAL_LABEL : MONTHLY_LABEL

  const ctaNote =
    cta.kind === 'lifetime'
      ? ''
      : cta.kind === 'manage'
        ? cta.note
        : cta.trial
          ? `7 DAYS FREE, THEN ${periodLabel} · CANCEL IN ONE CLICK`
          : `${periodLabel} · CANCEL ANYTIME`

  return (
    <>
      {/* ================================================================
          HERO — the lab on the left, the buy box on the right
          ================================================================ */}
      <section className="border-b border-hairline">
        <TerminalContainer className="grid items-start gap-8 py-8 sm:py-12 lg:grid-cols-[minmax(0,1.35fr)_minmax(340px,410px)]">
          <div className="min-w-0">
            <motion.p
              {...heroMotion(0)}
              className="m-0 mb-3 font-mono text-xs uppercase tracking-[0.12em] text-primary-ink"
            >
              Scrollr Uplink · One paid plan
            </motion.p>
            <motion.h1
              {...heroMotion(1)}
              className="type-display m-0 text-[32px] max-sm:[font-stretch:100%] sm:text-[48px] xl:text-[56px]"
            >
              Your whole desk, <br className="max-sm:hidden" />
              running live.
            </motion.h1>
            <motion.p
              {...heroMotion(2)}
              className="mb-6 mt-4 max-w-[580px] text-base leading-relaxed text-base-content/75 [text-wrap:pretty]"
            >
              Free keeps your bar live on one screen, forever. Uplink unlocks
              unlimited pages, {uplinkSymbols}-symbol watchlists, every monitor,
              and Fill This Display.
            </motion.p>
            <motion.div {...heroMotion(3)}>
              <UplinkCapabilityLab
                freePages={freePages}
                freeSymbols={freeSymbols}
                uplinkSymbols={uplinkSymbols}
              />
            </motion.div>
          </div>

          {/* ── Buy box ─────────────────────────────────────── */}
          <motion.aside
            {...heroMotion(2)}
            aria-labelledby="uplink-buy-box-title"
            className="min-w-0 rounded-[8px] border border-primary-ink/35 bg-panel p-6 shadow-soft-md"
          >
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h2
                  id="uplink-buy-box-title"
                  className="m-0 font-display text-xl font-black uppercase leading-tight"
                >
                  Scrollr Uplink
                </h2>
                <p className="m-0 mt-1 text-sm leading-snug text-base-content/70">
                  Everything unlocked, one simple plan.
                </p>
              </div>
              <span className="rounded-[4px] border border-primary-ink/35 bg-primary/10 px-2 py-1 font-mono text-xs font-semibold tracking-[0.06em] text-primary-ink">
                UNLIMITED
              </span>
            </div>

            <div
              role="group"
              aria-label="Billing period"
              className="mb-5 grid grid-cols-2 gap-1 rounded-[6px] border border-hairline bg-base-75 p-1"
            >
              {(['annual', 'monthly'] as Array<PlanKey>).map((plan) => {
                const active = billingPeriod === plan
                return (
                  <button
                    key={plan}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onBillingPeriod(plan)}
                    className={`relative flex min-h-10 cursor-pointer items-center justify-center gap-2 rounded-[4px] text-xs font-bold transition-colors duration-150 ${
                      active
                        ? 'text-primary-ink'
                        : 'text-base-content/70 hover:text-base-content'
                    }`}
                  >
                    {active && (
                      <motion.span
                        aria-hidden="true"
                        layoutId="uplink-billing-period"
                        className="absolute inset-0 rounded-[4px] border border-primary-ink/35 bg-primary/10"
                        transition={{
                          type: 'spring',
                          stiffness: 500,
                          damping: 35,
                        }}
                      />
                    )}
                    <span className="relative">
                      {plan === 'annual' ? 'Annual' : 'Monthly'}
                    </span>
                    {plan === 'annual' && (
                      <span className="relative rounded-[3px] bg-primary px-1 font-mono text-xs font-bold text-primary-content">
                        {ANNUAL_DISCOUNT}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>

            <div className="flex items-baseline gap-2">
              <span className="font-mono text-[44px] font-semibold leading-none tracking-[-0.03em] tabular-nums">
                ${price}
              </span>
              <span className="font-mono text-xs text-base-content/70">
                /MO
              </span>
            </div>
            {/* Both notes share one grid cell, so the taller one always
                holds the height and the switch moves nothing. */}
            <div className="mt-2 grid">
              {(['annual', 'monthly'] as Array<PlanKey>).map((plan) => {
                const active = billingPeriod === plan
                return (
                  <p
                    key={plan}
                    aria-hidden={!active}
                    className={`col-start-1 row-start-1 m-0 font-mono text-xs leading-4 text-base-content/70 transition-opacity duration-200 ${
                      active ? '' : 'opacity-0'
                    }`}
                  >
                    {plan === 'annual'
                      ? `BILLED ${ANNUAL_LABEL} · SAVE $${ANNUAL_SAVINGS} VS MONTHLY`
                      : `BILLED MONTHLY · ${MONTHLY_LABEL}`}
                  </p>
                )
              })}
            </div>

            <ul className="m-0 mt-5 grid list-none gap-3 p-0 text-sm leading-snug text-base-content/80">
              {BULLETS(freeSymbols, uplinkSymbols).map(([lead, rest]) => (
                <li key={lead} className="flex items-start gap-2">
                  <Check
                    size={16}
                    strokeWidth={3}
                    aria-hidden="true"
                    className="mt-0.5 shrink-0 text-primary-ink"
                  />
                  <span>
                    <strong className="text-base-content">{lead}</strong>
                    {rest}
                  </span>
                </li>
              ))}
            </ul>

            <button
              type="button"
              disabled={ctaBusy}
              onClick={onCta}
              className={`mt-6 block min-h-12 w-full rounded-[4px] bg-primary px-5 text-sm font-bold text-primary-content transition-[filter] hover:brightness-110 ${
                ctaBusy ? 'cursor-default opacity-50' : 'cursor-pointer'
              }`}
            >
              {ctaLabel ?? cta.label}
            </button>
            {/* Two lines are reserved where the note can wrap, so a change
                of plan or account state never moves the footer. */}
            <p
              className={`m-0 mt-2 min-h-8 text-center font-mono text-xs leading-4 lg:min-h-4 ${
                pastDue
                  ? 'text-red-700 dark:text-red-400'
                  : 'text-base-content/70'
              }`}
            >
              {ctaNote}
            </p>

            {/* The same row either way: someone on a trial already has the
                app, so their way out replaces the free-download pitch. */}
            <div className="mt-4 border-t border-hairline-minor pt-3">
              <div className="flex min-h-9 items-center justify-between gap-3 text-xs leading-4 text-base-content/70">
                {onCancelTrial ? (
                  <>
                    <span>No charge if you cancel.</span>
                    <button
                      type="button"
                      onClick={onCancelTrial}
                      disabled={trialCanceling}
                      className="min-h-9 shrink-0 cursor-pointer font-bold text-base-content underline decoration-hairline underline-offset-4 transition-colors hover:text-red-700 disabled:cursor-default disabled:opacity-50 dark:hover:text-red-400"
                    >
                      {trialCanceling ? 'Canceling…' : 'Cancel free trial'}
                    </button>
                  </>
                ) : (
                  <>
                    <span>Just want Free on 1 screen?</span>
                    <Link
                      to="/download"
                      className="flex min-h-9 shrink-0 items-center font-bold text-base-content transition-colors hover:text-primary-ink"
                    >
                      Download Free →
                    </Link>
                  </>
                )}
              </div>
            </div>
          </motion.aside>
        </TerminalContainer>
      </section>

      {/* ================================================================
          PROOF — the ledger, and what upgrading actually does
          ================================================================ */}
      <section className="border-b border-hairline">
        <TerminalContainer className="pb-10 pt-6">
          {/* Live Founding 1,000 count, on a row of its own above both
              columns so their headings stay level. The row keeps one height
              whether the count is loading, showing, or absent (unavailable,
              or every spot gone), so the ledger below never moves: 52px on
              phones, where the pill can wrap to two lines, and 32px from sm
              up, where it always fits on one. */}
          <div
            data-slot="founding-counter"
            className="mb-4 flex min-h-13 max-w-full items-end sm:min-h-8"
          >
            <FoundingCounterPill hideWhenClosed />
          </div>
          <div className="grid gap-8 lg:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-3">
              <h2 className={LABEL}>Free vs Uplink · No hidden paywalls</h2>
              <div className="flex-1 overflow-hidden rounded-[8px] border border-hairline bg-panel">
                <table className="h-full w-full table-fixed border-collapse text-left">
                  <colgroup>
                    <col className="w-[44%]" />
                    <col className="w-[26%]" />
                    <col className="w-[30%]" />
                  </colgroup>
                  <thead>
                    <tr className="border-b border-hairline-minor bg-base-75 font-mono text-xs uppercase tracking-[0.1em] text-base-content/70">
                      <th scope="col" className="px-2 py-3 font-normal sm:px-4">
                        Capability
                      </th>
                      <th
                        scope="col"
                        className="px-1 py-3 text-center font-normal sm:px-4"
                      >
                        Free
                      </th>
                      <th
                        scope="col"
                        className="px-1 py-3 text-center font-normal text-primary-ink sm:px-4"
                      >
                        Uplink
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {comparisonRows.map((row) => (
                      <tr
                        key={row.label}
                        className="border-b border-hairline-minor last:border-b-0"
                      >
                        <th
                          scope="row"
                          className="px-2 py-3 text-sm font-semibold leading-snug sm:px-4"
                        >
                          {row.label}
                        </th>
                        <td className="px-1 py-3 text-center font-mono text-xs text-base-content/70 sm:px-4">
                          {row.free === null ? (
                            <>
                              <span aria-hidden="true">—</span>
                              <span className="sr-only">Not included</span>
                            </>
                          ) : row.freeHold ? (
                            // Every wording shares one grid cell: the
                            // hidden ones hold the height of the tallest.
                            <span className="grid items-center">
                              {row.freeHold.map((wording) => (
                                <span
                                  key={wording}
                                  aria-hidden="true"
                                  className="invisible col-start-1 row-start-1"
                                >
                                  {wording}
                                </span>
                              ))}
                              <span
                                data-free-allowance
                                className="col-start-1 row-start-1"
                              >
                                {row.free}
                              </span>
                            </span>
                          ) : (
                            row.free
                          )}
                        </td>
                        <td
                          className={`px-1 py-3 text-center font-mono text-xs sm:px-4 ${
                            row.uplinkUp
                              ? 'font-semibold text-primary-ink'
                              : 'text-base-content/70'
                          }`}
                        >
                          {row.uplinkUp && <span aria-hidden="true">✓ </span>}
                          {row.uplink}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="flex min-w-0 flex-col gap-3">
              <h2 className={LABEL}>What happens when you upgrade</h2>
              {PROOF_CARDS.map((card) => (
                <article
                  key={card.title}
                  className="flex flex-1 flex-col justify-center rounded-[8px] border border-hairline bg-panel p-4"
                >
                  <h3 className="m-0 text-sm font-bold leading-snug">
                    {card.title}
                  </h3>
                  <p className="m-0 mt-1 text-sm leading-relaxed text-base-content/70">
                    {card.body}
                  </p>
                  {card.business && (
                    <Link
                      to="/business"
                      className="mt-1 flex min-h-6 items-center self-start text-sm font-bold text-primary-ink underline decoration-primary-ink/35 underline-offset-4 transition-colors hover:decoration-primary-ink"
                    >
                      See Scrollr for Business →
                    </Link>
                  )}
                </article>
              ))}
            </div>
          </div>
        </TerminalContainer>
      </section>

      {/* ================================================================
          QUESTIONS — accordion ledger (the same list feeds faqPage JSON-LD)
          ================================================================ */}
      <section>
        <TerminalContainer>
          <SectionRow tag="QUESTIONS" stat={`${faq.length} ANSWERS`} />
          <div className="pb-6">
            {faq.map((f, i) => {
              const open = openFaq === i
              return (
                <div
                  key={f.question}
                  className="border-b border-hairline-minor last:border-b-0"
                >
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setOpenFaq(open ? null : i)}
                    className="flex w-full cursor-pointer items-baseline justify-between gap-5 py-5 text-left"
                  >
                    <span className="flex items-baseline gap-4">
                      <span className="font-mono text-xs text-base-content/70">
                        Q{String(i + 1).padStart(2, '0')}
                      </span>
                      <span className="text-base font-semibold leading-snug">
                        {f.question}
                      </span>
                    </span>
                    <AnimatePresence mode="wait" initial={false}>
                      <motion.span
                        key={open ? 'minus' : 'plus'}
                        initial={{ opacity: 0, scale: 0.5 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, scale: 0.5 }}
                        transition={{ duration: 0.1 }}
                        className="inline-block w-[1ch] text-center font-mono text-sm text-primary-ink"
                        aria-hidden="true"
                      >
                        {open ? '−' : '+'}
                      </motion.span>
                    </AnimatePresence>
                  </button>
                  <AnimatePresence initial={false}>
                    {open && (
                      <motion.div
                        key="answer"
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        transition={{ duration: 0.3, ease: EASE }}
                        className="overflow-hidden"
                      >
                        <p className="m-0 max-w-[760px] pb-6 text-sm leading-relaxed text-base-content/75 sm:pl-12">
                          {f.answer}
                        </p>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              )
            })}
          </div>
        </TerminalContainer>
      </section>

      {/* ================================================================
          FREE-TIER ESCAPE ROW
          ================================================================ */}
      <section className="border-b border-hairline">
        <TerminalContainer>
          <DeparturesRow
            index="00"
            label="Not ready? The free tier isn't a trial."
            meta="Free stays free, forever. No card, no clock."
            action="DOWNLOAD FREE ↓"
            to="/download"
          />
        </TerminalContainer>
      </section>
    </>
  )
}

// What a signed-out visitor is offered; also what the prerender shows.
const SIGNED_OUT_CTA = uplinkCta({
  isAuthenticated: false,
  sub: null,
  lookup: 'idle',
})

function UplinkPrerender() {
  return (
    <div className="min-h-dvh">
      <UplinkView
        limits={FALLBACK_LIMITS}
        billingPeriod="annual"
        onBillingPeriod={() => {}}
        price={UPLINK_PRICING.annual.perMonth.toFixed(2)}
        cta={SIGNED_OUT_CTA}
        staticRender
      />
    </div>
  )
}

export const Route = createFileRoute('/uplink')({
  validateSearch: (
    search: Record<string, unknown>,
  ): { plan?: PlanKey; session_id?: string } => {
    const p = search.plan
    return p === 'monthly' || p === 'annual' ? { plan: p } : {}
  },
  head: () =>
    seo({
      title: 'Scrollr Uplink: Pricing & Plans',
      description:
        'Scrollr Uplink unlocks unlimited widget pages, Fill This Display, every monitor, and 50-symbol watchlists for $6.99/month or $59/year. Free stays free forever.',
      path: '/uplink',
      image: 'https://myscrollr.com/og/uplink.png',
      type: 'product',
      jsonLd: [organization, productOffers(STATIC_TIERS), faqPage(STATIC_FAQ)],
    }),
  component: () => (
    <ClientOnly fallback={<UplinkPrerender />}>
      <UplinkPage />
    </ClientOnly>
  ),
})

// ── Page Component ──────────────────────────────────────────────

function UplinkPage() {
  const { plan: initialPlan } = Route.useSearch()
  const { isAuthenticated, signIn } = useScrollrAuth()
  const getToken = useGetToken()

  const tierLimits = useTierLimits()
  const freeAllowance = useFreeAllowance(isAuthenticated, getToken)

  const [checkoutPlan, setCheckoutPlan] = useState<{
    name: string
    tier: 'uplink'
    priceId: string
    price: number
    interval: PlanKey
    perMonth: number
  } | null>(null)
  const [checkoutSuccess, setCheckoutSuccess] = useState(false)
  // Annual is the default view unless ?plan=monthly brought the visitor here.
  const [billingPeriod, setBillingPeriod] = useState<PlanKey>(
    initialPlan ?? 'annual',
  )
  const [currentSub, setCurrentSub] = useState<SubscriptionStatus | null>(null)
  const [subLookup, setSubLookup] = useState<SubLookup>('idle')
  const [openingPortal, setOpeningPortal] = useState(false)
  const [planChangeError, setPlanChangeError] = useState<string | null>(null)
  const [showTrialCancelModal, setShowTrialCancelModal] = useState(false)
  const [trialCanceling, setTrialCanceling] = useState(false)

  // A Stripe trial: cancelable, billed when it ends. The cardless trial is
  // also "trialing" but has no subscription behind it, so it gets the
  // checkout button instead (uplinkCta).
  const isTrialing =
    currentSub?.status === 'trialing' && !currentSub.cardless_trial
  // The 7-day trial is advertised only where checkout would grant it:
  // always to signed-out visitors (and in the prerender), to a signed-in
  // account only once its lookup confirms it never had a trial.
  const cta = uplinkCta({
    isAuthenticated,
    sub: currentSub,
    lookup: subLookup,
  })

  // Nothing to click for a lifetime member, while the portal opens, or until
  // a signed-in account's subscription is known (a subscriber must never be
  // shown a checkout button for the moment the lookup is in flight).
  const uplinkButtonBusy =
    cta.kind === 'lifetime' || openingPortal || subLookup === 'loading'

  // Fetch subscription status on mount (when authenticated). A failed lookup
  // is remembered: the page must not promise a trial it could not confirm.
  useEffect(() => {
    if (!isAuthenticated) {
      setCurrentSub(null)
      setSubLookup('idle')
      return
    }
    let cancelled = false
    setSubLookup('loading')
    billingApi
      .getSubscription(getToken)
      .then((sub) => {
        if (cancelled) return
        setCurrentSub(sub)
        setSubLookup('loaded')
      })
      .catch((err: unknown) => {
        reportCaught('billing', 'subscription', err)
        if (!cancelled) setSubLookup('error')
      })
    return () => {
      cancelled = true
    }
  }, [isAuthenticated, getToken, checkoutSuccess])

  // Existing subscribers manage what they have in the Stripe billing portal
  // (card, invoices, monthly/annual, cancel) instead of a second checkout.
  const openBillingPortal = async () => {
    setPlanChangeError(null)
    setOpeningPortal(true)
    try {
      const { url } = await billingApi.createPortalSession(getToken)
      window.location.href = url
    } catch (err) {
      reportCaught('billing', 'portal', err)
      setPlanChangeError(
        err instanceof Error ? err.message : 'Failed to open billing portal',
      )
      setOpeningPortal(false)
    }
  }

  const handleSelectUplink = (plan: PlanKey) => {
    if (!isAuthenticated) {
      signIn(`/uplink?plan=${plan}`)
      return
    }
    setPlanChangeError(null)
    const priceId = UPLINK_PRICE_IDS[plan]
    const periodPricing = UPLINK_PRICING[plan]
    setCheckoutPlan({
      name: 'Uplink',
      tier: 'uplink',
      priceId,
      price: periodPricing.price,
      interval: plan,
      perMonth: periodPricing.perMonth,
    })
  }

  return (
    <div className="min-h-dvh">
      {/* ── Checkout Modal ──────────────────────────────────── */}
      {checkoutPlan && (
        <Suspense
          fallback={
            <Modal
              ariaLabel="Loading checkout"
              onClose={() => setCheckoutPlan(null)}
            >
              <Loader2 size={24} className="animate-spin text-primary" />
            </Modal>
          }
        >
          <CheckoutModal
            plan={checkoutPlan}
            getToken={getToken}
            onSuccess={() => {
              setCheckoutPlan(null)
              setCheckoutSuccess(true)
            }}
            onClose={() => setCheckoutPlan(null)}
          />
        </Suspense>
      )}

      {/* ── Trial Cancel Retention Modal ──────────────────────── */}
      {showTrialCancelModal && (
        <Modal
          ariaLabelledBy="trial-cancel-modal-title"
          onClose={() => setShowTrialCancelModal(false)}
          panelClassName="relative mx-4 w-full max-w-sm outline-none"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="space-y-4 rounded-[8px] border border-hairline bg-panel p-6"
          >
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-error/10">
                <ShieldAlert size={20} className="text-error" />
              </div>
              <h3
                id="trial-cancel-modal-title"
                className="text-sm font-semibold text-base-content/80"
              >
                Cancel your free trial?
              </h3>
            </div>

            <div className="space-y-3 text-xs leading-relaxed text-base-content/50">
              <p>
                If you cancel now, you&apos;ll lose unlimited widget access
                immediately and return to Free
                {freeAllowance.cohort === 'public'
                  ? '.'
                  : `, which keeps ${pageCount(freeAllowance.pages)} on your bar.`}
              </p>
              <p className="font-semibold text-base-content/70">
                This is the only free trial offered per account. Once canceled,
                you&apos;ll need a paid plan to unlock unlimited widgets again.
              </p>
              <p>
                Your card has not been charged and won&apos;t be if you cancel.
              </p>
            </div>

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowTrialCancelModal(false)}
                className="flex-1 rounded-[4px] border border-primary/30 py-2.5 text-xs font-semibold text-primary transition-colors hover:bg-primary/10"
              >
                Keep My Trial
              </button>
              <button
                type="button"
                onClick={async () => {
                  setTrialCanceling(true)
                  setShowTrialCancelModal(false)
                  setPlanChangeError(null)
                  try {
                    await billingApi.cancelSubscription(getToken)
                  } catch (err) {
                    reportCaught('billing', 'cancel', err)
                    setPlanChangeError('Failed to cancel trial')
                    setTrialCanceling(false)
                    return
                  }
                  setCheckoutSuccess(false)
                  try {
                    const sub = await billingApi.getSubscription(getToken)
                    setCurrentSub(sub)
                  } catch {
                    // Cancel succeeded even if the status refetch failed.
                    setCurrentSub((prev) =>
                      prev
                        ? { ...prev, status: 'canceled', had_prior_sub: true }
                        : prev,
                    )
                  } finally {
                    setTrialCanceling(false)
                  }
                }}
                className="flex-1 rounded-[4px] border border-error/30 py-2.5 text-xs font-semibold text-error/60 transition-colors hover:bg-error/10 hover:text-error"
              >
                Cancel Trial
              </button>
            </div>
          </motion.div>
        </Modal>
      )}

      {/* ── Checkout Success Banner ─────────────────────────── */}
      {checkoutSuccess && (
        <motion.div
          initial={{ opacity: 0, y: -20 }}
          animate={{ opacity: 1, y: 0 }}
          className="fixed left-1/2 top-24 z-40 flex max-w-md -translate-x-1/2 items-center gap-3 rounded-[4px] border border-success/30 bg-success/10 px-6 py-4 backdrop-blur-sm"
        >
          <CheckCircle2 size={18} className="shrink-0 text-success" />
          <div>
            <p className="text-xs font-bold text-success">Uplink Activated</p>
            <p className="text-[11px] text-base-content/60">
              {isTrialing
                ? 'Your 7-day free trial is active.'
                : 'Uplink is now active on your account.'}{' '}
              Scrollr Desktop unlocks on its own within a few seconds. If it
              does not, restart the app.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setCheckoutSuccess(false)}
            className="ml-2 text-xs text-base-content/40 transition-colors hover:text-base-content/70"
          >
            &times;
          </button>
        </motion.div>
      )}

      {/* ── Error Banner ─────────────────────────────────────── */}
      {planChangeError && (
        <motion.div
          initial={{ opacity: 0, y: -20 }}
          animate={{ opacity: 1, y: 0 }}
          className="fixed left-1/2 top-24 z-40 flex -translate-x-1/2 items-center gap-3 rounded-[4px] border border-error/30 bg-error/10 px-6 py-4 backdrop-blur-sm"
        >
          <AlertTriangle size={18} className="text-error" />
          <div>
            <p className="text-xs font-bold text-error">Billing Error</p>
            <p className="text-[11px] text-base-content/60">
              {planChangeError}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setPlanChangeError(null)}
            className="ml-4 text-xs text-base-content/40 transition-colors hover:text-base-content/70"
          >
            ✕
          </button>
        </motion.div>
      )}

      <UplinkView
        limits={tierLimits}
        freeAllowance={freeAllowance}
        billingPeriod={billingPeriod}
        onBillingPeriod={setBillingPeriod}
        price={<AnimatedPrice value={UPLINK_PRICING[billingPeriod].perMonth} />}
        cta={cta}
        ctaLabel={openingPortal ? 'Opening…' : undefined}
        ctaBusy={uplinkButtonBusy}
        onCta={() =>
          cta.kind === 'manage'
            ? void openBillingPortal()
            : handleSelectUplink(billingPeriod)
        }
        pastDue={currentSub?.status === 'past_due'}
        onCancelTrial={
          isTrialing ? () => setShowTrialCancelModal(true) : undefined
        }
        trialCanceling={trialCanceling}
      />
    </div>
  )
}
