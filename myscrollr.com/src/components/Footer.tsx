import { Link } from '@tanstack/react-router'
import ScrollrSVG from '@/components/ScrollrSVG'
import { LATEST_DESKTOP_VERSION } from '@/lib/latestVersion.generated'

/**
 * Terminal-editorial footer (design_handoff_marketing_site/README.md):
 * wordmark left, mono uppercase link rows, privacy summary
 * right. Keeps the full sitemap (status/architecture/releases/legal
 * docs) that the mockup's minimal footer omitted — existing site wins
 * on navigation/SEO.
 */

const PRIMARY_LINKS: Array<{ label: string; to?: string; href?: string }> = [
  { label: 'DOWNLOAD', to: '/download' },
  { label: 'WIDGETS', to: '/widgets' },
  { label: 'SPORTS', to: '/sports' },
  { label: 'MARKETS', to: '/markets' },
  { label: 'NEWS', to: '/news' },
  { label: 'UPLINK', to: '/uplink' },
  { label: 'BUSINESS', to: '/business' },
  { label: 'SUPPORT', to: '/support' },
  { label: 'LEGAL', to: '/legal' },
  { label: 'DISCORD', href: 'https://discord.gg/85b49TcGJa' },
]

const SECONDARY_LINKS: Array<{ label: string; to?: string; href?: string }> = [
  { label: 'STATUS', to: '/status' },
  { label: 'ARCHITECTURE', to: '/architecture' },
  { label: 'RELEASES', to: '/releases' },
  { label: 'TERMS', to: '/legal?doc=terms' },
  { label: 'PRIVACY', to: '/legal?doc=privacy' },
  { label: 'LICENSE', to: '/legal?doc=license' },
  { label: 'GITHUB', href: 'https://github.com/doughknee/myscrollr' },
]

function FooterLink({
  label,
  to,
  href,
  className,
}: {
  label: string
  to?: string
  href?: string
  className: string
}) {
  if (href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className={className}
      >
        {label}
      </a>
    )
  }
  return (
    <Link to={to} className={className}>
      {label}
    </Link>
  )
}

export default function Footer() {
  const year = new Date().getFullYear()
  const linkClass =
    'inline-flex min-h-[36px] items-center py-1.5 text-base-content/75 transition-colors hover:text-primary-ink hover:opacity-100'
  const secondaryLinkClass =
    'inline-flex min-h-[36px] items-center py-1.5 text-base-content/70 transition-colors hover:text-primary-ink hover:opacity-100'

  return (
    <footer className="border-t border-hairline bg-base-75">
      <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-4 px-5 pb-3 pt-6 sm:px-8">
        <Link
          to="/"
          className="inline-flex min-h-[36px] items-center gap-2 text-base font-extrabold tracking-[-0.02em] text-base-content hover:text-base-content hover:opacity-100"
        >
          <ScrollrSVG width={20} height={20} />
          <span className="flex items-baseline">
            scrollr
            <span className="text-primary-ink">.</span>
          </span>
        </Link>

        <nav
          aria-label="Footer"
          className="flex flex-wrap gap-x-5 gap-y-0 font-mono text-xs tracking-[0.08em]"
        >
          {PRIMARY_LINKS.map((l) => (
            <FooterLink key={l.label} {...l} className={linkClass} />
          ))}
        </nav>

        <div className="font-mono text-xs tracking-[0.08em] text-base-content/70">
          NO ADS · PRIVACY CONTROLS
        </div>
      </div>

      <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-4 border-t border-hairline-minor px-5 py-3 sm:px-8">
        <div className="font-mono text-xs tracking-[0.08em] text-base-content/70">
          © {year} SCROLLR · OPEN SOURCE · V{LATEST_DESKTOP_VERSION}
        </div>
        <nav
          aria-label="Secondary"
          className="flex flex-wrap items-center gap-x-5 gap-y-0 font-mono text-xs tracking-[0.08em]"
        >
          {SECONDARY_LINKS.map((l) => (
            <FooterLink key={l.label} {...l} className={secondaryLinkClass} />
          ))}
          <button
            type="button"
            className="inline-flex min-h-[36px] cursor-pointer items-center py-1.5 text-base-content/70 transition-colors hover:text-primary-ink"
            onClick={() =>
              window.dispatchEvent(new CustomEvent('scrollr:manage-analytics'))
            }
          >
            ANALYTICS SETTINGS
          </button>
          <a
            href="https://db-ip.com"
            target="_blank"
            rel="noreferrer"
            className={secondaryLinkClass}
          >
            IP GEOLOCATION BY DB-IP
          </a>
        </nav>
      </div>
    </footer>
  )
}
