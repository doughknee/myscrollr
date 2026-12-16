import {
  ClientOnly,
  HeadContent,
  Link,
  Outlet,
  Scripts,
  createRootRoute,
  useLocation,
} from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { LazyMotion, MotionConfig } from 'motion/react'
import type { ReactNode } from 'react'
import Header from '@/components/Header'
import Footer from '@/components/Footer'
import { LiveBar } from '@/components/LiveBar'
import AnalyticsConsent from '@/components/AnalyticsConsent'
import { useBar } from '@/hooks/useBar'
import { useTheme } from '@/hooks/useTheme'
import { captureWebsitePageview } from '@/lib/posthog'
import { usesSiteChrome } from '@/lib/siteChrome'
import appCss from '@/styles.css?url'

const loadMotionFeatures = () =>
  import('@/lib/motionFeatures').then((mod) => mod.default)

const themeScript = `;(function () {
  var stored = localStorage.getItem('theme')
  var prefersDark =
    window.matchMedia &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  var dark = stored === 'dark' || (!stored && prefersDark)
  if (dark) document.documentElement.classList.add('dark')
  var meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', dark ? '#101018' : '#f8f8fc')
  try {
    var demo = JSON.parse(localStorage.getItem('scrollr-marketing-demo') || 'null')
    if (demo && typeof demo.theme === 'string' && demo.theme !== 'scrollr') {
      document.documentElement.setAttribute('data-theme-family', demo.theme)
    }
  } catch (e) {}
})()`

function RootErrorComponent({ error }: { error: unknown }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-32 text-center">
      <p className="text-sm font-semibold text-error">Error</p>
      <h1 className="mt-2 text-4xl font-bold tracking-tight sm:text-5xl">
        Something went wrong
      </h1>
      <p className="mt-4 text-base text-base-content/60 max-w-md">
        An unexpected error occurred. Please try refreshing the page.
      </p>
      {import.meta.env.DEV && (
        <pre className="mt-6 max-w-lg text-left text-xs text-error/80 bg-error/5 p-4 rounded-lg overflow-auto border border-error/20">
          {error instanceof Error ? error.message : String(error)}
        </pre>
      )}
      <div className="mt-8 flex gap-4">
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="rounded-lg bg-primary px-5 py-2.5 text-sm font-semibold text-primary-content shadow-sm hover:brightness-110 transition-[filter] cursor-pointer"
        >
          Refresh page
        </button>
        <Link
          to="/"
          className="rounded-lg px-5 py-2.5 text-sm font-semibold ring-1 ring-base-300 hover:bg-base-200 transition-colors"
        >
          Go home
        </Link>
      </div>
    </div>
  )
}

function NotFound() {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-32 text-center">
      <p className="text-sm font-semibold text-primary">404</p>
      <h1 className="mt-2 text-4xl font-bold tracking-tight text-base-content sm:text-5xl">
        Page not found
      </h1>
      <p className="mt-4 text-base text-base-content/70 max-w-md">
        Sorry, we couldn&rsquo;t find the page you&rsquo;re looking for. It may
        have been moved or doesn&rsquo;t exist.
      </p>
      <div className="mt-8 flex gap-4">
        <Link
          to="/"
          className="rounded-lg bg-primary px-5 py-2.5 text-sm font-semibold text-primary-content shadow-sm hover:brightness-110 transition-[filter] cursor-pointer"
        >
          Go home
        </Link>
        <Link
          to="/status"
          className="rounded-lg px-5 py-2.5 text-sm font-semibold text-base-content ring-1 ring-base-300 hover:bg-base-200 transition-colors"
        >
          Check status
        </Link>
      </div>
    </div>
  )
}

function RootDocument({
  children,
  htmlClass,
  themeFamily,
}: {
  children: ReactNode
  htmlClass?: string
  themeFamily?: string
}) {
  return (
    // suppressHydrationWarning: the inline theme script legitimately adds
    // `class="dark"` to <html> before React hydrates.
    <html
      lang="en"
      className={htmlClass || undefined}
      data-theme-family={themeFamily}
      suppressHydrationWarning
    >
      <head>
        <meta charSet="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
        <link rel="icon" type="image/x-icon" href="/favicon.ico" />
        <meta name="theme-color" content="#ffffff" />
        <link rel="manifest" href="/manifest.json" />
        <link
          rel="preload"
          href="/fonts/archivo-variable-latin.woff2"
          as="font"
          type="font/woff2"
          crossOrigin="anonymous"
        />
        <link
          rel="preload"
          href="/fonts/ibm-plex-mono-400.woff2"
          as="font"
          type="font/woff2"
          crossOrigin="anonymous"
        />
        <link rel="stylesheet" href={appCss} />
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        <HeadContent />
      </head>
      <body>
        <div id="app">{children}</div>
        <Scripts />
      </body>
    </html>
  )
}

// The error boundary swaps in a fresh <html>, which would drop the `dark` class
// and theme family the pre-hydration script put on the old one. Read them off
// the live element (still there while this renders) and hand them to the new
// one. On the server there is no document and `suppressHydrationWarning` on
// <html> covers the difference. The site chrome stays so the visitor keeps
// the menu, the footer and a way back.
function RootErrorDocument(props: { error: unknown }) {
  const live = typeof document === 'undefined' ? null : document.documentElement
  return (
    <RootDocument
      htmlClass={live?.className}
      themeFamily={live?.getAttribute('data-theme-family') ?? undefined}
    >
      <MotionConfig reducedMotion="user">
        <LazyMotion features={loadMotionFeatures}>
          <div className="min-h-dvh relative overflow-x-clip bg-base-75 scanlines">
            <Header hasBar={false} />
            <main
              id="main-content"
              className="relative min-h-[calc(100dvh-60px)]"
              tabIndex={-1}
            >
              <RootErrorComponent {...props} />
            </main>
            <Footer />
          </div>
        </LazyMotion>
      </MotionConfig>
    </RootDocument>
  )
}

// Routes that don't get the live bar: app-like surfaces (account, invite,
// auth callback, public profiles).
const DEMO_BAR_EXCLUDED = [
  // The fallback shell must match the private routes that consume it.
  '/tss-spa-shell',
  '/account',
  '/invite',
  '/callback',
  '/u/',
  // The staff console is a tool, not a shop window. A demo ticker scrolling
  // fake prices over it is noise at every width, and at phone widths it is
  // worse than noise: it is fixed to the bottom of the viewport, exactly
  // where the Support case actions live (REL-266).
  '/admin',
  // The studio previews and records its own bar; a second one would sit in
  // every capture.
  '/studio',
]

function showsDemoBar(pathname: string): boolean {
  return !DEMO_BAR_EXCLUDED.some(
    (p) => pathname === p || pathname.startsWith(p),
  )
}

function RootLayout() {
  const { pathname } = useLocation()
  const mainRef = useRef<HTMLElement>(null)
  const isFirstRender = useRef(true)
  // /admin has no prerendered HTML of its own: nginx serves it the shared
  // `_shell.html`, which was rendered for `/tss-spa-shell` and therefore
  // carries the site chrome. Dropping that chrome during the first client
  // render would be a hydration mismatch, and React answers one by rebuilding
  // <html> — which throws away the `dark` class the pre-hydration theme script
  // just put there. So the console's shell takes over one tick later instead.
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => setHydrated(true), [])

  useEffect(() => {
    captureWebsitePageview(pathname)
  }, [pathname])

  // Move focus to <main> on route change (skip the initial load)
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false
      return
    }
    // Slight delay so the new route content is rendered
    const frameId = requestAnimationFrame(() => {
      mainRef.current?.focus({ preventScroll: false })
    })
    return () => cancelAnimationFrame(frameId)
  }, [pathname])

  const hasBar = showsDemoBar(pathname)
  const isConsole = hydrated && !usesSiteChrome(pathname)
  const { theme: demoFamily, pos, active, customized, scroll } = useBar()
  const { theme: mode } = useTheme()

  // Site-wide theme family: picking a family in MAKE IT YOURS re-skins
  // the whole site (the [data-theme-family] token blocks in styles.css).
  // The inline themeScript sets this pre-hydration; this effect keeps it
  // in sync with later changes.
  useEffect(() => {
    const root = document.documentElement
    if (demoFamily === 'scrollr') {
      root.removeAttribute('data-theme-family')
    } else {
      root.setAttribute('data-theme-family', demoFamily)
    }
  }, [demoFamily])

  return (
    <RootDocument>
      <MotionConfig reducedMotion="user">
        <LazyMotion features={loadMotionFeatures}>
          <div
            className={`min-h-dvh relative overflow-x-clip bg-base-75 scanlines motion-safe:transition-[padding] motion-safe:duration-300 motion-safe:ease-out ${
              hasBar ? 'pb-[88px]' : ''
            } ${
              // Top-pinned bar is fixed; pad the page so it doesn't sit
              // on top of the (sticky) header at scroll 0.
              hasBar && pos === 'top' ? 'pt-16' : ''
            }`}
          >
            {/* Skip to main content — first focusable element */}
            <a
              href="#main-content"
              className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-[100] focus:rounded-lg focus:bg-primary focus:text-primary-content focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:shadow-lg"
            >
              Skip to main content
            </a>

            {/* Navigation */}
            {!isConsole && <Header hasBar={hasBar} />}

            {/* Reserve the viewport below the 60px header, even while Outlet is
              empty. The console reserves nothing — AdminChrome's own 48px bar
              is inside the Outlet. */}
            <main
              ref={mainRef}
              id="main-content"
              onFocus={(event) => {
                // Both the skip link and route focus enter here. The console's
                // navigation lives inside this shared shell; skip past it.
                if (isConsole && event.target === event.currentTarget) {
                  event.currentTarget
                    .querySelector<HTMLElement>('[data-admin-workspace]')
                    ?.focus({ preventScroll: true })
                }
              }}
              className={
                isConsole ? 'relative' : 'relative min-h-[calc(100dvh-60px)]'
              }
              tabIndex={-1}
            >
              <Outlet />
            </main>

            {/* Footer */}
            {!isConsole && <Footer />}
            {!isConsole && (
              <ClientOnly>
                <AnalyticsConsent
                  offsetForBottomBar={hasBar && pos === 'bottom'}
                />
              </ClientOnly>
            )}

            {/* The app's own ticker, live, pinned like the app pins it: one
              height (64px), the visitor's edge, theme, widgets and mode. */}
            {hasBar && (
              <div
                data-demo-ticker-bar={pos}
                className={`fixed left-0 right-0 z-50 h-16 ${
                  pos === 'bottom' ? 'bottom-0' : 'top-0'
                }`}
              >
                <LiveBar
                  theme={`${demoFamily}-${mode}`}
                  widgets={customized ? active : undefined}
                  mode={scroll}
                />
              </div>
            )}
          </div>
        </LazyMotion>
      </MotionConfig>
    </RootDocument>
  )
}

export const Route = createRootRoute({
  component: RootLayout,
  notFoundComponent: NotFound,
  errorComponent: RootErrorDocument,
  // Root fallback head. In practice every marketing route overrides
  // these via its own `Route.head = () => seo({...})`, so this set is
  // only visible on routes that forget to define their own. Kept in
  // sync with the homepage rewrite (em-dash free, ≤60 char title).
  head: () => ({
    meta: [
      { title: 'Scrollr — Live Desktop Ticker for Sports, Stocks & News' },
      {
        name: 'description',
        content:
          'Keep live sports scores, stocks, crypto, news, RSS feeds, weather, and more visible in a customizable desktop ticker.',
      },
      {
        property: 'og:title',
        content: 'Scrollr — Live Desktop Ticker for Sports, Stocks & News',
      },
      {
        property: 'og:description',
        content:
          'Keep live sports scores, stocks, crypto, news, RSS feeds, weather, and more visible in a customizable desktop ticker.',
      },
      { property: 'og:type', content: 'website' },
      { property: 'og:url', content: 'https://myscrollr.com' },
      { property: 'og:site_name', content: 'Scrollr' },
      {
        property: 'og:image',
        content: 'https://myscrollr.com/og/home.png',
      },
      { property: 'og:image:width', content: '1200' },
      { property: 'og:image:height', content: '630' },
      {
        property: 'og:image:alt',
        content: 'Scrollr: a quiet ticker at the edge of your screen.',
      },
      { name: 'twitter:card', content: 'summary_large_image' },
      {
        name: 'twitter:title',
        content: 'Scrollr — Live Desktop Ticker for Sports, Stocks & News',
      },
      {
        name: 'twitter:description',
        content:
          'Keep live sports scores, stocks, crypto, news, RSS feeds, weather, and more visible in a customizable desktop ticker.',
      },
      {
        name: 'twitter:image',
        content: 'https://myscrollr.com/og/home.png',
      },
      {
        name: 'twitter:image:alt',
        content: 'Scrollr: a quiet ticker at the edge of your screen.',
      },
    ],
  }),
})
