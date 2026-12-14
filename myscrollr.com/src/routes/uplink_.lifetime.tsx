import { ClientOnly, Link, createFileRoute } from '@tanstack/react-router'
import { motion } from 'motion/react'
import { Suspense, lazy, useEffect, useState } from 'react'
import { Check, CheckCircle2, Loader2 } from 'lucide-react'

import type { LifetimeAvailability, SubscriptionStatus } from '@/api/client'
import { seo } from '@/lib/seo'
import { organization } from '@/lib/structured-data'
import { EASE, riseIn } from '@/lib/animations'
import { useScrollrAuth } from '@/hooks/useScrollrAuth'
import { useGetToken } from '@/hooks/useGetToken'
import { billingApi } from '@/api/client'
import { Modal } from '@/components/Modal'
import { PageHeader, TerminalContainer } from '@/components/terminal'

const CheckoutModal = lazy(() => import('@/components/billing/CheckoutModal'))

const FOUNDING_LIFETIME_PRICE = 79
const FALLBACK_LIFETIME_CAP = 50

function LifetimePrerender() {
  return (
    <div>
      <PageHeader
        eyebrowLeft="UPLINK ／ LIFETIME"
        eyebrowRight="50 FOUNDING MEMBER SPOTS · ONE PAYMENT"
        line1="Uplink."
        line2="One payment."
        sub="One payment. Permanent access. Founding Lifetime members get unlimited widgets at once, priority support, and early access for $79 — capped at 50 founding spots."
        actions={
          <Link
            to="/uplink"
            className="inline-flex rounded-[4px] border border-primary px-7 py-4 font-bold text-primary"
          >
            Compare all plans →
          </Link>
        }
      />
      <section className="border-b border-hairline">
        <TerminalContainer className="py-12">
          <h2 className="type-display text-3xl">What lifetime includes</h2>
          <p className="mt-4 max-w-2xl text-base-content/60">
            One purchase replaces recurring Uplink billing for the lifetime of
            the Scrollr product. Sign in after the page loads to check
            eligibility and complete checkout.
          </p>
        </TerminalContainer>
      </section>
    </div>
  )
}

export const Route = createFileRoute('/uplink_/lifetime')({
  validateSearch: () => ({}),
  head: () =>
    seo({
      title: 'Scrollr Founding Lifetime: 50 Limited Spots',
      description:
        'One $79 payment for permanent unlimited Uplink access: unlimited widgets, priority support, and early access for the lifetime of Scrollr. Limited to 50 founding spots.',
      path: '/uplink/lifetime',
      image: 'https://myscrollr.com/og/uplink.png',
      type: 'product',
      jsonLd: organization,
    }),
  component: () => (
    <ClientOnly fallback={<LifetimePrerender />}>
      <LifetimePage />
    </ClientOnly>
  ),
})

// ── Feature line ────────────────────────────────────────────────
function Feature({ children }: { children: React.ReactNode }) {
  return (
    <motion.div
      variants={{
        hidden: { opacity: 0, x: -10 },
        show: {
          opacity: 1,
          x: 0,
          transition: { duration: 0.35, ease: [0.22, 1, 0.36, 1] },
        },
      }}
      className="flex items-center gap-3"
    >
      <Check size={14} className="shrink-0 text-warning" />
      <span className="text-[13.5px] text-base-content/65">{children}</span>
    </motion.div>
  )
}

// ── Page Component ──────────────────────────────────────────────
function LifetimePage() {
  const { isAuthenticated, signIn } = useScrollrAuth()
  const getToken = useGetToken()

  const [showCheckout, setShowCheckout] = useState(false)
  const [checkoutSuccess, setCheckoutSuccess] = useState(false)
  const [currentSub, setCurrentSub] = useState<SubscriptionStatus | null>(null)
  const [availability, setAvailability] = useState<LifetimeAvailability | null>(
    null,
  )

  // Fetch live founding spot count from the API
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
  }, [checkoutSuccess])

  // Fetch subscription status (to check for existing lifetime or active sub)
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

  const isAlreadyLifetime = currentSub?.lifetime === true
  const hasActiveSub =
    currentSub?.status === 'active' ||
    currentSub?.status === 'trialing' ||
    currentSub?.status === 'canceling'

  const totalSpots = availability?.total ?? FALLBACK_LIFETIME_CAP
  const remainingSpots = availability?.remaining ?? null
  const isSoldOut = availability?.sold_out === true
  const fillRatio =
    availability && availability.total > 0
      ? Math.max(0, Math.min(1, availability.remaining / availability.total))
      : 1

  const handlePurchase = () => {
    if (isSoldOut) return
    if (!isAuthenticated) {
      signIn('/uplink/lifetime')
      return
    }
    setShowCheckout(true)
  }

  return (
    <div className="min-h-dvh">
      {/* ── Checkout Modal ──────────────────────────────────── */}
      {showCheckout && (
        <Suspense
          fallback={
            <Modal
              ariaLabel="Loading checkout"
              onClose={() => setShowCheckout(false)}
            >
              <Loader2 size={24} className="animate-spin text-primary" />
            </Modal>
          }
        >
          <CheckoutModal
            plan={{
              name: 'Founding Lifetime',
              tier: 'lifetime',
              price: FOUNDING_LIFETIME_PRICE,
            }}
            hasTrial={false}
            getToken={getToken}
            onSuccess={() => {
              setShowCheckout(false)
              setCheckoutSuccess(true)
            }}
            onClose={() => setShowCheckout(false)}
          />
        </Suspense>
      )}

      {/* ── Success Banner ──────────────────────────────────── */}
      {checkoutSuccess && (
        <motion.div
          initial={{ opacity: 0, y: -20 }}
          animate={{ opacity: 1, y: 0 }}
          className="fixed left-1/2 top-24 z-40 flex max-w-md -translate-x-1/2 items-center gap-3 rounded-[4px] border border-warning/30 bg-warning/10 px-6 py-4 backdrop-blur-sm"
        >
          <CheckCircle2 size={18} className="shrink-0 text-warning" />
          <div>
            <p className="text-xs font-semibold text-warning">
              Founding Lifetime Activated
            </p>
            <p className="text-[11px] text-base-content/60">
              Welcome, founding member. If Scrollr Desktop is already open,
              restart it or refresh your account to unlock unlimited widgets
              right away.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setCheckoutSuccess(false)}
            className="ml-2 text-xs text-base-content/40 transition-colors hover:text-base-content/70"
          >
            ✕
          </button>
        </motion.div>
      )}

      {/* ================================================================
          HERO — terminal header, amber accents
          ================================================================ */}
      <section className="relative overflow-hidden border-b border-hairline px-5 pb-16 pt-14 sm:px-8">
        {/* Soft amber radial glow behind the header */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-[220px] left-[45%] h-[480px] w-[720px]"
          style={{
            background:
              'radial-gradient(ellipse at center, rgba(251,191,36,.09), transparent 65%)',
          }}
        />

        <div className="relative mx-auto max-w-[1280px]">
          {/* Back link */}
          <motion.div {...riseIn(0)}>
            <Link
              to="/uplink"
              className="mb-10 inline-block font-mono text-[11px] tracking-[0.14em] text-base-content/45 transition-colors hover:text-base-content/70"
            >
              ← BACK TO UPLINK
            </Link>
          </motion.div>

          {/* Eyebrow row */}
          <motion.div
            {...riseIn(1)}
            className="mb-10 flex flex-wrap justify-between gap-2 font-mono text-[11px] uppercase tracking-[0.14em] text-base-content/45"
          >
            <span>UPLINK ／ FOUNDING LIFETIME</span>
            <span>{totalSpots} FOUNDING MEMBER SPOTS · ONE PAYMENT</span>
          </motion.div>

          <div className="grid grid-cols-1 items-center gap-16 lg:grid-cols-2">
            {/* Left — Copy */}
            <div>
              {/* Headline */}
              <motion.h1
                {...riseIn(2)}
                className="type-display m-0 mb-8 text-[clamp(44px,6vw,88px)]"
              >
                Uplink.
                <br />
                <span className="text-primary">One Payment.</span>
                <br />
                <span className="text-warning">Forever.</span>
              </motion.h1>

              {/* Subtitle */}
              <motion.p
                {...riseIn(3)}
                className="m-0 mb-10 max-w-[480px] text-[15.5px] leading-relaxed text-base-content/60 [text-wrap:pretty]"
              >
                Founding Lifetime members get permanent unlimited Uplink access
                for the lifetime of the Scrollr product with a single $
                {FOUNDING_LIFETIME_PRICE} payment. No renewals, no tiers to
                think about — capped at {totalSpots} founding spots, enforced
                live at checkout.
              </motion.p>

              {/* Feature list */}
              <motion.div
                initial="hidden"
                animate="show"
                variants={{
                  hidden: {},
                  show: {
                    transition: { delayChildren: 0.35, staggerChildren: 0.07 },
                  },
                }}
                className="space-y-3"
              >
                <Feature>
                  Permanent unlimited Uplink access — one payment, no renewals
                </Feature>
                <Feature>Unlimited widgets running at once</Feature>
                <Feature>Unlimited items inside every widget</Feature>
                <Feature>Early access to new widgets and test builds</Feature>
                <Feature>Priority support directly from the developer</Feature>
              </motion.div>
            </div>

            {/* Right — Purchase Card */}
            <motion.div {...riseIn(3)} className="relative">
              {/* Ambient amber orb behind the card */}
              <motion.div
                aria-hidden="true"
                className="pointer-events-none absolute left-1/2 top-1/2 h-[420px] w-[520px] -translate-x-1/2 -translate-y-1/2"
                style={{
                  background:
                    'radial-gradient(ellipse at center, rgba(251,191,36,0.10) 0%, rgba(251,191,36,0.03) 45%, transparent 70%)',
                  filter: 'blur(40px)',
                }}
                animate={{ scale: [1, 1.1, 1], opacity: [0.5, 1, 0.5] }}
                transition={{
                  duration: 5,
                  repeat: Infinity,
                  ease: 'easeInOut',
                }}
              />

              <div className="relative overflow-hidden rounded-[8px] border border-warning/40 bg-warning/[0.03]">
                {/* Corner tag */}
                <div
                  className="absolute -right-px -top-px z-10 bg-warning px-3 py-[5px] font-mono text-[10px] font-semibold tracking-[0.12em] text-primary-content"
                  style={{ borderRadius: '0 8px 0 6px' }}
                >
                  {isSoldOut ? 'SOLD OUT' : 'LIMITED · FOUNDING MEMBERS'}
                </div>

                <div className="relative z-10 p-8 lg:p-10">
                  {/* Mono label row */}
                  <div className="mb-8 flex items-center justify-between gap-4">
                    <span className="font-mono text-[11px] tracking-[0.14em] text-warning">
                      FOUNDING LIFETIME
                    </span>
                    <span className="font-mono text-[10px] tracking-[0.12em] text-base-content/45">
                      {totalSpots} SPOTS TOTAL
                    </span>
                  </div>

                  {/* Price */}
                  <div className="flex items-baseline gap-2.5">
                    <span className="font-mono text-[56px] font-semibold tracking-[-0.02em]">
                      ${FOUNDING_LIFETIME_PRICE}
                    </span>
                    <span className="font-mono text-[13px] text-base-content/45">
                      ONCE
                    </span>
                  </div>
                  <p className="mb-6 mt-1 font-mono text-[10.5px] text-base-content/45">
                    PAYS FOR ITSELF VS UPLINK ANNUAL ($39/YR) IN 2 YEARS
                  </p>

                  {/* Unlimited upgrade callout */}
                  <div className="mb-6 rounded-[4px] border border-primary/20 bg-primary/5 p-3.5">
                    <p className="m-0 mb-1 text-[11px] font-semibold text-primary">
                      Everything Uplink has. One payment.
                    </p>
                    <p className="m-0 text-[11px] leading-relaxed text-base-content/55">
                      Unlimited widgets at once, priority support, and early
                      access for the lifetime of the Scrollr product. Future
                      Uplink features land in your account automatically.
                    </p>
                  </div>

                  {/* Live spot availability (server-backed) */}
                  <div className="mb-8 rounded-[4px] border border-hairline-minor bg-panel p-4">
                    <div className="mb-3 flex items-center justify-between">
                      <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-base-content/45">
                        Live Founding Spots Remaining
                      </span>
                      <span className="font-mono text-xs font-bold text-warning">
                        {remainingSpots === null
                          ? `— / ${totalSpots}`
                          : `${remainingSpots} / ${totalSpots}`}
                      </span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-base-300/50">
                      <motion.div
                        className="h-full origin-left rounded-full bg-gradient-to-r from-warning/70 to-primary/70"
                        initial={{ scaleX: 0 }}
                        animate={{ scaleX: fillRatio }}
                        transition={{
                          duration: 0.9,
                          delay: 0.2,
                          ease: EASE,
                        }}
                      />
                    </div>
                  </div>

                  {/* Purchase button */}
                  {isAlreadyLifetime ? (
                    <div className="w-full rounded-[4px] border border-success/20 bg-success/10 px-4 py-3 text-center text-xs font-semibold text-success">
                      <CheckCircle2
                        size={14}
                        className="-mt-0.5 mr-1.5 inline"
                      />
                      You already have lifetime access
                    </div>
                  ) : isSoldOut ? (
                    <div className="space-y-3">
                      <div className="w-full rounded-[4px] border border-hairline bg-panel px-4 py-3 text-center text-xs font-semibold text-base-content/60">
                        All {totalSpots} Founding Member spots have been claimed
                      </div>
                      <Link
                        to="/uplink"
                        className="block w-full rounded-[4px] border border-primary/40 py-3 text-center text-xs font-semibold text-primary transition-colors hover:bg-primary/10"
                      >
                        See monthly ($4.99/mo) &amp; annual ($39/yr) plans →
                      </Link>
                    </div>
                  ) : hasActiveSub ? (
                    <div className="space-y-3">
                      <div className="rounded-[4px] border border-info/20 bg-info/10 px-3.5 py-2.5 text-center text-[11px] leading-relaxed text-info/90">
                        You have an active subscription. Cancel it in Account
                        Settings first so you aren&apos;t double-billed, then
                        return here to claim Founding Lifetime.
                      </div>
                      <Link
                        to="/account"
                        className="block w-full rounded-[4px] border border-warning/45 py-3 text-center text-xs font-semibold text-warning transition-colors hover:bg-warning/10"
                      >
                        Manage subscription in Account Settings →
                      </Link>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={handlePurchase}
                      className="w-full cursor-pointer rounded-[4px] bg-warning py-3.5 text-[15px] font-bold text-primary-content transition-[filter] hover:brightness-110"
                    >
                      {isAuthenticated
                        ? `Claim Founding Lifetime ($${FOUNDING_LIFETIME_PRICE})`
                        : 'Sign in to claim a spot'}
                    </button>
                  )}

                  {/* Trust signals */}
                  <div className="mt-6 text-center font-mono text-[10.5px] tracking-[0.08em] text-base-content/45">
                    LIFETIME OF THE SCROLLR PRODUCT · ONE-TIME PAYMENT · STRIPE
                  </div>
                </div>
              </div>
            </motion.div>
          </div>
        </div>
      </section>
    </div>
  )
}
