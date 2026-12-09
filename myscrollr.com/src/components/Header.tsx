import { ClientOnly, Link, useLocation } from '@tanstack/react-router'
import { Menu, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AnimatePresence, m } from 'motion/react'
import { useScrollrAuth } from '@/hooks/useScrollrAuth'
import { ThemeToggle } from '@/components/ThemeToggle'
import { useBar } from '@/hooks/useBar'
import ScrollrSVG from '@/components/ScrollrSVG'

/**
 * Terminal-editorial nav (design_handoff_marketing_site/README.md):
 * wordmark + mono uppercase links, current page in emerald, emerald
 * DOWNLOAD ↓ button. Sticky — scrolls with the page. When the demo
 * ticker bar is pinned top the header offsets to sit beneath it; the
 * bar keeps the "pinned above everything" story (bar z-50 > header
 * z-40).
 *
 * Header is SSR-safe. Auth-dependent slices live inside the
 * <ClientOnly> children below (account link + auth menu, desktop and
 * mobile). The Header itself never calls `useScrollrAuth()`, so the
 * layout chrome prerenders correctly.
 */

const NAV_LINKS: Array<{ to: string; label: string }> = [
  { to: '/', label: 'HOME' },
  { to: '/widgets', label: 'WIDGETS' },
  { to: '/uplink', label: 'UPLINK' },
  { to: '/business', label: 'BUSINESS' },
]

export default function Header({
  hasBar = false,
}: {
  /**
   * Whether the current route shows the live bar.
   */
  hasBar?: boolean
}) {
  const [isOpen, setIsOpen] = useState(false)
  // Sticky offset: when the demo bar is pinned top, the header slots
  // in directly beneath it — the bar stays "on top of everything".
  // The bar is one height, 64px (h-16), like the app's.
  const { pos } = useBar()
  const barTopInset = 'top-16'
  const barBottomInset = 'bottom-16'
  const stickyTop = hasBar && pos === 'top' ? barTopInset : 'top-0'
  // The mobile drawer and the bar are both z-50 with the bar later in
  // the DOM, so the bar paints on top — inset the drawer on the bar's
  // edge so its header row / DOWNLOAD footer never sit underneath it.
  const drawerInsets = !hasBar
    ? 'top-0 bottom-0'
    : pos === 'top'
      ? `${barTopInset} bottom-0`
      : `top-0 ${barBottomInset}`
  const drawerRef = useRef<HTMLElement>(null)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const closeFocusFrameRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (closeFocusFrameRef.current !== null) {
        cancelAnimationFrame(closeFocusFrameRef.current)
      }
    }
  }, [])

  // Close drawer on Escape and return focus to the menu button
  const closeDrawer = useCallback(() => {
    setIsOpen(false)
    if (closeFocusFrameRef.current !== null) {
      cancelAnimationFrame(closeFocusFrameRef.current)
    }
    closeFocusFrameRef.current = requestAnimationFrame(() => {
      closeFocusFrameRef.current = null
      menuButtonRef.current?.focus()
    })
  }, [])

  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        closeDrawer()
        return
      }
      if (e.key === 'Tab' && drawerRef.current) {
        const focusable = drawerRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
        )
        if (focusable.length === 0) return
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (
          e.shiftKey &&
          (document.activeElement === first ||
            document.activeElement === drawerRef.current)
        ) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, closeDrawer])

  useEffect(() => {
    if (!isOpen) return
    const frameId = requestAnimationFrame(() => drawerRef.current?.focus())
    return () => cancelAnimationFrame(frameId)
  }, [isOpen])

  return (
    <>
      <header
        className={`sticky z-40 flex h-[60px] items-center justify-between border-b border-hairline bg-base-75/85 backdrop-blur-xl px-5 sm:px-8 motion-safe:transition-[top] motion-safe:duration-300 motion-safe:ease-out ${stickyTop}`}
      >
        <Wordmark />

        {/* Desktop navigation */}
        <nav className="hidden items-center gap-3 font-mono text-sm tracking-[0.06em] lg:flex">
          {NAV_LINKS.map((l) => (
            <NavLink key={l.to} to={l.to}>
              {l.label}
            </NavLink>
          ))}
          <ClientOnly>
            <DesktopAccountLink />
          </ClientOnly>
          <ThemeToggle />
          {/* Download owns the corner */}
          <Link
            to="/download"
            className="inline-flex min-h-[40px] items-center rounded-[4px] bg-primary px-4 py-2 font-bold text-primary-content transition-[filter] hover:brightness-105 hover:text-primary-content hover:opacity-100"
          >
            DOWNLOAD ↓
          </Link>
        </nav>

        {/* Mobile: theme + menu button */}
        <div className="flex items-center gap-2 lg:hidden">
          {/* 40px tap target on phones, matching the hamburger */}
          <ThemeToggle className="max-lg:h-10 max-lg:w-10" />
          <button
            ref={menuButtonRef}
            onClick={() => setIsOpen(true)}
            className="flex cursor-pointer items-center justify-center rounded-[4px] border border-hairline p-2.5 transition-colors hover:border-primary/40"
            aria-label="Open menu"
            aria-expanded={isOpen}
            aria-controls="mobile-nav-drawer"
          >
            <Menu size={18} />
          </button>
        </div>
      </header>

      <AnimatePresence>
        {isOpen && (
          <>
            <m.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.2 }}
              onClick={closeDrawer}
              className="pointer-events-auto fixed inset-0 z-40 bg-black/50 backdrop-blur-sm lg:hidden"
              aria-hidden="true"
            />

            <m.aside
              ref={drawerRef}
              id="mobile-nav-drawer"
              role="dialog"
              aria-modal="true"
              aria-label="Mobile navigation"
              tabIndex={-1}
              initial={{ x: '100%' }}
              animate={{ x: 0 }}
              exit={{ x: '100%' }}
              transition={{ type: 'spring', damping: 25, stiffness: 200 }}
              className={`fixed right-0 z-50 flex w-72 flex-col border-l border-hairline bg-base-75 lg:hidden ${drawerInsets}`}
            >
              <div className="flex items-center justify-between border-b border-hairline px-5 py-4">
                <Wordmark />
                <button
                  onClick={closeDrawer}
                  className="flex cursor-pointer items-center justify-center rounded-[4px] border border-hairline p-2.5 transition-colors hover:border-primary/40"
                  aria-label="Close menu"
                >
                  <X size={18} />
                </button>
              </div>

              <nav className="flex-1 space-y-1 px-4 py-6 font-mono text-sm tracking-[0.08em]">
                {NAV_LINKS.map((l) => (
                  <MobileNavLink key={l.to} to={l.to} onClick={closeDrawer}>
                    {l.label}
                  </MobileNavLink>
                ))}
                <ClientOnly>
                  <MobileAccountLink onNavigate={closeDrawer} />
                </ClientOnly>
              </nav>

              {/* Download is the one action that matters here */}
              <div className="border-t border-hairline px-5 py-5">
                <Link
                  to="/download"
                  onClick={closeDrawer}
                  className="block rounded-[4px] bg-primary py-3 text-center font-mono text-sm font-bold tracking-[0.08em] text-primary-content hover:text-primary-content hover:opacity-100"
                >
                  DOWNLOAD ↓
                </Link>
              </div>
            </m.aside>
          </>
        )}
      </AnimatePresence>
    </>
  )
}

function Wordmark() {
  return (
    <Link
      to="/"
      className="group inline-flex min-h-[40px] items-center gap-2.5 text-xl font-extrabold tracking-[-0.02em] text-base-content hover:text-base-content hover:opacity-100"
      aria-label="Scrollr home"
    >
      <ScrollrSVG
        width={26}
        height={26}
        className="transition-transform duration-150 group-hover:scale-105"
      />
      <span className="flex items-baseline">
        scrollr
        <span className="text-primary-ink">.</span>
      </span>
    </Link>
  )
}

// ── Auth-dependent slices ────────────────────────────────────────────
// Each of these calls `useScrollrAuth()` and therefore must render
// only on the client (wrapped in <ClientOnly> at the call site).

function DesktopAccountLink() {
  const { isAuthenticated, isLoading, signIn, signOut } = useScrollrAuth()
  if (isLoading) return null
  if (!isAuthenticated)
    return (
      <button
        type="button"
        onClick={() => signIn('/account')}
        className="inline-flex min-h-[40px] cursor-pointer items-center rounded-[4px] border border-base-content/30 px-3.5 py-2 font-semibold text-base-content transition-colors hover:border-primary-ink hover:text-primary-ink"
      >
        SIGN IN
      </button>
    )
  return (
    <div className="flex items-center gap-2">
      <NavLink to="/account">ACCOUNT</NavLink>
      <button
        type="button"
        onClick={() => signOut(window.location.origin)}
        className="inline-flex min-h-[40px] cursor-pointer items-center px-2 py-2 text-base-content/75 transition-colors hover:text-primary-ink"
      >
        SIGN OUT
      </button>
    </div>
  )
}

function MobileAccountLink({ onNavigate }: { onNavigate: () => void }) {
  const { isAuthenticated, isLoading, signIn, signOut } = useScrollrAuth()
  if (isLoading) return null
  if (!isAuthenticated)
    return (
      <button
        type="button"
        onClick={() => signIn('/account')}
        className="block w-full cursor-pointer rounded-[4px] border border-base-content/25 px-4 py-3 text-left font-semibold text-base-content hover:border-primary-ink hover:text-primary-ink"
      >
        SIGN IN
      </button>
    )
  return (
    <>
      <MobileNavLink to="/account" onClick={onNavigate}>
        ACCOUNT
      </MobileNavLink>
      <button
        type="button"
        onClick={() => signOut(window.location.origin)}
        className="block w-full cursor-pointer rounded-[4px] px-4 py-3 text-left text-base-content/75 hover:bg-base-200"
      >
        SIGN OUT
      </button>
    </>
  )
}

function NavLink({ to, children }: { to: string; children: React.ReactNode }) {
  const location = useLocation()
  const isActive =
    to === '/' ? location.pathname === '/' : location.pathname.startsWith(to)

  return (
    <Link
      to={to}
      className={`relative inline-flex min-h-[40px] items-center px-2.5 py-2 transition-colors hover:opacity-100 ${
        isActive
          ? 'font-semibold text-primary-ink'
          : 'text-base-content/75 hover:text-base-content'
      }`}
    >
      {children}
      {/* Emerald underline slides between links on navigation */}
      {isActive && (
        <m.span
          aria-hidden="true"
          layoutId="nav-underline"
          className="absolute bottom-1 left-2.5 right-2.5 h-[2px] bg-primary-ink"
          transition={{ type: 'spring', stiffness: 500, damping: 40 }}
        />
      )}
    </Link>
  )
}

function MobileNavLink({
  to,
  children,
  onClick,
}: {
  to: string
  children: React.ReactNode
  onClick?: () => void
}) {
  const location = useLocation()
  const isActive =
    to === '/' ? location.pathname === '/' : location.pathname.startsWith(to)

  return (
    <Link
      to={to}
      onClick={onClick}
      className={`block rounded-[4px] px-4 py-3 transition-colors hover:bg-base-200 hover:opacity-100 ${
        isActive ? 'font-semibold text-primary-ink' : 'text-base-content/75'
      }`}
    >
      {children}
    </Link>
  )
}
