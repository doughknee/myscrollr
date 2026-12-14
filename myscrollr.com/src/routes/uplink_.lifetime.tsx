import { Link, createFileRoute } from '@tanstack/react-router'

import { seo } from '@/lib/seo'
import { organization } from '@/lib/structured-data'
import { PageHeader, TerminalContainer } from '@/components/terminal'

// Founding Lifetime is no longer sold. The URL stays live (old links, search
// results) as a plain notice that points at the plans that are on sale. It is
// fully static: no checkout, no API call.
export const Route = createFileRoute('/uplink_/lifetime')({
  validateSearch: () => ({}),
  head: () =>
    seo({
      title: 'Founding Lifetime Is Closed | Scrollr Uplink',
      description:
        'Founding Lifetime is closed and no longer for sale. Scrollr Uplink unlocks unlimited widgets for $6.99/month or $59/year, and the free plan keeps three widgets running.',
      path: '/uplink/lifetime',
      image: 'https://myscrollr.com/og/uplink.png',
      jsonLd: organization,
    }),
  component: LifetimeClosedPage,
})

function LifetimeClosedPage() {
  return (
    <div className="min-h-dvh">
      <PageHeader
        eyebrowLeft="UPLINK ／ FOUNDING LIFETIME"
        eyebrowRight="CLOSED · NO LONGER FOR SALE"
        line1="Founding Lifetime"
        line2="is closed."
        sub="Founding Lifetime is closed — Uplink Unlimited is $6.99/mo or $59/yr. Same unlimited widgets, priority support, and early access, with a 7-day free trial."
        actions={
          <Link
            to="/uplink"
            className="inline-flex rounded-[4px] bg-primary px-7 py-4 font-bold text-primary-content transition-[filter] hover:brightness-110"
          >
            See Uplink plans →
          </Link>
        }
      />
      <section className="border-b border-hairline">
        <TerminalContainer className="py-12">
          <h2 className="type-display text-3xl">Already a lifetime member?</h2>
          <p className="mt-4 max-w-2xl text-base-content/60">
            Nothing changes for you. Your lifetime access stays on your account
            with unlimited widgets and no renewal. You can check it any time on
            your{' '}
            <Link to="/account" className="text-primary underline">
              account page
            </Link>
            .
          </p>
        </TerminalContainer>
      </section>
    </div>
  )
}
