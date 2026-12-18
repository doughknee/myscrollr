/**
 * Landing hero — terminal editorial (Marketing - Redesign v2 mockup).
 * Static two-line headline (no typewriter), OS-aware download CTA via
 * detectPlatform + triggerDownload, and the hero note pointing at the
 * persistent demo bar mounted by __root.tsx.
 */

import { useEffect, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { motion } from 'motion/react'
import type { PlatformInfo } from '@/lib/detectPlatform'
import { PageHeader } from '@/components/terminal'
import FoundingCounterPill from '@/components/FoundingCounterPill'
import { detectPlatform } from '@/lib/detectPlatform'
import { triggerDownload } from '@/lib/getDownloadInfo'

export function TerminalHero() {
  return (
    <PageHeader
      size="lg"
      eyebrowLeft="／／ LIVE DESKTOP TICKER"
      eyebrowRight="FREE · OPEN SOURCE · MAC / WIN / LINUX"
      line1="Your live desktop ticker"
      line2="for everything you follow"
      sub={
        "The moment it happens, you already know. Scores, markets, headlines, your GitHub and the weather, one page at a time, in a quiet bar above whatever you're working on."
      }
      actions={<HeroActions />}
    />
  )
}

function HeroActions() {
  const navigate = useNavigate()
  // SSR + first client render use the generic label; the real platform
  // resolves in the mount effect (avoids a React #418
  // hydration mismatch).
  const [info, setInfo] = useState<PlatformInfo | null>(null)

  useEffect(() => {
    setInfo(detectPlatform())
  }, [])

  const label =
    info && !info.isMobile ? `Download for ${info.label}` : 'Download Scrollr'

  const handleDownload = () => {
    const p = info ?? detectPlatform()
    if (p.isMobile) {
      // Phones can't install a desktop app — send them to the download
      // page, which explains and lists all three platforms.
      navigate({ to: '/download' })
    } else {
      triggerDownload(p.platform)
    }
  }

  return (
    <div className="flex flex-col items-start gap-4 sm:items-end">
      {/* Live Founding 1,000 count. The slot keeps one height whether the
          count is loading, showing, or unavailable, so the buttons below
          never move: 52px on phones, where the pill can wrap to two
          lines, and 32px from sm up, where it always fits on one. */}
      <div
        data-slot="founding-counter"
        className="flex min-h-13 max-w-full items-end sm:min-h-8"
      >
        <FoundingCounterPill />
      </div>
      <div className="flex flex-wrap gap-3">
        <motion.button
          type="button"
          onClick={handleDownload}
          whileHover={{ y: -2 }}
          whileTap={{ scale: 0.97 }}
          transition={{ type: 'spring', stiffness: 400, damping: 25 }}
          className="relative inline-flex min-h-[48px] cursor-pointer items-center justify-center rounded-[4px] bg-primary px-6 py-3.5 text-base font-bold text-primary-content shadow-[0_0_60px_color-mix(in_srgb,var(--color-primary)_18%,transparent)] transition-[filter] duration-150 hover:brightness-105 sm:px-8"
        >
          {label}
          {/* Corner sticker — high-contrast inverted ink chip */}
          <motion.span
            initial={{ scale: 0, rotate: -18 }}
            animate={{ scale: 1, rotate: 7 }}
            transition={{
              type: 'spring',
              stiffness: 380,
              damping: 16,
              delay: 0.55,
            }}
            className="absolute -right-2.5 -top-3 rounded-[3px] bg-base-content px-2 py-0.5 font-mono text-xs font-bold tracking-[0.1em] text-base-100 shadow-[0_2px_8px_rgba(0,0,0,.35)]"
          >
            FREE
          </motion.span>
        </motion.button>
        <button
          type="button"
          onClick={() =>
            // Smooth unless the user prefers reduced motion — the global
            // reduced-motion CSS forces scroll-behavior: auto.
            document
              .getElementById('catalog')
              ?.scrollIntoView({ behavior: 'smooth' })
          }
          className="inline-flex min-h-[48px] cursor-pointer items-center justify-center rounded-[4px] border border-base-content/30 px-5 py-3.5 text-base font-semibold text-base-content transition-colors duration-150 hover:border-primary-ink hover:text-base-content sm:px-6"
        >
          See the widgets ↓
        </button>
      </div>
      <div className="text-left font-mono text-xs leading-[1.7] text-base-content/70 sm:text-right">
        {'the ticker is already running at the bottom of this page ↓'}
        <br />
        {"that's the app. it stays on top of everything, including this site"}
      </div>
    </div>
  )
}
