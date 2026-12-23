import { useId, useRef, useState } from 'react'
import { Lock } from 'lucide-react'
import type { ReactNode } from 'react'

// The four things Uplink unlocks, each shown rather than described.
//
// Zero layout shift is the contract here: every pane stays mounted in the
// same grid cell, so the stage is always as tall as the tallest pane, and the
// Free/Uplink toggle only restyles tiles that are already on screen.

type TabId = 'pages' | 'fill' | 'monitors' | 'watchlist'

const HEADING = 'm-0 text-[13px] font-bold leading-snug'
const CAPTION =
  'm-0 font-mono text-xs uppercase leading-4 tracking-[0.04em] text-base-content/70'
const UP = 'font-mono text-xs font-semibold text-primary-ink'
const DOWN = 'font-mono text-xs font-semibold text-red-700 dark:text-red-400'

// ── 1. Unlimited pages ─────────────────────────────────────────

interface PageSample {
  name: string
  badge: string
  badgeClass: string
  cells: ReadonlyArray<{
    title: string
    meta: string
    tone?: 'up' | 'down' | 'muted'
  }>
}

const PAGES: ReadonlyArray<PageSample> = [
  {
    name: 'Stocks',
    badge: 'STOCKS',
    badgeClass: 'bg-primary/15 text-primary-ink',
    cells: [
      { title: 'NVDA 138.42', meta: '+2.84%', tone: 'up' },
      { title: 'AAPL 242.10', meta: '+0.91%', tone: 'up' },
      { title: 'MSFT 448.65', meta: '+1.20%', tone: 'up' },
    ],
  },
  {
    name: 'NFL',
    badge: 'NFL',
    badgeClass:
      'bg-[#013369]/10 text-[#013369] dark:bg-[#013369]/40 dark:text-[#93c5fd]',
    cells: [
      { title: 'KC 24 · BUF 21', meta: 'Q4 · 2:14 LIVE', tone: 'up' },
      { title: 'SF 17 · LAC 14', meta: 'Q3 · 6:08 LIVE', tone: 'up' },
      { title: 'PHI vs DAL', meta: 'SUN · 4:25P', tone: 'muted' },
    ],
  },
  {
    name: 'NPR News',
    badge: 'NPR',
    badgeClass:
      'bg-[#1d4ed8]/10 text-[#1d4ed8] dark:bg-[#1d4ed8]/30 dark:text-[#93c5fd]',
    cells: [
      {
        title: 'Fed signals steady path',
        meta: 'MARKETS · 4M AGO',
        tone: 'muted',
      },
      {
        title: 'Grid battery output peaks',
        meta: 'ENERGY · 12M AGO',
        tone: 'muted',
      },
      {
        title: 'Transit bill clears vote',
        meta: 'POLICY · 19M AGO',
        tone: 'muted',
      },
    ],
  },
  {
    name: 'Crypto',
    badge: 'CRYPTO',
    badgeClass:
      'bg-[#d97706]/12 text-[#b45309] dark:bg-[#f59e0b]/20 dark:text-[#fbbf24]',
    cells: [
      { title: 'BTC 97,410', meta: '+1.92%', tone: 'up' },
      { title: 'ETH 3,640', meta: '+2.10%', tone: 'up' },
      { title: 'SOL 218.40', meta: '-0.82%', tone: 'down' },
    ],
  },
  {
    name: 'NBA',
    badge: 'NBA',
    badgeClass:
      'bg-[#c2410c]/12 text-[#9a3412] dark:bg-[#ea580c]/25 dark:text-[#fdba74]',
    cells: [
      { title: 'BOS 98 · NYK 94', meta: 'Q4 · 4:12 LIVE', tone: 'up' },
      { title: 'LAL vs DEN', meta: 'TONIGHT · 10:00P', tone: 'muted' },
      { title: 'OKC 112 · DAL 105', meta: 'FINAL', tone: 'muted' },
    ],
  },
  {
    name: 'MLB + more',
    badge: 'MLB',
    badgeClass:
      'bg-[#be123c]/12 text-[#9f1239] dark:bg-[#e11d48]/25 dark:text-[#fda4af]',
    cells: [
      { title: 'LAD 5 · NYY 3', meta: 'BOT 7 · LIVE', tone: 'up' },
      { title: 'ATL 2 · PHI 2', meta: 'TOP 6 · LIVE', tone: 'up' },
      { title: 'HOU vs SEA', meta: 'TONIGHT · 8:10P', tone: 'muted' },
    ],
  },
]

const pageCount = (pages: number) =>
  `${pages} ${pages === 1 ? 'page' : 'pages'}`

function PagesPane({ freePages }: { freePages: number }) {
  const [plan, setPlan] = useState<'free' | 'uplink'>('uplink')
  const [activePage, setActivePage] = useState(1) // NFL default
  const isFree = plan === 'free'
  // A page Free locks is never the one on show: the preview falls back to
  // the first page, which every Free allowance includes. The choice itself
  // is kept, so it comes back with Uplink or a larger allowance.
  const visibleIndex = isFree && activePage >= freePages ? 0 : activePage
  const current = PAGES[visibleIndex] ?? PAGES[0]

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className={HEADING}>Preview your bar capacity</p>
        <div
          role="group"
          aria-label="Plan to preview"
          className="inline-flex gap-1 rounded-[6px] border border-hairline bg-base-75 p-1"
        >
          {(['free', 'uplink'] as const).map((id) => (
            <button
              key={id}
              type="button"
              aria-pressed={plan === id}
              onClick={() => setPlan(id)}
              className={`min-h-8 cursor-pointer rounded-[4px] px-3 text-xs font-semibold transition-colors duration-150 ${
                plan === id
                  ? 'bg-primary/10 text-primary-ink'
                  : 'text-base-content/70 hover:text-base-content'
              }`}
            >
              {id === 'free'
                ? `Free (${pageCount(freePages)})`
                : 'Uplink (∞ pages)'}
            </button>
          ))}
        </div>
      </div>

      <ul className="m-0 grid list-none grid-cols-3 gap-2 p-0 @xl:grid-cols-6">
        {PAGES.map((page, i) => {
          const locked = isFree && i >= freePages
          const selected = !locked && i === visibleIndex
          return (
            <li key={page.name} data-locked={locked} className="min-w-0">
              <button
                type="button"
                disabled={locked}
                aria-pressed={selected}
                onClick={() => setActivePage(i)}
                className={`w-full rounded-[6px] border px-1 py-2 text-center text-xs font-bold transition-colors duration-200 ${
                  locked
                    ? 'cursor-default border-dashed border-hairline text-base-content/70'
                    : selected
                      ? 'cursor-pointer border-primary-ink bg-primary/15 text-base-content'
                      : 'cursor-pointer border-primary-ink/35 bg-primary/10 hover:border-primary-ink/70'
                }`}
              >
                {page.name}
                <span className="mt-1 flex h-4 items-center justify-center gap-1 font-mono text-xs font-medium text-base-content/70">
                  {locked ? (
                    <>
                      <Lock size={10} aria-hidden="true" />
                      Locked
                    </>
                  ) : i === PAGES.length - 1 ? (
                    '∞ pages'
                  ) : (
                    `Page ${i + 1}`
                  )}
                </span>
              </button>
            </li>
          )
        })}
      </ul>

      {/* One whole widget per page — matches Scrollr's real Pages bar. */}
      <div
        role="img"
        aria-label={`Scrollr ticker bar showing the ${current.name} page with the clock and weather on the edge`}
        className="flex items-stretch overflow-hidden rounded-[6px] border border-hairline bg-base-75"
      >
        <div
          className={`flex min-w-[74px] flex-col justify-center gap-1 border-r border-hairline px-2 py-2 text-xs font-extrabold @lg:px-3 ${current.badgeClass}`}
        >
          {current.badge}
          {/* One dot per page. Free's extra dots fade rather than leave,
              so the badge keeps its width. */}
          <span className="flex gap-1">
            {PAGES.map((page, i) => (
              <span
                key={page.name}
                className={`h-1 w-1 rounded-full bg-current transition-opacity duration-200 @lg:w-1.5 ${
                  isFree && i >= freePages
                    ? 'opacity-0'
                    : i === visibleIndex
                      ? 'opacity-95'
                      : 'opacity-30'
                }`}
              />
            ))}
          </span>
        </div>
        <div className="grid min-w-0 flex-1 @lg:grid-cols-2 @2xl:grid-cols-3">
          {current.cells.map((cell, ci) => (
            <div
              key={cell.title}
              className={`flex min-w-0 flex-col justify-center gap-0.5 border-hairline-minor px-2 py-2 text-xs @lg:px-3 ${
                ci === 0
                  ? '@lg:border-r'
                  : ci === 1
                    ? '@max-lg:hidden @2xl:border-r'
                    : '@max-2xl:hidden'
              }`}
            >
              <strong className="truncate whitespace-nowrap">
                {cell.title}
              </strong>
              <span
                className={
                  cell.tone === 'up'
                    ? UP
                    : cell.tone === 'down'
                      ? DOWN
                      : 'font-mono text-xs text-base-content/70'
                }
              >
                {cell.meta}
              </span>
            </div>
          ))}
        </div>
        <div className="flex flex-col justify-center border-l border-hairline bg-panel px-2 py-2 text-right @lg:px-3">
          <strong className="whitespace-nowrap font-mono text-xs">
            3:18 PM
          </strong>
          <span className="whitespace-nowrap font-mono text-xs text-base-content/70">
            68° CLEAR
          </span>
        </div>
      </div>

      <div className="grid">
        <p
          aria-hidden={!isFree}
          className={`${CAPTION} col-start-1 row-start-1 transition-opacity duration-150 ${isFree ? '' : 'opacity-0'}`}
        >
          Free: {pageCount(freePages)} on your bar · swap{' '}
          {freePages === 1 ? 'it' : 'one'} out to add another
        </p>
        <p
          aria-hidden={isFree}
          className={`${CAPTION} col-start-1 row-start-1 transition-opacity duration-150 ${isFree ? 'opacity-0' : ''}`}
        >
          Uplink: every sport, market and news source at once · Clock &amp;
          Weather ride the edge free
        </p>
      </div>
    </>
  )
}

// ── 2. Fill this display ───────────────────────────────────────

// The screen is drawn dark in both site themes, like a monitor that is on.
const SCREEN_MUTED = 'font-mono text-[#9494a8]'
const SCREEN_UP = 'font-mono font-semibold text-[#34d399]'
const SCREEN_DOWN = 'font-mono font-semibold text-[#f87171]'

function FillTile({
  head,
  children,
}: {
  head: ReactNode
  children: ReactNode
}) {
  return (
    <div className="rounded-[4px] border border-[#2a2a3e] bg-[#1a1a28] px-2 py-2 text-xs @lg:px-3">
      <div className="mb-1 font-mono text-xs text-[#34d399]">{head}</div>
      {children}
    </div>
  )
}

function FillRow({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-2">{children}</div>
  )
}

function FillPane({ uplinkSymbols }: { uplinkSymbols: number }) {
  return (
    <>
      <p className={HEADING}>
        Turn a spare monitor, desk tablet or wall screen into a full-screen live
        board
      </p>
      <div>
        <div
          role="img"
          aria-label="A monitor filled edge to edge with live tiles: NFL scores, stocks, crypto, tonight's NBA games, breaking news, and the local time and weather"
          className="rounded-[8px] border-2 border-hairline bg-[#0e0e18] p-2 text-[#e8e8f2]"
        >
          <div className="grid grid-cols-2 gap-2 @lg:grid-cols-3">
            <FillTile head="NFL · LIVE">
              <FillRow>
                <span>KC vs BUF</span>
                <strong className="font-mono">24-21</strong>
              </FillRow>
              <FillRow>
                <span>SF vs LAC</span>
                <span className={SCREEN_MUTED}>7:15P</span>
              </FillRow>
            </FillTile>
            <FillTile
              head={
                <>
                  STOCKS · {uplinkSymbols}
                  <span className="@max-2xl:hidden"> SYMBOLS</span>
                </>
              }
            >
              <FillRow>
                <span>NVDA</span>
                <span className={SCREEN_UP}>+2.84%</span>
              </FillRow>
              <FillRow>
                <span>AAPL</span>
                <span className={SCREEN_UP}>+0.91%</span>
              </FillRow>
            </FillTile>
            <FillTile head="CRYPTO · LIVE">
              <FillRow>
                <span>BTC</span>
                <span className={SCREEN_UP}>97,410</span>
              </FillRow>
              <FillRow>
                <span>SOL</span>
                <span className={SCREEN_DOWN}>-0.82%</span>
              </FillRow>
            </FillTile>
            <FillTile head="NBA · TONIGHT">
              <FillRow>
                <span>BOS vs NYK</span>
                <span className={SCREEN_MUTED}>7:30P</span>
              </FillRow>
              <FillRow>
                <span>LAL vs DEN</span>
                <span className={SCREEN_MUTED}>10:00P</span>
              </FillRow>
            </FillTile>
            <FillTile head="BREAKING NEWS">
              <div className="leading-snug text-[#c8c8da]">
                Fed signals steady path ahead of Q1 data release
              </div>
            </FillTile>
            <FillTile head="LOCAL · DESK">
              <FillRow>
                <strong className="font-mono text-sm">3:18 PM</strong>
                <span className="font-mono">68°F</span>
              </FillRow>
            </FillTile>
          </div>
        </div>
        <div
          aria-hidden="true"
          className="mx-auto mt-1 h-1 w-1/4 rounded-full bg-hairline"
        />
      </div>
      <p className={CAPTION}>
        Pick it per screen in Settings · no extra wallboard software
      </p>
    </>
  )
}

// ── 3. Every monitor ───────────────────────────────────────────

const MONITORS = [
  { name: 'Left', plan: 'Uplink', fill: false },
  { name: 'Primary', plan: 'Free', fill: false },
  { name: 'Side (Fill)', plan: 'Uplink', fill: true },
]

function MonitorsPane() {
  return (
    <>
      <p className={HEADING}>
        Keep the bar on every screen on your desk, synced page for page
      </p>
      <div
        role="img"
        aria-label="Three monitors on one desk. The left and primary screens show the same ticker bar in sync, and the side screen runs Fill This Display. Free covers one screen; Uplink covers all three."
        className="grid grid-cols-[1fr_1.25fr_1fr] items-end gap-2 @lg:gap-3"
      >
        {MONITORS.map((m, i) => (
          <div key={m.name}>
            <div className="overflow-hidden rounded-[6px] border-2 border-primary bg-base-75">
              {m.fill ? (
                <div className="grid h-24 grid-cols-2 gap-1 p-1">
                  {Array.from({ length: 6 }, (_, t) => (
                    <span
                      key={t}
                      className="rounded-[2px] border border-primary-ink/35 bg-primary/10"
                    />
                  ))}
                </div>
              ) : (
                <div className={i === 1 ? 'h-28' : 'h-24'}>
                  {/* The same bar on both docked screens: that is the sync. */}
                  <div className="flex h-5 items-center gap-1 border-b border-primary-ink/35 bg-primary/10 px-1 font-mono text-xs text-primary-ink @lg:px-2">
                    NFL
                    <span className="h-1 flex-[3] rounded-full bg-primary-ink/60" />
                    <span className="h-1 flex-[2] rounded-full bg-primary-ink/35" />
                    <span className="h-1 flex-[2] rounded-full bg-primary-ink/35" />
                  </div>
                </div>
              )}
            </div>
            <div className="mx-auto mt-1 h-1 w-1/3 rounded-full bg-hairline" />
            <div className="mt-2 text-center text-xs font-semibold">
              {m.name}
            </div>
            <div
              className={`text-center font-mono text-xs uppercase ${
                m.plan === 'Free' ? 'text-base-content/70' : 'text-primary-ink'
              }`}
            >
              {m.plan}
            </div>
          </div>
        ))}
      </div>
      <p className={CAPTION}>
        Free docks on any 1 screen · Uplink runs on all of them at once
      </p>
    </>
  )
}

// ── 4. Full watchlists ─────────────────────────────────────────

const FREE_SYMBOLS: Array<[string, string]> = [
  ['NVDA', '+2.8%'],
  ['AAPL', '+0.9%'],
  ['MSFT', '+1.2%'],
  ['SPY', '+0.4%'],
  ['BTC', '+1.9%'],
  ['ETH', '+2.1%'],
]
const UPLINK_SYMBOLS: Array<[string, string]> = [
  ['AMD', '+3.4%'],
  ['TSLA', '-1.1%'],
  ['META', '+1.6%'],
  ['AMZN', '+0.8%'],
  ['PLTR', '+4.2%'],
  ['SOL', '-0.8%'],
  ['AVGO', '+2.0%'],
]
const SHOWN_SYMBOLS = FREE_SYMBOLS.length + UPLINK_SYMBOLS.length

const PILL =
  'inline-flex gap-1.5 rounded-[4px] border px-2 py-1 font-mono text-xs'
const PILL_FREE = `${PILL} border-hairline bg-base-75`
const PILL_UPLINK = `${PILL} border-primary-ink/35 bg-primary/10`

function SymbolPill({
  symbol,
  delta,
  uplink,
}: {
  symbol: string
  delta: string
  uplink?: boolean
}) {
  return (
    <li className={uplink ? PILL_UPLINK : PILL_FREE}>
      {symbol}
      <b className={delta.startsWith('-') ? DOWN : UP}>{delta}</b>
    </li>
  )
}

function WatchlistPane({
  freeSymbols,
  uplinkSymbols,
}: {
  freeSymbols: number
  uplinkSymbols: number
}) {
  return (
    <>
      <p className={HEADING}>
        Track your whole portfolio: {uplinkSymbols} symbols per watchlist
        instead of {freeSymbols}
      </p>
      <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
        {FREE_SYMBOLS.map(([symbol, delta]) => (
          <SymbolPill key={symbol} symbol={symbol} delta={delta} />
        ))}
        {UPLINK_SYMBOLS.map(([symbol, delta]) => (
          <SymbolPill key={symbol} symbol={symbol} delta={delta} uplink />
        ))}
        <li className={`${PILL_UPLINK} text-primary-ink`}>
          + {uplinkSymbols - SHOWN_SYMBOLS} more symbols
        </li>
      </ul>
      {/* One cell per symbol: the depth of each plan at a glance. */}
      <div aria-hidden="true">
        <div className="flex gap-0.5">
          {Array.from({ length: uplinkSymbols }, (_, i) => (
            <span
              key={i}
              className={`h-2 flex-1 rounded-[1px] ${
                i < freeSymbols ? 'bg-base-content/60' : 'bg-primary-ink/45'
              }`}
            />
          ))}
        </div>
        <div className="mt-1 flex justify-between font-mono text-xs">
          <span className="text-base-content/70">FREE · {freeSymbols}</span>
          <span className="text-primary-ink">UPLINK · {uplinkSymbols}</span>
        </div>
      </div>
      <p className={CAPTION}>
        {uplinkSymbols} symbols in Stocks + {uplinkSymbols} in Crypto · news
        feeds &amp; sports unlimited on both plans
      </p>
    </>
  )
}

// ── The lab ────────────────────────────────────────────────────

export function UplinkCapabilityLab({
  freePages: freePagesProp = 1,
  freeSymbols,
  uplinkSymbols,
}: {
  /**
   * Widget pages the viewer keeps on Free: 1, or their own number when it
   * is known (3 for a Founding 1,000 account).
   */
  freePages?: number
  freeSymbols: number
  uplinkSymbols: number
}) {
  // Always a whole number of at least 1, so the preview has a page to show.
  const freePages = Number.isFinite(freePagesProp)
    ? Math.max(1, Math.floor(freePagesProp))
    : 1
  const id = useId()
  const [selected, setSelected] = useState<TabId>('pages')
  const buttons = useRef<Array<HTMLButtonElement | null>>([])

  const tabs: Array<{ id: TabId; kicker: string; name: string }> = [
    { id: 'pages', kicker: `${freePages} → ∞`, name: 'Unlimited pages' },
    { id: 'fill', kicker: 'DEDICATED', name: 'Fill this display' },
    { id: 'monitors', kicker: '1 → ALL', name: 'Every monitor' },
    {
      id: 'watchlist',
      kicker: `${freeSymbols} → ${uplinkSymbols}`,
      name: 'Full watchlists',
    },
  ]

  const panes: Record<TabId, ReactNode> = {
    pages: <PagesPane freePages={freePages} />,
    fill: <FillPane uplinkSymbols={uplinkSymbols} />,
    monitors: <MonitorsPane />,
    watchlist: (
      <WatchlistPane freeSymbols={freeSymbols} uplinkSymbols={uplinkSymbols} />
    ),
  }

  return (
    <div className="@container overflow-hidden rounded-[8px] border border-hairline bg-panel shadow-soft-md">
      <div
        role="tablist"
        aria-label="What Uplink unlocks"
        className="grid grid-cols-2 gap-px border-b border-hairline bg-hairline-minor @2xl:grid-cols-4"
      >
        {tabs.map((tab, index) => {
          const active = selected === tab.id
          return (
            <button
              key={tab.id}
              ref={(element) => {
                buttons.current[index] = element
              }}
              type="button"
              role="tab"
              id={`${id}-tab-${tab.id}`}
              aria-controls={`${id}-panel-${tab.id}`}
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onClick={() => setSelected(tab.id)}
              onKeyDown={(event) => {
                const next =
                  event.key === 'ArrowRight'
                    ? (index + 1) % tabs.length
                    : event.key === 'ArrowLeft'
                      ? (index + tabs.length - 1) % tabs.length
                      : event.key === 'Home'
                        ? 0
                        : event.key === 'End'
                          ? tabs.length - 1
                          : null
                if (next === null) return
                event.preventDefault()
                setSelected(tabs[next].id)
                buttons.current[next]?.focus()
              }}
              className={`cursor-pointer px-3 py-3 text-left transition-colors duration-150 ${
                active
                  ? 'bg-panel text-base-content shadow-[inset_0_-2px_0_var(--color-primary-ink)]'
                  : 'bg-base-75 text-base-content/70 hover:bg-panel hover:text-base-content'
              }`}
            >
              <span className="block font-mono text-xs text-primary-ink">
                {tab.kicker}
              </span>
              <span className="mt-0.5 block text-[13px] font-bold leading-snug">
                {tab.name}
              </span>
            </button>
          )
        })}
      </div>

      <div className="grid p-3 @lg:p-6">
        {tabs.map((tab) => {
          const active = selected === tab.id
          return (
            <div
              key={tab.id}
              id={`${id}-panel-${tab.id}`}
              role="tabpanel"
              aria-labelledby={`${id}-tab-${tab.id}`}
              inert={!active}
              className={`col-start-1 row-start-1 flex min-w-0 flex-col justify-between gap-4 transition-opacity duration-150 ${
                active ? '' : 'opacity-0'
              }`}
            >
              {panes[tab.id]}
            </div>
          )
        })}
      </div>
    </div>
  )
}
