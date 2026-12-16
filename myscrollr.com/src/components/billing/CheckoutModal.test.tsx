// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  loadStripe: vi.fn(),
  confirmSetup: vi.fn(),
  elementsSubmit: vi.fn(),
  createSetupIntent: vi.fn(),
  confirmSubscription: vi.fn(),
  captureException: vi.fn(),
}))

vi.mock('@sentry/react', () => ({
  captureException: mocks.captureException,
}))

vi.mock('@stripe/stripe-js', () => ({
  loadStripe: (...args: Array<unknown>) => mocks.loadStripe(...args),
}))

vi.mock('@stripe/react-stripe-js', () => ({
  Elements: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="stripe-elements">{children}</div>
  ),
  PaymentElement: ({ onReady }: { onReady?: () => void }) => {
    onReady?.()
    return <div data-testid="payment-element" />
  },
  useStripe: () => ({
    confirmSetup: mocks.confirmSetup,
    confirmPayment: vi.fn(),
  }),
  useElements: () => ({
    submit: mocks.elementsSubmit,
  }),
}))

vi.mock('@/api/client', async () => {
  const actual = await vi.importActual('@/api/client')
  return {
    ...actual,
    billingApi: {
      createSetupIntent: (...args: Array<unknown>) =>
        mocks.createSetupIntent(...args),
      confirmSubscription: (...args: Array<unknown>) =>
        mocks.confirmSubscription(...args),
      createPaymentIntent: vi.fn(),
    },
  }
})

const plan = {
  name: 'Uplink',
  tier: 'uplink' as const,
  priceId: 'price_uplink_monthly',
  price: 9.99,
  interval: 'monthly' as const,
  perMonth: 9.99,
}

afterEach(() => {
  vi.resetModules()
  vi.unstubAllEnvs()
  mocks.loadStripe.mockReset()
  mocks.confirmSetup.mockReset()
  mocks.elementsSubmit.mockReset()
  mocks.createSetupIntent.mockReset()
  mocks.confirmSubscription.mockReset()
  mocks.captureException.mockReset()
})

describe('CheckoutModal resilience', () => {
  it('shows an actionable error instead of hanging when Stripe.js fails to load', async () => {
    vi.stubEnv('VITE_STRIPE_PUBLISHABLE_KEY', 'pk_test_123')
    mocks.loadStripe.mockResolvedValue(null)
    mocks.createSetupIntent.mockResolvedValue({
      client_secret: 'seti_secret',
      amount: 999,
      currency: 'usd',
    })

    const { default: CheckoutModal } = await import('./CheckoutModal')
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(() => {
      root.render(
        <CheckoutModal
          plan={plan}
          getToken={() => Promise.resolve('token')}
          onSuccess={vi.fn()}
          onClose={vi.fn()}
        />,
      )
    })

    expect(container.textContent).toContain('Checkout Failed')
    expect(container.textContent).toContain('Could not load Stripe checkout')
    expect(container.textContent).toContain('Try again')
    await act(() => root.unmount())
  })

  it('skips confirmSetup on retry when confirmSubscription fails after setup succeeds', async () => {
    vi.stubEnv('VITE_STRIPE_PUBLISHABLE_KEY', 'pk_test_123')
    mocks.loadStripe.mockResolvedValue({ fakeStripe: true })
    mocks.createSetupIntent.mockResolvedValue({
      client_secret: 'seti_secret',
      amount: 999,
      currency: 'usd',
      has_trial: true,
      trial_days: 7,
    })
    mocks.elementsSubmit.mockResolvedValue({})
    mocks.confirmSetup.mockResolvedValue({
      setupIntent: { id: 'seti_confirmed_1' },
    })
    mocks.confirmSubscription
      .mockRejectedValueOnce(new Error('Transient backend error'))
      .mockResolvedValueOnce({ status: 'active' })

    const onSuccess = vi.fn()
    const { default: CheckoutModal } = await import('./CheckoutModal')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(() => {
        root.render(
          <CheckoutModal
            plan={plan}
            getToken={() => Promise.resolve('token')}
            onSuccess={onSuccess}
            onClose={vi.fn()}
          />,
        )
      })

      const submit = () =>
        container.querySelector<HTMLButtonElement>('button[type="submit"]')!

      // First submit: confirmSetup succeeds, confirmSubscription fails
      await act(() => {
        submit().click()
      })
      expect(mocks.confirmSetup).toHaveBeenCalledTimes(1)
      expect(mocks.confirmSubscription).toHaveBeenCalledTimes(1)
      expect(container.textContent).toContain('Transient backend error')
      expect(submit().textContent).toContain('Retry subscription activation')
      // The failure is reported by where it happened, not by what it said.
      expect(mocks.captureException).toHaveBeenCalledTimes(1)
      const [reported, context] = mocks.captureException.mock.calls[0]
      expect(context.tags).toEqual({
        source: 'flow',
        category: 'checkout',
        endpoint: 'submit',
        kind: 'Error',
      })
      expect(JSON.stringify([reported.message, context])).not.toMatch(
        /Transient|seti_|price_/,
      )

      // Second submit: skips confirmSetup, retries only confirmSubscription
      await act(() => {
        submit().click()
      })
      expect(mocks.confirmSetup).toHaveBeenCalledTimes(1)
      expect(mocks.confirmSubscription).toHaveBeenCalledTimes(2)
      expect(mocks.confirmSubscription).toHaveBeenLastCalledWith(
        'seti_confirmed_1',
        'price_uplink_monthly',
        expect.any(Function),
        // The form showed a trial; the API refuses rather than charge if
        // the trial is gone by now.
        true,
      )
      expect(onSuccess).toHaveBeenCalledTimes(1)
    } finally {
      await act(() => root.unmount())
      container.remove()
    }
  })

  // The server decides trial eligibility when it creates the SetupIntent.
  // The summary and the button follow that answer, not anything the page
  // guessed before the modal opened.
  it.each([
    {
      name: 'a trial the server granted',
      intent: { has_trial: true, trial_days: 7 },
      shows: ['7-day free trial', '$0.00', 'Start free trial'],
      hides: ['Subscribe'],
    },
    {
      name: 'no trial for a returning customer',
      intent: { has_trial: false, trial_days: 0 },
      shows: ['Subscribe', '$6.99'],
      hides: ['free trial', '$0.00'],
    },
  ])('shows $name', async ({ intent, shows, hides }) => {
    vi.stubEnv('VITE_STRIPE_PUBLISHABLE_KEY', 'pk_test_123')
    mocks.loadStripe.mockResolvedValue({ fakeStripe: true })
    mocks.createSetupIntent.mockResolvedValue({
      client_secret: 'seti_secret',
      amount: 699,
      currency: 'usd',
      ...intent,
    })

    const { default: CheckoutModal } = await import('./CheckoutModal')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(() => {
        root.render(
          <CheckoutModal
            plan={plan}
            getToken={() => Promise.resolve('token')}
            onSuccess={vi.fn()}
            onClose={vi.fn()}
          />,
        )
      })
      const dueToday = [...container.querySelectorAll('span')].find(
        (el) => el.textContent === 'Due today',
      )?.nextElementSibling?.textContent
      expect(dueToday).toBe(intent.has_trial ? '$0.00' : '$6.99')
      for (const text of shows) expect(container.textContent).toContain(text)
      for (const text of hides) {
        expect(container.textContent).not.toContain(text)
      }
    } finally {
      await act(() => root.unmount())
      container.remove()
    }
  })

  it('promises no trial while the server has not answered yet', async () => {
    vi.stubEnv('VITE_STRIPE_PUBLISHABLE_KEY', 'pk_test_123')
    mocks.loadStripe.mockResolvedValue({ fakeStripe: true })
    mocks.createSetupIntent.mockReturnValue(new Promise(() => {}))

    const { default: CheckoutModal } = await import('./CheckoutModal')
    const container = document.createElement('div')
    const root = createRoot(container)
    await act(() => {
      root.render(
        <CheckoutModal
          plan={plan}
          getToken={() => Promise.resolve('token')}
          onSuccess={vi.fn()}
          onClose={vi.fn()}
        />,
      )
    })
    expect(container.textContent).not.toContain('free trial')
    expect(container.textContent).not.toContain('$0.00')
    await act(() => root.unmount())
  })
})
