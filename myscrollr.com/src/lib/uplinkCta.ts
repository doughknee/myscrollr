import type { SubscriptionStatus } from '@/api/client'

/** Where the signed-in account's subscription lookup stands. */
export type SubLookup = 'idle' | 'loading' | 'loaded' | 'error'

/**
 * What the Uplink card's main button does on /uplink.
 *
 * - `checkout`: nothing is being billed, so a new subscription can start.
 *   `trial` is true only when a trial is actually on offer (see below).
 * - `manage`: the account already holds a subscription, on whatever plan and
 *   price. The button opens the Stripe billing portal; it never offers a
 *   second checkout and never calls the plan on this page "current".
 * - `lifetime`: a lifetime member; nothing to buy or manage.
 */
export type UplinkCta =
  | { kind: 'checkout'; label: string; trial: boolean }
  | { kind: 'manage'; label: string; note: string }
  | { kind: 'lifetime'; label: string }

export function uplinkCta(input: {
  isAuthenticated: boolean
  sub: SubscriptionStatus | null
  lookup: SubLookup
}): UplinkCta {
  const { isAuthenticated, sub, lookup } = input

  if (sub?.lifetime) return { kind: 'lifetime', label: 'Lifetime active' }

  if (sub && sub.plan !== 'free') {
    switch (sub.status) {
      // Past due is a live subscription whose card failed. The fix is a new
      // card on it, not a second subscription (the API refuses one too).
      case 'past_due':
        return {
          kind: 'manage',
          label: 'Update payment method',
          note: 'PAYMENT FAILED · UPDATE YOUR CARD TO KEEP UPLINK',
        }
      case 'trialing':
        return {
          kind: 'manage',
          label: 'Manage your subscription',
          note: 'TRIAL ACTIVE · BILLING AND CANCELLATION',
        }
      case 'canceling':
        return {
          kind: 'manage',
          label: 'Manage your subscription',
          note: 'ENDS WITH THIS BILLING PERIOD · RESUME ANY TIME',
        }
      case 'active':
        return {
          kind: 'manage',
          label: 'Manage your subscription',
          note: "YOU'RE SUBSCRIBED · BILLING AND CANCELLATION",
        }
    }
  }

  // A trial is promised to a signed-in account only once its subscription
  // lookup has answered and says it never had one. While that is loading, or
  // if it failed, the page promises nothing; checkout shows the server's
  // answer either way. Signed-out visitors see the new-account offer. The
  // cardless trial (plan free, no Stripe subscription) lands here too: they
  // can buy, but get no Stripe trial on top of it.
  const trial =
    !isAuthenticated ||
    (lookup === 'loaded' && !sub?.had_prior_sub && !sub?.cardless_trial)
  return {
    kind: 'checkout',
    label: trial ? 'Start 7-day free trial' : 'Subscribe to Uplink',
    trial,
  }
}
