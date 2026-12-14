import { ClientOnly, Link, createFileRoute } from '@tanstack/react-router'
import { AnimatePresence, motion } from 'motion/react'
import { AnimateNumber } from 'motion-plus/react'
import { Suspense, lazy, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, Loader2, ShieldAlert } from 'lucide-react'

import type {
  LifetimeAvailability,
  SubscriptionStatus,
  TierLimitsResponse,
} from '@/api/client'
import { seo } from '@/lib/seo'
import { faqPage, organization, productOffers } from '@/lib/structured-data'
import { EASE } from '@/lib/animations'
import { FALLBACK_LIMITS } from '@/lib/fallbackTierLimits'
import { useScrollrAuth } from '@/hooks/useScrollrAuth'
import { useGetToken } from '@/hooks/useGetToken'
import { billingApi, tierLimitsApi } from '@/api/client'
import { Modal } from '@/components/Modal'
import {
  DeparturesRow,
  PageHeader,
  SectionRow,
  StepsGrid,
  TerminalContainer,
} from '@/components/terminal'

const CheckoutModal = lazy(() => import('@/components/billing/CheckoutModal'))

// ── Price IDs (from Stripe via env vars) ───────────────────────
const UPLINK_PRICE_IDS = {
  monthly: import.meta.env.VITE_STRIPE_PRICE_MONTHLY || '',
  annual: import.meta.env.VITE_STRIPE_PRICE_ANNUAL || '',
} as const

type PlanKey = 'monthly' | 'annual'
type BillingView = PlanKey | 'lifetime'

// Motion+ AnimateNumber rolls the per-tier monthly price when the
// billing toggle flips. Fixed 2dp format keeps cent values (4.99, 3.25)
// exact through the roll. This page is ClientOnly, so no SSR wrapper is
// needed. The vertical-align nudge matches CountUp's: the digit strips'
// internal line-height sags the inline-flex baseline.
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

// Static JSON-LD source data for the /uplink route. Kept module-scope
// so it serializes cleanly inside head() during prerender. Pricing
// mirrors the in-file UPLINK_PRICING constant; widget counts mirror
// FALLBACK_LIMITS.max_widgets — keep all three in sync.
const STATIC_TIERS = [
  {
    name: 'Uplink',
    description:
      'Unlimited widgets at once, priority support, and early access to new widgets.',
    priceMonthly: 4.99,
    priceAnnual: 39,
  },
]

const STATIC_FAQ = [
  {
    question: 'What are widgets, and how many do I get?',
    answer:
      'Widgets are the building blocks of your ticker: MLB scores, a stocks watchlist, crypto prices, your news feed, and more. Each widget is a page on your bar: 3 on Free, and unlimited on Uplink. Clock and Weather sit on the edge of the bar and are free. Each widget holds as much as you want inside it — track a hundred stocks in one Stocks widget and it is still one page.',
  },
  {
    question: 'How fast are live updates?',
    answer:
      'Every plan uses the same live streaming connection, so changes appear automatically when Scrollr receives them. Upstream timing, corrections, outages, and your connection can affect arrival time; there is no faster tier to buy.',
  },
  {
    question: 'Are there limits inside a widget?',
    answer:
      'No. Every plan holds unlimited items inside each widget: track 5 or 500 symbols in your Stocks widget, follow every source in your news feeds. Uplink removes the 3-widget limit so you can run as many widgets at once as you want.',
  },
  {
    question: 'What does Founding Lifetime include?',
    answer:
      'Founding Lifetime is a one-time $79 payment for permanent unlimited Uplink access for the lifetime of the Scrollr product, with no recurring billing. Availability is capped at 50 founding spots and enforced automatically at checkout.',
  },
  {
    question: 'Is the app different on paid plans?',
    answer:
      'No. Free and Uplink are the exact same app with the same widgets and live updates. Paying unlocks unlimited widgets at once, priority support, and early access to new builds.',
  },
]

function UplinkPrerender() {
  return (
    <div>
      <PageHeader
        eyebrowLeft="UPLINK ／ PRICING"
        eyebrowRight="LIVE UPDATES INCLUDED ON EVERY PLAN"
        line1="Plans for more"
        line2="widgets at once"
        sub="Plans for more widgets at once — unlock unlimited widgets, priority support, and early access. The free app keeps three widgets running, and Clock and Weather are free on every plan."
        actions={
          <Link
            to="/download"
            className="inline-flex rounded-[4px] bg-primary px-7 py-4 font-bold text-primary-content"
          >
            Download Scrollr →
          </Link>
        }
      />
      <section className="border-b border-hairline">
        <TerminalContainer className="py-12">
          <h2 className="type-display mb-8 text-3xl">Monthly or annual</h2>
          <div className="grid gap-px bg-hairline md:grid-cols-2">
            <article className="bg-base-75 p-6">
              <h3 className="font-display text-2xl font-bold">Free</h3>
              <p className="mt-3 text-base-content/60">
                Three widgets at once, plus free Clock and Weather, with live
                updates forever.
              </p>
              <p className="mt-6 font-mono text-sm text-base-content/60">
                $0 forever
              </p>
            </article>
            {STATIC_TIERS.map((tier) => (
              <article key={tier.name} className="bg-base-75 p-6">
                <h3 className="font-display text-2xl font-bold">{tier.name}</h3>
                <p className="mt-3 text-base-content/60">{tier.description}</p>
                <p className="mt-6 font-mono text-sm text-primary">
                  ${tier.priceMonthly.toFixed(2)}/month · $
                  {tier.priceAnnual.toFixed(0)}/year
                </p>
              </article>
            ))}
          </div>
          <p className="mt-8 text-sm text-base-content/55">
            Prefer one payment?{' '}
            <Link to="/uplink/lifetime" className="text-primary underline">
              See the $79 founding-member lifetime option (50 spots).
            </Link>
          </p>
        </TerminalContainer>
      </section>
    </div>
  )
}

export const Route = createFileRoute('/uplink')({
  validateSearch: () => ({}),
  head: () =>
    seo({
      title: 'Scrollr Uplink: Pricing & Plans',
      description:
        'Scrollr Uplink unlocks unlimited widgets at once, priority support, and early access for $4.99/month or $39/year — plus a $79 founding lifetime option limited to 50 spots.',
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

// ── Comparison Data ─────────────────────────────────────────────

interface ComparisonRow {
  label: string
  free: string
  uplink: string
  uplinkUp?: boolean
}

function buildComparison(limits: TierLimitsResponse): Array<ComparisonRow> {
  const free = limits.tiers.free
  const uplink = limits.tiers.uplink

  const widgets = (n: number | null): string =>
    n === null ? 'Unlimited' : `${n} pages`

  return [
    {
      label: 'Pages on your bar',
      free: widgets(free.max_widgets),
      uplink: widgets(uplink.max_widgets),
      uplinkUp: true,
    },
    {
      label: 'Clock & Weather on edge',
      free: 'Included',
      uplink: 'Included',
    },
    {
      label: 'Items inside each widget',
      free: 'Unlimited',
      uplink: 'Unlimited',
    },
    {
      label: 'Live updates',
      free: 'Instant',
      uplink: 'Instant',
    },
    {
      label: 'Early Access',
      free: 'No',
      uplink: 'Yes',
      uplinkUp: true,
    },
    {
      label: 'Priority Support',
      free: 'No',
      uplink: 'Yes',
      uplinkUp: true,
    },
  ]
}

// ── Pricing Plans ──────────────────────────────────────────────

interface PricingPlan {
  price: number
  period: string
  perMonth: number
  savings?: string
}

const UPLINK_PRICING: Record<PlanKey, PricingPlan> = {
  monthly: { price: 4.99, period: '/mo', perMonth: 4.99 },
  annual: {
    price: 39,
    period: '/yr',
    perMonth: 3.25,
    savings: 'SAVE 35%',
  },
}

const LIFETIME_PRICE = 79
const FALLBACK_LIFETIME_CAP = 50

function hasActivePaidSubscription(sub: SubscriptionStatus | null): boolean {
  if (!sub) return false
  if (sub.lifetime) return true
  if (sub.plan === 'free') return false
  return (
    sub.status === 'active' ||
    sub.status === 'trialing' ||
    sub.status === 'canceling'
  )
}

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

function useLifetimeAvailability(): LifetimeAvailability | null {
  const [availability, setAvailability] = useState<LifetimeAvailability | null>(
    null,
  )
  useEffect(() => {
    let cancelled = false
    billingApi
      .getLifetimeAvailability()
      .then((data) => {
        if (!cancelled) setAvailability(data)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])
  return availability
}

// ── Uplink FAQ ─────────────────────────────────────────────────

function buildUplinkFAQ(
  limits: TierLimitsResponse,
): Array<{ question: string; answer: string }> {
  const free = limits.tiers.free
  return [
    {
      question: 'What are widgets, and how many do I get?',
      answer: `Widgets are the building blocks of your ticker: MLB scores, a stocks watchlist, crypto prices, your news feed, and more. Each widget is a page on your bar: ${free.max_widgets} on Free, and unlimited on Uplink. Clock and Weather sit on the edge of the bar and are free. Each widget holds as much as you want inside it — track a hundred stocks in one Stocks widget and it is still one page.`,
    },
    ...STATIC_FAQ.slice(1),
  ]
}

// ── Perks (SEC 02) ─────────────────────────────────────────────

const PERKS = [
  {
    num: '01',
    title: 'Unlimited widgets',
    body: 'Free runs three widgets at once. Uplink removes the cap completely — run NFL, NBA, Stocks, Crypto, and News together without swapping slots.',
  },
  {
    num: '02',
    title: 'Priority support',
    body: "Paid members jump the queue. Real humans, usually the one who wrote the code you're asking about.",
  },
  {
    num: '03',
    title: 'Early access',
    body: 'When a release needs a test run, Uplink members see it first before wide rollout. You fund the roadmap; you see it first.',
  },
]

const ASSURANCES = [
  '✓ 7-DAY FREE TRIAL',
  '✓ CANCEL WITH ONE CLICK',
  '✓ NO HIDDEN FEES',
  '✓ INSTANT ACTIVATION',
  '✓ FREE TIER ALWAYS INCLUDED',
]

// ── Comparison cell ────────────────────────────────────────────

function CompareCell({ value, up }: { value: string; up?: boolean }) {
  if (value === 'No') {
    return (
      <span
        className="font-mono text-xs text-base-content/30"
        aria-label="Not included"
      >
        —
      </span>
    )
  }
  if (up) {
    return <span className="font-mono text-xs text-primary">✓ {value}</span>
  }
  return <span className="font-mono text-xs text-base-content/55">{value}</span>
}

// ── Page Component ──────────────────────────────────────────────

function UplinkPage() {
  const { isAuthenticated, signIn } = useScrollrAuth()
  const getToken = useGetToken()

  const tierLimits = useTierLimits()
  const lifetimeAvailability = useLifetimeAvailability()

  const comparisonRows = useMemo(
    () => buildComparison(tierLimits),
    [tierLimits],
  )
  const uplinkFAQ = useMemo(() => buildUplinkFAQ(tierLimits), [tierLimits])

  const [checkoutPlan, setCheckoutPlan] = useState<{
    name: string
    tier: 'uplink'
    priceId: string
    price: number
    interval: PlanKey
    perMonth: number
  } | null>(null)
  const [checkoutSuccess, setCheckoutSuccess] = useState(false)
  const [billingView, setBillingView] = useState<BillingView>('annual')
  const [currentSub, setCurrentSub] = useState<SubscriptionStatus | null>(null)
  const [planChangeError, setPlanChangeError] = useState<string | null>(null)
  const [showTrialCancelModal, setShowTrialCancelModal] = useState(false)
  const [trialCanceling, setTrialCanceling] = useState(false)
  const [openFaq, setOpenFaq] = useState<number | null>(null)

  const isLifetime = billingView === 'lifetime'
  const billingPeriod: PlanKey = isLifetime ? 'annual' : billingView

  const isAlreadyPaid = hasActivePaidSubscription(currentSub)
  const isTrialing = currentSub?.status === 'trialing'
  const hadPriorSub = currentSub?.had_prior_sub ?? false

  const lifetimeTotal = lifetimeAvailability?.total ?? FALLBACK_LIFETIME_CAP
  const lifetimeSoldOut = lifetimeAvailability?.sold_out === true
  const lifetimeSpotsLabel = lifetimeAvailability
    ? lifetimeSoldOut
      ? 'SOLD OUT'
      : `${lifetimeAvailability.remaining} / ${lifetimeAvailability.total} SPOTS LEFT`
    : `${lifetimeTotal} FOUNDING SPOTS`

  // Fetch subscription status on mount (when authenticated)
  useEffect(() => {
    if (!isAuthenticated) {
      setCurrentSub(null)
      return
    }
    billingApi
      .getSubscription(getToken)
      .then(setCurrentSub)
      .catch(() => {})
  }, [isAuthenticated, getToken, checkoutSuccess])

  const handleSelectUplink = (plan: PlanKey) => {
    if (!isAuthenticated) {
      signIn('/uplink')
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

  const getUplinkCtaLabel = (): string => {
    if (currentSub?.lifetime) return 'Lifetime active'
    if (isTrialing) return 'Trial active'
    if (isAlreadyPaid) return 'Current plan'
    return hadPriorSub ? 'Subscribe to Uplink' : 'Start 7-day free trial'
  }

  const billingTabs: Array<{ id: BillingView; label: string }> = [
    { id: 'monthly', label: 'MONTHLY' },
    { id: 'annual', label: 'ANNUAL · SAVE 35%' },
    { id: 'lifetime', label: 'LIFETIME · LIMITED' },
  ]

  const freeSlots = tierLimits.tiers.free.max_widgets ?? 3
  const uplinkPricing = UPLINK_PRICING[billingPeriod]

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
            hasTrial={!hadPriorSub}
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
                immediately and return to the 3-widget free tier.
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
                  try {
                    await billingApi.cancelSubscription(getToken)
                    const sub = await billingApi.getSubscription(getToken)
                    setCurrentSub(sub)
                  } catch {
                    setPlanChangeError('Failed to cancel trial')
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
              {currentSub?.status === 'trialing'
                ? 'Your 7-day free trial is active with unlimited widgets. If Scrollr Desktop is already open, restart it or refresh your account to unlock right away.'
                : 'Unlimited widgets are now active on your account. If Scrollr Desktop is already open, restart it or refresh your account to unlock right away.'}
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

      {/* ================================================================
          HEADER
          ================================================================ */}
      <PageHeader
        eyebrowLeft="UPLINK ／ PRICING"
        eyebrowRight="ONE UNLIMITED PLAN · 7-DAY FREE TRIAL · CANCEL ANYTIME"
        line1="Unlimited widgets."
        line2="One simple plan."
        sub="Free gives you three widgets, Clock, Weather, and live updates forever. Uplink removes the widget cap completely — no tiered feature matrix to squint at."
        actions={
          <div className="flex flex-wrap gap-1.5 font-mono text-xs tracking-[0.1em]">
            {billingTabs.map((tab) => {
              const active = billingView === tab.id
              const amber = tab.id === 'lifetime'
              return (
                <motion.button
                  key={tab.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setBillingView(tab.id)}
                  whileTap={{ scale: 0.97 }}
                  transition={{ type: 'spring', stiffness: 500, damping: 30 }}
                  className={`relative cursor-pointer whitespace-nowrap rounded-[4px] border px-[18px] py-2.5 transition-colors ${
                    active
                      ? amber
                        ? 'border-transparent text-[#fbbf24]'
                        : 'border-transparent text-primary'
                      : 'border-hairline text-base-content/50 hover:text-base-content/80'
                  }`}
                >
                  {active && (
                    <motion.span
                      aria-hidden="true"
                      layoutId="billing-tab"
                      className={`absolute inset-0 rounded-[4px] border ${
                        amber
                          ? 'border-[#fbbf24]/45 bg-[#fbbf24]/10'
                          : 'border-primary/45 bg-primary/10'
                      }`}
                      transition={{
                        type: 'spring',
                        stiffness: 500,
                        damping: 35,
                      }}
                    />
                  )}
                  <span className="relative">{tab.label}</span>
                </motion.button>
              )
            })}
          </div>
        }
      />

      {/* ================================================================
          PLANS — 2 cards (Free + Uplink) / Lifetime card
          ================================================================ */}
      <section className="border-b border-hairline">
        <TerminalContainer>
          <AnimatePresence mode="wait" initial={false}>
            {isLifetime ? (
              <motion.div
                key="lifetime-reveal"
                initial={{ opacity: 0, scale: 0.96 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.97, y: 6 }}
                transition={{ duration: 0.45, ease: EASE }}
                className="py-11"
              >
                <div className="relative">
                  <div
                    className="pointer-events-none absolute inset-0"
                    aria-hidden="true"
                  >
                    <motion.div
                      className="absolute left-1/2 top-1/2 h-[420px] w-[560px] -translate-x-1/2 -translate-y-1/2"
                      style={{
                        background:
                          'radial-gradient(ellipse at center, rgba(251,191,36,0.10) 0%, rgba(251,191,36,0.03) 45%, transparent 70%)',
                        filter: 'blur(40px)',
                      }}
                      animate={{ scale: [1, 1.12, 1], opacity: [0.5, 1, 0.5] }}
                      transition={{
                        duration: 5,
                        repeat: Infinity,
                        ease: 'easeInOut',
                      }}
                    />
                  </div>

                  <div className="relative grid items-center gap-10 rounded-[8px] border border-[#fbbf24]/40 bg-[#fbbf24]/[0.03] px-7 py-10 sm:px-10 md:grid-cols-[1.2fr_1fr] md:gap-12">
                    <div
                      className="absolute -right-px -top-px bg-warning px-3 py-[5px] font-mono text-[10px] font-semibold tracking-[0.12em] text-primary-content"
                      style={{ borderRadius: '0 8px 0 6px' }}
                    >
                      {lifetimeSpotsLabel}
                    </div>
                    <div>
                      <div className="mb-3.5 font-mono text-[11px] tracking-[0.14em] text-[#fbbf24]">
                        FOUNDING LIFETIME
                      </div>
                      <h2
                        className="m-0 mb-3.5 font-display font-extrabold uppercase"
                        style={{
                          fontSize: 'clamp(28px, 3.4vw, 44px)',
                          fontStretch: '115%',
                          lineHeight: 1.05,
                        }}
                      >
                        One payment.
                        <br />
                        <span className="text-[#fbbf24]">
                          Unlimited widgets, forever.
                        </span>
                      </h2>
                      <p className="m-0 max-w-[460px] text-[15.5px] leading-[1.65] text-base-content/60 [text-wrap:pretty]">
                        Permanent Uplink access for the lifetime of the Scrollr
                        product: unlimited pages on your bar, priority support,
                        and early access. Capped at {lifetimeTotal} founding
                        spots — pays for itself vs Uplink Annual ($39/yr) in 2
                        years.
                      </p>
                    </div>
                    <div className="flex flex-col items-start gap-[18px]">
                      <div className="flex items-baseline gap-2.5">
                        <span className="font-mono text-[56px] font-semibold tracking-[-0.02em]">
                          ${LIFETIME_PRICE}
                        </span>
                        <span className="font-mono text-[13px] text-base-content/45">
                          ONCE
                        </span>
                      </div>
                      <Link
                        to="/uplink/lifetime"
                        className="inline-block rounded-[4px] bg-warning px-[30px] py-3.5 text-[15px] font-bold text-primary-content transition-[filter] hover:brightness-110"
                      >
                        {lifetimeSoldOut
                          ? 'View founding status'
                          : 'Claim a founding spot'}
                      </Link>
                      <div className="font-mono text-[10.5px] text-base-content/45">
                        NO SUBSCRIPTION · NO RENEWAL · STRIPE
                      </div>
                    </div>
                  </div>
                </div>
              </motion.div>
            ) : (
              <motion.div
                key="tier-cards"
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.97, y: 6 }}
                transition={{ duration: 0.35, ease: EASE }}
                className="py-11"
              >
                <div className="mx-auto grid max-w-[880px] grid-cols-1 items-stretch gap-5 md:grid-cols-2">
                  {/* ── FREE CARD ─────────────────────────────── */}
                  <motion.div
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    whileHover={{
                      y: -3,
                      transition: {
                        type: 'spring',
                        stiffness: 400,
                        damping: 28,
                      },
                    }}
                    transition={{ delay: 0.03, duration: 0.5, ease: EASE }}
                    className="relative flex flex-col rounded-[8px] border border-hairline bg-panel p-8 transition-colors duration-150 hover:border-primary/35"
                  >
                    <div className="font-display text-xl font-extrabold uppercase tracking-[0.02em]">
                      Free
                    </div>
                    <div className="mb-6 mt-1.5 min-h-[20px] text-[14px] text-base-content/60">
                      Start here. Free forever.
                    </div>

                    <div className="flex items-baseline gap-2">
                      <span className="font-mono text-[44px] font-semibold tracking-[-0.02em]">
                        $0
                      </span>
                      <span className="font-mono text-[13px] text-base-content/45">
                        /MO
                      </span>
                    </div>
                    <div className="mb-[26px] mt-2 flex min-h-[22px] items-center font-mono text-[11px] tracking-[0.06em] text-base-content/45">
                      NO CARD REQUIRED
                    </div>

                    <div className="mb-1.5 flex min-h-[34px] items-center">
                      <span className="flex flex-wrap gap-1.5">
                        {Array.from({ length: freeSlots }, (_, s) => (
                          <motion.span
                            key={s}
                            initial={{ opacity: 0, scale: 0 }}
                            animate={{ opacity: 1, scale: 1 }}
                            transition={{
                              delay: 0.18 + s * 0.04,
                              type: 'spring',
                              stiffness: 500,
                              damping: 28,
                            }}
                            className="h-[14px] w-[14px] rounded-[2px] bg-primary/75"
                          />
                        ))}
                      </span>
                    </div>
                    <div className="mb-6 font-mono text-[10px] uppercase tracking-[0.14em] text-base-content/45">
                      {freeSlots} PAGES ON YOUR BAR · CLOCK &amp; WEATHER FREE
                    </div>

                    <ul className="mb-7 space-y-2.5 text-[13.5px] text-base-content/65">
                      <li>• All sports, finance, and news widgets</li>
                      <li>
                        • Unlimited symbols &amp; feeds inside each widget
                      </li>
                      <li>• Same real-time streaming connection</li>
                    </ul>

                    {isTrialing ? (
                      <button
                        type="button"
                        onClick={() => setShowTrialCancelModal(true)}
                        disabled={trialCanceling}
                        className="mt-auto block cursor-pointer rounded-[4px] border border-error/30 py-[13px] text-center text-[15px] font-bold text-error/60 transition-colors hover:border-error/50 hover:text-error/80 disabled:opacity-50"
                      >
                        {trialCanceling ? 'Canceling...' : 'Cancel trial'}
                      </button>
                    ) : (
                      <Link
                        to="/download"
                        className="mt-auto block rounded-[4px] border border-base-content/25 py-[13px] text-center text-[15px] font-bold transition-colors hover:border-primary"
                      >
                        Get started free
                      </Link>
                    )}

                    <div className="pt-2.5 text-center font-mono text-[10.5px] text-base-content/45">
                      {isTrialing
                        ? "YOU WON'T BE CHARGED"
                        : 'NO SIGN-UP NEEDED TO DOWNLOAD'}
                    </div>
                  </motion.div>

                  {/* ── UPLINK CARD (ONE PAID TIER) ───────────── */}
                  <motion.div
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    whileHover={{
                      y: -3,
                      transition: {
                        type: 'spring',
                        stiffness: 400,
                        damping: 28,
                      },
                    }}
                    transition={{ delay: 0.06, duration: 0.5, ease: EASE }}
                    className="relative flex flex-col rounded-[8px] border border-primary/45 bg-primary/5 p-8 transition-colors duration-150 hover:border-primary/70"
                  >
                    <div
                      className="absolute -right-px -top-px bg-primary px-3 py-[5px] font-mono text-[10px] font-semibold tracking-[0.12em] text-primary-content"
                      style={{ borderRadius: '0 8px 0 6px' }}
                    >
                      UNLIMITED
                    </div>

                    <div className="font-display text-xl font-extrabold uppercase tracking-[0.02em]">
                      Uplink
                    </div>
                    <div className="mb-6 mt-1.5 min-h-[20px] text-[14px] text-base-content/60">
                      Every widget you follow, running at once.
                    </div>

                    <div className="flex items-baseline gap-2">
                      <span className="font-mono text-[44px] font-semibold tracking-[-0.02em]">
                        $<AnimatedPrice value={uplinkPricing.perMonth} />
                      </span>
                      <span className="font-mono text-[13px] text-base-content/45">
                        /MO
                      </span>
                    </div>

                    <div className="mb-[26px] mt-2 grid min-h-[22px]">
                      {(['monthly', 'annual'] as Array<PlanKey>).map((view) => {
                        const activeView = billingPeriod === view
                        return (
                          <motion.div
                            key={view}
                            initial={false}
                            animate={{
                              opacity: activeView ? 1 : 0,
                              y: activeView ? 0 : 4,
                            }}
                            transition={{ duration: 0.2, ease: EASE }}
                            aria-hidden={!activeView}
                            className={`col-start-1 row-start-1 flex flex-wrap items-center gap-x-2 gap-y-1.5 self-center font-mono text-[11px] tracking-[0.06em] text-base-content/45 ${
                              activeView ? '' : 'pointer-events-none'
                            }`}
                          >
                            {view === 'annual' ? (
                              <>
                                <span className="whitespace-nowrap">
                                  BILLED $39/YR
                                </span>
                                <span className="whitespace-nowrap rounded-[3px] border border-primary/35 px-[5px] py-[2px] text-[10px] tracking-[0.02em] text-primary">
                                  SAVE 35%
                                </span>
                              </>
                            ) : (
                              <span>BILLED MONTHLY · $4.99/MO</span>
                            )}
                          </motion.div>
                        )
                      })}
                    </div>

                    <div className="mb-1.5 flex min-h-[34px] items-center">
                      <motion.span
                        initial={{ opacity: 0, scale: 0.4 }}
                        animate={{ opacity: 1, scale: 1 }}
                        transition={{
                          delay: 0.22,
                          type: 'spring',
                          stiffness: 380,
                          damping: 18,
                        }}
                        className="unlimited-text-glow font-mono text-[38px] font-semibold leading-none text-primary"
                      >
                        ∞
                      </motion.span>
                    </div>
                    <div className="mb-6 font-mono text-[10px] uppercase tracking-[0.14em] text-base-content/45">
                      UNLIMITED PAGES ON YOUR BAR
                    </div>

                    <ul className="mb-7 space-y-2.5 text-[13.5px] text-base-content/75">
                      <li>• Unlimited simultaneous widgets &amp; pages</li>
                      <li>• Priority support directly from the developer</li>
                      <li>• Early access to new widgets &amp; test builds</li>
                    </ul>

                    <button
                      type="button"
                      disabled={isAlreadyPaid}
                      onClick={() => handleSelectUplink(billingPeriod)}
                      className={`mt-auto block rounded-[4px] bg-primary py-[13px] text-center text-[15px] font-bold text-primary-content transition-[filter] hover:brightness-110 ${
                        isAlreadyPaid
                          ? 'cursor-default opacity-50'
                          : 'cursor-pointer'
                      }`}
                    >
                      {getUplinkCtaLabel()}
                    </button>

                    {!isAlreadyPaid && (
                      <div className="pt-2.5 text-center font-mono text-[10.5px] text-base-content/45">
                        {hadPriorSub
                          ? billingPeriod === 'annual'
                            ? '$39/YR · CANCEL ANYTIME'
                            : '$4.99/MO · CANCEL ANYTIME'
                          : billingPeriod === 'annual'
                            ? '7 DAYS FREE, THEN $39/YR'
                            : '7 DAYS FREE, THEN $4.99/MO'}
                      </div>
                    )}
                  </motion.div>
                </div>

                {/* Secondary Founding Lifetime strip */}
                <div className="mx-auto mt-5 flex max-w-[880px] flex-col items-start justify-between gap-4 rounded-[8px] border border-[#fbbf24]/30 bg-[#fbbf24]/[0.03] px-6 py-4 sm:flex-row sm:items-center">
                  <div>
                    <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-[#fbbf24]">
                      FOUNDING LIFETIME · {lifetimeSpotsLabel}
                    </div>
                    <p className="m-0 mt-1 text-[13.5px] text-base-content/70">
                      Hate subscriptions? Pay{' '}
                      <span className="font-mono font-semibold text-base-content">
                        ${LIFETIME_PRICE} once
                      </span>{' '}
                      for permanent unlimited Uplink access.
                    </p>
                  </div>
                  <Link
                    to="/uplink/lifetime"
                    className="shrink-0 whitespace-nowrap rounded-[4px] border border-[#fbbf24]/45 px-4 py-2 font-mono text-xs font-semibold text-[#fbbf24] transition-colors hover:bg-[#fbbf24]/10"
                  >
                    {lifetimeSoldOut ? 'View status →' : 'See Founding pass →'}
                  </Link>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Assurance strip */}
          <div className="flex flex-wrap justify-center gap-x-7 gap-y-2 border-t border-hairline-minor pb-[26px] pt-5 font-mono text-[11px] tracking-[0.1em] text-base-content/45">
            {ASSURANCES.map((a, i) => (
              <motion.span
                key={a}
                initial={{ opacity: 0, y: 8 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true }}
                transition={{ duration: 0.35, ease: EASE, delay: i * 0.05 }}
              >
                {a}
              </motion.span>
            ))}
          </div>
        </TerminalContainer>
      </section>

      {/* ================================================================
          SEC 02 ／ WHAT PAYING ACTUALLY GETS YOU
          ================================================================ */}
      <section className="border-b border-hairline">
        <TerminalContainer>
          <SectionRow tag="SEC 02 ／ WHAT PAYING ACTUALLY GETS YOU" />
          <StepsGrid steps={PERKS} />
        </TerminalContainer>
      </section>

      {/* ================================================================
          SEC 03 ／ COMPARE PLANS — clean 3-col ledger (no mobile overflow)
          ================================================================ */}
      <section className="border-b border-hairline">
        <TerminalContainer>
          <SectionRow tag="SEC 03 ／ COMPARE PLANS" stat="FREE IS FOREVER" />
          <div>
            <motion.div
              initial={{ opacity: 0 }}
              whileInView={{ opacity: 1 }}
              viewport={{ once: true }}
              transition={{ duration: 0.4, ease: EASE }}
              className="grid grid-cols-[1.5fr_1fr_1fr] border-b border-hairline-minor py-3 font-mono text-[10px] uppercase tracking-[0.14em] text-base-content/45"
            >
              <span>FEATURE</span>
              <span className="text-center">FREE</span>
              <span className="text-center text-primary">UPLINK</span>
            </motion.div>
            {comparisonRows.map((row, ri) => (
              <motion.div
                key={row.label}
                initial={{ opacity: 0, y: 12 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true, margin: '-40px' }}
                transition={{ duration: 0.4, ease: EASE, delay: ri * 0.06 }}
                className="grid grid-cols-[1.5fr_1fr_1fr] items-center border-b border-hairline-minor px-1 py-4 transition-colors duration-150 hover:bg-primary/5"
              >
                <span className="text-sm font-semibold text-base-content/80">
                  {row.label}
                </span>
                <span className="text-center">
                  <CompareCell value={row.free} />
                </span>
                <span className="text-center">
                  <CompareCell value={row.uplink} up={row.uplinkUp} />
                </span>
              </motion.div>
            ))}
            <div className="py-4 font-mono text-[10px] uppercase tracking-[0.14em] text-base-content/40">
              PER-ACCOUNT · FREE TIER ALWAYS INCLUDED · UPGRADE OR CANCEL
              ANYTIME
            </div>
          </div>
        </TerminalContainer>
      </section>

      {/* ================================================================
          SEC 04 ／ QUESTIONS — accordion ledger (feeds faqPage JSON-LD)
          ================================================================ */}
      <section>
        <TerminalContainer>
          <SectionRow
            tag="SEC 04 ／ QUESTIONS"
            stat={`${uplinkFAQ.length} ANSWERS`}
          />
          <div className="pb-6">
            {uplinkFAQ.map((f, i) => {
              const open = openFaq === i
              return (
                <motion.div
                  key={f.question}
                  initial={{ opacity: 0, y: 10 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true, margin: '-40px' }}
                  transition={{ duration: 0.4, ease: EASE, delay: i * 0.04 }}
                  className="border-b border-hairline-minor last:border-b-0"
                >
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setOpenFaq(open ? null : i)}
                    className="flex w-full cursor-pointer items-baseline justify-between gap-5 py-5 text-left"
                  >
                    <span className="flex items-baseline gap-4">
                      <span className="font-mono text-xs text-base-content/40">
                        Q{String(i + 1).padStart(2, '0')}
                      </span>
                      <span className="text-[15px] font-semibold">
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
                        className="inline-block w-[1ch] text-center font-mono text-sm text-primary"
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
                        <p className="m-0 max-w-[760px] pb-6 text-sm leading-relaxed text-base-content/60 sm:pl-12">
                          {f.answer}
                        </p>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </motion.div>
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
            meta="Three pages on your bar, forever. No card, no clock."
            action="DOWNLOAD FREE ↓"
            to="/download"
          />
        </TerminalContainer>
      </section>
    </div>
  )
}
