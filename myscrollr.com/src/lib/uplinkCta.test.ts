import { describe, expect, it } from 'vitest'

import { uplinkCta } from './uplinkCta'
import type { SubscriptionStatus } from '@/api/client'

const sub = (over: Partial<SubscriptionStatus>): SubscriptionStatus => ({
  plan: 'free',
  status: 'none',
  lifetime: false,
  had_prior_sub: false,
  ...over,
})

describe('uplinkCta', () => {
  it('offers the trial to signed-out visitors', () => {
    expect(
      uplinkCta({ isAuthenticated: false, sub: null, lookup: 'idle' }),
    ).toEqual({
      kind: 'checkout',
      label: 'Start 7-day free trial',
      trial: true,
    })
  })

  it('offers the trial to a signed-in account confirmed to have had none', () => {
    expect(
      uplinkCta({ isAuthenticated: true, sub: sub({}), lookup: 'loaded' }),
    ).toMatchObject({ kind: 'checkout', trial: true })
  })

  it('promises no trial while the lookup is loading or after it failed', () => {
    for (const lookup of ['loading', 'error'] as const) {
      expect(uplinkCta({ isAuthenticated: true, sub: null, lookup })).toEqual({
        kind: 'checkout',
        label: 'Subscribe to Uplink',
        trial: false,
      })
    }
  })

  it('promises no trial to a returning customer', () => {
    expect(
      uplinkCta({
        isAuthenticated: true,
        sub: sub({ status: 'canceled', had_prior_sub: true }),
        lookup: 'loaded',
      }),
    ).toMatchObject({ kind: 'checkout', trial: false })
  })

  it('lets a cardless-trial account buy, with no Stripe trial on top', () => {
    expect(
      uplinkCta({
        isAuthenticated: true,
        sub: sub({ status: 'trialing', cardless_trial: true }),
        lookup: 'loaded',
      }),
    ).toEqual({ kind: 'checkout', label: 'Subscribe to Uplink', trial: false })
  })

  it('sends a past-due subscriber to fix their card, not to a new checkout', () => {
    expect(
      uplinkCta({
        isAuthenticated: true,
        sub: sub({ plan: 'monthly', status: 'past_due', had_prior_sub: true }),
        lookup: 'loaded',
      }),
    ).toMatchObject({ kind: 'manage', label: 'Update payment method' })
  })

  it('offers every existing subscriber the portal, whatever their plan', () => {
    for (const plan of [
      'monthly',
      'annual',
      'pro_annual',
      'ultimate_monthly',
    ] as const) {
      for (const status of ['active', 'trialing', 'canceling'] as const) {
        const cta = uplinkCta({
          isAuthenticated: true,
          sub: sub({ plan, status, had_prior_sub: true }),
          lookup: 'loaded',
        })
        expect(cta).toMatchObject({
          kind: 'manage',
          label: 'Manage your subscription',
        })
        // Never describes the plan on the page as theirs.
        expect(JSON.stringify(cta)).not.toMatch(/current plan/i)
      }
    }
  })

  it('lets a canceled subscriber buy again, and leaves lifetime alone', () => {
    expect(
      uplinkCta({
        isAuthenticated: true,
        sub: sub({ plan: 'monthly', status: 'canceled', had_prior_sub: true }),
        lookup: 'loaded',
      }),
    ).toMatchObject({ kind: 'checkout', trial: false })
    expect(
      uplinkCta({
        isAuthenticated: true,
        sub: sub({ plan: 'lifetime', status: 'active', lifetime: true }),
        lookup: 'loaded',
      }),
    ).toEqual({ kind: 'lifetime', label: 'Lifetime active' })
  })
})
