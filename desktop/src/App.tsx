import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { invoke } from "./lib/invoke";
import { setCrashReports } from "./lib/crashReports";
import { openExternal } from "./lib/openExternal";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTauriListener } from "./hooks/useTauriListener";
import { useDashboardCDC } from "./hooks/useDashboardCDC";
import { usePinnedSubjectsSync } from "./hooks/usePinnedSubjectsSync";
import { useSharedSSE } from "./hooks/useSharedSSE";
import { useProductActivity } from "./hooks/useProductActivity";
import { usePostHogActivity } from "./hooks/usePostHogActivity";
import { isPrimaryTicker } from "./lib/windowRole";
import { STARTER_EDGE_WIDGET, useFirstRunDefaultWidget, withStarterClock } from "./lib/firstRunDefaultWidget";
import { emit } from "@tauri-apps/api/event";
import { Menu, Submenu, CheckMenuItem, MenuItem, PredefinedMenuItem } from "@tauri-apps/api/menu";
import {
  DASHBOARD_SNAPSHOT_EVENT,
  dashboardQueryOptions,
  dashboardState,
  forgetAccountData,
  queryKeys,
} from "./api/queries";
import { onStoreChange, setStore } from "./lib/store";
import ScrollrTicker from "./components/ScrollrTicker";
import PagedBar from "./components/pages/PagedBar";
import TickerSurface from "./components/TickerSurface";
import { useTickerDisplay } from "./hooks/useTickerDisplay";
import EmptyBar from "./components/EmptyBar";
import { useToggleOnTicker } from "./hooks/useToggleOnTicker";
import { isOnTicker } from "./utils/tickerMembership";
import { pinTargetAt } from "./utils/pinTarget";
import type { PinTarget } from "./utils/pinTarget";
import {
  getValidToken,
  isAuthenticated as checkAuth,
  getTier,
  currentUserSub,
} from "./auth";
import {
  dataWidgetsApi,
  isWidgetTickerEnabled,
  toggleDataWidgetVisibility,
} from "./api/client";
import {
  loadPref,
  savePref,
  loadPrefs,
  savePrefs,
  togglePin,
  isPinned,
} from "./preferences";
import { currentEdgeRoom } from "./lib/edgeMeasure";
import { edgeCanHold, pinRefusal, gridHeaderPlan } from "./components/pages/edgeRule";
import type { SubscriptionTier } from "./auth";
import type { AppPreferences, TickerPosition } from "./preferences";
import { catalogItemById, getCatalogItems, sourceForWidget } from "./marketplace";
import { getAllWidgets } from "./widgets/registry";
import { useWidgetTickerData } from "./hooks/useWidgetTickerData";
import { useTheme } from "./hooks/useTheme";
import { useCatalog } from "./hooks/useCatalog";


// ── App (Ticker Window) ─────────────────────────────────────────

export default function App() {
  const queryClient = useQueryClient();

  // Keep the ticker's widget metadata in sync with the server catalog; falls
  // back to the bundled snapshot when offline.
  //
  // The version is used, not discarded. A catalog swap re-renders this
  // component, but `installedWidgetsMeta` below is memoised on [widgets]
  // alone — without the version in its deps it hands back the pre-refresh
  // names, colors and icons forever. This is the fourth instance of that
  // shape; __root.tsx, catalog.tsx and feed.tsx were the first three.
  const catalogVersion = useCatalog();

  // Auth + tier state (drives refetchInterval)
  const [authenticated, setAuthenticated] = useState(() => checkAuth());
  const [tier, setTier] = useState<SubscriptionTier>(() =>
    // getTier() decodes the stored JWT even when expired — gate on live auth
    // so an overnight-expired token starts at "free", not a stale paid tier.
    checkAuth() ? getTier() : "free",
  );

  // ── Dashboard data ──────────────────────────────────────────────
  // The main window is the primary fetcher and broadcasts via Tauri store.
  // The ticker reads from the store and only polls as a slow fallback
  // (5 min) in case the main window is closed or slow.

  // ── Dashboard data — fed by the main window via store broadcast ──
  // The main window is the single source of truth for dashboard polling.
  // This query has no refetchInterval; it only serves as the TanStack Query
  // cache holder so child components can useQuery(dashboardQueryOptions()).
  // Data arrives via: (1) store broadcast from main window, (2) CDC merge.
  const dashboardQuery = useQuery({
    ...dashboardQueryOptions(),
    refetchInterval: false,
  });
  const dashboard = dashboardQuery.data;
  const dashState = dashboardState(dashboardQuery);
  // Try again from the bar: this window refetches, and the main window (which
  // polls and broadcasts) is asked to as well.
  const retryDashboard = useCallback(() => {
    void dashboardQuery.refetch();
    void emit("dashboard-invalidate").catch(() => {});
  }, [dashboardQuery.refetch]);

  // ── CDC merge engine (processes SSE events into dashboard cache) ──
  useDashboardCDC();

  // ── Sync dashboard snapshots from main window via in-memory event ──
  // Cold-start offline cache still hydrates from `scrollr:dashboard` in
  // `dashboardQueryOptions().initialData`; live updates arrive via this
  // in-memory broadcast + local `useDashboardCDC()` without LazyStore disk
  // writes or `stableStringify` deep clones (SCROLLR-493).
  useTauriListener<unknown>(
    DASHBOARD_SNAPSHOT_EVENT,
    (event) => {
      if (event.payload) {
        queryClient.setQueryData(queryKeys.dashboard, event.payload);
      }
    },
    [queryClient],
  );

  // Derive widgets and active tabs from query data
  const widgets = useMemo(
    () => dashboard?.widgets ?? [],
    [dashboard?.widgets],
  );

  // ── First-run default widget (SCROLLR-246) ──────────────────────────
  //
  // A fresh account's first signed-in bar shows NPR + Stocks pages with the
  // Clock on the edge instead of the "no sources yet" CTA below (SCROLLR-283).
  // `awaitingDefaultWidget` is computed the same way in every window from the
  // same broadcast dashboard, so the CTA stays suppressed everywhere while the
  // add is decided/in flight; the hook (lib/firstRunDefaultWidget.ts) only runs
  // the network call in the owning window, and stops suppressing on failure.
  // On success, refetch here and tell the main window to do the same: its
  // next CDC merge would otherwise re-broadcast a copy without the widgets.
  // The Clock (a local utility) is enabled here, only after the server's NPR +
  // Stocks landed. A fresh install's prefs carry the Clock already
  // (preferences.ts), so a failed start can still leave one; the "no sources"
  // step therefore shows beside it (SCROLLR-448).
  const awaitingDefaultWidget = useFirstRunDefaultWidget(
    authenticated,
    dashboard,
    (applied) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.dashboard });
      void emit("dashboard-invalidate").catch(() => {});
      if (!applied) return;
      const next = withStarterClock(prefsRef.current);
      if (next !== prefsRef.current) {
        setPrefs(next);
        savePrefs(next);
      }
    },
  );

  const widgetTabs = useMemo(() => {
    if (widgets.length === 0) {
      // Signed-out users (including demo mode, VITE_DEMO, which runs
      // signed-out against a no-auth local bridge) get the finance + sports
      // demo tabs so the public-feed teaser renders on the ticker.
      // Signed-in users with zero widgets deliberately get an empty tab
      // list so the ticker renders its inline "no sources yet" CTA instead
      // of pretending to have data the user never opted into.
      return authenticated
        ? []
        : loadPref("activeFeedTabs", ["finance", "sports"]);
    }
    return widgets
      .filter((ch) => ch.enabled && isWidgetTickerEnabled(ch))
      .map((ch) => ch.widget_type);
  }, [widgets, authenticated]);

  // Visual metadata for installed widgets — used by the ticker's
  // "installed but nothing ticker-enabled" empty CTA so it can render
  // one quick-link chip per installed widget. We join the dashboard's
  // `widgets` (which gives us the truthy install state) with the
  // build-time widget registry (which gives us the display name, icon,
  // and brand hex). Memoized to keep referential equality stable across
  // renders that don't change the widget set.
  const installedWidgetsMeta = useMemo(() => {
    if (widgets.length === 0) return [];
    // Resolve each enabled widget row to its WIDGET display (name/icon/hex)
    // from the flat catalog, so split widgets show as "MLB"/"Stocks" — not
    // the coarse "Sports"/"Finance" source they read from.
    const metaById = new Map(getCatalogItems().map((it) => [it.id, it]));
    return widgets
      .filter((ch) => ch.enabled)
      .map((ch) => metaById.get(ch.widget_type))
      .filter((m): m is NonNullable<typeof m> => Boolean(m))
      .map((m) => ({
        id: m.id,
        name: m.name,
        hex: m.hex,
        icon: m.icon,
      }));
  }, [widgets, catalogVersion]);

  // Persist active tabs when they change (primary ticker only — CONS-6)
  useEffect(() => {
    if (!isPrimaryTicker()) return;
    if (widgets.length > 0) {
      savePref("activeFeedTabs", widgetTabs);
    }
  }, [widgetTabs, widgets.length]);

  const widgetsRef = useRef(widgets);
  widgetsRef.current = widgets;

  // The ticker window has no hover chrome. Every action lives in the
  // right-click menu and the system tray; the hover toolbar that used to
  // sit on the right edge was the thing users found rather than the menu,
  // and it duplicated three of the menu's items.


  // Settings preferences
  const [prefs, setPrefs] = useState<AppPreferences>(loadPrefs);

  // Record the pin set for this window's fallback dashboard fetch. No
  // refetch here: the main window polls and broadcasts.
  usePinnedSubjectsSync(prefs.widgets.pins, false);

  // Mirror the Data & privacy switch into both Sentry clients.
  useEffect(() => {
    setCrashReports(prefs.privacy.sendCrashReports);
  }, [prefs.privacy.sendCrashReports]);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  const activeTabs = useMemo(
    () => [...widgetTabs, ...prefs.widgets.widgetsOnTicker],
    [widgetTabs, prefs.widgets.widgetsOnTicker],
  );

  const measuredWidgetIds = useMemo(
    () => [...new Set([...widgetTabs, ...prefs.widgets.widgetsOnTicker.filter((id) => prefs.widgets.enabledWidgets.includes(id))])],
    [prefs.widgets.enabledWidgets, prefs.widgets.widgetsOnTicker, widgetTabs],
  );
  const resolveMeasuredCategory = useCallback(
    (id: string) => catalogItemById(id)?.category ?? sourceForWidget(id),
    [catalogVersion],
  );
  const postHogCategories = useMemo(
    () =>
      [...new Set(measuredWidgetIds.map(resolveMeasuredCategory))]
        .map((category) =>
          category === "finance"
            ? "markets"
            : category === "rss"
              ? "news"
              : category === "utility"
                ? "utilities"
                : category,
        )
        .filter(
          (
            category,
          ): category is import("./api/client").ProductActivityCategory =>
            typeof category === "string" &&
            ["sports", "markets", "news", "utilities"].includes(category),
        ),
    [measuredWidgetIds, resolveMeasuredCategory],
  );
  useProductActivity({
    authenticated,
    optedIn: prefs.privacy.shareProductAnalytics,
    widgetIds: measuredWidgetIds,
    resolveCategory: resolveMeasuredCategory,
  });
  usePostHogActivity({
    authenticated,
    enabled: prefs.privacy.postHogAnalyticsDecision === "enabled",
    tickerShown: prefs.ticker.showTicker,
    categories: postHogCategories,
  });

  // Delivery mode. The SSE connection is process-wide and this component
  // renders once per ticker window, so the hook elects a single owner and
  // no-ops start/stop everywhere else (lib/windowRole.ts).
  const { deliveryMode, startSSE, stopSSE } = useSharedSSE({
    tickerShown: prefs.ticker.showTicker,
  });

  const authenticatedRef = useRef(authenticated);
  authenticatedRef.current = authenticated;
  const tierRef = useRef<SubscriptionTier>(tier);
  tierRef.current = tier;
  const accountRef = useRef(currentUserSub());
  // ── Initial auth + tier resolve ───────────────────────────────
  // Real-time is universal: the server dropped the Ultimate-only gate
  // on /events with the widget-slot redesign (8e9f0f9, 2026-06-30) —
  // monetization is the slot count, not delivery. Every authenticated
  // tier streams; polling is only the reconnect fallback.
  //
  // Opening the stream is `useSharedSSE`'s own mount election, not this
  // effect's job: this component runs once per ticker window, and a start
  // from each of them is a start per monitor.

  useEffect(() => {
    if (!isPrimaryTicker()) return;
    async function init() {
      // Attempt silent token refresh to determine the real tier (primary ticker only — CONS-6)
      const token = await getValidToken();
      const resolvedTier = token ? getTier() : "free";
      setTier(resolvedTier);
      tierRef.current = resolvedTier;

      if (token && !authenticatedRef.current) {
        setAuthenticated(true);
      }
    }

    init();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Auth sync from app window ──────────────────────────────────
  // When the user logs in/out via the app window, auth tokens change
  // in the store. onStoreChange fires here so we can react.

  useEffect(() => {
    return onStoreChange("scrollr:auth", () => {
      const wasAuth = authenticatedRef.current;
      const isAuth = checkAuth();
      setAuthenticated(isAuth);

      // Signed out, or another account: nothing of the previous one may
      // stay on this bar (SCROLLR-470). A token refresh keeps the account.
      // The main window fetches and broadcasts the next account's dashboard;
      // this window only empties its own copy and waits for it (D3-3).
      const account = currentUserSub();
      const accountChanged = account !== accountRef.current;
      if (accountChanged) {
        accountRef.current = account;
        void forgetAccountData(queryClient, { ticker: true });
      }

      if (!isAuth && wasAuth) {
        // Just logged out — tear down SSE, reset to free tier
        stopSSE();
        setTier("free");
        tierRef.current = "free";
        if (!accountChanged) queryClient.invalidateQueries({ queryKey: queryKeys.dashboard });
        return;
      }

      if (isAuth) {
        // Re-read tier on every auth store change (login OR token refresh).
        // A forced refresh after subscription change writes new roles to the JWT.
        const newTier = getTier();
        setTier(newTier);
        tierRef.current = newTier;

        if (!wasAuth) {
          // Fresh login — invalidate dashboard and open the stream.
          // Tier no longer affects delivery (real-time is universal).
          if (!accountChanged) queryClient.invalidateQueries({ queryKey: queryKeys.dashboard });
          startSSE();
        }
      }
    });
  }, [startSSE, stopSSE, queryClient]);

  // ── Cross-window prefs sync ─────────────────────────────────

  useEffect(() => {
    return onStoreChange<AppPreferences>("scrollr:settings", (next) => {
      if (!next) return;

      setPrefs(next);
    });
  }, []);

  const { display, error: displayError } = useTickerDisplay(prefs);
  const filled = display.mode !== "docked";
  const exitFill = useCallback(() => {
    if (!display.monitor) return;
    const p = prefsRef.current;
    const updated = { ...p, window: { ...p.window, tickerDisplays: {
      ...p.window.tickerDisplays, [display.monitor]: { mode: "docked" as const, readingSize: display.readingSize },
    } } };
    setPrefs(updated);
    savePrefs(updated);
  }, [display.monitor, display.readingSize]);

  // ── Theme + UI scale (shared hook) ────────────────────────────
  // The ticker window uses its own `tickerScale` so resizing the
  // ticker chips doesn't change the main app and vice versa.
  useTheme({
    shellId: "desktop-shell",
    themeFamily: prefs.appearance.themeFamily,
    themeMode: prefs.appearance.themeMode,
    uiScale: filled ? 100 : prefs.appearance.tickerScale,
    highContrast: prefs.appearance.highContrast,
  });

  // ── Broadcast delivery mode to app window (primary ticker only — CONS-6) ──

  useEffect(() => {
    if (!isPrimaryTicker()) return;
    savePref("deliveryMode", deliveryMode);
  }, [deliveryMode]);

  // The tray's "Show ticker" checkmark mirrors the pref. Only the primary
  // ticker issues this process-wide IPC (CONS-6).
  useEffect(() => {
    if (!isPrimaryTicker()) return;
    invoke("sync_tray_ticker", { shown: prefs.ticker.showTicker }).catch(
      () => {},
    );
  }, [prefs.ticker.showTicker]);

  // ── Chip click → open external URL (or fall back to app) ───────

  const handleChipClick = useCallback(
    (widgetType: string, _itemId: string | number, url?: string) => {
      if (url) {
        // Try to open the URL in the system browser. If the shell IPC
        // rejects (e.g. capability not granted, malformed URL), fall
        // back to opening the desktop app so the user always gets SOME
        // observable response to the click — earlier behavior silently
        // logged to console where the user couldn't see it.
        openExternal(url)
          .catch((err) => {
            console.error("[Scrollr] Failed to open external URL:", err);
            // Fallback: bring the main app window forward.
            savePref("activeItem", widgetType);
            invoke("show_app_window").catch(() => {});
          });
        return;
      }
      // No URL provided (widget chip, missing data) — open the desktop
      // app on the relevant widget page.
      savePref("activeItem", widgetType);
      invoke("show_app_window").catch(() => {});
    },
    [],
  );

  // ── Empty-ticker CTAs → open the main window on a specific route ──
  //
  // Both empty-ticker states (no widgets installed; widgets installed
  // but none ticker-enabled) need to navigate the main window to a
  // specific route and bring it forward. We use the existing
  // cross-window `scrollr:navigate` store key (already listened to in
  // __root.tsx around line 497) so the main window picks up the route
  // hint, navigates there, and clears the key — then we bring the main
  // window forward via the existing `show_app_window` Tauri command.
  const navigateMainWindow = useCallback((path: string) => {
    setStore("scrollr:navigate", path);
    invoke("show_app_window").catch(() => {});
  }, []);

  /** Sourceless state: nothing installed → open the Catalog. */
  const handleAddSources = useCallback(() => {
    navigateMainWindow("/catalog");
  }, [navigateMainWindow]);

  /**
   * Installed-but-ticker-off state: open a specific widget's feed —
   * the show-on-ticker toggle lives in the widget's own bar now.
   * Used by the per-widget quick-link chips.
   */
  const handleOpenWidget = useCallback(
    (widgetId: string) => {
      navigateMainWindow(`/widget/${widgetId}`);
    },
    [navigateMainWindow],
  );

  // Presence (SCROLLR-210): tell the Rust reporter which catalog widgets
  // this screen is showing. Per ticker window on purpose — each screen is
  // its own line in the check-in. Rust decides whether anything is sent
  // (consent, auth, build); this only names widget ids.
  const reportDisplayedWidgets = useCallback((widgets: string[]) => {
    void invoke("report_screen_state", { widgets }).catch(() => {});
  }, []);

  // ── DataWidgetRow quick-toggle (for context menu) ────────────────────

  // ── Unified row-selector handlers (for tray submenus) ──────────
  // Both feed.tsx and the tray menu now use the same mental model
  // ("Where should this source live? Off / Row 1 / 2 / 3"), so these
  // handlers mirror the row-change logic in routes/feed.tsx exactly.
  // See preferences.ts §"Unified ticker row selector helpers".

  // One toggle for both kinds of widget, shared with the main window's
  // sidebar so the two surfaces cannot drift (utils/tickerMembership).
  const toggleOnTicker = useToggleOnTicker({
    getPrefs: () => prefsRef.current,
    persistPrefs: (next) => {
      setPrefs(next);
      savePrefs(next);
    },
  });

  // ── Widget pin toggle (hover icon on consolidated chip) ─────────

  const pinRoom = useCallback(() => {
    if (!filled) return currentEdgeRoom();
    const bar = document.querySelector<HTMLElement>("[data-pages]");
    if (!bar) return null;
    const grid = bar.hasAttribute("data-display-grid");
    if (grid) return gridHeaderPlan(parseFloat(getComputedStyle(bar).width), Number(bar.dataset.headerUtilities) || 0, activeTabs).room;
    return { bar: bar.clientWidth, util: bar.querySelector<HTMLElement>("[data-edge-utils]")?.offsetWidth ?? 0 };
  }, [filled, activeTabs]);

  /**
   * Pin or unpin one subject, from the ticker's own right-click menu.
   *
   * Refuses rather than evicts when the side is full (REL-239): `togglePin`
   * hands back the same object, so nothing is written and nothing moves.
   * The menu item is already disabled in that case; this is the guard for
   * the path that does not go through the menu.
   */
  const handleTogglePin = useCallback((pin: PinTarget) => {
    setPrefs((prev) => {
      const updated = togglePin(prev, { ...pin, side: "right" }, edgeCanHold(pinRoom()));
      if (updated === prev) return prev;
      savePrefs(updated);
      return updated;
    });
  }, [pinRoom]);

  // ── Ticker position toggle ─────────────────────────────────────

  const handleTogglePosition = useCallback(() => {
    const next: TickerPosition =
      prefsRef.current.window.tickerPosition === "top" ? "bottom" : "top";
    const updated = {
      ...prefsRef.current,
      window: { ...prefsRef.current.window, tickerPosition: next },
    };
    setPrefs(updated);
    savePrefs(updated);

  }, []);

  // ── Toggle ticker visibility ─────────────────────────────────

  const handleToggleTicker = useCallback((forceHide?: boolean) => {
    const next = forceHide === undefined ? !prefsRef.current.ticker.showTicker : !forceHide;
    const updated = {
      ...prefsRef.current,
      ticker: { ...prefsRef.current.ticker, showTicker: next },
    };
    setPrefs(updated);
    savePrefs(updated);
  }, []);

  // ── System tray "Show ticker" → toggle via prefs ───────────────
  // Only the primary ticker window may act on it. Every ticker window
  // hears this broadcast, and each flips the shared pref from its own
  // cache — with two bars open the second read the pre-write value and
  // flipped it straight back, so the tray click did nothing.
  useTauriListener("toggle-ticker", () => {
    if (isPrimaryTicker()) handleToggleTicker();
  });

  const handleToggleWindowPin = useCallback(() => {
    const next = !prefsRef.current.window.pinned;
    const updated = {
      ...prefsRef.current,
      window: { ...prefsRef.current.window, pinned: next },
    };
    setPrefs(updated);
    savePrefs(updated);
  }, []);

  // The pager at the bar's left end (SCROLLR-301): one click from the bar, as in Settings › Ticker.
  const handleTogglePageControls = useCallback(() => {
    const updated = {
      ...prefsRef.current,
      ticker: { ...prefsRef.current.ticker, pageControls: !prefsRef.current.ticker.pageControls },
    };
    setPrefs(updated);
    savePrefs(updated);
  }, []);

  // ── Right-click → native context menu ──────────────────────────

  useEffect(() => {
    async function onContextMenu(e: MouseEvent) {
      e.preventDefault();

      const items: (Submenu | CheckMenuItem | MenuItem | PredefinedMenuItem)[] = [];
      const chs = widgetsRef.current;

      // ── Pin the subject under the cursor ─────────────────────────
      //
      // This is where the pin control lives now (REL-239). It used to be
      // a hover icon on the chip itself, which meant a control on a
      // moving target on a bar you are meant to glance at -- and it
      // could only ever say "pin this WIDGET", because a hover icon has
      // no room to say which of the widget's items you meant.
      //
      // The chip under the cursor carries its subject on the wrapper, so
      // the menu can name the actual thing: "Pin Yankees", not "Pin MLB".
      const target = pinTargetAt(e.target);
      if (target) {
        const pinned = isPinned(prefsRef.current, target.widget, target.subject);
        // The refusal is one line and names what fills the edge
        // (SCROLLR-284); a native menu has no toast, so the item says it.
        const refusal = pinned
          ? null
          : pinRefusal(prefsRef.current.widgets.pins, target, pinRoom());
        items.push(
          await MenuItem.new({
            // Refuse, never evict: a full zone says so instead of
            // silently dropping something the user parked there.
            text: pinned
              ? `Unpin ${target.label}`
              : (refusal ?? `Pin ${target.label}`),
            enabled: !refusal,
            action: () => handleTogglePin(target),
          }),
        );
        items.push(await PredefinedMenuItem.new({ item: "Separator" }));
      }

      if (filled) items.push(await MenuItem.new({ text: "Exit full display", action: exitFill }));
      // Open Scrollr — most common action, top of menu
      items.push(
        await MenuItem.new({
          text: "Open Scrollr",
          action: () => {
            invoke("show_app_window").catch(() => {});
          },
        }),
      );

      items.push(await PredefinedMenuItem.new({ item: "Separator" }));

      // Per-source ticker toggles. One checkable item per widget: on the
      // ticker or not. This was a submenu of [Off, Row 1, Row 2, …] when
      // the ticker had multiple rows.

      // Widgets submenu — one unified row-picker list. The widget/slot model
      // has no coarse "widgets": server-backed data widgets (sports_nfl,
      // finance_stocks, …) and local widgets (clock, weather, …) sit together,
      // each labeled by its catalog name.
      const widgetSubmenus: CheckMenuItem[] = [];

      // Data widgets — the user's enabled widgets, labeled by their catalog
      // name ("NFL", "Stocks", "BBC News"), not the raw widget_type.
      const metaById = new Map(getCatalogItems().map((it) => [it.id, it]));
      for (const ch of chs) {
        const label =
          metaById.get(ch.widget_type)?.name ??
          `${ch.widget_type.charAt(0).toUpperCase()}${ch.widget_type.slice(1)}`;
        widgetSubmenus.push(
          await CheckMenuItem.new({
            text: label,
            // The same answer the sidebar gives: enabled AND ticker_enabled.
            checked: isOnTicker(prefsRef.current, chs, ch.widget_type),
            action: () => void toggleOnTicker(ch.widget_type),
          }),
        );
      }

      // Local widgets (clock, weather, …) — same row-picker pattern, over the
      // ones the user actually added.
      //
      // This used to iterate the whole renderer registry, which asks "does
      // this build ship the widget" when the question is "did the user add
      // it". A fresh install enables only `clock`, so the tray offered rows
      // for the other five — and picking one routes through
      // a handler that writes widgetsOnTicker but never enabledWidgets. activeTabs is widgetTabs + widgetsOnTicker, so
      // the chip really renders (sysmon needs no config to produce data)
      // while every slot count reads enabledWidgets.length — including the
      // one useAddWidget reports to the server. A widget on the ticker that
      // no cap can see.
      //
      // The widgetsOnTicker term keeps any pre-existing orphan listed, so it
      // stays removable rather than stranding its chip.
      const wp = prefsRef.current.widgets;
      for (const widget of getAllWidgets().filter(
        (mf) =>
          wp.enabledWidgets.includes(mf.id) ||
          wp.widgetsOnTicker.includes(mf.id),
      )) {
        widgetSubmenus.push(
          await CheckMenuItem.new({
            text: widget.name,
            checked: isOnTicker(prefsRef.current, chs, widget.id),
            action: () => void toggleOnTicker(widget.id),
          }),
        );
      }

      if (widgetSubmenus.length > 0) {
        items.push(
          await Submenu.new({ text: "Widgets", items: widgetSubmenus }),
        );
      }

      items.push(await PredefinedMenuItem.new({ item: "Separator" }));

      // Always on top -- the WINDOW staying above others. Named for what it
      // does, because "pin" already means parking a widget at the edge of
      // the bar, and one word for two features is where the confusion
      // started.
      items.push(
        await CheckMenuItem.new({
          text: "Always on Top",
          checked: prefsRef.current.window.pinned,
          action: handleToggleWindowPin,
        }),
      );

      // Pages only, like the Settings row: the band's hover keypad (SCROLLR-301, SCROLLR-303).
      if (prefsRef.current.ticker.scrollMode === "pages") {
        items.push(
          await CheckMenuItem.new({
            text: "Page controls",
            checked: prefsRef.current.ticker.pageControls,
            action: handleTogglePageControls,
          }),
        );
      }

      // Customize Ticker — the Ticker page of Settings, not the default
      // (Appearance) page it used to land on.
      items.push(
        await MenuItem.new({
          text: "Customize Ticker",
          action: () => navigateMainWindow("/customize?page=ticker"),
        }),
      );

      // Position submenu (Top / Bottom)
      const currentPos = prefsRef.current.window.tickerPosition ?? "top";
      items.push(
        await Submenu.new({
          text: "Position",
          items: [
            await CheckMenuItem.new({
              text: "Top",
              checked: currentPos === "top",
              action: () => {
                if (currentPos !== "top") handleTogglePosition();
              },
            }),
            await CheckMenuItem.new({
              text: "Bottom",
              checked: currentPos === "bottom",
              action: () => {
                if (currentPos !== "bottom") handleTogglePosition();
              },
            }),
          ],
        }),
      );

      items.push(await PredefinedMenuItem.new({ item: "Separator" }));

      // Same words and shape as the tray and the settings row: a checked
      // "Show ticker". Unchecking it hides the bar; the tray brings it back.
      items.push(
        await CheckMenuItem.new({
          text: "Show ticker",
          checked: prefsRef.current.ticker.showTicker,
          action: () => handleToggleTicker(),
        }),
      );

      // Quit
      items.push(
        await MenuItem.new({
          text: "Quit",
          action: () => {
            invoke("quit_app").catch(() => {});
          },
        }),
      );

      const menu = await Menu.new({ items });
      await menu.popup().catch(() => {});
    }
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, [toggleOnTicker, handleTogglePosition, navigateMainWindow, handleTogglePin, handleTogglePageControls, filled, exitFill, pinRoom]);

  // ── Widget ticker data (local polling for clock/weather/sysmon) ──
  // Only while this window's bar is drawn (the same gate as the render below):
  // the hook sits above that gate, so without this a hidden clock re-rendered
  // App every second and System Monitor kept its 2 s IPC poll (SCROLLR-407).
  const showTicker = prefs.ticker.showTicker;
  const barShown = showTicker && !display.suspended;
  const widgetData = useWidgetTickerData(prefs.widgets, prefs.appearance.units, barShown);

  // ── Render ─────────────────────────────────────────────────────

  return (
    <div id="desktop-shell">
      {barShown && (
        <TickerSurface display={display} error={displayError} onExit={exitFill} onSettings={() => navigateMainWindow("/customize?page=ticker")}>
          {(fillHeight) => <>
          {(() => {
            // Empty-state CTAs, both gated on "the ticker would otherwise
            // render nothing":
            //   - Sourceless:   signed in, ZERO installed widgets.
            //                   CTA -> Browse catalog.
            //   - InstalledOff: signed in, has installed widgets, but
            //                   nothing would render for ANY reason —
            //                   widgets off, nothing picked yet (Finance
            //                   on but no symbols), offseason, etc. The
            //                   "has no chips" gate lives in the ticker
            //                   itself; this just says "if you have
            //                   nothing, here's the recovery UI".
            //                   CTA -> per-widget chips.
            //
            // `awaitingDefaultWidget` additionally suppresses Sourceless
            // for an eligible fresh account (SCROLLR-246): the moment we
            // know we're about to (or already are) offering the NPR
            // default, showing "no sources yet" first would be a flash of
            // the wrong empty state, not a real one.
            //
            // Both need a dashboard (SCROLLR-406): while it loads the bar
            // says nothing, and if it could not load at all it says that
            // and offers a retry. A failed refresh keeps the last data.
            const hasAnyPinnedWidget = prefs.widgets.pins.length > 0;
            const showFailedCTA = dashState === "failed";
            const isLoading = dashState === "pending";
            const sourceless =
              dashState === "ready" &&
              authenticated &&
              widgets.length === 0 &&
              !awaitingDefaultWidget;
            const showInstalledOffCTA =
              dashState === "ready" &&
              authenticated &&
              installedWidgetsMeta.length > 0 &&
              !hasAnyPinnedWidget;
            const showSignedOutEmptyCTA = dashState === "ready" && !authenticated;
            const openAppForSignIn = () => {
              void invoke("show_app_window").catch(() => {});
            };
            // Widget pages (SCROLLR-272), the default. They get the same
            // empty states as the chips bar (SCROLLR-274); utilities and
            // pins sit on the fixed edge zone (SCROLLR-273), and a docked
            // bar keeps its edge beside the message (PagedBar).
            if (display.mode === "grid" || prefs.ticker.scrollMode === "pages") {
              const emptyKind = showFailedCTA
                ? "failed"
                : sourceless
                  ? "sourceless"
                  : showInstalledOffCTA
                    ? "installedOff"
                    : isLoading
                      ? "loading"
                      : showSignedOutEmptyCTA
                        ? "signedOut"
                        : null;
              return (
                <PagedBar
                  key={`${display.mode}:${display.pageLeader}:${fillHeight !== undefined}`}
                  fillHeight={fillHeight}
                  independent={filled}
                  pageLeader={display.pageLeader}
                  empty={
                    emptyKind && (
                      <EmptyBar
                        pages
                        fillHeight={fillHeight}
                        kind={emptyKind}
                        installedWidgets={installedWidgetsMeta}
                        onAddSources={handleAddSources}
                        onOpenWidget={handleOpenWidget}
                        onRetry={retryDashboard}
                        onSignIn={openAppForSignIn}
                      />
                    )
                  }
                  dashboard={dashboard ?? null}
                  activeTabs={activeTabs}
                  widgetData={widgetData}
                  pins={prefs.widgets.pins}
                  onChipClick={handleChipClick}
                  onDisplayedWidgetsChange={reportDisplayedWidgets}
                  pageControls={prefs.ticker.pageControls}
                />
              );
            }
            return (
              <ScrollrTicker
                dashboard={dashboard ?? null}
                activeTabs={activeTabs}
                widgetData={widgetData}
                onChipClick={handleChipClick}
                pins={prefs.widgets.pins}
                speed={prefs.ticker.tickerSpeed}
                fitPins={filled}
                onHover={filled ? "keep" : prefs.ticker.onHover}
                widgetDisplay={prefs.widgetDisplay}
                // The rail has no page block to put the step beside, so it
                // replaces a tape that holds the starter Clock at most (and
                // the Timer that older installs split off it, preferences.ts);
                // a utility the user added or a pin is a bar they chose.
                showSourcelessCTA={
                  sourceless &&
                  !hasAnyPinnedWidget &&
                  prefs.widgets.widgetsOnTicker.every((id) => id === STARTER_EDGE_WIDGET || id === "timer")
                }
                onAddSources={handleAddSources}
                showFailedCTA={showFailedCTA}
                onRetry={retryDashboard}
                isLoading={isLoading}
                showSignedOutEmptyCTA={showSignedOutEmptyCTA}
                onSignIn={openAppForSignIn}
                showInstalledOffCTA={showInstalledOffCTA}
                installedWidgets={installedWidgetsMeta}
                onOpenWidget={handleOpenWidget}
                onDisplayedWidgetsChange={reportDisplayedWidgets}
              />
            );
          })()}
        </>}
        </TickerSurface>
      )}
    </div>
  );
}
