import { useEffect, useState } from 'react'
import { Link } from '@tanstack/react-router'
import {
  AlertTriangle,
  ArrowRight,
  Calendar,
  CreditCard,
  Crown,
  Infinity as InfinityIcon,
  Loader2,
  ShieldAlert,
  Sparkles,
  Zap,
} from 'lucide-react'
import type { SubscriptionStatus as SubStatus } from '@/api/client'
import type { TokenGetter } from '@/hooks/useGetToken'
import { billingApi, getPreferences } from '@/api/client'
import { reportCaught } from '@/lib/errorReport'
import { Modal } from '@/components/Modal'

interface SubscriptionStatusProps {
  getToken: TokenGetter
  /** Optional tier hint from the parent's overview fetch — short-circuits
   *  the internal `getPreferences` round-trip when supplied. */
  tier?: string
  /** How many widgets this account keeps on Free (3 for Founding 1,000). */
  freeWidgetLimit?: number
}

const PLAN_LABELS: Record<string, string> = {
  free: 'Free',
  monthly: 'Monthly',
  annual: 'Annual',
  lifetime: 'Lifetime',
  pro_monthly: 'Monthly',
  pro_annual: 'Annual',
  ultimate_monthly: 'Monthly',
  ultimate_annual: 'Annual',
}

// The price shown is the one Stripe is actually charging (amount, currency
// and interval come from the live subscription), never a table kept here:
// people on an older plan or an older rate must see their own price.
// Returns null when the API sent no amount (lifetime, or Stripe unreachable).
export function billedPrice(sub: SubStatus): string | null {
  if (!sub.amount || !sub.currency) return null
  const price = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: sub.currency.toUpperCase(),
    minimumFractionDigits: sub.amount % 100 === 0 ? 0 : 2,
  }).format(sub.amount / 100)
  const per =
    sub.interval === 'year' ? '/yr' : sub.interval === 'month' ? '/mo' : ''
  return `${price}${per}`
}

// Uplink is the one paid plan on sale. Uplink Pro and Uplink Ultimate are
// older plans some accounts still hold; they keep their name here.
export function planName(plan: string): string {
  if (plan.startsWith('ultimate')) return 'Uplink Ultimate'
  if (plan.startsWith('pro')) return 'Uplink Pro'
  return 'Uplink'
}

// The cardless 14-day trial from the desktop app: plan is free and nothing
// is billed, so there is no Stripe subscription to manage or cancel.
// Returns when it ends, or null for anything else.
export function cardlessTrialEnd(sub: SubStatus | null): Date | null {
  if (!sub?.cardless_trial || sub.status !== 'trialing' || !sub.trial_end) {
    return null
  }
  return new Date(sub.trial_end * 1000)
}

// "1 widget" / "3 widgets": what this account keeps switched on once it is
// back on Free. Anything that is not a whole number of 1 or more reads as 3.
export function freeWidgetAllowance(freeWidgetLimit: number = 3): string {
  const limit =
    Number.isFinite(freeWidgetLimit) && freeWidgetLimit >= 1
      ? Math.floor(freeWidgetLimit)
      : 3
  return `${limit} ${limit === 1 ? 'widget' : 'widgets'}`
}

function daysLeft(end: Date): number {
  return Math.max(0, Math.ceil((end.getTime() - Date.now()) / 86_400_000))
}

function billingCadence(sub: SubStatus): string {
  const label = PLAN_LABELS[sub.plan]
  if (label) return label
  // A plan id this page does not know (a retired price): fall back to what
  // Stripe says the billing interval is rather than printing the raw id.
  return sub.interval === 'year'
    ? 'Annual'
    : sub.interval === 'month'
      ? 'Monthly'
      : ''
}

const DOWNGRADE_PLAN_NAMES: Record<string, string> = {
  monthly: 'Uplink',
  annual: 'Uplink',
  pro_monthly: 'Uplink Pro',
  pro_annual: 'Uplink Pro',
  ultimate_monthly: 'Uplink Ultimate',
  ultimate_annual: 'Uplink Ultimate',
}

const STATUS_LABELS: Partial<Record<string, { label: string; color: string }>> =
  {
    none: { label: 'No Subscription', color: 'text-base-content/40' },
    active: { label: 'Active', color: 'text-success' },
    canceling: { label: 'Canceling', color: 'text-warning' },
    canceled: { label: 'Canceled', color: 'text-error' },
    past_due: { label: 'Past Due', color: 'text-error' },
    trialing: { label: 'Free Trial', color: 'text-info' },
  }

export default function SubscriptionStatus({
  getToken,
  tier: tierProp,
  freeWidgetLimit,
}: SubscriptionStatusProps) {
  const [subscription, setSubscription] = useState<SubStatus | null>(null)
  const [tier, setTier] = useState<string>(tierProp ?? 'free')
  const [loading, setLoading] = useState(true)
  const [canceling, setCanceling] = useState(false)
  const [openingPortal, setOpeningPortal] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showCancelModal, setShowCancelModal] = useState(false)

  // Every paid plan is unlimited now, so the unlimited styling follows the
  // tier; the plan's display name follows the plan (see planName).
  const isUltimate =
    tier === 'uplink_ultimate' ||
    subscription?.plan === 'ultimate_monthly' ||
    subscription?.plan === 'ultimate_annual'

  // Re-runs when the parent passes a new tier hint (e.g. once the
  // overview fetch settles). loadSubscription is intentionally not in
  // the deps array — it's stable per render and capturing it would
  // cause an infinite refetch loop.
  useEffect(() => {
    loadSubscription()
    if (tierProp) setTier(tierProp)
  }, [tierProp])

  async function loadSubscription() {
    try {
      setLoading(true)
      // Skip the prefs round-trip when the parent already supplied a tier.
      const [sub, prefs] = await Promise.all([
        billingApi.getSubscription(getToken),
        tierProp
          ? Promise.resolve(null)
          : getPreferences(getToken).catch(() => null),
      ])
      setSubscription(sub)
      if (prefs?.subscription_tier) setTier(prefs.subscription_tier)
    } catch (err) {
      reportCaught('billing', 'subscription', err)
      setError('Failed to load subscription')
    } finally {
      setLoading(false)
    }
  }

  async function handleOpenPortal() {
    try {
      setOpeningPortal(true)
      const { url } = await billingApi.createPortalSession(getToken)
      window.location.href = url
    } catch (err) {
      reportCaught('billing', 'portal', err)
      setError(
        err instanceof Error ? err.message : 'Failed to open billing portal',
      )
      setOpeningPortal(false)
    }
  }

  async function handleConfirmCancel() {
    try {
      setCanceling(true)
      setShowCancelModal(false)
      await billingApi.cancelSubscription(getToken)
      await loadSubscription()
    } catch (err) {
      reportCaught('billing', 'cancel', err)
      setError(err instanceof Error ? err.message : 'Failed to cancel')
    } finally {
      setCanceling(false)
    }
  }

  const isTrialing = subscription?.status === 'trialing'

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-6">
        <Loader2 size={16} className="animate-spin text-base-content/30" />
        <span className="text-sm text-base-content/30">
          Loading subscription...
        </span>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex items-center gap-2 py-6">
        <AlertTriangle size={16} className="text-error" />
        <span className="text-sm text-error">{error}</span>
      </div>
    )
  }

  // Super users get a dedicated card — no upgrade/cancel CTAs, no tie
  // to a Stripe subscription. The tier is granted via Logto role and
  // unlocks every cap the system enforces.
  if (tier === 'super_user') {
    return (
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Sparkles size={16} className="text-success" />
          <span className="text-sm font-semibold text-success">Super User</span>
        </div>
        <p className="text-sm text-base-content/40 leading-relaxed">
          You have full access to every feature as a thank-you for early-access
          testing. No subscription required.
        </p>
      </div>
    )
  }

  const cardlessEnd = cardlessTrialEnd(subscription)
  if (cardlessEnd) {
    const left = daysLeft(cardlessEnd)
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Crown size={16} className="text-primary" />
            <span className="text-sm font-semibold text-primary">
              Uplink — 14-Day Free Trial
            </span>
          </div>
          <span className="text-xs font-semibold uppercase tracking-wide text-info">
            Free Trial
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Calendar size={14} className="text-base-content/30" />
          <span className="text-sm text-base-content/40">
            Trial ends {cardlessEnd.toLocaleDateString()} · {left} day
            {left !== 1 ? 's' : ''} remaining
          </span>
        </div>
        <p className="text-xs text-base-content/40">
          No card required — your trial ends automatically.
        </p>
        <Link
          to="/uplink"
          search={{ session_id: undefined }}
          className="flex items-center justify-center gap-1.5 py-2.5 text-xs font-semibold rounded-lg bg-primary
                     text-primary-content hover:brightness-110 transition-[filter]"
        >
          <Crown size={12} />
          Subscribe to Uplink <ArrowRight size={12} />
        </Link>
      </div>
    )
  }

  if (!subscription || subscription.plan === 'free') {
    return (
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Crown size={16} className="text-base-content/30" />
          <span className="text-sm font-semibold text-base-content/40">
            Free Tier
          </span>
        </div>
        <p className="text-sm text-base-content/30">
          Upgrade to Uplink for unlimited pages on your bar.
        </p>
      </div>
    )
  }

  const statusInfo = STATUS_LABELS[subscription.status] ??
    STATUS_LABELS.none ?? { label: 'Unknown', color: 'text-base-content/40' }
  const price = billedPrice(subscription)
  const cadence = billingCadence(subscription)
  const periodEnd = subscription.current_period_end
    ? new Date(subscription.current_period_end)
    : null

  // Compute trial days once
  const trialDays =
    subscription.status === 'trialing' && subscription.trial_end
      ? daysLeft(new Date(subscription.trial_end * 1000))
      : null

  return (
    <div
      className={`space-y-4 ${isUltimate ? 'unlimited-glow rounded-xl p-4 -m-4' : ''}`}
      style={
        isUltimate
          ? {
              background: 'rgba(52, 211, 153, 0.03)',
              borderColor: 'rgba(52, 211, 153, 0.15)',
            }
          : undefined
      }
    >
      {/* Plan + Status */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Crown
            size={16}
            className={
              isUltimate
                ? 'text-primary unlimited-dot-glow rounded-full'
                : 'text-primary'
            }
          />
          <span
            className={`text-sm font-semibold text-primary ${isUltimate ? 'unlimited-text-glow' : ''}`}
          >
            {planName(subscription.plan)} {cadence}
          </span>
        </div>
        <span
          className={`text-xs font-semibold uppercase tracking-wide ${statusInfo.color}`}
        >
          {statusInfo.label}
        </span>
      </div>

      {/* Billing Price */}
      {price && (
        <div className="flex items-center gap-2">
          <CreditCard size={14} className="text-base-content/30" />
          <span className="text-sm text-base-content/50">
            {price}
            {subscription.interval === 'month'
              ? ' · Monthly billing'
              : subscription.interval === 'year'
                ? ' · Annual billing'
                : ''}
            {subscription.status === 'trialing' && subscription.trial_end
              ? ` starting ${new Date(subscription.trial_end * 1000).toLocaleDateString()}`
              : ''}
          </span>
        </div>
      )}

      {/* Trial: full access + days remaining (consolidated) */}
      {subscription.status === 'trialing' && (
        <div className="flex items-center gap-2 py-2.5 px-3 bg-info/5 border border-info/15 rounded-lg">
          <Zap size={14} className="text-info shrink-0" />
          <span className="text-xs text-base-content/50">
            Your trial includes full{' '}
            <span className="font-semibold text-base-content/70">Uplink</span>{' '}
            access
            {trialDays !== null && (
              <>
                {' '}
                ·{' '}
                <span className="font-medium text-info">
                  {trialDays} day{trialDays !== 1 ? 's' : ''} remaining
                </span>
              </>
            )}
          </span>
        </div>
      )}

      {/* Period End / Lifetime */}
      {subscription.lifetime ? (
        <div className="flex items-center gap-2">
          <InfinityIcon size={14} className="text-base-content/30" />
          <span className="text-sm text-base-content/40">
            Lifetime access — no expiration
          </span>
        </div>
      ) : subscription.status === 'canceled' ? (
        <div className="flex items-center gap-2">
          <Calendar size={14} className="text-base-content/30" />
          <span className="text-sm text-base-content/40">
            Your subscription has ended. Resubscribe to restore your plan.
          </span>
        </div>
      ) : periodEnd ? (
        <div className="flex items-center gap-2">
          <Calendar size={14} className="text-base-content/30" />
          <span className="text-sm text-base-content/40">
            {subscription.status === 'canceling'
              ? `Access until ${periodEnd.toLocaleDateString()}`
              : subscription.status === 'trialing'
                ? `Trial ends ${periodEnd.toLocaleDateString()}`
                : `Renews ${periodEnd.toLocaleDateString()}`}
          </span>
        </div>
      ) : null}

      {/* Pending Downgrade Notice */}
      {subscription.pending_downgrade_plan &&
        subscription.scheduled_change_at && (
          <div className="flex items-center gap-2 py-2.5 px-3 bg-warning/5 border border-warning/15 rounded-lg">
            <AlertTriangle size={14} className="text-warning shrink-0" />
            <span className="text-xs text-base-content/50">
              Switching to{' '}
              <span className="font-semibold text-base-content/70">
                {DOWNGRADE_PLAN_NAMES[subscription.pending_downgrade_plan] ||
                  subscription.pending_downgrade_plan}
              </span>{' '}
              on{' '}
              {new Date(subscription.scheduled_change_at).toLocaleDateString(
                'en-US',
                {
                  month: 'long',
                  day: 'numeric',
                  year: 'numeric',
                },
              )}{' '}
              · your current plan remains active until then.
            </span>
          </div>
        )}

      {/* Past Due Warning */}
      {subscription.status === 'past_due' && (
        <div className="flex items-center gap-2 p-3 rounded-lg bg-error/10 border border-error/20">
          <AlertTriangle size={14} className="text-error shrink-0" />
          <span className="text-xs text-error/80">
            Your payment failed. Update your payment method to avoid service
            interruption.
          </span>
        </div>
      )}

      {/* Actions */}
      <div className="flex gap-2">
        {/* Past due: update payment */}
        {subscription.status === 'past_due' && !subscription.lifetime && (
          <button
            onClick={handleOpenPortal}
            disabled={openingPortal}
            className="flex-1 flex items-center justify-center gap-1.5 py-2.5 text-xs font-semibold border border-error/30 rounded-lg
                       text-error hover:bg-error/10 transition-colors disabled:opacity-50"
          >
            <CreditCard size={12} />
            {openingPortal ? 'Opening...' : 'Update Payment Method'}
          </button>
        )}

        {/* Active / Trialing: manage (card, invoices, monthly/annual) + cancel */}
        {(subscription.status === 'active' ||
          subscription.status === 'trialing') &&
          !subscription.lifetime && (
            <>
              <button
                onClick={handleOpenPortal}
                disabled={openingPortal}
                className="flex-1 flex items-center justify-center gap-1.5 py-2.5 text-xs font-semibold border border-base-content/10 rounded-lg
                         text-base-content/40 hover:text-primary hover:border-primary/30 transition-colors disabled:opacity-50"
              >
                <CreditCard size={12} />
                {openingPortal ? 'Opening...' : 'Manage Subscription'}
              </button>
              <button
                onClick={() => setShowCancelModal(true)}
                disabled={canceling}
                className="flex-1 py-2.5 text-xs font-semibold border border-base-content/10 rounded-lg
                         text-base-content/30 hover:text-error hover:border-error/30 transition-colors disabled:opacity-50"
              >
                {canceling
                  ? 'Canceling...'
                  : isTrialing
                    ? 'Cancel Trial'
                    : 'Cancel Subscription'}
              </button>
            </>
          )}

        {/* Canceling: manage (to resume) */}
        {subscription.status === 'canceling' && !subscription.lifetime && (
          <>
            <button
              onClick={handleOpenPortal}
              disabled={openingPortal}
              className="flex-1 flex items-center justify-center gap-1.5 py-2.5 text-xs font-semibold border border-base-content/10 rounded-lg
                         text-base-content/40 hover:text-primary hover:border-primary/30 transition-colors disabled:opacity-50"
            >
              <CreditCard size={12} />
              {openingPortal ? 'Opening...' : 'Resume Subscription'}
            </button>
          </>
        )}

        {/* Canceled: resubscribe */}
        {subscription.status === 'canceled' && !subscription.lifetime && (
          <Link
            to="/uplink"
            search={{ session_id: undefined }}
            className="flex-1 flex items-center justify-center gap-1.5 py-2.5 text-xs font-semibold border border-primary/30 rounded-lg
                       text-primary hover:bg-primary/10 transition-colors"
          >
            <Crown size={12} />
            Resubscribe <ArrowRight size={12} />
          </Link>
        )}
      </div>

      {/* ── Cancel Retention Modal ──────────────────────────── */}
      {showCancelModal && (
        <Modal
          ariaLabelledBy="cancel-subscription-modal-title"
          onClose={() => setShowCancelModal(false)}
          panelClassName="relative w-full max-w-sm mx-4 bg-base-200 border border-base-content/10 rounded-xl p-6 space-y-4 outline-none"
        >
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-full bg-error/10 flex items-center justify-center">
              <ShieldAlert size={20} className="text-error" />
            </div>
            <h3
              id="cancel-subscription-modal-title"
              className="text-sm font-semibold text-base-content/80"
            >
              {isTrialing
                ? 'Cancel your free trial?'
                : 'Cancel your subscription?'}
            </h3>
          </div>

          <div className="space-y-3 text-xs text-base-content/50 leading-relaxed">
            {isTrialing ? (
              <>
                <p>
                  If you cancel now, you&apos;ll lose access to all premium
                  features immediately &mdash; including unlimited pages on your
                  bar.
                </p>
                <p className="font-semibold text-base-content/70">
                  This is the only free trial offered per account. Once
                  canceled, you&apos;ll need to purchase a paid plan to access
                  premium features again.
                </p>
                <p>
                  Your card has not been charged and won&apos;t be if you
                  cancel.
                </p>
              </>
            ) : (
              <>
                <p>
                  You&apos;ll keep access until the end of your current billing
                  period, then your account will revert to the Free plan.
                </p>
                <p>
                  On the Free plan, you&apos;ll be limited to{' '}
                  {freeWidgetAllowance(freeWidgetLimit)} at once &mdash; your
                  newest widgets over the cap are switched off, never deleted.
                </p>
              </>
            )}
          </div>

          <div className="flex gap-2 pt-1">
            <button
              onClick={() => setShowCancelModal(false)}
              className="flex-1 py-2.5 text-xs font-semibold border border-primary/30 rounded-lg
                           text-primary hover:bg-primary/10 transition-colors"
            >
              {isTrialing ? 'Keep My Trial' : 'Keep My Plan'}
            </button>
            <button
              onClick={handleConfirmCancel}
              className="flex-1 py-2.5 text-xs font-semibold border border-error/30 rounded-lg
                           text-error/60 hover:text-error hover:bg-error/10 transition-colors"
            >
              {isTrialing ? 'Cancel Trial' : 'Cancel Subscription'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}
