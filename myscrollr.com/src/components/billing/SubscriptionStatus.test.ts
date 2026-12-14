import { describe, expect, it } from 'vitest'

import { billedPrice, cardlessTrialEnd, planName } from './SubscriptionStatus'
import type { SubscriptionStatus } from '@/api/client'

const sub = (over: Partial<SubscriptionStatus>): SubscriptionStatus => ({
  plan: 'monthly',
  status: 'active',
  lifetime: false,
  had_prior_sub: true,
  ...over,
})

describe('billedPrice', () => {
  it('shows what Stripe charges, not a price list', () => {
    expect(
      billedPrice(sub({ amount: 699, currency: 'usd', interval: 'month' })),
    ).toBe('$6.99/mo')
    expect(
      billedPrice(sub({ amount: 5900, currency: 'usd', interval: 'year' })),
    ).toBe('$59/yr')
    // Someone still on an older rate sees their own price.
    expect(
      billedPrice(sub({ amount: 999, currency: 'usd', interval: 'month' })),
    ).toBe('$9.99/mo')
  })

  it('shows no price when the API sent none', () => {
    expect(billedPrice(sub({ plan: 'lifetime', lifetime: true }))).toBeNull()
  })
})

describe('planName', () => {
  it('keeps older plan names and calls everything else Uplink', () => {
    expect(planName('monthly')).toBe('Uplink')
    expect(planName('annual')).toBe('Uplink')
    expect(planName('lifetime')).toBe('Uplink')
    expect(planName('unknown')).toBe('Uplink')
    expect(planName('pro_annual')).toBe('Uplink Pro')
    expect(planName('ultimate_monthly')).toBe('Uplink Ultimate')
  })
})

describe('cardlessTrialEnd', () => {
  it('is the trial end for a running cardless trial', () => {
    expect(
      cardlessTrialEnd(
        sub({
          plan: 'free',
          status: 'trialing',
          cardless_trial: true,
          trial_end: 1_800_000_000,
        }),
      ),
    ).toEqual(new Date(1_800_000_000_000))
  })

  it('is null for a Stripe trial, a paid plan, or no trial', () => {
    expect(
      cardlessTrialEnd(sub({ status: 'trialing', trial_end: 1_800_000_000 })),
    ).toBeNull()
    expect(cardlessTrialEnd(sub({}))).toBeNull()
    expect(
      cardlessTrialEnd(
        sub({ plan: 'free', status: 'none', cardless_trial: false }),
      ),
    ).toBeNull()
    expect(cardlessTrialEnd(null)).toBeNull()
  })
})
