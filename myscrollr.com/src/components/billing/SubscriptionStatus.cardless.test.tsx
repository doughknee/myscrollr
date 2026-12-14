// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import SubscriptionStatus from './SubscriptionStatus'
import type { SubscriptionStatus as SubStatus } from '@/api/client'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({ getSubscription: vi.fn() }))

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}))

vi.mock('@/api/client', () => ({
  billingApi: {
    getSubscription: (...args: Array<unknown>) =>
      mocks.getSubscription(...args),
  },
  getPreferences: vi.fn(),
}))

let container: HTMLDivElement | null = null

afterEach(() => {
  container?.remove()
  container = null
})

async function render(sub: SubStatus) {
  mocks.getSubscription.mockResolvedValue(sub)
  container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(
      <SubscriptionStatus
        getToken={() => Promise.resolve('t')}
        tier="uplink_ultimate"
      />,
    )
    await Promise.resolve() // let the subscription lookup settle
  })
  return container
}

describe('SubscriptionStatus — cardless trial', () => {
  it('shows the trial, its end, and a way to subscribe; no Stripe actions', async () => {
    const end = Math.floor(Date.now() / 1000) + 10 * 86_400
    const el = await render({
      plan: 'free',
      status: 'trialing',
      lifetime: false,
      had_prior_sub: true,
      cardless_trial: true,
      trial_end: end,
    })
    const text = el.textContent
    expect(text).toContain('Uplink — 14-Day Free Trial')
    expect(text).toContain(
      `Trial ends ${new Date(end * 1000).toLocaleDateString()}`,
    )
    expect(text).toContain('10 days remaining')
    expect(text).toContain('No card required — your trial ends automatically.')
    expect(text).not.toContain('Free Tier')
    expect(text).not.toMatch(/Cancel Trial|Manage Subscription/)

    const cta = el.querySelector('a')
    expect(cta?.getAttribute('href')).toBe('/uplink')
    expect(cta?.textContent).toContain('Subscribe to Uplink')
  })

  it('keeps the Stripe trial controls for a Stripe trial', async () => {
    const el = await render({
      plan: 'annual',
      status: 'trialing',
      lifetime: false,
      had_prior_sub: false,
      trial_end: Math.floor(Date.now() / 1000) + 5 * 86_400,
    })
    const text = el.textContent
    expect(text).toContain('Manage Subscription')
    expect(text).toContain('Cancel Trial')
    expect(text).not.toContain('14-Day Free Trial')
  })
})
