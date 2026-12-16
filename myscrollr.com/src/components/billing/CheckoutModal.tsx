import { useEffect, useRef, useState } from 'react'
import {
  Elements,
  PaymentElement,
  useElements,
  useStripe,
} from '@stripe/react-stripe-js'
import { loadStripe } from '@stripe/stripe-js'
import { AlertTriangle, Loader2, Lock, X } from 'lucide-react'
import type {
  Appearance,
  Stripe,
  StripeElementsOptions,
} from '@stripe/stripe-js'
import type { PaymentIntentResponse, SetupIntentResponse } from '@/api/client'
import type { TokenGetter } from '@/hooks/useGetToken'
import { billingApi } from '@/api/client'
import { reportCaught } from '@/lib/errorReport'

const STRIPE_LOAD_TIMEOUT_MS = 15_000
let cachedStripe: Stripe | null = null

async function loadStripeClient(): Promise<Stripe> {
  if (cachedStripe) return cachedStripe
  const key = import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY || ''
  if (!key) {
    throw new Error(
      'Payment checkout is temporarily unavailable. Please try again shortly.',
    )
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const stripe = await Promise.race([
      loadStripe(key),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                'Stripe checkout took too long to load. Check your connection or disable script blockers for js.stripe.com and try again.',
              ),
            ),
          STRIPE_LOAD_TIMEOUT_MS,
        )
      }),
    ])
    if (!stripe) {
      throw new Error(
        'Could not load Stripe checkout. Check your connection or disable script blockers for js.stripe.com and try again.',
      )
    }
    cachedStripe = stripe
    return stripe
  } catch (err) {
    if (err instanceof Error && err.message) throw err
    throw new Error(
      'Could not load Stripe checkout. Check your connection or disable script blockers for js.stripe.com and try again.',
    )
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function readThemeToken(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim()
  return value || fallback
}

// Stripe Elements appearance. Reads computed theme tokens so light/dark and
// theme-family switches render a matching payment form.
function getStripeAppearance(isDark: boolean): Appearance {
  const colorPrimary = readThemeToken('--color-primary', '#34d399')
  const colorBackground = readThemeToken(
    '--color-base-100',
    isDark ? '#141420' : '#ffffff',
  )
  const colorSurface = readThemeToken(
    '--color-base-200',
    isDark ? '#1c1c2a' : '#eef0f6',
  )
  const colorText = readThemeToken(
    '--color-base-content',
    isDark ? '#e8e8f0' : '#1a1b2e',
  )
  const colorDanger = readThemeToken('--color-error', '#ef4444')
  const borderColor = isDark
    ? 'rgba(255, 255, 255, 0.12)'
    : 'rgba(0, 0, 0, 0.12)'

  return {
    theme: isDark ? 'night' : 'stripe',
    variables: {
      colorPrimary,
      colorBackground,
      colorText,
      colorDanger,
      fontFamily: 'system-ui, -apple-system, sans-serif',
      borderRadius: '8px',
      spacingUnit: '4px',
    },
    rules: {
      '.Input': {
        border: `1px solid ${borderColor}`,
        backgroundColor: isDark ? colorSurface : colorBackground,
      },
      '.Input:focus': {
        border: `1px solid ${colorPrimary}`,
        boxShadow: `0 0 0 1px ${colorPrimary}`,
      },
      '.Label': {
        color: colorText,
        opacity: '0.65',
        fontSize: '12px',
      },
    },
  }
}

function detectThemeKey(): { isDark: boolean; key: string } {
  if (typeof document === 'undefined') return { isDark: true, key: 'dark:' }
  const root = document.documentElement
  const isDark = root.classList.contains('dark')
  const family = root.getAttribute('data-theme-family') ?? ''
  return { isDark, key: `${isDark ? 'dark' : 'light'}:${family}` }
}

// ── Types ──────────────────────────────────────────────────────────

interface SubscriptionPlan {
  name: string
  tier: 'uplink' | 'pro' | 'ultimate'
  priceId: string
  price: number
  interval: 'monthly' | 'annual'
  perMonth: number
}

interface LifetimePlan {
  name: string
  tier: 'lifetime'
  price: number
}

type PlanInfo = SubscriptionPlan | LifetimePlan

interface CheckoutModalProps {
  plan: PlanInfo
  getToken: TokenGetter
  onSuccess: () => void
  onClose: () => void
}

type CheckoutState = 'idle' | 'loading' | 'ready' | 'submitting' | 'success'

// ── Tier colors ────────────────────────────────────────────────────

const TIER_COLORS: Record<string, { badge: string; accent: string }> = {
  uplink: {
    badge: 'bg-info/15 text-info border-info/25',
    accent: 'text-info',
  },
  pro: {
    badge: 'bg-accent/15 text-accent border-accent/25',
    accent: 'text-accent',
  },
  ultimate: {
    badge: 'bg-warning/15 text-warning border-warning/25',
    accent: 'text-warning',
  },
  lifetime: {
    badge: 'bg-primary/15 text-primary border-primary/25',
    accent: 'text-primary',
  },
}

// ── Helper ─────────────────────────────────────────────────────────

function isLifetimePlan(plan: PlanInfo): plan is LifetimePlan {
  return plan.tier === 'lifetime'
}

function formatCurrency(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`
}

function trialEndDate(days: number): string {
  const date = new Date()
  date.setDate(date.getDate() + days)
  return date.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  })
}

// ── Inner Payment Form ─────────────────────────────────────────────

interface PaymentFormProps {
  plan: PlanInfo
  /** From the SetupIntent the server just created, never a client guess. */
  hasTrial: boolean
  returnTo: string
  getToken: TokenGetter
  onReady: () => void
  onSuccess: () => void
  onError: (msg: string) => void
}

function PaymentForm({
  plan,
  hasTrial,
  returnTo,
  getToken,
  onReady,
  onSuccess,
  onError,
}: PaymentFormProps) {
  const stripe = useStripe()
  const elements = useElements()
  const [submitting, setSubmittingState] = useState(false)
  const submittingRef = useRef(false)
  const setSubmitting = (v: boolean) => {
    submittingRef.current = v
    setSubmittingState(v)
  }
  const [error, setError] = useState<string | null>(null)
  // Remember a SetupIntent that already succeeded with Stripe so retries after
  // a transient confirmSubscription error skip stripe.confirmSetup().
  const [confirmedSetupIntentId, setConfirmedSetupIntentId] = useState<
    string | null
  >(null)

  const isLifetime = isLifetimePlan(plan)
  const buttonLabel = isLifetime
    ? `Pay $${plan.price}`
    : confirmedSetupIntentId
      ? 'Retry subscription activation'
      : hasTrial
        ? 'Start free trial'
        : 'Subscribe'

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (submittingRef.current) return
    submittingRef.current = true

    setSubmitting(true)
    setError(null)

    try {
      if (!isLifetime && confirmedSetupIntentId) {
        await billingApi.confirmSubscription(
          confirmedSetupIntentId,
          plan.priceId,
          getToken,
          hasTrial,
        )
        onSuccess()
        return
      }

      if (!stripe || !elements) {
        setSubmitting(false)
        return
      }

      // Validate the form
      const { error: submitError } = await elements.submit()
      if (submitError) {
        setError(submitError.message || 'Please check your payment details')
        setSubmitting(false)
        return
      }

      if (isLifetime) {
        // Confirm PaymentIntent directly
        const { error: confirmError } = await stripe.confirmPayment({
          elements,
          confirmParams: {
            return_url: `${window.location.origin}${returnTo}?payment=complete`,
          },
          redirect: 'if_required',
        })
        if (confirmError) {
          reportCaught('checkout', 'confirm-payment', confirmError)
          setError(confirmError.message || 'Payment failed')
          setSubmitting(false)
          return
        }
        onSuccess()
      } else {
        // Confirm SetupIntent, then create subscription server-side
        const { error: confirmError, setupIntent: confirmedSi } =
          await stripe.confirmSetup({
            elements,
            confirmParams: {
              return_url: `${window.location.origin}${returnTo}?setup=complete`,
            },
            redirect: 'if_required',
          })
        if (confirmError) {
          reportCaught('checkout', 'confirm-setup', confirmError)
          setError(confirmError.message || 'Payment setup failed')
          setSubmitting(false)
          return
        }

        setConfirmedSetupIntentId(confirmedSi.id)

        // Create the subscription on the backend
        await billingApi.confirmSubscription(
          confirmedSi.id,
          plan.priceId,
          getToken,
          hasTrial,
        )
        onSuccess()
      }
    } catch (err) {
      reportCaught('checkout', 'submit', err)
      const msg =
        err instanceof Error ? err.message : 'An unexpected error occurred'
      setError(msg)
      onError(msg)
      setSubmitting(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      <h3 className="text-xs font-semibold text-base-content/50 uppercase tracking-wider">
        Payment method
      </h3>
      <PaymentElement options={{ layout: 'tabs' }} onReady={onReady} />
      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 p-3 bg-error/10 border border-error/20 rounded-lg"
        >
          <AlertTriangle size={14} className="text-error mt-0.5 shrink-0" />
          <p className="text-xs text-error">{error}</p>
        </div>
      )}
      <button
        type="submit"
        disabled={
          (!confirmedSetupIntentId && (!stripe || !elements)) || submitting
        }
        className="w-full py-3 px-4 rounded-lg font-semibold text-sm transition-all disabled:opacity-50 disabled:cursor-not-allowed bg-primary text-primary-content hover:bg-primary/90 active:scale-[0.98]"
      >
        {submitting ? (
          <span className="flex items-center justify-center gap-2">
            <Loader2 size={16} className="animate-spin" />
            Processing...
          </span>
        ) : (
          buttonLabel
        )}
      </button>
      <div className="flex items-center justify-center gap-1.5 text-[10px] text-base-content/30">
        <Lock size={10} />
        <span>Secured by Stripe</span>
      </div>
    </form>
  )
}

// ── Order Summary ──────────────────────────────────────────────────

interface OrderSummaryProps {
  plan: PlanInfo
  /** Trial length the server granted for this checkout; 0 = charged today.
   *  Undefined until the SetupIntent answers: nothing is promised before. */
  trialDays: number | undefined
  amount: number | undefined // in cents, from Stripe; undefined while loading
  currency: string
}

function OrderSummary({
  plan,
  trialDays,
  amount,
  currency: _currency,
}: OrderSummaryProps) {
  const colors = TIER_COLORS[plan.tier]
  const isLifetime = isLifetimePlan(plan)
  const amountLabel = amount !== undefined ? formatCurrency(amount) : '—'
  const days = !isLifetime && trialDays ? trialDays : 0
  const hasTrial = days > 0

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h3 className="text-xs font-semibold text-base-content/50 uppercase tracking-wider mb-3">
          Order summary
        </h3>
        <div className="flex items-center gap-2 mb-1">
          <span
            className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded border ${colors.badge}`}
          >
            {plan.tier === 'lifetime' ? 'Founding Member' : plan.tier}
          </span>
        </div>
        <p className="text-base font-semibold text-base-content">
          {plan.name}
          {!isLifetime && ' Plan'}
        </p>
        <p className="text-xs text-base-content/40 mt-0.5">
          {isLifetime
            ? 'One-time payment · permanent access'
            : `${plan.interval === 'annual' ? 'Annual' : 'Monthly'} billing`}
        </p>
      </div>

      <div className="border-t border-base-content/10 pt-4">
        <div className="flex items-baseline justify-between">
          <span className="text-xs text-base-content/50">
            {isLifetime ? 'Lifetime Access' : `${plan.name} · ${plan.interval}`}
          </span>
          <span className="text-sm font-semibold text-base-content">
            {amountLabel}
            {!isLifetime && `/${plan.interval === 'annual' ? 'yr' : 'mo'}`}
          </span>
        </div>
        {!isLifetime && plan.interval === 'annual' && (
          <p className="text-[10px] text-base-content/30 text-right mt-0.5">
            ${plan.perMonth.toFixed(2)}/mo
          </p>
        )}
      </div>

      {hasTrial && (
        <div className="bg-primary/5 border border-primary/15 rounded-lg p-3">
          <p className="text-xs font-semibold text-primary mb-1">
            {days}-day free trial
          </p>
          <p className="text-[10px] text-base-content/40 leading-relaxed">
            You won&apos;t be charged today. Your card will be charged{' '}
            {amountLabel} on {trialEndDate(days)}.
          </p>
        </div>
      )}

      <div className="border-t border-base-content/10 pt-3 flex items-baseline justify-between">
        <span className="text-xs font-semibold text-base-content/60">
          Due today
        </span>
        <span className={`text-lg font-bold ${colors.accent}`}>
          {hasTrial ? '$0.00' : amountLabel}
        </span>
      </div>
    </div>
  )
}

// ── Main Modal ─────────────────────────────────────────────────────

export default function CheckoutModal({
  plan,
  getToken,
  onSuccess,
  onClose,
}: CheckoutModalProps) {
  const [state, setState] = useState<CheckoutState>('idle')
  const [error, setError] = useState<string | null>(null)
  const [stripeInstance, setStripeInstance] = useState<Stripe | null>(
    () => cachedStripe,
  )
  const [setupIntent, setSetupIntent] = useState<SetupIntentResponse | null>(
    null,
  )
  const [paymentIntent, setPaymentIntent] =
    useState<PaymentIntentResponse | null>(null)
  const [themeState, setThemeState] = useState(detectThemeKey)
  const dialogRef = useRef<HTMLDivElement>(null)

  const isLifetime = isLifetimePlan(plan)

  // Preserve the caller's pathname (e.g. /uplink or /uplink/lifetime) so
  // Stripe redirects back to where the user actually started.
  const returnTo =
    typeof window !== 'undefined' ? window.location.pathname : '/uplink'

  // Watch <html> class and data-theme so Stripe Elements re-mounts with a
  // matching appearance whenever dark/light or theme family changes.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    const observer = new MutationObserver(() => {
      setThemeState(detectThemeKey())
    })
    observer.observe(root, {
      attributes: true,
      attributeFilter: ['class', 'data-theme-family'],
    })
    return () => observer.disconnect()
  }, [])

  // Close on Escape
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    const frameId = requestAnimationFrame(() => dialogRef.current?.focus())
    return () => {
      cancelAnimationFrame(frameId)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [onClose])

  // Load Stripe.js and create the intent on mount, and again on Try again.
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let cancelled = false
    setState('loading')
    setError(null)

    const initCheckout = async () => {
      try {
        const stripeTask = loadStripeClient()
        if (isLifetime) {
          const [stripe, res] = await Promise.all([
            stripeTask,
            billingApi.createPaymentIntent(getToken),
          ])
          if (!cancelled) {
            setStripeInstance(stripe)
            setPaymentIntent(res)
          }
        } else {
          const [stripe, res] = await Promise.all([
            stripeTask,
            billingApi.createSetupIntent(plan.priceId, getToken),
          ])
          if (!cancelled) {
            setStripeInstance(stripe)
            setSetupIntent(res)
          }
        }
      } catch (err) {
        reportCaught('checkout', 'init', err)
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : 'Failed to initialize checkout',
          )
          setState('idle')
        }
      }
    }

    void initCheckout()
    return () => {
      cancelled = true
    }
  }, [plan, isLifetime, getToken, attempt])

  // Build Elements options — appearance re-derives whenever theme changes.
  const appearance = getStripeAppearance(themeState.isDark)
  const elementsOptions: StripeElementsOptions | null =
    isLifetime && paymentIntent
      ? {
          clientSecret: paymentIntent.client_secret,
          appearance,
        }
      : !isLifetime && setupIntent
        ? {
            clientSecret: setupIntent.client_secret,
            appearance,
          }
        : null

  // Amount for order summary (in cents). We wait for the intent response
  // rather than hardcoding a price that drifts out of date.
  const amount = isLifetime ? paymentIntent?.amount : setupIntent?.amount
  // Trial terms come from the SetupIntent the server created for this account
  // and price: it alone knows whether this customer has had a trial before.
  // Until it answers, the summary promises nothing ("—" due today).
  const trialDays = isLifetime
    ? 0
    : setupIntent
      ? setupIntent.has_trial
        ? setupIntent.trial_days
        : 0
      : undefined
  const currency = isLifetime
    ? (paymentIntent?.currency ?? 'usd')
    : (setupIntent?.currency ?? 'usd')

  // Error state (intent creation failed)
  if (error && state !== 'ready') {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm">
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label="Checkout error"
          tabIndex={-1}
          className="relative w-full max-w-md mx-4 bg-base-200 border border-error/30 rounded-xl p-8"
        >
          <button
            onClick={onClose}
            aria-label="Close checkout"
            className="absolute top-4 right-4 text-base-content/40 hover:text-base-content transition-colors"
          >
            <X size={18} />
          </button>
          <div className="flex flex-col items-center gap-4 text-center">
            <AlertTriangle size={32} className="text-error" />
            <h3 className="text-sm font-semibold text-error">
              Checkout Failed
            </h3>
            <p className="text-xs text-base-content/50">{error}</p>
            <div className="mt-2 flex gap-3">
              <button
                onClick={() => setAttempt((n) => n + 1)}
                className="px-6 py-2 text-xs font-semibold border border-primary/40 text-primary rounded-lg hover:bg-primary/5 transition-colors"
              >
                Try again
              </button>
              <button
                onClick={onClose}
                className="px-6 py-2 text-xs font-semibold border border-base-content/20 rounded-lg hover:bg-base-content/5 transition-colors"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={
          isLifetime ? 'Lifetime purchase' : `Subscribe to ${plan.name}`
        }
        tabIndex={-1}
        className="relative w-full max-w-2xl mx-4 bg-base-200 border border-base-content/10 rounded-xl overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-base-content/10">
          <h2 className="text-xs font-semibold text-base-content/60 uppercase tracking-wider">
            Checkout
          </h2>
          <button
            onClick={onClose}
            aria-label="Close checkout"
            className="text-base-content/40 hover:text-base-content transition-colors"
          >
            <X size={18} />
          </button>
        </div>

        {/* Body — two columns on md+, stacked on mobile */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-0 md:gap-6 p-6">
          {/* Left: Order Summary */}
          <div className="pb-6 md:pb-0 md:pr-6 md:border-r border-b md:border-b-0 border-base-content/10">
            <OrderSummary
              plan={plan}
              trialDays={trialDays}
              amount={amount}
              currency={currency}
            />
          </div>

          {/* Right: Payment Form */}
          <div className="pt-6 md:pt-0">
            {stripeInstance && elementsOptions ? (
              <Elements
                // Re-mount when theme flips so Stripe picks up the new appearance.
                key={themeState.key}
                stripe={stripeInstance}
                options={elementsOptions}
              >
                <PaymentForm
                  plan={plan}
                  hasTrial={trialDays !== undefined && trialDays > 0}
                  returnTo={returnTo}
                  getToken={getToken}
                  onReady={() => setState('ready')}
                  onSuccess={() => {
                    setState('success')
                    onSuccess()
                  }}
                  onError={() => {}}
                />
              </Elements>
            ) : (
              <div className="flex items-center justify-center h-48">
                <Loader2 size={24} className="animate-spin text-primary" />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
