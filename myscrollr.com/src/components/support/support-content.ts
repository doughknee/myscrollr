// myscrollr.com/src/components/support/support-content.ts
//
// Support content for the marketing /support page. Mirrors the
// desktop's support-content.ts but with copy adjusted for visitors who
// may not yet have the app installed (e.g. "in the desktop app, open
// the Catalog" rather than "open the Catalog from the sidebar").

// ── FAQ Items ─────────────────────────────────────────────────────

export interface FAQItem {
  question: string
  answer: string
}

export const FAQ_ITEMS: Array<FAQItem> = [
  {
    question: 'Is Scrollr free?',
    answer:
      'Yes. Your bar has room for three pages on the free tier (each widget is one page), and Clock and Weather sit on its edge for free. No account is required to download or look around; sign in to add live data widgets and sync settings. Uplink removes the page limit: $6.99/mo, or $59/yr ($4.92/mo) billed annually.',
  },
  {
    question: "Does it affect my computer's performance?",
    answer:
      "No. It's a small native app (Tauri, not Electron) that idles quietly and sips memory.",
  },
  {
    question: 'Is my data private?',
    answer:
      'No ads or data sales. Website PostHog analytics default on only in the US after a local country check; elsewhere the site asks first. Desktop usage analytics are on by default and easy to turn off: the app reports that it is running, whether the ticker is showing on each screen, which widget types it shows, and broad feature categories — never ticker contents or a device identifier. Turning either off stops new collection; stored desktop usage is deleted and account-linked PostHog history is submitted for deletion.',
  },
  {
    question: 'Do I need an account?',
    answer:
      'Not to download Scrollr or explore local utility widgets. Sign in to add live data widgets, sync settings across machines, or use an Uplink subscription.',
  },
  {
    question: 'What platforms are supported?',
    answer:
      'macOS (Apple Silicon), Windows (x64), and Linux (AppImage, .deb, .rpm). Multi-monitor aware on all three.',
  },
  {
    question: 'Can I customize the bar?',
    answer:
      'Twenty palettes, top or bottom of any monitor, pages or a continuous scroll, and per-widget settings.',
  },
  {
    question: 'How do I update the app?',
    answer:
      'Scrollr checks GitHub Releases and updates in place. New widgets need no update at all. They ship server-side.',
  },
  {
    question: 'How does live data work?',
    answer:
      'Game scores and market prices stream over a realtime connection; news feeds refresh on a fast poll. No refresh button anywhere.',
  },
]

// ── Troubleshooting Articles ──────────────────────────────────────

export interface TroubleshootingArticle {
  title: string
  body: string
}

export const TROUBLESHOOTING_ARTICLES: Array<TroubleshootingArticle> = [
  {
    title: 'Sign-in fails or shows "Sign-in failed"',
    body: 'Sign in happens in your browser and hands back to the app. If it stalls: make sure a default browser is set, then retry from Account. Corporate VPNs that block auth.myscrollr.com are the usual culprit.',
  },
  {
    title: 'Data not loading / bar shows empty',
    body: 'Check Status in the sidebar. A red dot means the stream is down. Scrollr reconnects automatically with backoff. If only one widget is empty, its league or market may simply have nothing live right now.',
  },
  {
    title: 'Ticker not visible',
    body: 'It may be on another monitor or behind a fullscreen app. Open Customize → Ticker to choose its monitor and edge, or toggle "Always on top" off and on. On macOS, grant Screen Recording permission if the bar vanishes over fullscreen video.',
  },
  {
    title: 'Finance prices not updating',
    body: "Quotes pause outside market hours. That's the market, not the app. Crypto streams around the clock; if BTC is frozen too, check Status in the sidebar.",
  },
  {
    title: 'Subscription not reflecting after purchase',
    body: "Sign out and back in to refresh entitlements. Stripe webhooks land within a minute; if it's been longer, open a ticket with your receipt and we'll sort it same-day.",
  },
]
