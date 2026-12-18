/**
 * Sidebar — collapsible navigation rail.
 *
 *   ┌────────────┐
 *   │ SOURCES    │
 *   │ Finance    │
 *   │ Sports     │
 *   │ + 2/3      │  ← slot chip: add-source CTA + cap meter in one
 *   │    ⋮       │
 *   │ [Account ▾]│  ← footer chip: account + app menu
 *   └────────────┘
 *
 * Home and Customize lead the rail. Connection status and the other
 * account-level destinations live behind the footer account chip.
 *
 * Defaults to the 48px icon-only rail (tooltips carry labels; the
 * slot chip shows cap dots) — a slot-capped source list doesn't fill
 * a 200px panel. `collapsed` is a prop, not local state: the toggle
 * lives in the TopBar (left of Back), so the shell owns it and the
 * persistence that goes with it.
 */
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ButtonHTMLAttributes, Ref } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  CloudOff,
  Home,
  Info,
  LifeBuoy,
  Pin,
  Plus,
  RadioTower,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  UserCircle,
  Eye,
  EyeOff,
} from "lucide-react";
import clsx from "clsx";
import { AnimatePresence, motion } from "motion/react";
import Tooltip from "./Tooltip";
import OverflowMenu from "./OverflowMenu";
import { DELIVERY_STATE_META } from "./ConnectionIndicator";
import { controlTransition } from "../lib/motion";
import type { DataWidgetManifest, DeliveryMode, WidgetManifest } from "../types";
import { TIER_LABELS, getUserIdentity } from "../auth";
import { isSingleChipWidget } from "../preferences";
import type { SubscriptionTier } from "../auth";
import { useDeliveryHealth } from "../hooks/useDeliveryHealth";
import type { DeliveryHealth } from "../hooks/useDeliveryHealth";
import { getMaxWidgets } from "../tierLimits";
import { useDashboardState } from "../hooks/useDashboardState";
import { slotWidgetCount } from "../marketplace";

// ── Props ───────────────────────────────────────────────────────

export interface SidebarSource {
  id: string;
  name: string;
  hex: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  kind: "data" | "utility";
  /** Whether this source currently has chips on the ticker — drives
   *  the context menu's Show/Hide label (v1.1.2). */
  onTicker: boolean;
  /** Real brand mark (same URL the Catalog cards show). Rendered in
   *  place of the colored Lucide icon, which stays as the fallback. */
  logoUrl?: string;
  /** Render the logo on a light tile (transparent/dark marks). */
  logoLight?: boolean;
}

/** Source row glyph: the brand mark when one exists (matching the
 *  Catalog cards); otherwise an app-icon TILE — the widget's glyph on
 *  a gradient of its brand hex — so every source reads as a distinct
 *  logo, not a bare icon. The tile is also the onError fallback
 *  (offline, CDN blank). */
function SourceGlyph({ source }: { source: SidebarSource }) {
  const [failed, setFailed] = useState(false);
  if (!source.logoUrl || failed) {
    return (
      <span
        className="flex h-4 w-4 items-center justify-center rounded-[4px] text-white"
        style={{
          background: `linear-gradient(135deg, ${source.hex} 0%, ${source.hex}b8 100%)`,
        }}
      >
        <source.icon size={11} />
      </span>
    );
  }
  return (
    <img
      src={source.logoUrl}
      alt=""
      aria-hidden
      onError={() => setFailed(true)}
      className={clsx(
        "h-4 w-4 rounded-[4px] object-contain",
        source.logoLight && "bg-white p-px",
      )}
    />
  );
}

interface SidebarProps {
  /** Whether the Customize page (merged Settings + Ticker) is active. */
  isCustomize: boolean;
  /** Whether the account page is active. */
  isAccount: boolean;
  /** Whether the catalog page is active. Drives the "+ Add source"
   *  button's active state. */
  isMarketplace: boolean;
  /** Whether the support page is active. */
  isSupport: boolean;
  /** Whether the Updates page is active. */
  isUpdates: boolean;
  /** Collapsed rail. Owned by the shell — the toggle lives in the
   *  TopBar, so this state is shared between two siblings. */
  collapsed: boolean;
  /** Whether the Status page is active. */
  isStatus: boolean;
  /** Whether the Scrollr Uplink plan page is active. */
  isUplink?: boolean;
  /** Whether the home feed is active. Drives the pinned Home row. */
  isFeed: boolean;
  /** Currently active widget or widget ID (for highlighting). */
  activeItem: string;
  /** Subscription tier — shown on the footer account chip. */
  tier: SubscriptionTier;
  freeWidgetLimit?: number;
  /** The account may start the cardless trial: the Uplink row says "14d free". */
  trialEligible?: boolean;
  /** Offer the Uplink row in the rail: the account can still buy (Free,
   *  cardless trial, canceled — lib/upgrade `uplinkState`). Default: Free tier. */
  offerUplink?: boolean;
  /** Optional explicit delivery health (used by tests); when omitted, the leaf
   *  account menu computes health from `deliveryMode` on a visibility-paused 5s tick. */
  health?: DeliveryHealth;
  /** Delivery mode used by the isolated connection-health indicator (`PERF-06`). */
  deliveryMode?: DeliveryMode;

  /** Resolved enabled-source manifest data, in canonical order. */
  sources: SidebarSource[];

  /** Navigate to the home feed (the pinned Home row). */
  onNavigateHome: () => void;
  /** Navigate to the catalog page (used by "+ Add source"). */
  onNavigateToMarketplace: () => void;
  /** Navigate to the Customize page (merged Settings + Ticker). */
  onNavigateToCustomize: () => void;
  /** Navigate to the account page. */
  onNavigateToAccount: () => void;
  /** Navigate to the support page. */
  onNavigateToSupport: () => void;
  /** Navigate to the What's New page. */
  onNavigateToReleases: () => void;
  /** Navigate to the Status page. */
  onNavigateToStatus: () => void;
  /** Navigate to the Scrollr Uplink plan page. */
  onNavigateToUplink?: () => void;
  /** Navigate to a specific source (widget or widget) feed. */
  onSelectItem: (id: string) => void;

  // ── Context-menu actions (v1.1.2: right-click a source row) ──
  /** Open the widget's catalog info page. */
  onInfoItem: (id: string) => void;
  /** Toggle the source's presence on the ticker. */
  onToggleItemTicker: (source: SidebarSource) => void;
  /**
   * Pin / unpin a single-chip widget (REL-239).
   *
   * Only offered for clock, timer, weather and sysmon: those render one
   * chip for the whole widget, so the widget IS the subject and the row
   * can pin it without asking which item you meant. Everything else pins
   * per item, from the widget's own page or the ticker's right-click.
   */
  onToggleItemPin: (source: SidebarSource) => void;
  /** Which single-chip widgets are currently pinned. */
  pinnedWidgetIds?: ReadonlySet<string>;
  /** Move the widget within the shared sidebar order. */
  onMoveItem: (id: string, direction: "up" | "down") => void;
  /** Remove the widget (frees its slot). */
  onRemoveItem: (source: SidebarSource) => void;
}

/**
 * The widget list before the account's widgets have arrived: placeholder
 * rows while loading, one line and a retry when the load failed with nothing
 * to show. Without it a slow or failed load looks like an account that lost
 * everything (UD-4). Nothing once the dashboard is ready.
 */
function WidgetsLoadState({ collapsed }: { collapsed: boolean }) {
  const { state, retry } = useDashboardState();
  if (state === "ready") return null;
  if (state === "pending") {
    return (
      <div role="status" aria-label="Loading your widgets" className="flex flex-col gap-1.5 py-1">
        {[0, 1, 2].map((i) => (
          <div key={i} className={clsx("rounded-lg bg-fg-4/15", collapsed ? "mx-auto size-8" : "mx-2 h-8")} />
        ))}
      </div>
    );
  }
  return collapsed ? (
    <Tooltip content="Couldn't load your widgets. Click to try again." side="right">
      <button type="button" onClick={retry} aria-label="Couldn't load your widgets. Try again." className="mx-auto flex size-8 items-center justify-center rounded-lg text-fg-3 hover:bg-surface-hover hover:text-fg">
        <CloudOff size={15} />
      </button>
    </Tooltip>
  ) : (
    <div role="alert" className="flex flex-col items-start gap-1 px-3 py-2 text-ui-meta text-fg-3">
      <span className="flex items-center gap-1.5"><CloudOff size={13} /> Couldn't load your widgets</span>
      <button type="button" onClick={retry} className="font-semibold text-accent hover:underline">Try again</button>
    </div>
  );
}

// ── Component ───────────────────────────────────────────────────

const Sidebar = memo(function Sidebar({
  isCustomize,
  isAccount,
  isMarketplace,
  isSupport,
  isUpdates,
  collapsed,
  isStatus,
  isUplink = false,
  isFeed,
  activeItem,
  tier,
  freeWidgetLimit,
  trialEligible = false,
  offerUplink: offerUplinkProp,
  health,
  deliveryMode = "polling",
  sources,
  onNavigateHome,
  onNavigateToMarketplace,
  onNavigateToCustomize,
  onNavigateToAccount,
  onNavigateToSupport,
  onNavigateToReleases,
  onNavigateToStatus,
  onNavigateToUplink,
  onSelectItem,
  onInfoItem,
  onToggleItemTicker,
  onToggleItemPin,
  pinnedWidgetIds,
  onMoveItem,
  onRemoveItem,
}: SidebarProps) {
  // Right-click menu on a source row (v1.1.2). One menu at a time,
  // anchored at the pointer.
  const [menu, setMenu] = useState<{
    source: SidebarSource;
    x: number;
    y: number;
  } | null>(null);
  const asideRef = useRef<HTMLElement>(null);
  const indicatorFrame = useRef<number | null>(null);
  const [indicator, setIndicator] = useState<{
    x: number;
    y: number;
    width: number;
    height: number;
    marketplace: boolean;
  } | null>(null);

  const measureIndicator = useCallback(() => {
    const aside = asideRef.current;
    const target = aside?.querySelector<HTMLElement>(
      '[data-sidebar-active="true"]',
    );

    if (!aside || !target) {
      setIndicator(null);
      return;
    }

    const asideRect = aside.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    setIndicator({
      x: targetRect.left - asideRect.left,
      y: targetRect.top - asideRect.top,
      width: targetRect.width,
      height: targetRect.height,
      marketplace: isMarketplace,
    });
  }, [isMarketplace]);

  const scheduleIndicatorMeasure = useCallback(() => {
    if (indicatorFrame.current !== null) return;
    indicatorFrame.current = requestAnimationFrame(() => {
      indicatorFrame.current = null;
      measureIndicator();
    });
  }, [measureIndicator]);

  useEffect(
    () => () => {
      if (indicatorFrame.current !== null) {
        cancelAnimationFrame(indicatorFrame.current);
      }
    },
    [],
  );

  useLayoutEffect(() => {
    measureIndicator();
  }, [
    activeItem,
    collapsed,
    isCustomize,
    isFeed,
    isMarketplace,
    isUplink,
    measureIndicator,
    sources,
  ]);

  const slotCap = getMaxWidgets(tier, freeWidgetLimit);
  // The rail offers Uplink only to accounts that have not paid for it.
  const offerUplink = !!onNavigateToUplink && (offerUplinkProp ?? tier === "free");

  return (
    <aside
      ref={asideRef}
      onScrollCapture={scheduleIndicatorMeasure}
      className={clsx(
        "relative flex flex-col shrink-0 h-full overflow-hidden select-none ",
        collapsed ? "w-[48px]" : "w-[200px]",
      )}
    >
      {indicator && (
        <motion.span
          aria-hidden
          initial={false}
          style={{ width: indicator.width, height: indicator.height }}
          animate={{
            transform: `translate(${indicator.x}px, ${indicator.y}px)`,
          }}
          transition={controlTransition}
          className={clsx(
            "pointer-events-none absolute left-0 top-0 z-0 rounded-lg",
            indicator.marketplace ? "bg-accent/15" : "bg-accent/10",
          )}
        />
      )}
      {/* ── App destinations — Home + Customize above the sources,
          Claude-desktop style: the rail leads with where you GO, then
          lists what you FOLLOW. */}
      <NavGroup ariaLabel="App" heading="" collapsed={collapsed}>
        <NavItem
          icon={<Home size={15} />}
          label="Home"
          active={isFeed}
          collapsed={collapsed}
          onClick={onNavigateHome}
        />
        <NavItem
          icon={<SlidersHorizontal size={15} />}
          label="Settings"
          active={isCustomize}
          collapsed={collapsed}
          onClick={onNavigateToCustomize}
        />
        {/* Add-widget affordance rides with the app destinations —
            adding is something you DO, not something you follow. */}
        <SlotChip
          collapsed={collapsed}
          used={slotWidgetCount(sources.map((s) => s.id))}
          cap={slotCap}
          active={isMarketplace}
          onClick={onNavigateToMarketplace}
        />
        {offerUplink && onNavigateToUplink && (
          <NavItem
            icon={<Sparkles size={15} />}
            label="Uplink"
            tooltip="Scrollr Uplink"
            badge={trialEligible ? "14d free" : undefined}
            active={isUplink}
            collapsed={collapsed}
            onClick={onNavigateToUplink}
          />
        )}
      </NavGroup>

      {/* ── Sources ─────────────────────────────────────────────
          The user's enabled widgets and widgets in canonical
          order. Scrollable when long. */}
      <NavGroup
        ariaLabel="Widgets"
        heading="Widgets"
        collapsed={collapsed}
        className="flex-1 overflow-y-auto scrollbar-thin"
      >
        <AnimatePresence initial={false}>
          {sources.map((source) => (
            <motion.div
              key={source.id}
              layout="position"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={controlTransition}
            >
              <NavItem
                icon={<SourceGlyph source={source} />}
                label={source.name}
                active={activeItem === source.id}
                collapsed={collapsed}
                onClick={() => onSelectItem(source.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({ source, x: e.clientX, y: e.clientY });
                }}
                onTicker={source.onTicker}
                onToggleTicker={() => onToggleItemTicker(source)}
                accent={source.hex}
              />
            </motion.div>
          ))}
        </AnimatePresence>
        <WidgetsLoadState collapsed={collapsed} />
      </NavGroup>

      {/* ── Workspace ─────────────────────────────────────────── */}
      {/* ── Footer: account chip + collapse ─────────────────────
          Account-level destinations live behind one chip menu — Customize is
          a top-level rail item, and the sources own the rows. */}
      <div
        className={clsx(
          "shrink-0 py-2",
          collapsed
            ? "px-1 flex flex-col items-stretch gap-1"
            : "px-2 flex items-center gap-1",
        )}
      >
        <SidebarAccountMenu
          collapsed={collapsed}
          tier={tier}
          health={health}
          deliveryMode={deliveryMode}
          active={isAccount || isSupport || isUpdates || isStatus || (isUplink && !offerUplink)}
          onNavigateToAccount={onNavigateToAccount}
          onNavigateToUplink={onNavigateToUplink}
          onNavigateToCustomize={onNavigateToCustomize}
          onNavigateToMarketplace={onNavigateToMarketplace}
          onNavigateToStatus={onNavigateToStatus}
          onNavigateToReleases={onNavigateToReleases}
          onNavigateToSupport={onNavigateToSupport}
        />
      </div>

      {/* ── Source context menu (v1.1.2) ───────────────────────
          Everything you can do to a widget without leaving the rail:
          open, configure, ticker visibility, its catalog page, and
          remove. Actions resolve in the shell layer — the same paths
          the info page and ticker settings use. */}
      <OverflowMenu
        anchorPoint={menu && { x: menu.x, y: menu.y }}
        placement="bottom-start"
        onClose={() => setMenu(null)}
        items={
          menu
            ? [
                {
                  key: "open",
                  label: "Open",
                  icon: ArrowUpRight,
                  onSelect: () => onSelectItem(menu.source.id),
                },
                {
                  key: "move-up",
                  label: "Move up",
                  icon: ArrowUp,
                  disabled: sources[0]?.id === menu.source.id,
                  onSelect: () => onMoveItem(menu.source.id, "up"),
                },
                {
                  key: "move-down",
                  label: "Move down",
                  icon: ArrowDown,
                  disabled: sources.at(-1)?.id === menu.source.id,
                  onSelect: () => onMoveItem(menu.source.id, "down"),
                },
                {
                  key: "ticker",
                  label: menu.source.onTicker
                    ? "Hide from ticker"
                    : "Show on ticker",
                  icon: RadioTower,
                  onSelect: () => onToggleItemTicker(menu.source),
                },
                ...(isSingleChipWidget(menu.source.id)
                  ? [
                      {
                        key: "pin",
                        label: pinnedWidgetIds?.has(menu.source.id)
                          ? "Unpin from ticker"
                          : "Pin to ticker",
                        icon: Pin,
                        onSelect: () => onToggleItemPin(menu.source),
                      },
                    ]
                  : []),
                {
                  key: "info",
                  label: "Widget page",
                  icon: Info,
                  onSelect: () => onInfoItem(menu.source.id),
                },
                { key: "remove-divider", divider: true },
                {
                  key: "remove",
                  label: "Remove",
                  icon: Trash2,
                  destructive: true,
                  onSelect: () => onRemoveItem(menu.source),
                },
              ]
            : []
        }
      />
    </aside>
  );
});

export default Sidebar;

/**
 * Isolated leaf account menu holding the 5s `healthNow` timer so connection
 * age ticks never re-render `RootLayout`, `TopBar`, `<Outlet />`, or the
 * sidebar source list (`PERF-06`). Pauses while `document.hidden` and resyncs
 * immediately on `visibilitychange`.
 */
interface SidebarAccountMenuBaseProps {
  collapsed: boolean;
  tier: SubscriptionTier;
  active: boolean;
  onNavigateToAccount: () => void;
  onNavigateToCustomize: () => void;
  onNavigateToMarketplace: () => void;
  onNavigateToStatus: () => void;
  onNavigateToReleases: () => void;
  onNavigateToSupport: () => void;
  onNavigateToUplink?: () => void;
}

function SidebarAccountMenu(
  props: SidebarAccountMenuBaseProps & {
    health?: DeliveryHealth;
    deliveryMode: DeliveryMode;
  },
) {
  if (props.health) {
    return <SidebarAccountMenuContent {...props} health={props.health} />;
  }
  return <LiveSidebarAccountMenu {...props} />;
}

function LiveSidebarAccountMenu(
  props: SidebarAccountMenuBaseProps & {
    deliveryMode: DeliveryMode;
  },
) {
  const [healthNow, setHealthNow] = useState(() => Date.now());
  useEffect(() => {
    let id: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (id !== null) return;
      id = setInterval(() => setHealthNow(Date.now()), 5_000);
    };
    const stop = () => {
      if (id !== null) {
        clearInterval(id);
        id = null;
      }
    };
    const onVis = () => {
      if (document.hidden) {
        stop();
      } else {
        setHealthNow(Date.now());
        start();
      }
    };
    if (!document.hidden) start();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  const health = useDeliveryHealth({
    deliveryMode: props.deliveryMode,
    now: healthNow,
  });

  return <SidebarAccountMenuContent {...props} health={health} />;
}

function SidebarAccountMenuContent({
  collapsed,
  tier,
  health,
  active,
  onNavigateToAccount,
  onNavigateToCustomize,
  onNavigateToMarketplace,
  onNavigateToStatus,
  onNavigateToReleases,
  onNavigateToSupport,
  onNavigateToUplink,
}: SidebarAccountMenuBaseProps & {
  health: DeliveryHealth;
}) {

  return (
    <OverflowMenu
      placement={collapsed ? "right-end" : "top-start"}
      triggerLabel="Account & app"
      trigger={
        <AccountChip
          collapsed={collapsed}
          tierLabel={TIER_LABELS[tier]}
          health={health}
          active={active}
        />
      }
      items={[
        {
          key: "account",
          label: "Account",
          icon: UserCircle,
          onSelect: onNavigateToAccount,
        },
        ...(onNavigateToUplink
          ? [
              {
                key: "uplink",
                label: "Scrollr Uplink",
                icon: Sparkles,
                onSelect: onNavigateToUplink,
              },
            ]
          : []),
        {
          // "Settings" everywhere. The 2026-07 redesign folded the
          // Account and Updates routes into one settings surface and
          // renamed it, so the rail, this menu, and the page all
          // agree. (The URL is still /customize — renaming that
          // would break saved links and the cross-window navigate
          // channel for no user-visible gain.)
          key: "settings",
          label: "Settings",
          icon: SlidersHorizontal,
          onSelect: onNavigateToCustomize,
        },
        {
          key: "add-widget",
          label: "Add widget",
          icon: Plus,
          onSelect: onNavigateToMarketplace,
        },
        {
          // No hint: the live/degraded wording is already carried by
          // the status dot on the chip itself, and repeating it here
          // read as clutter.
          key: "status",
          label: "Status",
          icon: DELIVERY_STATE_META[health.state].icon,
          onSelect: onNavigateToStatus,
        },
        {
          key: "releases",
          label: "What's new",
          icon: Sparkles,
          onSelect: onNavigateToReleases,
        },
        {
          key: "app-divider",
          divider: true,
        },
        {
          key: "support",
          label: "Get help",
          icon: LifeBuoy,
          onSelect: onNavigateToSupport,
        },
      ]}
    />
  );
}

// ── Nav group ───────────────────────────────────────────────────
// A labeled section of nav items. Hides the heading when collapsed
// (a single-character label looks like a glyph). Groups separate by
// whitespace + headings alone — no divider hairlines on the frame.
// Sources is the only group that scrolls — the rest stay shrink-0 so
// they always sit at their natural size.

function NavGroup({
  ariaLabel,
  heading,
  collapsed,
  className,
  children,
}: {
  ariaLabel: string;
  heading: string;
  collapsed: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <nav
      aria-label={ariaLabel}
      className={clsx(
        "shrink-0 py-2 space-y-0.5",
        collapsed ? "px-1" : "px-2",
        className,
      )}
    >
      {!collapsed && heading && (
        <h2 className="px-2.5 mb-1 text-ui-section">{heading}</h2>
      )}
      {children}
    </nav>
  );
}

// ── Nav item ────────────────────────────────────────────────────

function NavItem({
  icon,
  label,
  active,
  collapsed,
  onClick,
  onContextMenu,
  onTicker,
  onToggleTicker,
  accent,
  badge,
  tooltip,
}: {
  icon: React.ReactNode;
  label: string;
  /** Small pill after the label, expanded rail only. */
  badge?: string;
  /** Collapsed-rail tooltip, when it should say more than the label. */
  tooltip?: string;
  active: boolean;
  collapsed?: boolean;
  onClick: () => void;
  /** Right-click handler — source rows open their context menu. */
  onContextMenu?: (e: React.MouseEvent) => void;
  /**
   * Whether this source has chips on the ticker. When given, the row
   * carries an "on air" mark: a dot in the source's colour when on, a
   * hollow one when off, so the whole list answers "what is on my bar"
   * at a glance. Hovering the row turns the mark into the toggle.
   */
  onTicker?: boolean;
  onToggleTicker?: () => void;
  accent?: string;
}) {
  const hasTicker = onTicker !== undefined && !!onToggleTicker;
  const tickerLabel = onTicker ? "On the ticker — click to hide" : "Off the ticker — click to show";
  return (
    <Tooltip content={collapsed ? (tooltip ?? label) : undefined} side="right">
      <div
        className={clsx(
          "group relative flex items-center w-full rounded-lg font-medium",
          collapsed ? "justify-center" : "",
          active ? "text-fg" : "text-fg-3 hover:text-fg-2 hover:bg-surface-hover",
        )}
      >
        <button
          onClick={onClick}
          onContextMenu={onContextMenu}
          data-sidebar-active={active}
          data-off-ticker={hasTicker && !onTicker ? "true" : undefined}
          aria-current={active ? "page" : undefined}
          aria-label={collapsed ? (tooltip ?? label) : undefined}
          className={clsx(
            "relative flex min-w-0 flex-1 items-center rounded-lg text-left",
            collapsed
              ? "justify-center py-1.5 px-0"
              : "gap-2.5 px-2.5 py-1.5 text-ui-body",
            // Off the ticker is the exception, so it is the state that
            // shows: the row recedes. On is the norm and looks normal.
            hasTicker && !onTicker && "opacity-50 saturate-50",
          )}
        >
          <span className="relative z-10 shrink-0 flex items-center justify-center w-5 h-5">
            {icon}
            {/* Collapsed: the mark rides the icon's corner. */}
            {hasTicker && collapsed && !onTicker && (
              // Collapsed rail, off the ticker: a small slash across the
              // icon's corner. Nothing is drawn when it is on -- the
              // normal state has no badge to compete with the icon.
              <span
                aria-hidden
                data-testid="ticker-mark"
                data-on="false"
                className="absolute -right-1.5 -bottom-1.5 flex h-3.5 w-3.5 items-center justify-center rounded-full border border-surface bg-surface-2 text-fg-3"
              >
                <EyeOff size={9} strokeWidth={2.25} />
              </span>
            )}
          </span>
          {!collapsed && (
            <span className="relative z-10 truncate">{label}</span>
          )}
          {!collapsed && badge && (
            <span className="relative z-10 ml-auto shrink-0 rounded-full bg-accent/15 px-1.5 py-px font-mono text-ui-chip font-bold text-accent uppercase">
              {badge}
            </span>
          )}
        </button>
        {hasTicker && !collapsed && (
          <Tooltip content={tickerLabel} side="right">
            <button
              type="button"
              role="switch"
              aria-checked={onTicker}
              aria-label={`${label}: ${tickerLabel}`}
              data-testid="ticker-toggle"
              data-on={onTicker}
              onClick={(e) => {
                e.stopPropagation();
                onToggleTicker?.();
              }}
              className={clsx(
                "relative z-10 mr-1.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md",
                "transition-opacity hover:bg-surface-2",
                // On: the affordance appears only when the row is hovered,
                // so a list where everything is on stays quiet. Off: it is
                // always there, because off is the thing worth noticing.
                onTicker && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
              )}
            >
              {/* An eye: open when the widget is on the bar, shut when it
                  is not. Reads as "visible / hidden" without a legend. */}
              {onTicker ? (
                <Eye size={13} strokeWidth={2} aria-hidden style={{ color: accent }} />
              ) : (
                <EyeOff size={13} strokeWidth={2} aria-hidden className="text-fg-3 group-hover:text-fg-2" />
              )}
            </button>
          </Tooltip>
        )}
      </div>
    </Tooltip>
  );
}

// ── Slot chip ───────────────────────────────────────────────────
// The single add-source affordance, doubling as the slot meter.
// Collapsed: a `+` with cap dots beneath (●●○ — only for small caps,
// dots don't scale past 6). Expanded: "+ Add source · 2/3". At cap
// it flips to the upgrade affordance; unlimited tiers get a plain +.
// Either way it lands on the catalog, which handles the upsell.

function SlotChip({
  collapsed,
  used,
  cap,
  active,
  onClick,
}: {
  collapsed: boolean;
  used: number;
  cap: number;
  active: boolean;
  onClick: () => void;
}) {
  const finite = Number.isFinite(cap);
  const atCap = finite && used >= cap;
  const showDots = collapsed && finite && cap <= 6;

  const label = !finite
    ? "Add a widget"
    : cap === 1
      ? atCap
        ? "Your 1 Free page is in use — get more pages"
        : "0 of 1 page on your bar used — add a widget"
      : atCap
        ? `All ${cap} pages on your bar used — get more pages`
        : `${used} of ${cap} pages on your bar used — add a widget`;

  return (
    <Tooltip content={collapsed ? label : undefined} side="right">
      <button
        onClick={onClick}
        data-sidebar-active={active}
        aria-current={active ? "page" : undefined}
        aria-label={label}
        className={clsx(
          "relative flex items-center w-full rounded-lg font-medium",
          collapsed
            ? "justify-center py-1.5 px-0"
            : "gap-2.5 px-2.5 py-1.5 text-ui-body",
          active
            ? "text-accent"
            : "text-accent/85 hover:bg-accent/10 hover:text-accent",
        )}
      >
        <span className="relative z-10 shrink-0 flex items-center justify-center w-5 h-5">
          <Plus size={15} strokeWidth={2.5} />
        </span>
        {/* Cap dots pinned to the bottom edge inside the padding, so
            the chip stays exactly NavItem-height. */}
        {showDots && (
          <span
            className="absolute bottom-[3px] left-1/2 -translate-x-1/2 z-10 flex items-center gap-[3px]"
            aria-hidden
          >
            {Array.from({ length: cap }, (_, i) => (
              <span
                key={i}
                className={clsx(
                  "w-1 h-1 rounded-full",
                  i < used ? "bg-accent/70" : "bg-edge-2",
                )}
              />
            ))}
          </span>
        )}
        {!collapsed && (
          <>
            <span className="relative z-10 truncate">
              {atCap ? "Get more pages" : "Add widget"}
            </span>
            {finite && (
              <span className="relative z-10 ml-auto shrink-0 text-ui-meta text-fg-4">
                {used}/{cap}
              </span>
            )}
          </>
        )}
      </button>
    </Tooltip>
  );
}

// ── Account chip ────────────────────────────────────────────────
// Footer trigger for the app-level menu. floating-ui injects ref +
// aria handlers via cloneElement,
// so this is a forwardRef-compatible button (same pattern as the
// other custom triggers). `active` marks that one of the menu's pages
// is currently open.

const AccountChip = forwardRef(function AccountChip(
  {
    collapsed,
    tierLabel,
    health,
    active,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & {
    collapsed: boolean;
    tierLabel: string;
    health: DeliveryHealth;
    active: boolean;
  },
  ref: Ref<HTMLButtonElement>,
) {
  const isOpen =
    props["aria-expanded"] === true || props["aria-expanded"] === "true";

  // Identity from the token claims — stable for the sidebar's
  // lifetime (it only renders authenticated). Claude-style two-line
  // chip: handle on top, plan caption beneath.
  //
  // Username first, then the email's local part, and only then the
  // display name: the handle is what the user identifies as here, and
  // a full name reads as too formal for a chip this size. Accounts
  // created via social sign-in may have no handle at all, hence the
  // chain rather than a single claim.
  const { name, email, username } = useMemo(() => getUserIdentity(), [tierLabel]);
  const displayName =
    username || email?.split("@")[0] || name || "Account";
  const initial = displayName.charAt(0).toUpperCase();
  const statusMeta = DELIVERY_STATE_META[health.state];
  const StatusIcon = statusMeta.icon;

  return (
    <button
      ref={ref}
      type="button"
      {...props}
      aria-label={`Account and app. Connection status: ${health.label}.`}
      aria-current={active ? "page" : undefined}
      className={clsx(
        "flex items-center rounded-lg min-w-0",
        collapsed
          ? "w-full justify-center py-1.5"
          : "flex-1 gap-2 px-1.5 py-1",
        active || isOpen
          ? "bg-surface-hover"
          : "hover:bg-surface-hover",
      )}
    >
      {/* Initial avatar */}
      <span
        className={clsx(
          "relative shrink-0 flex items-center justify-center rounded-full",
          "bg-accent/15 text-accent text-ui-chip font-semibold",
          collapsed ? "w-6 h-6" : "w-7 h-7",
        )}
      >
        {initial}
        <span
          aria-hidden
          className={clsx(
            "absolute -bottom-0.5 -right-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full border border-surface bg-surface",
            statusMeta.text,
          )}
        >
          <StatusIcon size={9} strokeWidth={2.5} />
        </span>
      </span>
      {!collapsed && (
        <>
          <span className="flex flex-col items-start min-w-0 leading-tight">
            <span className="w-full truncate text-left text-ui-body font-medium text-fg-2">
              {displayName}
            </span>
            <span className="w-full truncate text-left text-ui-meta text-fg-4">
              {tierLabel}
            </span>
          </span>
          <ChevronDown
            size={11}
            className="ml-auto shrink-0 text-fg-4"
            style={{
              transform: isOpen ? "rotate(180deg)" : "rotate(0deg)",
            }}
          />
        </>
      )}
    </button>
  );
});
