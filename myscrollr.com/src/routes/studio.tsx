/**
 * Commercial Studio: an unlisted workstation for cutting a Scrollr commercial.
 *
 * Behind a dynamic import, like /admin, so none of it ships to a marketing
 * visitor. Not prerendered: nginx serves the shared shell and the studio
 * mounts on the client.
 */

import { createFileRoute } from '@tanstack/react-router'
import { Suspense, lazy } from 'react'
import { seo } from '@/lib/seo'

const StudioApp = lazy(() => import('@/components/studio/StudioApp'))

export const Route = createFileRoute('/studio')({
  head: () =>
    seo({
      title: 'Commercial Studio | Scrollr',
      description: 'Self-serve commercial asset and ticker studio for Scrollr.',
      path: '/studio',
      noindex: true,
    }),
  component: () => (
    <Suspense
      fallback={
        <p role="status" className="min-h-dvh bg-[#101018] p-6 text-sm">
          <span className="text-[#b7b7c6]">Opening Commercial Studio…</span>
        </p>
      }
    >
      <StudioApp />
    </Suspense>
  ),
})
