/**
 * The pages bar (SCROLLR-272, design SCROLLR-268): one widget at a time,
 * laid straight onto the bar in equal columns, then a swipe to the next.
 * The default `scrollMode: "pages"` (Settings › Ticker, SCROLLR-274; the
 * ticker shim's `?pages=1` sets it).
 *
 * The rules this file keeps:
 *  - A page on screen is FROZEN (pagePlan's freezePage): which items, in
 *    what order, at what column width, is fixed at swipe-in. Data updates
 *    change values in place; a resize, a re-rank or a new item reaches the
 *    layout on the next page. Nothing in a page moves while it is up.
 *  - The band (SCROLLR-303) names the widget in its colour, marks what is
 *    happening now (the chip) and shows this widget's pages as pills; the lit
 *    pill fills over the page's dwell. It wipes only when the widget changes
 *    (up for next, down for back); the edge bar beside it only fades.
 *  - An ACTIVE pointer holds the page (and the fill): over the bar and
 *    entering or moving within the last 5 s (activeHover.ts, SCROLLR-291). A
 *    pointer that rests 5 s releases it; moving again grabs it back. Reduced motion (the OS setting,
 *    read directly: main.tsx pins Motion's own flag off for the marquee)
 *    turns the swipe and the wipe into crossfades.
 *  - One clock for docked ticker windows. App renders once per window
 *    (AGENTS.md), so the elected docked leader runs the page
 *    clock and broadcasts each turn; the docked followers report their
 *    hover back, so every monitor shows the same widget and swipes on the
 *    same beat. A window of a different width maps the leader's page onto
 *    its own pages (`followPage`). Filled displays paginate independently.
 *  - The fixed edge zone (EdgeZone, SCROLLR-273) sits on the right: clocks,
 *    weather and the other utilities, then pins. Its slots step on the
 *    turn's seq, so they change only while a page swipes. Its measured
 *    width is frozen into each page with the bar's.
 *  - Manual paging (SCROLLR-298, SCROLLR-303): the wheel, ‹ › on the hover
 *    keypad and ←/→ turn this widget's page; Shift+wheel, ˄ ˅ and ↑/↓ change
 *    the widget; a pill shows its page and an edge-bar segment its widget
 *    (`stepTurn`). A move is a turn like any other: the same swipe, frozen at
 *    swipe-in, a fresh dwell, and the hold stays. A follower sends its move to
 *    the leader (`pages:step`), which turns every window. Page controls off
 *    (Settings › Ticker, or the bar's right-click menu) hides the keypad only:
 *    the band's width and everything else stay.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import { AnimatePresence, motion } from "motion/react";
import { useQuery } from "@tanstack/react-query";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, type LucideIcon } from "lucide-react";
import type { DashboardResponse, Game, RssItem, Trade, WidgetTickerData } from "../../types";
import type { WidgetPin } from "../../preferences";
import type { GitHubChipData } from "../../types";
import type { GitHubThing } from "../../widgets/github/types";
import { financeMarketOptions } from "../../api/queries";
import { sourceForWidget } from "../../marketplace";
import { isPrimaryTicker } from "../../lib/windowRole";
import { FILL_CONTROLS_W } from "../../lib/tickerDisplay";
import { useEdgeMeasures, useEdgeRoom, usePublishEdge } from "../../lib/edgeMeasure";
import { useTauriListener } from "../../hooks/useTauriListener";
import { chipUrlForFinance, chipUrlForRss, chipUrlForSports } from "../../utils/chipUrl";
import { BAND_W, DISPLAY_HEADER_H, PILLS_MAX, columnsFor, contentWidth, displayGrid, displayPageRows, edgeBar, freezePage, pageItems, refreshPage, trackMarker, type FrozenPage } from "./pagePlan";
import {
  ALSO_TAB,
  buildPageWidgets,
  chip,
  followPage,
  newNav,
  nextTurn,
  planAll,
  stepTurn,
  type AlsoItem,
  type Move,
  type PageItem,
  type PageWidget,
  type Turn,
} from "./widgetPages";
import GameCell from "./cells/GameCell";
import NewsCell from "./cells/NewsCell";
import QuoteCell, { QUOTE_MIN_COL } from "./cells/QuoteCell";
import AlsoCell from "./cells/AlsoCell";
import RepoCell from "./cells/RepoCell";
import ThingCell from "./cells/ThingCell";
import { Rule, accentFor, accentStyle, inkFor, mix } from "./cells/parts";
import EdgeZone, { buildEdgePins, buildEdgeUtilities, edgeTabs } from "./EdgeZone";
import { stepBack, eligibleEdgePins, gridHeaderPlan, GRID_UTILITY_W } from "./edgeRule";
import { useActiveHover } from "./activeHover";

/** The swipe (canvas "Motion"): 0.6 s on a soft ease. */
export const SWIPE_S = 0.6;
/** The band's wipe when the widget changes. */
const BAND_S = 0.45;
/** Reduced motion: a crossfade instead of either. */
const FADE_S = 0.4;
/** With no page to turn, the edge steps on the wall clock this often (8 s: within the 6–12 s dwell). */
const EDGE_IDLE_MS = 8_000;
const EASE = [0.32, 0.72, 0, 1] as const;

/** Hoisted static transition objects so renders don't reallocate them (`PERF-11`). */
const FADE_MOTION = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  exit: { opacity: 0 },
  transition: { duration: FADE_S, ease: "linear" as const },
};
const SWIPE_MOTION = {
  variants: {
    in: (back: boolean) => ({ x: back ? "-100%" : "100%" }),
    up: { x: "0%" },
    out: (back: boolean) => ({ x: back ? "100%" : "-100%" }),
  },
  initial: "in",
  animate: "up",
  exit: "out",
  transition: { duration: SWIPE_S, ease: EASE },
};
const WIPE_MOTION = {
  variants: {
    in: (back: boolean) => ({ y: back ? "-100%" : "100%" }),
    up: { y: "0%" },
    out: (back: boolean) => ({ y: back ? "100%" : "-100%" }),
  },
  initial: "in",
  animate: "up",
  exit: "out",
  transition: { duration: BAND_S, ease: EASE },
};

/** Leader → every window: the page now up, and whether it is held. */
const TURN_EVENT = "pages:turn";
/** Follower → leader: the mouse entered or left my bar. */
const HOVER_EVENT = "pages:hover";
/** Follower → leader: I just started; tell me the page now up. */
const HELLO_EVENT = "pages:hello";
/** Follower → leader: a manual move (`Move`: a page, a widget, a pill or a segment; SCROLLR-298, SCROLLR-301, SCROLLR-303). */
const STEP_EVENT = "pages:step";
/**
 * A wheel gesture is one step: a wheel event steps only after this long without
 * one, so a flick or a trackpad's glide is one page and notches turned one at a
 * time are a page each.
 */
const WHEEL_QUIET_MS = 200;

type TurnMsg = Turn & { held: boolean };

interface Props {
  dashboard: DashboardResponse | null;
  activeTabs: string[];
  /** Clock, weather and the other utilities, for the edge zone. */
  widgetData?: WidgetTickerData;
  /** Pinned subjects: on the edge, off the pages. */
  pins?: WidgetPin[];
  onChipClick?: (widgetType: string, itemId: string | number, url?: string) => void;
  /** Widgets with a page up this lap, for the presence check-in (the Also page does not count). */
  onDisplayedWidgetsChange?: (widgetIds: string[]) => void;
  /** Drawn when no widget has a page (the empty-state CTAs): the whole bar, or the page block beside a docked edge. */
  empty?: ReactNode;
  /** The band's hover keypad (`prefs.ticker.pageControls`, SCROLLR-301, SCROLLR-303). Off: nothing appears on hover; the band's width is the same. */
  pageControls?: boolean;
  /** Fullscreen grid height in the shared cells' logical coordinates. */
  fillHeight?: number;
  independent?: boolean;
  pageLeader?: boolean;
}

/** The page as it was frozen at swipe-in. */
interface Shown {
  seq: number;
  widget: PageWidget;
  page: FrozenPage<PageItem>;
  index: number;
  count: number;
  colW: number;
  /** Fill row lengths are frozen with the page, never recomputed from live data. */
  gridRows: number[];
  /** Columns a full page has at this width, the widget's items over all its pages, and what it could have shown (the browser checks read all three). */
  cols: number;
  total: number;
  avail: number;
  /** Fewer items than columns even after filling: cells keep a full page's column width, left-aligned, instead of stretching (SCROLLR-292). */
  short: boolean;
  /** Arrived by a manual step back: swiped in left to right (SCROLLR-300). */
  back: boolean;
}

const NO_PINS: WidgetPin[] = [];

const keyOf = (i: PageItem) => i.key;

function useOsReducedMotion(): boolean {
  const query = "(prefers-reduced-motion: reduce)";
  const [reduced, setReduced] = useState(() => typeof matchMedia !== "undefined" && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia === "undefined") return;
    const mq = matchMedia(query);
    const on = () => setReduced(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return reduced;
}

/**
 * How long this page has left: the lit pill (or the 25+ track's marker) fills in the ink, and stops while the page is held.
 * A CSS animation on `transform` (the `dwell-fill` keyframes in style.css) so the compositor draws it and the main
 * thread writes no style per frame. A new turn (or a changed dwell) remounts the span, which restarts the fill.
 */
function DwellFill({ seq, dwell, held }: { seq: number; dwell: number; held: boolean }) {
  return (
    <span
      key={`${seq}-${dwell}`}
      aria-hidden
      className="dwell-fill block h-full w-full origin-left"
      style={{ background: "var(--accent-ink)", animationDuration: `${dwell}s`, animationPlayState: held ? "paused" : "running" }}
    />
  );
}

/** One 18x22 key on the keypad: a 13px chevron in the ink, a 10% white wash on hover. */
function Key({ icon: Icon, label, onClick, onPeek, off, ...data }: { icon: LucideIcon; label: string; onClick: () => void; onPeek?: (on: boolean) => void; off?: boolean } & Record<`data-${string}`, string>) {
  // A key that cannot act stays where it is, dimmed: the keypad never changes
  // shape under the pointer, so "click through everything" keeps its rhythm.
  return (
    <button
      type="button"
      aria-label={label}
      aria-disabled={off || undefined}
      onClick={off ? undefined : onClick}
      onMouseEnter={onPeek && !off ? () => onPeek(true) : undefined}
      onMouseLeave={onPeek && !off ? () => onPeek(false) : undefined}
      className={clsx("flex h-[22px] w-[18px] shrink-0 items-center justify-center rounded-[4px] transition-colors duration-[120ms]", off ? "cursor-default opacity-35" : "cursor-pointer hover:bg-white/10")}
      style={{ color: "var(--accent-ink)" }}
      {...data}
    >
      <Icon size={13} strokeWidth={2.5} aria-hidden />
    </button>
  );
}

/**
 * The chip's colours: the palette's own live (red) and up (green), moved 15%
 * toward white on dark and black on light so the count clears 4.5:1 on the
 * band's tint in every palette (the tokens are tuned for the bare bar,
 * SCROLLR-287). On scrollr-dark that is #ff6271 and #43ce77, the canvas's
 * #ff6b6b and #5fd38d; the canvas hexes themselves read 3.8:1 on gruvbox-dark.
 */
function chipColor(kind: "live" | "open" | "fresh" | "needs", dark: boolean): string {
  if (kind === "fresh" || kind === "needs") return "var(--accent-ink)";
  const token = kind === "live" ? "var(--color-live)" : "var(--color-up)";
  return `color-mix(in srgb, ${token} 85%, ${dark ? "white" : "black"})`;
}

/**
 * The band at the bar's left end (SCROLLR-303): BAND_W wide, fixed. The edge
 * bar (one segment per widget, the active one solid; a click jumps there), the
 * widget's name, the chip when something is happening now, and one pill per
 * page of this widget (one track past PILLS_MAX). Nothing to read at rest but
 * the name and a chip's count. The keypad ‹ ˄ ˅ › takes no width at rest and
 * shows on hover; ˄ ˅ peek at the segment they would go to.
 */
function Band({ cur, live, widgets, turn, held, dark, keypad, reduced, onMove, wipe, fade }: {
  cur: Shown;
  live: PageWidget;
  widgets: PageWidget[];
  turn: Turn | null;
  held: boolean;
  dark: boolean;
  keypad: boolean;
  reduced: boolean;
  onMove: (m: Move) => void;
  wipe: object;
  fade: object;
}) {
  const [peek, setPeek] = useState<-1 | 0 | 1>(0);
  const n = widgets.length;
  const at = widgets.findIndex((w) => w.tab === cur.widget.tab);
  const peekTab = peek && at >= 0 ? widgets[(at + peek + n) % n].tab : null;
  const bar = edgeBar(n);
  const c = chip(live);
  const hue = c ? chipColor(c.kind, dark) : "";
  // ‹ › read on into the next widget, so they act whenever there is a second page anywhere.
  const pageKeys = cur.count >= 2 || n >= 2;
  const widgetKeys = n >= 2;
  const showKeypad = keypad;
  const accent = accentFor(cur.widget.hex, dark);
  const ink = inkFor(cur.widget.hex, dark);
  const fill = turn && <DwellFill seq={turn.seq} dwell={turn.dwell} held={held} />;
  const mark = trackMarker(cur.index, cur.count);
  const peekOn = (dir: -1 | 1) => (on: boolean) => setPeek(on ? dir : 0);
  return (
    <div data-band={cur.widget.tab} className="relative shrink-0 overflow-hidden" style={{ width: BAND_W }}>
      <AnimatePresence initial={false} custom={cur.back}>
        <motion.div
          key={cur.widget.tab}
          custom={cur.back}
          data-label={cur.widget.tab}
          className="absolute inset-0 flex flex-col justify-center gap-2 pl-3.5 pr-2.5"
          style={{ ...accentStyle(accent, ink), background: mix(dark ? 16 : 12), borderRight: `1px solid ${mix(40)}` }}
          {...(reduced ? fade : wipe)}
        >
          <div className="flex h-[26px] min-w-0 items-center gap-2.5">
            <span
              data-name=""
              className={
                showKeypad && cur.widget.code.length > 5
                  ? "min-w-0 truncate font-sans text-[20px] font-extrabold leading-none tracking-[0.04em] group-hover/bar:text-[15px] group-has-[[data-keypad]_:focus-visible]/bar:text-[15px]"
                  : "min-w-0 truncate font-sans text-[20px] font-extrabold leading-none tracking-[0.04em]"
              }
              style={{ color: "var(--accent-ink)" }}
            >
              {cur.widget.code}
            </span>
            {c && (
              <span
                data-chip=""
                data-kind={c.kind}
                data-part="chip"
                className={showKeypad ? "flex shrink-0 items-center gap-[5px] group-hover/bar:hidden group-has-[[data-keypad]_:focus-visible]/bar:hidden" : "flex shrink-0 items-center gap-[5px]"}
              >
                <span aria-hidden className="h-2 w-2 rounded-full" style={{ background: hue, boxShadow: `0 0 0 3px color-mix(in srgb, ${hue} ${c.kind === "fresh" || c.kind === "needs" ? 25 : 22}%, transparent)` }} />
                {c.count !== undefined && (
                  <span className="font-mono text-[11px] font-semibold leading-none tabular-nums" style={{ color: hue }}>
                    {c.count}
                  </span>
                )}
              </span>
            )}
            {showKeypad && (
              <span
                data-keypad=""
                className="ml-auto flex h-[26px] w-0 shrink-0 items-center overflow-hidden rounded-[7px] p-0 opacity-0 transition-opacity duration-150 group-hover/bar:w-auto group-hover/bar:px-[2px] group-hover/bar:opacity-100 has-[:focus-visible]:w-auto has-[:focus-visible]:px-[2px] has-[:focus-visible]:opacity-100"
                style={{ background: mix(14) }}
              >
                <Key icon={ChevronLeft} label="Previous page" data-step="prev" off={!pageKeys} onClick={() => onMove({ dir: -1 })} />
                <Key icon={ChevronUp} label="Previous widget" data-jump="prev" off={!widgetKeys} onClick={() => onMove({ dir: -1, whole: true })} onPeek={peekOn(-1)} />
                <Key icon={ChevronDown} label="Next widget" data-jump="next" off={!widgetKeys} onClick={() => onMove({ dir: 1, whole: true })} onPeek={peekOn(1)} />
                <Key icon={ChevronRight} label="Next page" data-step="next" off={!pageKeys} onClick={() => onMove({ dir: 1 })} />
              </span>
            )}
          </div>
          {cur.count > PILLS_MAX ? (
            <div data-track={`${cur.index + 1}/${cur.count}`} className="flex h-[10px] shrink-0 items-center gap-2">
              <div className="relative h-[5px] min-w-0 flex-1 overflow-hidden rounded-[3px] group-hover/bar:brightness-125" style={{ background: mix(30) }}>
                <span data-lit="" className="absolute inset-y-0 overflow-hidden rounded-[3px]" style={{ left: `${mark.left * 100}%`, width: `${mark.width * 100}%`, background: mix(40) }}>
                  {fill}
                </span>
              </div>
              <span className="shrink-0 whitespace-nowrap font-mono text-[9px] font-semibold leading-none tabular-nums" style={{ color: "var(--accent-ink)" }}>
                {cur.index + 1}/{cur.count}
              </span>
            </div>
          ) : (
            <div className="flex h-[5px] shrink-0 items-stretch gap-[3px]">
              {Array.from({ length: cur.count }, (_, i) => (
                <button
                  key={i}
                  type="button"
                  data-pill={i}
                  data-lit={i === cur.index ? "" : undefined}
                  aria-label={`Page ${i + 1} of ${cur.count}`}
                  onClick={() => onMove({ page: i, of: cur.count })}
                  className="block min-w-[3px] flex-1 basis-0 cursor-pointer overflow-hidden rounded-[3px] p-0 group-hover/bar:brightness-125"
                  style={{ background: mix(i < cur.index ? 75 : 30) }}
                >
                  {i === cur.index && fill}
                </button>
              ))}
            </div>
          )}
        </motion.div>
      </AnimatePresence>
      {/* The edge bar: outside the wipe, so it never moves; the hand-over only fades. */}
      <div aria-label="Widgets" className="absolute inset-y-0 left-0 z-10 flex w-1 flex-col" style={{ gap: bar.gap }}>
        {widgets.map((w) => {
          const on = w.tab === cur.widget.tab;
          const a = accentFor(w.hex, dark);
          return (
            <button
              key={w.tab}
              type="button"
              data-seg={w.tab}
              data-active={on ? "" : undefined}
              aria-label={`Show ${w.code}`}
              onClick={() => onMove({ tab: w.tab })}
              className="block min-h-0 cursor-pointer p-0"
              style={{
                flexGrow: on ? bar.activeGrow : 1,
                flexBasis: 0,
                background: on ? inkFor(w.hex, dark) : `color-mix(in srgb, ${a} ${w.tab === peekTab ? 72 : 32}%, transparent)`,
                transition: "background-color .35s",
              }}
            />
          );
        })}
      </div>
    </div>
  );
}

/**
 * Light or dark, live. `useTheme` writes `<family>-<light|dark>` to `<html data-theme>` on
 * every pref change and every OS flip under Color mode "system" (the attribute the chips'
 * CSS reads), so this follows it. `data-mode` is pre-paint only and goes stale.
 */
const themeIsDark = () => !document.documentElement.getAttribute("data-theme")?.endsWith("-light");
function watchTheme(onChange: () => void) {
  const mo = new MutationObserver(onChange);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => mo.disconnect();
}

// Utility clock ticks should not repaint unchanged cells or replace their click
// closures. Fresh data arrives through a new item prop and still renders in place.
const Cell = memo(function Cell({ widget, item, colW, dark, onChipClick, fill = false }: {
  widget: PageWidget;
  item: PageItem;
  colW: number;
  dark: boolean;
  fill?: boolean;
  onChipClick?: Props["onChipClick"];
}) {
  switch (widget.kind) {
    case "sports": {
      const g = item.data as Game;
      return <GameCell game={g} width={colW} mine={item.mine} fill={fill} onClick={() => onChipClick?.("sports", g.id, chipUrlForSports(g))} />;
    }
    case "news": {
      const r = item.data as RssItem;
      return <NewsCell item={r} width={colW} expanded={fill} onClick={() => onChipClick?.("rss", r.id, chipUrlForRss(r))} />;
    }
    case "finance": {
      const t = item.data as Trade;
      return <QuoteCell trade={t} fill={item.fill} expanded={fill} onClick={() => onChipClick?.("finance", t.symbol, chipUrlForFinance(t))} />;
    }
    case "github": {
      if (item.fill) {
        const t = item.data as GitHubThing;
        return <ThingCell thing={t} dark={dark} onClick={() => onChipClick?.("github", item.key, t.url)} />;
      }
      const repo = item.data as GitHubChipData;
      return <RepoCell chip={repo} dark={dark} onClick={() => onChipClick?.("github", item.key, repo.url)} />;
    }
    case "also": {
      const a = item.data as AlsoItem;
      return <AlsoCell code={a.code} text={a.text} hex={a.hex} dark={dark} onClick={() => onChipClick?.(a.tab, a.tab)} />;
    }
  }
});

export default function PagedBar({
  dashboard,
  activeTabs,
  widgetData,
  pins = NO_PINS,
  onChipClick,
  onDisplayedWidgetsChange,
  empty,
  pageControls = true,
  fillHeight,
  independent = false,
  pageLeader,
}: Props) {
  const leader = independent || (pageLeader ?? isPrimaryTicker());
  const label = useMemo(() => getCurrentWindow().label, []);
  const reduced = useOsReducedMotion();
  const dark = useSyncExternalStore(watchTheme, themeIsDark, () => true);

  // The edge takes at most 40% of the narrowest ticker's bar (SCROLLR-284):
  // every window publishes its bar and utilities strip, and the newest pins
  // that no longer fit step back onto their pages (they stay in prefs).
  const [utilW, setUtilW] = useState(0);
  useEdgeMeasures();
  const sharedRoom = useEdgeRoom();
  const [localWidth, setLocalWidth] = useState(0);
  const grid = fillHeight !== undefined;
  const utilities = useMemo(() => buildEdgeUtilities(widgetData, activeTabs), [widgetData, activeTabs]);
  const header = useMemo(() => gridHeaderPlan(localWidth, utilities.length, activeTabs, pins), [localWidth, utilities.length, activeTabs, pins]);
  const room = useMemo(() => grid ? header.room : independent ? { bar: localWidth, util: utilW } : sharedRoom, [independent, grid, header, localWidth, utilW, sharedRoom]);
  const onEdge = useMemo(() => {
    const eligible = grid ? eligibleEdgePins(pins, activeTabs) : pins;
    return room ? stepBack(eligible, room) : eligible;
  }, [pins, room, grid, activeTabs]);

  // Live width for the NEXT page; the page on screen keeps the width it froze with.
  const widthRef = useRef(0);
  const [width, setWidth] = useState(0);

  // The whole market's quotes, only while a watchlist is shorter than a page
  // (its empty columns fill with popular symbols, SCROLLR-292).
  const quoteCols = grid ? displayGrid(width, fillHeight, QUOTE_MIN_COL).capacity : columnsFor(contentWidth(width, 0), QUOTE_MIN_COL);
  const shortWatchlist = activeTabs.some((tab) => {
    if (sourceForWidget(tab) !== "finance") return false;
    const symbols = (dashboard?.widgets?.find((w) => w.widget_type === tab)?.config as { symbols?: unknown } | undefined)?.symbols;
    return !Array.isArray(symbols) || symbols.length < quoteCols;
  });
  const { data: market, isPending: marketPending } = useQuery({ ...financeMarketOptions(), enabled: shortWatchlist && !!dashboard });
  // The first page waits for the market (or its failure) so a one-symbol
  // watchlist never opens as one quote across the bar.
  const awaitingMarket = shortWatchlist && !!dashboard && marketPending;

  const widgets = useMemo(
    () => buildPageWidgets(dashboard, activeTabs, Date.now(), onEdge, shortWatchlist ? market : undefined, widgetData?.github, widgetData?.githubThings),
    [dashboard, activeTabs, onEdge, market, shortWatchlist, widgetData?.github, widgetData?.githubThings],
  );
  const edgePins = useMemo(() => buildEdgePins(onEdge, dashboard, activeTabs), [onEdge, dashboard, activeTabs]);
  const edge = useMemo(() => ({ utilities, pins: edgePins }), [utilities, edgePins]);
  const edgePinsOnly = useMemo(() => ({ utilities: [], pins: edgePins }), [edgePins]);
  const edgeUtilsOnly = useMemo(() => ({ utilities, pins: [] }), [utilities]);
  const widgetsRef = useRef(widgets);
  widgetsRef.current = widgets;

  const [bar, setBar] = useState<HTMLDivElement | null>(null);
  usePublishEdge(label, independent ? 0 : width, utilW);
  useEffect(() => {
    if (!bar) return;
    const read = () => {
      // Preserve fractional logical pixels under Fill's CSS zoom. clientWidth
      // rounds up on some reading sizes and can push the last header slot out.
      const measured = grid ? parseFloat(getComputedStyle(bar).width) : bar.clientWidth;
      widthRef.current = measured;
      setWidth(measured);
      setLocalWidth(measured);
    };
    const ro = new ResizeObserver(read);
    ro.observe(bar);
    read();
    return () => ro.disconnect();
  }, [bar, grid]);

  // The edge zone's width, read when a page is planned (not via a
  // ResizeObserver: that fires after the effect that plans the first page,
  // which would then be planned against an edge with no pins yet).
  const edgeEl = useRef<HTMLDivElement>(null);
  const edgeW = () => grid ? 0 : (edgeEl.current?.offsetWidth ?? 0);

  const [turn, setTurn] = useState<Turn | null>(null);
  const turnRef = useRef<Turn | null>(null);
  const [planWidth, setPlanWidth] = useState(0);
  const [planEdge, setPlanEdge] = useState(0);
  const [held, setHeld] = useState(false);
  const heldRef = useRef(false);
  // No page to turn (the edge alone: several clocks or cities and nothing else on the bar):
  // the edge's slots still step, on the wall clock so every window steps together
  // without a message, and not while the bar is held.
  const [wallTick, setWallTick] = useState(0);
  useEffect(() => {
    if (turn) return;
    const id = setInterval(() => {
      if (!heldRef.current) setWallTick(Math.floor(Date.now() / EDGE_IDLE_MS));
    }, 1000);
    return () => clearInterval(id);
  }, [turn]);
  const nav = useRef(newNav());
  const localHover = useRef(false);
  const remoteHover = useRef(new Set<string>());

  const show = useCallback((t: Turn | null) => {
    turnRef.current = t;
    setPlanWidth(widthRef.current);
    setPlanEdge(edgeW());
    setTurn(t);
  }, []);

  const broadcast = useCallback(() => {
    if (independent) return;
    const t = turnRef.current;
    if (t) emit(TURN_EVENT, { ...t, held: heldRef.current } satisfies TurnMsg).catch(() => {});
  }, [independent]);

  // ── Leader: the page clock ──────────────────────────────────────
  const advance = useCallback(() => {
    const ws = widgetsRef.current;
    show(nextTurn(turnRef.current, ws, planAll(ws, widthRef.current, edgeW(), fillHeight), nav.current));
    broadcast();
  }, [show, broadcast, fillHeight]);

  /** A manual move on the leader: a new turn, so the clock below restarts the page's dwell. */
  const stepHere = useCallback((move: Move) => {
    const ws = widgetsRef.current;
    const t = stepTurn(turnRef.current, move, ws, planAll(ws, widthRef.current, edgeW(), fillHeight), nav.current);
    if (!t) return;
    show(t);
    broadcast();
  }, [show, broadcast, fillHeight]);

  useEffect(() => {
    // The ref, not the state: StrictMode runs this twice before the first
    // turn renders, and the second run must not skip page one.
    if (leader && !turnRef.current && widgets.length > 0 && width > 0 && !awaitingMarket) advance();
  }, [leader, turn, widgets.length, width, awaitingMarket, advance]);

  // Real display geometry changes must fit immediately. Data-only updates still freeze.
  useEffect(() => {
    if (independent && turnRef.current && width > 0) {
      show({ ...turnRef.current, seq: turnRef.current.seq + 1 });
    }
  }, [independent, width, fillHeight, show]);

  // The clock restarts only on a new turn, never on a data update, and
  // stands still while the page is held or `document.hidden` (PERF-12).
  // Uses a single timeout instead of a 10 Hz interval.
  const dwellLeftRef = useRef(0);
  const dwellStartedAtRef = useRef<number | null>(null);
  const dwellTurnSeqRef = useRef<number | null>(null);

  useEffect(() => {
    if (!leader || !turn) return;
    if (dwellTurnSeqRef.current !== turn.seq) {
      dwellTurnSeqRef.current = turn.seq;
      dwellLeftRef.current = turn.dwell * 1000;
      dwellStartedAtRef.current = null;
    }

    let timer: number | null = null;

    const pause = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (dwellStartedAtRef.current !== null) {
        dwellLeftRef.current = Math.max(
          0,
          dwellLeftRef.current - (performance.now() - dwellStartedAtRef.current),
        );
        dwellStartedAtRef.current = null;
      }
    };

    const arm = () => {
      if (held || document.hidden) return;
      if (dwellLeftRef.current <= 0) {
        advance();
        return;
      }
      dwellStartedAtRef.current = performance.now();
      timer = window.setTimeout(() => {
        timer = null;
        dwellStartedAtRef.current = null;
        dwellLeftRef.current = 0;
        advance();
      }, dwellLeftRef.current);
    };

    const onVis = () => {
      if (document.hidden) pause();
      else arm();
    };

    arm();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      pause();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [leader, turn, held, advance]);

  const updateHold = useCallback(() => {
    const h = localHover.current || remoteHover.current.size > 0;
    if (h === heldRef.current) return;
    heldRef.current = h;
    setHeld(h);
    broadcast();
  }, [broadcast]);

  useTauriListener<{ label: string; on: boolean }>(HOVER_EVENT, (e) => {
    if (independent || !leader || e.payload.label === label) return;
    if (e.payload.on) remoteHover.current.add(e.payload.label);
    else remoteHover.current.delete(e.payload.label);
    updateHold();
  });
  useTauriListener<string[]>("ticker-windows-changed", (e) => {
    if (independent || !leader) return;
    // A native window destroyed on disconnect cannot reliably run React cleanup.
    const live = new Set(e.payload);
    for (const label of remoteHover.current) {
      if (!live.has(label)) remoteHover.current.delete(label);
    }
    updateHold();
  });
  useTauriListener(HELLO_EVENT, () => {
    if (leader) broadcast();
  });
  useTauriListener<Move>(STEP_EVENT, (e) => {
    if (leader && !independent) stepHere(e.payload);
  });

  // ── Followers: take the leader's turns ─────────────────────────
  useTauriListener<TurnMsg>(TURN_EVENT, (e) => {
    if (leader || independent) return;
    const { held: h, ...t } = e.payload;
    if (turnRef.current?.seq !== t.seq || turnRef.current.tab !== t.tab) show(t);
    heldRef.current = h;
    setHeld(h);
  });
  useEffect(() => {
    if (leader) return;
    // After the listeners above have registered.
    const id = window.setTimeout(() => emit(HELLO_EVENT, { label }).catch(() => {}), 300);
    return () => window.clearTimeout(id);
  }, [leader, label]);

  // Each window times its own pointer and reports only the transitions, so the
  // leader holds while ANY window's pointer is active and releases on the last idle.
  const hover = useActiveHover((on) => {
    if (leader) {
      localHover.current = on;
      updateHold();
    } else {
      emit(HOVER_EVENT, { label, on }).catch(() => {});
    }
  });

  // ── Manual paging (SCROLLR-298) ─────────────────────────────────
  const step = useCallback((move: Move) => {
    if (leader) stepHere(move);
    else emit(STEP_EVENT, move).catch(() => {});
  }, [leader, stepHere]);
  const stepRef = useRef(step);
  stepRef.current = step;
  const lastWheel = useRef(-Infinity);
  useEffect(() => {
    if (!bar) return;
    // Native and not passive (React's onWheel is): preventDefault keeps a
    // horizontal trackpad swipe from turning into the webview's back gesture.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      hover.move(); // paging is activity: the hold stays while you page
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      const now = performance.now();
      const fresh = now - lastWheel.current >= WHEEL_QUIET_MS;
      lastWheel.current = now;
      // Shift jumps a whole widget (SCROLLR-301). Chromium hands a Shift+wheel over as deltaX, which the line above already reads.
      if (fresh && d !== 0) stepRef.current({ dir: d > 0 ? 1 : -1, whole: e.shiftKey });
    };
    bar.addEventListener("wheel", onWheel, { passive: false });
    return () => bar.removeEventListener("wheel", onWheel);
  }, [bar, hover]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      // ←/→ turn this widget's page; ↓/↑ change the widget (SCROLLR-301, SCROLLR-303).
      if (e.key === "ArrowRight") stepRef.current({ dir: 1 });
      else if (e.key === "ArrowLeft") stepRef.current({ dir: -1 });
      else if (e.key === "ArrowDown") stepRef.current({ dir: 1, whole: true });
      else if (e.key === "ArrowUp") stepRef.current({ dir: -1, whole: true });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ── Presence: widgets that have pages ───────────────────────────
  const displayedKey = [...new Set([...widgets.filter((w) => w.tab !== ALSO_TAB).map((w) => w.tab), ...edgeTabs(edge)])].sort().join("\0");
  useEffect(() => {
    onDisplayedWidgetsChange?.(displayedKey === "" ? [] : displayedKey.split("\0"));
  }, [displayedKey, onDisplayedWidgetsChange]);

  // ── The frozen page ─────────────────────────────────────────────
  const plans = useMemo(() => planAll(widgets, planWidth, planEdge, fillHeight), [widgets, planWidth, planEdge, fillHeight]);
  const shown = useRef<Shown | null>(null);
  if (turn && shown.current?.seq !== turn.seq) {
    const w = widgets.find((x) => x.tab === turn.tab);
    const plan = plans.get(turn.tab);
    if (w && plan && plan.pages.length > 0) {
      const index = followPage(turn, plan.pages.length);
      const items = plan.pages[index];
      // Truly short (one page, fewer items than columns, nothing left to
      // fill with): a full page's column width, not one item across the bar.
      // GitHub's short pages (a repo with two things) stretch instead: wider
      // cells show whole titles, and a page per repo is never a gap.
      const short = plan.pages.length === 1 && w.kind !== "github" && items.length < plan.cols;
      shown.current = {
        seq: turn.seq,
        widget: w,
        page: freezePage(items, keyOf),
        index,
        count: plan.pages.length,
        colW: grid ? planWidth / displayGrid(planWidth, fillHeight, w.minCol).columns : contentWidth(planWidth, planEdge) / (short ? plan.cols : items.length),
        gridRows: grid ? displayPageRows(planWidth, fillHeight, w.minCol, items.length) : [],
        short,
        cols: plan.cols,
        total: plan.pages.reduce((n, p) => n + p.length, 0),
        avail: plan.avail,
        back: turn.back === true,
      };
    }
  }
  const cur = shown.current;
  // Values move in; keys, order and width do not. An item that left the
  // pool keeps its last value until the page leaves.
  const live = cur ? widgets.find((x) => x.tab === cur.widget.tab) : undefined;
  if (cur && live) cur.page = refreshPage(cur.page, [...live.items, ...live.fill], keyOf);

  const accent = accentFor(cur?.widget.hex, dark);
  const ink = inkFor(cur?.widget.hex, dark);
  const items = cur ? pageItems(cur.page) : [];
  const fade = FADE_MOTION;
  const swipe = SWIPE_MOTION;
  const wipe = WIPE_MOTION;

  // No page to show: the message is the whole bar, or, docked with a clock or
  // a pin on the edge, takes the page block beside it (SCROLLR-448: a lone
  // clock used to hide the only next step). Fill's grid keeps its utilities
  // in the header and puts the message in its body.
  const emptyPage = empty && widgets.length === 0 ? empty : null;
  if (emptyPage && edge.utilities.length + edge.pins.length === 0) return <>{emptyPage}</>;

  if (grid) {
    const rows = cur?.gridRows ?? [];
    const tick = turn ? turn.seq : wallTick;
    const chromeScale = header.scale;
    return (
      <div ref={setBar} data-pages="" data-display-grid="" data-header-utilities={utilities.length} data-motion-style={reduced ? "fade" : "swipe"}
        className="ticker-container group/bar relative flex w-full shrink-0 flex-col overflow-hidden bg-base-150"
        style={{ height: fillHeight }} onMouseEnter={hover.move} onMouseMove={hover.move} onMouseLeave={hover.leave}>
        <div data-display-header="" className="relative shrink-0 overflow-hidden border-b border-edge/50" style={{ height: DISPLAY_HEADER_H }}>
          <div className="absolute inset-y-0 left-0 flex h-16" style={{ zoom: chromeScale, width: Math.max(0, width / chromeScale - FILL_CONTROLS_W) }}>
            {cur && <Band cur={cur} live={live ?? cur.widget} widgets={widgets} turn={turn} held={held} dark={dark} keypad={pageControls} reduced={reduced} onMove={step} wipe={wipe} fade={fade} />}
            {onEdge.length > 0 && <div data-display-pins="" className="flex min-w-0 flex-1 overflow-hidden">
              <EdgeZone edge={edgePinsOnly} tick={tick} reduced={reduced} dark={dark} stretchPins reservedPins={onEdge} onChipClick={onChipClick} />
            </div>}
            <EdgeZone edge={edgeUtilsOnly} tick={tick} reduced={reduced} dark={dark} maxUtilitiesWidth={header.utilitiesWidth} utilitySlotWidth={GRID_UTILITY_W} stretchUtilities onChipClick={onChipClick} />
          </div>
        </div>
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <AnimatePresence initial={false} custom={cur?.back}>
            {cur && <motion.div key={cur.seq} custom={cur.back} data-page={`${cur.widget.tab}:${cur.index + 1}/${cur.count}`} data-visit={cur.seq}
              data-cols={cur.cols} data-total={cur.total} data-avail={cur.avail} data-grid-columns={Math.max(1, ...rows)} data-grid-rows={rows.length}
              className="absolute inset-0 grid"
              style={{ ...accentStyle(accent, ink), gridTemplateRows: `repeat(${Math.max(1, rows.length)}, minmax(0, 1fr))` }} {...(reduced ? fade : swipe)}>
              {rows.map((columns, row) => {
                const start = rows.slice(0, row).reduce((a, b) => a + b, 0);
                return <div key={row} data-display-row="" className="grid min-h-0 min-w-0" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
                  {items.slice(start, start + columns).map((item) => <div key={item.key} data-widget={cur.widget.tab} data-pin-subject={item.pin}
                    className="flex min-h-0 min-w-0 items-center overflow-hidden border-b border-r border-edge/50">
                    <div className={["sports", "finance", "news"].includes(cur.widget.kind) ? "h-full w-full min-w-0" : "h-16 w-full min-w-0"}>
                      <Cell widget={cur.widget} item={item} colW={planWidth / columns} dark={dark} fill onChipClick={onChipClick} />
                    </div>
                  </div>)}
                </div>;
              })}
            </motion.div>}
          </AnimatePresence>
          {/* Nothing to page (failed, sourceless, all off): the shared message fills the body, so utilities never sit over a silent canvas (SCROLLR-464). */}
          {!cur && emptyPage && <div data-display-empty="" className="absolute inset-0 [&>[data-empty]]:!h-full [&_[data-label=empty]]:hidden">{emptyPage}</div>}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={setBar}
      data-pages=""
      data-motion-style={reduced ? "fade" : "swipe"}
      className="ticker-container group/bar relative flex h-16 w-full shrink-0 items-stretch overflow-hidden border-b border-edge/50 bg-base-150"
      onMouseEnter={hover.move}
      onMouseMove={hover.move}
      onMouseLeave={hover.leave}
    >
      {emptyPage ? (
        <div data-empty-page="" className="flex min-w-0 flex-1">{emptyPage}</div>
      ) : cur && (
        <>
          <Band cur={cur} live={live ?? cur.widget} widgets={widgets} turn={turn} held={held} dark={dark} keypad={pageControls} reduced={reduced} onMove={step} wipe={wipe} fade={fade} />

          {/* The page: equal columns, full width, swiped in whole. */}
          <div className="relative min-w-0 flex-1 overflow-hidden">
            <AnimatePresence initial={false} custom={cur.back}>
              <motion.div
                key={cur.seq}
                custom={cur.back}
                data-back={cur.back ? "" : undefined}
                data-page={`${cur.widget.tab}:${cur.index + 1}/${cur.count}`}
                data-visit={cur.seq}
                data-short={cur.short ? "" : undefined}
                data-cols={cur.cols}
                data-total={cur.total}
                data-avail={cur.avail}
                className="absolute inset-0 grid"
                style={{
                  ...accentStyle(accent, ink),
                  gridTemplateColumns: cur.short
                    ? `repeat(${items.length}, ${cur.colW}px)`
                    : `repeat(${Math.max(1, items.length)}, minmax(0, 1fr))`,
                }}
                {...(reduced ? fade : swipe)}
              >
                {items.map((item, i) => (
                  <div key={item.key} className="relative min-w-0" data-widget={cur.widget.tab} data-pin-subject={item.pin} data-fill={item.fill ? "" : undefined}>
                    {i > 0 && <Rule />}
                    <Cell widget={cur.widget} item={item} colW={cur.colW} dark={dark} onChipClick={onChipClick} />
                  </div>
                ))}
              </motion.div>
            </AnimatePresence>
          </div>
        </>
      )}
      {/* The fixed edge: outside the page block, so it shows with no page at all. */}
      <EdgeZone edge={edge} tick={turn ? turn.seq : wallTick} reduced={reduced} dark={dark} edgeRef={edgeEl} onUtilWidth={setUtilW} maxUtilitiesWidth={independent ? width * 0.25 : undefined} onChipClick={onChipClick} />
    </div>
  );
}
