/**
 * Root layout route — the persistent app shell.
 *
 * Renders TopBar + Sidebar + content <Outlet />. On Windows/Linux the
 * window is frameless and the TopBar doubles as the title bar (drag
 * region + inline window controls).
 * Single navigation paradigm via the labeled Sidebar component.
 */
import {
  createRootRouteWithContext,
  Outlet,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { applyPinToggle } from "../hooks/usePinSubject";
import {
  enable as enableAutostart,
  disable as disableAutostart,
  isEnabled as isAutostartEnabled,
} from "@tauri-apps/plugin-autostart";
import { getVersion } from "@tauri-apps/api/app";
import { useUpdateGate } from "../hooks/useUpdateGate";
import { UpdateRequiredOverlay } from "../components/UpdateRequiredOverlay";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { emit } from "@tauri-apps/api/event";
import clsx from "clsx";
import { Toaster, toast } from "sonner";
import { AnimatePresence } from "motion/react";
// Note: sonner CSS is imported in src/app-main.tsx so it ships in the
// entry bundle. Importing it here would put it in this route's
// code-split chunk, causing toasts to appear unstyled until the chunk
// CSS arrives (the original "unstyled until first Undo click" bug).

// Shell components
import { IS_MACOS } from "../components/WindowControls";
import Sidebar from "../components/Sidebar";
import FoundingDowngradeModal from "../components/FoundingDowngradeModal";
import { billableWidgets } from "../components/SlotMeter";
import { resolveFreeWidgetLimit } from "../tierLimits";
import { shouldRetryQuery } from "../query";
import {
  BarChassisProvider,
  BarChassisSlot,
} from "../components/widget-bar/BarChassis";
import ConnectionBanner from "../components/ConnectionBanner";
import TopBar from "../components/TopBar";
import SigningInOverlay from "../components/SigningInOverlay";

// Onboarding
import AuthGate from "../components/onboarding/AuthGate";

// Registries
import { getAllDataWidgets } from "../datawidgets/registry";
import {
  canonicalOrder, catalogItemById, catalogWidgets, isFreeSlotWidget, isUtilityWidget,
  slotWidgetCount, widgetLogoUrl,
} from "../marketplace";
import { API_BASE, DEMO } from "../config";
import { getAllWidgets } from "../widgets/registry";
import { useGitHubAutoPick } from "../widgets/github/useAutoPick";

// Data
import {
  catchUpAfterReconnect,
  DASHBOARD_SNAPSHOT_EVENT,
  dashboardState,
  dashboardToSave,
} from "../api/queries";

// Preferences
import {
  loadPref,
  savePref,
  loadPrefs,
  disableWidget,
  savePrefs,
  reconcileSidebarOrder,
  resolveThemeMode,
  takePendingRemovalNotice,
  REMOVED_WIDGETS_MESSAGE,
} from "../preferences";
import type { AppPreferences } from "../preferences";
import { showTipOnce, TIP_IDS } from "../lib/tips";
import { applyAutostartDefault } from "../lib/autostartDefault";
import { applyPagesIntro } from "../lib/pagesIntro";
import { hydrateProductAnalyticsConsent } from "../lib/productAnalyticsConsent";

// Types
import type { DataWidgetRow, FoundingEntitlement, PlanCohort, SubscriptionInfo } from "../api/client";
import type { SubscriptionTier } from "../auth";
import type { DashboardResponse } from "../types";
import type { UserPreferences } from "../types/api.generated";

// Hooks
import { useTheme } from "../hooks/useTheme";
import { useCatalog } from "../hooks/useCatalog";
import { useAuthState } from "../hooks/useAuthState";
import { useRemoveWidget } from "../hooks/useRemoveWidget";
import { isCDCMergedDashboard, useDashboardCDC } from "../hooks/useDashboardCDC";
import { usePinnedSubjectsSync } from "../hooks/usePinnedSubjectsSync";
import { useEdgeMeasures } from "../lib/edgeMeasure";
import { useSharedSSE } from "../hooks/useSharedSSE";
import { useTauriListener } from "../hooks/useTauriListener";
import { useNavHistory } from "../hooks/useNavHistory";
import { useStartupUpdateCheck } from "../hooks/useStartupUpdateCheck";
import {
  claimFoundingSlot,
  dataWidgetsApi,
  fetchSubscription,
  getPostHogAnalyticsConsent,
  ApiError,
} from "../api/client";
import { useToggleOnTicker } from "../hooks/useToggleOnTicker";
import { isOnTicker } from "../utils/tickerMembership";
import { queryKeys } from "../api/queries";
import { getValidToken } from "../auth";
import { expectedTier, isEntitlementEvent, tokenGrantsExpectedTier, upgradeWatchActive, uplinkState } from "../lib/upgrade";

// CDC
import { useShellDashboard, useShellWidgetPolling } from "../hooks/useShellPolling";

// Shell context
import { ShellContext, ShellDataContext } from "../shell-context";
import { PageIdentityProvider } from "../components/layout/page-context";
import RouteTransition from "../components/layout/RouteTransition";

// Store
import { onStoreChange, setStore, removeStore } from "../lib/store";
import { invoke } from "../lib/invoke";
import { setCrashReports } from "../sentry";

/** One ticker window per chosen-and-attached monitor; Rust resolves an
 *  empty list to the primary; a missing dedicated display is suspended. */
const syncTickerWindows = (monitors: string[], displays: AppPreferences["window"]["tickerDisplays"]) =>
  invoke("sync_ticker_windows", { monitors, displays }).catch((err) =>
    console.error("[Scrollr] sync_ticker_windows failed:", err),
  );

// ── Route context ────────────────────────────────────────────────

interface RouterContext {
  queryClient: QueryClient;
}

export const Route = createRootRouteWithContext<RouterContext>()({
  component: RootLayout,
});

// ── URL helpers ─────────────────────────────────────────────────

function parseRoute(pathname: string) {
  const [kind, itemId] = pathname.split("/").filter(Boolean);

  // Data and utility widgets share one route shape (`/widget/$id`), so the
  // path cannot tell them apart — only the id can. This used to be two
  // branches keyed on `/channel/` vs `/widget/`; the `/channel/` prefix has
  // not existed since the unification deleted the redirect shims, so the
  // data branch was unreachable and every widget page reported itself as a
  // utility. Ask the catalog instead.
  const widgetId = (kind === "widget" && itemId) || "";
  const isUtility = widgetId !== "" && isUtilityWidget(widgetId);

  // Every named route must be listed here: anything unlisted falls
  // through to the isFeed default and lights up the sidebar's Home row.
  const isFeed =
    widgetId === "" &&
    !["catalog", "customize", "account", "support", "status", "updates", "uplink"].includes(
      kind ?? "",
    );

  return {
    activeItem:
      widgetId || (kind === "customize" || kind === "account" ? kind : ""),
    isDataWidget: widgetId !== "" && !isUtility,
    isWidget: isUtility,
    isFeed,
    isCustomize: kind === "customize",
    isAccount: kind === "account",
    isUpdates: kind === "updates",
    isMarketplace: kind === "catalog",
    isSupport: kind === "support",
    isStatus: kind === "status",
    isUplink: kind === "uplink",
  };
}

/**
 * The surfaces SectionNav switches between. They share one transition
 * key so moving among them doesn't remount RouteTransition's motion
 * wrapper — no enter animation, so it feels like the App/Ticker swap
 * (which is instant only because both are /customize and the pathname
 * never changes) rather than a page load. Any route outside this set
 * still gets the normal transition.
 */
const SECTION_PATHS = ["/feed", "/customize", "/account", "/updates"];

// ── Status banners ──────────────────────────────────────────────

const BANNER_TONES = {
  warn: { bar: "bg-warn/10 border-warn/20", text: "text-warn", cta: "text-warn" },
  info: { bar: "bg-info/10 border-info/20", text: "text-info", cta: "text-info" },
  error: { bar: "bg-error/10 border-error/20", text: "text-error", cta: "text-error" },
} as const;

function BillingBanner({
  tone,
  cta,
  onCta,
  onDismiss,
  children,
}: {
  tone: keyof typeof BANNER_TONES;
  cta: string;
  onCta: () => void;
  onDismiss?: () => void;
  children: React.ReactNode;
}) {
  const t = BANNER_TONES[tone];
  return (
    <div className={clsx("flex items-center justify-between px-4 py-2 border-b shrink-0", t.bar)}>
      <span className={clsx("text-xs", t.text)}>{children}</span>
      <div className="flex items-center gap-2 shrink-0 ml-4">
        <button
          onClick={onCta}
          className={clsx("text-xs font-medium hover:text-fg ", t.cta)}
        >
          {cta}
        </button>
        {onDismiss && (
          <button
            onClick={onDismiss}
            className="text-xs text-fg-4 hover:text-fg-3 "
            aria-label="Dismiss"
          >
            Dismiss
          </button>
        )}
      </div>
    </div>
  );
}

// The legacy dashboard view omits these wire fields. Saved snapshots and
// older servers may genuinely lack them.
type PlanPreferences = DashboardResponse["preferences"] &
  Partial<Pick<UserPreferences, "plan_cohort" | "free_widget_limit">>;

type WidgetSelection = Awaited<ReturnType<typeof dataWidgetsApi.keep>>;

function refreshPlanQueries(
  client: QueryClient,
  entitlement: FoundingEntitlement | WidgetSelection,
) {
  // Cancel pre-write requests before merging the confirmed changes. A
  // claim doesn't refresh the widget list, especially on a cold start.
  const keys = [queryKeys.dashboard, queryKeys.userOverview];
  for (const queryKey of keys) void client.cancelQueries({ queryKey });
  const updatedAt = client.getQueryState(queryKeys.dashboard)?.dataUpdatedAt;
  const { plan_cohort, free_widget_limit } = entitlement;
  client.setQueryData<DashboardResponse>(queryKeys.dashboard, (old) => {
    if (!old) return undefined;
    const preferences = old.preferences && { ...old.preferences, plan_cohort, free_widget_limit };
    const widgets = "kept" in entitlement ? old.widgets?.map((row) => {
      if (entitlement.disabled.includes(row.widget_type)) return { ...row, enabled: false };
      if (entitlement.kept.includes(row.widget_type)) return { ...row, enabled: true };
      return row;
    }) : old.widgets;
    return { ...old, preferences, widgets };
  }, { updatedAt });
  for (const queryKey of keys) void client.invalidateQueries({ queryKey });
}

/** Never hold up the shell. Only defer the picker so a newly claimed
 *  Founding member isn't asked to switch off widgets they can keep. */
export function useFoundingClaim(authenticated: boolean) {
  const client = useQueryClient();
  // undefined while pending, null when the best-effort claim failed.
  const [claimedEntitlement, setClaimedEntitlement] = useState<FoundingEntitlement | null>();
  useEffect(() => {
    if (!authenticated) {
      setClaimedEntitlement(undefined);
      return;
    }
    let cancelled = false;
    async function claim(attempt = 0) {
      let result;
      try {
        result = await claimFoundingSlot();
      } catch (error) {
        if (cancelled) return;
        const timedOut = error instanceof ApiError && error.status === 408;
        if (attempt === 0 && (timedOut || shouldRetryQuery(attempt, error))) {
          timer = window.setTimeout(() => void claim(1), 1000);
          return;
        }
      }
      if (cancelled) return;
      const cached = client.getQueryData<{ preferences?: PlanPreferences }>(queryKeys.dashboard);
      if (result && (cached?.preferences?.plan_cohort !== result.plan_cohort ||
          cached?.preferences?.free_widget_limit !== result.free_widget_limit)) {
        refreshPlanQueries(client, result);
      }
      setClaimedEntitlement(result ?? null);
    }
    // Defer the POST past StrictMode's setup/cleanup replay.
    let timer = window.setTimeout(() => void claim(), 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [authenticated, client]);
  return { claimedEntitlement, settled: claimedEntitlement !== undefined, setClaimedEntitlement };
}

export function useFoundingPlan(
  authenticated: boolean,
  tier: SubscriptionTier,
  dashboardQuery: { data?: DashboardResponse; dataUpdatedAt: number },
  enabledWidgets: string[],
  catalogVersion: string,
) {
  const { claimedEntitlement, settled, setClaimedEntitlement } = useFoundingClaim(authenticated);
  const { data, dataUpdatedAt } = dashboardQuery;
  const accountPrefs: PlanPreferences | undefined = authenticated ? data?.preferences : undefined;
  const entitlement = authenticated ? claimedEntitlement ?? accountPrefs : undefined;
  const cohort = entitlement?.plan_cohort;
  const planCohort: PlanCohort | undefined =
    cohort === "founding_1000" || cohort === "standard_v2" ? cohort : undefined;
  const freeWidgetLimit = resolveFreeWidgetLimit(planCohort, entitlement?.free_widget_limit);
  // Require an explicit server-supplied plan_cohort before opening the
  // downgrade picker so legacy servers (or fixtures without cohort fields)
  // never trigger a modal against a server that lacks /users/me/widgets/keep.
  const canChoose = authenticated && tier === "free" && settled && !!accountPrefs && !!planCohort && dataUpdatedAt > 0;
  const activeWidgets = useMemo(() => {
    if (!canChoose) return null;
    const server = billableWidgets(data?.widgets ?? []);
    if (server.length + slotWidgetCount(enabledWidgets) <= freeWidgetLimit) return null;
    const local = enabledWidgets.filter((id) => !isFreeSlotWidget(id)).map((id) => ({
      id,
      name: catalogWidgets().find((entry) => entry.id === id)?.name || id,
      category: "Utilities",
    }));
    return [...server, ...local];
  }, [canChoose, data?.widgets, enabledWidgets, freeWidgetLimit, catalogVersion]);

  return { planCohort, freeWidgetLimit, activeWidgets, setClaimedEntitlement };
}

/** Mounted only while the same set of enabled widgets is over budget. */
export function DowngradePrompt({
  activeWidgets, planCohort, freeWidgetLimit, prefs, onPrefsChange, onEntitlementChange, onResubscribe,
}: {
  activeWidgets: ReturnType<typeof billableWidgets>;
  planCohort: PlanCohort;
  freeWidgetLimit: number;
  prefs: AppPreferences;
  onPrefsChange: (next: AppPreferences) => void;
  onEntitlementChange: (entitlement: FoundingEntitlement) => void;
  onResubscribe: () => void;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState(true);
  const keep = useMutation({
    mutationFn: async (ids: string[]): Promise<WidgetSelection> => {
      const local = new Set(prefs.widgets.enabledWidgets);
      const keptServerIds = ids.filter((id) => !local.has(id));
      if (keptServerIds.length) return dataWidgetsApi.keep(keptServerIds);

      // /keep requires a nonempty server selection. Local-only choices
      // leave all counted server rows switched off, with their config intact.
      const disabled = activeWidgets.map((w) => w.id).filter((id) => !local.has(id));
      let mutated = false;
      try {
        for (const id of disabled) {
          await dataWidgetsApi.update(id, { enabled: false });
          mutated = true;
        }
      } catch (err) {
        // Refresh cached dashboard state only if an earlier disable landed on
        // the server before this failure.
        if (mutated) void client.invalidateQueries({ queryKey: queryKeys.dashboard });
        throw err;
      }
      return { kept: [], disabled, plan_cohort: planCohort, free_widget_limit: freeWidgetLimit };
    },
    // Even offline, surface a failed save so the dialog stays dismissible.
    networkMode: "always",
    onSuccess: (result, ids) => {
      // Commit local changes only after the server accepted the selection.
      const next = prefs.widgets.enabledWidgets.reduce(
        (current, id) => ids.includes(id) || isFreeSlotWidget(id) ? current : disableWidget(current, id),
        prefs,
      );
      if (next !== prefs) onPrefsChange(next);
      onEntitlementChange({ plan_cohort: result.plan_cohort, free_widget_limit: result.free_widget_limit });
      refreshPlanQueries(client, result);
      toast.success("Your widget selection is saved.");
    },
  });

  if (keep.isSuccess) return null;
  if (!open) {
    return (
      <BillingBanner tone="warn" cta="Choose widgets" onCta={() => setOpen(true)}>
        Free includes {freeWidgetLimit} active widget{freeWidgetLimit === 1 ? "" : "s"}. Choose which to keep.
      </BillingBanner>
    );
  }
  const dismiss = () => {
    keep.reset();
    setOpen(false);
  };
  return (
    <FoundingDowngradeModal
      open
      activeWidgets={activeWidgets}
      planCohort={planCohort}
      freeWidgetLimit={freeWidgetLimit}
      busy={keep.isPending}
      error={keep.isError ? "Couldn’t save your selection. Please try again." : null}
      onConfirmKeep={(ids) => keep.mutate(ids)}
      onClose={dismiss}
      onResubscribe={() => {
        dismiss();
        onResubscribe();
      }}
    />
  );
}

// ── Root Layout ─────────────────────────────────────────────────

function RootLayout() {
  const location = useLocation();
  const navigate = useNavigate();
  const navHistory = useNavHistory();
  const route = useMemo(() => parseRoute(location.pathname), [location.pathname]);

  // Sidebar collapse lives here, not in Sidebar: the toggle button sits
  // in the TopBar (left of Back), so the two components that need this
  // state are siblings and it has to be owned by their parent.
  //
  // Collapsed is the default — with a slot-capped source list the
  // expanded rail is mostly void — and the choice persists.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() =>
    loadPref("sidebarCollapsed", true),
  );
  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      savePref("sidebarCollapsed", next);
      return next;
    });
  }, []);

  // Sync with the server-authoritative widget catalog. Renders from the
  // bundled snapshot first, then re-renders if the server's differs — so a
  // widget added server-side appears without a desktop release.
  //
  // The version is used, not discarded: a catalog swap re-renders this
  // component, but `sidebarSources` is memoised and would hand back its
  // cached list unless the version is in its deps.
  const catalogVersion = useCatalog();

  // ── Preferences (declared before dashboard poll so `showTicker` gates background polling) ──
  const [prefs, setPrefs] = useState<AppPreferences>(loadPrefs);
  const [autostartOn, setAutostartOn] = useState(false);
  const enabledWidgets = prefs.widgets.enabledWidgets;

  // ── Auth (must be before dashboard query — tier drives refetchInterval) ──
  const auth = useAuthState();

  // ── Dashboard data (TanStack Query) ─────────────────────────
  const dashboardQuery = useShellDashboard(auth.tier, prefs.ticker.showTicker);
  const dashboard = dashboardQuery.data;
  const { planCohort, freeWidgetLimit, activeWidgets, setClaimedEntitlement } = useFoundingPlan(
    auth.authenticated, auth.tier, dashboardQuery, enabledWidgets, catalogVersion,
  );
  const dashState = dashboardState(dashboardQuery);
  // Data on screen, last refresh failed: the data stays (SCROLLR-448), and
  // the banner below says how old it is. Hidden by Dismiss until it recovers.
  const refreshFailed = dashState === "ready" && dashboardQuery.isError;
  const [refreshBannerDismissed, setRefreshBannerDismissed] = useState(false);
  useEffect(() => {
    if (!dashboardQuery.isError) setRefreshBannerDismissed(false);
  }, [dashboardQuery.isError]);
  const retryDashboard = useCallback(() => void dashboardQuery.refetch(), [dashboardQuery.refetch]);

  // ── CDC merge engine (processes SSE events into dashboard cache) ──
  useDashboardCDC();

  // ── Broadcast HTTP/mutation dashboard snapshots to ticker windows ──
  // Never echo local SSE CDC merges back through disk-backed LazyStore
  // (SCROLLR-493): every ticker window already merges the same `sse-event`
  // locally. Fresh HTTP polls / optimistic widget mutations broadcast over an
  // in-memory Tauri event immediately, and persist the offline cold-start
  // snapshot to `scrollr.json` at most once per 60s (or when widgets change).
  const lastDashboardDiskSaveRef = useRef(0);
  const lastSavedWidgetsKeyRef = useRef<string | null>(null);
  useEffect(() => {
    lastDashboardDiskSaveRef.current = 0;
    lastSavedWidgetsKeyRef.current = null;
  }, [auth.authenticated]);
  useEffect(() => {
    if (!dashboard || isCDCMergedDashboard(dashboard)) return;
    const snapshot = dashboardToSave(dashboard);
    void emit(DASHBOARD_SNAPSHOT_EVENT, snapshot).catch(() => {});

    const now = Date.now();
    const widgetsKey = (dashboard.widgets ?? [])
      .map((w) => `${w.widget_type}:${w.enabled ? 1 : 0}:${w.ticker_enabled ? 1 : 0}`)
      .join(",");
    if (
      now - lastDashboardDiskSaveRef.current >= 60_000 ||
      widgetsKey !== lastSavedWidgetsKeyRef.current
    ) {
      lastDashboardDiskSaveRef.current = now;
      lastSavedWidgetsKeyRef.current = widgetsKey;
      setStore("scrollr:dashboard", snapshot);
    }
  }, [dashboard]);

  const widgets: DataWidgetRow[] = useMemo(() => dashboard?.widgets ?? [], [dashboard]);

  // ── Manifests ───────────────────────────────────────────────
  const allDataWidgetManifests = useMemo(() => getAllDataWidgets(), []);
  const allWidgets = useMemo(() => getAllWidgets(), []);

  // Pins are local, but the server needs them to guarantee a row per
  // pinned subject, so they ride along on the dashboard request.
  usePinnedSubjectsSync(prefs.widgets.pins);
  // The pin rule is width: which ticker bars exist, and how wide (SCROLLR-284).
  useEdgeMeasures();

  const [appVersion, setAppVersion] = useState("");
  useEffect(() => {
    getVersion().then(setAppVersion).catch(() => {});
  }, []);

  // Silent update check on startup — toasts only if a real update is
  // available. Always on (REL-206): nobody wants to *not* be told, and
  // Customize → Updates has the manual check for the impatient.
  useStartupUpdateCheck({ appVersion });

  // Mandatory-update gate: unlike the toast above, this one can't be
  // dismissed or disabled. When the API's /app/min-version says this
  // build is too old for the current backend (breaking deploy), the
  // whole shell is covered until the update installs. Fails open on
  // any fetch/parse error — see useUpdateGate.
  const updateGate = useUpdateGate(appVersion);

  // Mirror the Data & privacy switch into both Sentry clients.
  useEffect(() => {
    setCrashReports(prefs.privacy.sendCrashReports);
  }, [prefs.privacy.sendCrashReports]);

  // Persist helper shared by the tip-firing effects, the shell
  // context, and the TopBar ticker toggle.
  const persistPrefs = useCallback((next: AppPreferences) => {
    setPrefs(next);
    savePrefs(next);
  }, []);

  // ── One-time upgrade notice: removed widgets (SCROLLR-240) ──
  // `loadPrefs()` (the useState initializer above) strips any retired
  // widget id/pin it finds in the saved store on every launch, and
  // records the FIRST time it did so in `prefs.tipsShown`.
  // `takePendingRemovalNotice()` tells us whether THIS load was that
  // first time, so the toast fires exactly once, ever, per install.
  useEffect(() => {
    if (takePendingRemovalNotice()) {
      toast.message(REMOVED_WIDGETS_MESSAGE, { duration: 8_000 });
    }
    // Runs once on mount only — the flag is consumed immediately.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── First-run discovery tip: right-click the ticker ─────────
  // Surfaces the ticker context menu (widgets, widgets, position,
  // "Customize Ticker") to users who would never know it exists.
  // Fires exactly once per install, gated on `prefs.tipsShown`. We
  // delay 4 seconds to let the wizard close and the dashboard paint
  // first — the toast is meant to be a gentle nudge, not a greeting.
  useEffect(() => {
    if (!auth.authenticated) return;
    if (!prefs.ticker.showTicker) return;
    if (prefs.tipsShown.includes(TIP_IDS.TICKER_RIGHT_CLICK)) return;
    const t = setTimeout(() => {
      showTipOnce(TIP_IDS.TICKER_RIGHT_CLICK, prefs, persistPrefs, {
        title: "Tip: right-click the ticker",
        description:
          "Quick controls for widgets, position, and Customize Ticker.",
        duration: 7_000,
      });
    }, 4_000);
    return () => clearTimeout(t);
    // We only want this to fire once per session at most. The deps
    // are intentionally narrow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.authenticated, prefs.ticker.showTicker]);

  // ── First-run discovery tip: tray still running on close ────
  // Triggered when the user clicks the title-bar X for the first
  // time. Tauri's default behavior on this app is "hide, don't quit"
  // — the tray icon keeps running. New users assume X = quit (most
  // apps do), so when they realise the ticker is still on top they
  // panic. This tip explicitly tells them where to find the app
  // again.
  //
  // We listen for the close-requested event AND fire the tip BEFORE
  // hiding so the toast lingers in the user's last frame of the
  // window. It also nudges them to use the tray icon next time.
  useEffect(() => {
    if (!auth.authenticated) return;
    if (prefs.tipsShown.includes(TIP_IDS.TRAY_STILL_RUNNING)) return;
    const win = getCurrentWindow();
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    win
      .onCloseRequested(() => {
        showTipOnce(TIP_IDS.TRAY_STILL_RUNNING, prefs, persistPrefs, {
          title: "Scrollr is still running",
          description:
            "Click the tray icon (top of your screen) to bring the app back.",
          duration: 8_000,
        });
        // Don't preventDefault — let Tauri's hide-on-close behavior
        // run as configured. The toast appears, the window hides;
        // next time the user reopens, the toast is gone but the
        // tipsShown flag is set so it never fires again.
      })
      .then((u) => {
        if (cancelled) {
          u();
        } else {
          unlisten = u;
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.authenticated, prefs.tipsShown.length]);

  // The ticker window normally owns the SSE connection; this hook makes the
  // main window take it over when there is no ticker window at all, and
  // gives every window the live status either way (hooks/useSharedSSE.ts).
  // After a reconnect it refetches the dashboard: this window owns the poll
  // every ticker window reads, and events missed while the stream was down
  // are not replayed (RC-4).
  const { deliveryMode } = useSharedSSE({
    tickerShown: prefs.ticker.showTicker,
    onReconnect: () => catchUpAfterReconnect(retryDashboard),
  });
  const [billingBannerDismissed, setBillingBannerDismissed] = useState(false);

  // ── App / auth state ────────────────────────────────────────
  // The wizard was removed in the IA refactor (2026-05-09). New
  // users land directly on /feed which renders an empty hero card.
  // Demo mode (VITE_DEMO=1) bypasses the Logto auth wall so a live demo
  // runs signed-out against the no-auth bridge. Strictly dev-only.
  //
  // `sessionExpired` holds the shell open. Without it the banner below is
  // unreachable code: it renders inside `showApp`, but the only things that
  // set `sessionExpired` also set `authenticated` false, which swaps the
  // whole shell for the full-screen gate in the same commit. A session that
  // dies mid-use should be recoverable where the user is standing — banner,
  // one "Sign in", back to work — not by throwing their view away. A fresh
  // install (never authenticated, never expired) still gets the gate.
  const showAuthGate = !auth.authenticated && !auth.sessionExpired && !DEMO;
  const showApp = auth.authenticated || auth.sessionExpired || DEMO;

  // SSE status tracking lives in `useSharedSSE` above: `sse-status` is a
  // broadcast, so every window keeps the same "connected → sse, anything
  // else → polling" reading it had here. The 5s connection-health tick is
  // isolated inside `SidebarAccountMenu` so it never re-renders RootLayout
  // or `<Outlet />` (PERF-06).

  // ── Tray navigation (e.g. "Report a Bug" menu item) ────────
  useTauriListener<string>("navigate-to", (event) => {
    if (event.payload) {
      navigate({ to: event.payload });
    }
  });

  // ── Desktop presence (SCROLLR-210) ──────────────────────────
  // The reporter lives in Rust (one per process, survives this window
  // closing to the tray). It needs the API base once, and it reads auth
  // and the usage-analytics consent from the store on every check-in,
  // so nothing else is pushed from here. Demo builds never report.
  useEffect(() => {
    void invoke("configure_presence", { apiBase: API_BASE, enabled: !DEMO }).catch(
      (err) => console.error("[Scrollr] configure_presence failed:", err),
    );
  }, []);
  // Rust cannot refresh a Logto token; when the stored one has expired it
  // asks this window, which persists the fresh token for the next tick.
  // Pass the refused token payload so `FORCED_REFRESH_FLOOR_MS` is respected
  // (`M-P1-18`).
  useTauriListener<string | null>("presence-auth-expired", (event) => {
    const refused = typeof event.payload === "string" && event.payload.length > 0 ? event.payload : undefined;
    void getValidToken(true, refused).catch(() => {});
  });

  const queryClient = useQueryClient();

  // Shell-level weather, GitHub and Uptime polling (SCROLLR-308, SCROLLR-312,
  // RC-2): the bar has to move whichever page is open. Same keys as the
  // widget pages' observers, so the two never double-fetch.
  useShellWidgetPolling(prefs, auth.authenticated);

  // Zero setup (SCROLLR-312): nothing tracked, your active repos go on the bar.
  useGitHubAutoPick(prefs, enabledWidgets.includes("github"), auth.authenticated, persistPrefs);

  // ── Subscription info — fetched for billing UI in Account tab + banner ──
  const [subscriptionInfo, setSubscriptionInfo] = useState<SubscriptionInfo | null>(null);
  const lastSubFetchAtRef = useRef(0);

  // Resolves true when this window's token carries the tier the
  // subscription grants, false when it could not get there (offline, or the
  // token refresh failed): callers must not act as if Unlimited is on.
  const refreshSubscription = useCallback(async (): Promise<boolean> => {
    if (!auth.authenticated) {
      lastSubFetchAtRef.current = 0;
      setSubscriptionInfo(null);
      return false;
    }
    try {
      const sub = await fetchSubscription();
      lastSubFetchAtRef.current = Date.now();
      setSubscriptionInfo(sub);

      // Super users get their tier from the Logto role, not from Stripe.
      // Skip mismatch detection — they have no subscription to compare against.
      if (auth.tier === "super_user") return true;

      // Detect tier mismatch: the JWT may still carry stale roles after a
      // subscription change.  Force a token refresh so the new Logto roles
      // propagate to the JWT, which updates tier / SSE / enforcement.
      const expected = expectedTier(sub);
      if (auth.tier !== expected) {
        // force refresh — writes new auth to store. Null (failed) or a token
        // that still carries the old roles is not the new tier: report
        // failure; the focus/poll checks try again.
        const token = await getValidToken(true);
        auth.refreshTier();          // re-read tier from the fresh JWT
        if (!tokenGrantsExpectedTier(token, sub)) return false;
        void queryClient.invalidateQueries({ queryKey: queryKeys.userOverview });
        if (auth.tier === "free" && expected !== "free") {
          toast.success(sub.status === "trialing"
            ? "Scrollr Uplink is on. Add as many widgets as you like."
            : "Thanks for upgrading. Scrollr Uplink is on.");
        }
      }
      return true;
    } catch {
      // Keep the last known subscription state on transient offline/5xx/429
      // failures instead of blanking valid billing info (RES-M15).
      return false;
    }
  }, [auth.authenticated, auth.tier, auth.refreshTier, queryClient]);

  // Core pushes an `entitlement` event when a purchase, cancellation or
  // trial changes this account's access (v1.9.0): re-check now, not at the
  // next 5-minute poll.
  useTauriListener<unknown>("sse-event", (event) => {
    if (auth.authenticated && isEntitlementEvent(event.payload)) void refreshSubscription();
  });

  // Fetch on auth change + periodic refresh every 5 minutes (paused while hidden)
  useEffect(() => {
    void refreshSubscription();
    if (!auth.authenticated) return;
    const id = setInterval(() => {
      if (document.hidden) return;
      void refreshSubscription();
    }, 5 * 60 * 1000);
    return () => clearInterval(id);
  }, [auth.authenticated, refreshSubscription]);

  // Also refresh when window gains focus, throttled to at most once per 5 min (RES-M15).
  // For half an hour after Upgrade opened a checkout, every return to the
  // app checks (5 s apart), so a purchase unlocks the moment they come back.
  useEffect(() => {
    const onFocus = () => {
      if (!auth.authenticated) return;
      const throttle = upgradeWatchActive() ? 5_000 : 5 * 60 * 1000;
      if (Date.now() - lastSubFetchAtRef.current < throttle) return;
      void refreshSubscription();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [auth.authenticated, refreshSubscription]);

  // Apply theme + UI scale
  useTheme({
    shellId: "app-shell",
    themeFamily: prefs.appearance.themeFamily,
    themeMode: prefs.appearance.themeMode,
    uiScale: prefs.appearance.uiScale,
    highContrast: prefs.appearance.highContrast,
  });

  // ── Auth sync — refresh tier on dashboard load ──────────────
  useEffect(() => {
    auth.syncAuthFromDashboard(dashboard);
  }, [dashboard]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Cross-window sync ───────────────────────────────────────
  // Delivery mode is now synced via the direct sse-status Tauri listener above.
  useEffect(() => {
    const unsub1 = onStoreChange<AppPreferences>("scrollr:settings", (val) => {
      if (val) setPrefs(val);
    });
    // Cross-window navigation requests (e.g. ticker context menu →
    // "Customize Ticker"). `href`, not `to`: the path may carry a query
    // ("/customize?page=ticker") and the route's validateSearch reads it.
    const unsub2 = onStoreChange<string>("scrollr:navigate", (path) => {
      if (path) {
        navigate({ href: path });
        // Clear the key so it can be triggered again
        removeStore("scrollr:navigate");
      }
    });
    return () => { unsub1(); unsub2(); };
  }, [navigate]);

  // ── Ticker windows: one per chosen monitor ──────────────────
  // The MAIN window owns this call, not the tickers: there is exactly
  // one main window and it outlives every ticker, whereas each ticker
  // would otherwise fire the sync on the same store change — including
  // the ticker the sync is about to destroy. Runs once at launch to
  // recreate the saved set, then whenever the pref changes. Rust
  // resolves an empty list to the primary monitor.
  const tickerMonitorsKey = JSON.stringify([prefs.window.tickerMonitors, prefs.window.tickerDisplays]);
  useEffect(() => {
    syncTickerWindows(prefs.window.tickerMonitors, prefs.window.tickerDisplays);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tickerMonitorsKey]);
  // A monitor came or went (Rust polls, and Windows gets WM_DISPLAYCHANGE):
  // the pref is unchanged but which of its screens are attached is not.
  // Same owner, same call — Rust drops the vanished screen's window,
  // gives a returning one its bar back, and suspends missing dedicated displays.
  useTauriListener("monitors-changed", () => syncTickerWindows(prefs.window.tickerMonitors, prefs.window.tickerDisplays));
  // The ticker just applied the first-run default widget (SCROLLR-257).
  useTauriListener("dashboard-invalidate", () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.dashboard });
  });

  // New install: start with the computer by default (SCROLLR-263). Main
  // window only, once per process; then read back the real plugin state.
  useEffect(() => {
    applyAutostartDefault(prefs, persistPrefs, () =>
      navigate({ to: "/customize", search: { page: "startup" } }),
    )
      .catch((err) => console.error("[Scrollr] Autostart default failed:", err))
      .then(() => isAutostartEnabled().then(setAutostartOn))
      .catch(() => {});
    // Mount only: the marker is consumed once and the prefs are the loaded ones.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Existing users move from Continuous to Pages once, with a notice
  // (SCROLLR-288). Main window only, once per process.
  useEffect(() => {
    applyPagesIntro(prefs, persistPrefs, () =>
      navigate({ to: "/customize", search: { page: "ticker" } }),
    ).catch((err) => console.error("[Scrollr] Pages intro failed:", err));
    // Mount only: the marker is consumed once and the prefs are the loaded ones.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Navigation handlers ─────────────────────────────────────

  const handleNavigateToFeed = useCallback(() => navigate({ to: "/feed" }), [navigate]);
  // "What's new" kept its inviting label in the account menu, but the
  // release notes now live under Updates rather than on their own page.
  const handleNavigateToReleases = useCallback(
    () => navigate({ to: "/customize", search: { page: "updates" } }),
    [navigate],
  );
  const handleNavigateToStatus = useCallback(() => navigate({ to: "/status" }), [navigate]);
  const handleNavigateToCustomize = useCallback(
    () => navigate({ to: "/customize", search: { page: "appearance" } }),
    [navigate],
  );
  const handleNavigateToAccount = useCallback(
    () => navigate({ to: "/customize", search: { page: "profile" } }),
    [navigate],
  );
  const handleNavigateToMarketplace = useCallback(() => navigate({ to: "/catalog" }), [navigate]);
  const handleNavigateToSupport = useCallback(() => navigate({ to: "/support" }), [navigate]);
  const handleNavigateToUplink = useCallback(() => navigate({ to: "/uplink" }), [navigate]);

  // Both kinds resolve to the same route now, so the id is all we need —
  // this used to branch to /channel/$type vs /widget/$id.
  const handleSelectPinned = useCallback(
    (id: string) => {
      navigate({ to: "/widget/$id", params: { id } });
    },
    [navigate],
  );

  // ── Sidebar context-menu actions (v1.1.2) ───────────────────
  // Right-click on a source row. Ticker + remove resolve through the
  // same handlers the ticker settings and the widget info page use —
  // no new mutation paths. RootLayout PROVIDES ShellContext, so its
  // own hooks can't read it — pass the local prefs plumbing instead
  // (the "useShell must be used within RootLayout" crash).
  const removeWidgetShared = useRemoveWidget({
    prefs,
    onPrefsChange: persistPrefs,
  });


  const handleInfoItem = useCallback(
    (id: string) => navigate({ to: "/widget/$id/info", params: { id } }),
    [navigate],
  );

  // The same toggle the ticker window's menu uses (hooks/useToggleOnTicker).
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const [analyticsStatus, setAnalyticsStatus] = useState<"loading" | "ready" | "error">("loading");
  const [analyticsRetry, setAnalyticsRetry] = useState(0);
  const onRetryAnalytics = useCallback(() => setAnalyticsRetry((n) => n + 1), []);

  // Consent is account-level and server-authoritative. The local field is a
  // cross-window mirror used by the ticker; never turn collection on merely
  // because an old local blob says so.
  useEffect(() => {
    setAnalyticsStatus("loading");
    if (prefsRef.current.privacy.shareProductAnalytics || prefsRef.current.privacy.postHogAnalyticsDecision !== "unknown") {
      persistPrefs({
        ...prefsRef.current,
        privacy: { ...prefsRef.current.privacy, shareProductAnalytics: false, postHogAnalyticsDecision: "unknown" },
      });
    }
    if (!auth.authenticated || DEMO) return;
    return hydrateProductAnalyticsConsent(
      getPostHogAnalyticsConsent,
      ({ decision }) => {
        persistPrefs({
          ...prefsRef.current,
          privacy: {
            ...prefsRef.current.privacy,
            shareProductAnalytics: decision === "enabled",
            postHogAnalyticsDecision: decision,
          },
        });
        setAnalyticsStatus("ready");
      },
      () => setAnalyticsStatus("error"),
    );
  }, [auth.authenticated, persistPrefs, analyticsRetry]);
  const toggleOnTicker = useToggleOnTicker({
    getPrefs: () => prefsRef.current,
    persistPrefs,
    onError: (id, on, err) => {
      // Status + the server's own `error` string, because "Widget toggle
      // failed: ApiError" cost hours on REL-238: the console said nothing
      // about WHICH failure it was and the server logged nothing at all.
      const status = err instanceof ApiError ? err.status : undefined;
      console.error(
        `[Scrollr] Widget toggle failed: ${on ? "show" : "hide"} ${id}` +
          (status ? ` — HTTP ${status}` : "") +
          (err instanceof Error ? `: ${err.message}` : ""),
        err,
      );
      const name = catalogItemById(id)?.name ?? id;
      // A 401 is not "that widget wouldn't budge", it is "you are signed
      // out". The session-expired banner is already up by now (authFetch
      // fires notifySessionExpired); this stops the toast contradicting it.
      toast.error(
        status === 401
          ? `Your session expired — sign in again to change ${name}`
          : `Couldn't ${on ? "show" : "hide"} ${name}`,
      );
    },
  });
  const handleToggleItemTicker = useCallback(
    (source: { id: string }) => void toggleOnTicker(source.id),
    [toggleOnTicker],
  );

  // A single-chip widget IS its own subject, so the sidebar row can pin
  // it without asking which item was meant (REL-239).
  const handleToggleItemPin = useCallback(
    (source: { id: string; name: string }) =>
      applyPinToggle(prefs, persistPrefs, source.id, source.id, source.name),
    [prefs, persistPrefs],
  );
  const pinnedWidgetIds = useMemo(
    () => new Set(prefs.widgets.pins.map((p) => p.widget)),
    [prefs.widgets.pins],
  );

  const handleRemoveItem = useCallback(
    (source: { id: string }) => {
      const item = catalogItemById(source.id);
      if (!item) return;
      // Removing the page you're standing on → land back on Home.
      if (route.activeItem === source.id) navigate({ to: "/feed" });
      void removeWidgetShared(item);
    },
    [navigate, removeWidgetShared, route.activeItem],
  );

  // Build the sidebar source list from the user's enabled widgets and
  // widgets. Widgets come from the live `dashboard.widgets` payload
  // (filtered to `enabled === true`); widgets come from
  // `prefs.widgets.enabledWidgets`. Both are sorted via the shared
  // CANONICAL_ORDER so the sidebar matches the catalog grid order.
  // `DataWidgetRow.ticker_enabled` is intentionally NOT consulted here — that
  // flag controls whether chips appear on the ticker, not whether the
  // widget appears in navigation.
  const sidebarSources = useMemo(() => {
    const enabledDataWidgets = new Map<string, DataWidgetRow>(
      (dashboard?.widgets ?? [])
        .filter((c) => c.enabled === true)
        .map((c) => [c.widget_type, c]),
    );
    const enabledWidgetIds = new Set(prefs.widgets.enabledWidgets);

    const sources: Array<{
      id: string;
      name: string;
      hex: string;
      icon: React.ComponentType<{ size?: number; className?: string }>;
      logoUrl?: string;
      logoLight?: boolean;
      kind: "data" | "utility";
      onTicker: boolean;
    }> = [];

    for (const id of canonicalOrder()) {
      const widget = enabledDataWidgets.get(id);
      if (widget) {
        const m = catalogItemById(id);
        if (m) {
          sources.push({
            id,
            name: m.name,
            hex: m.hex,
            icon: m.icon,
            // Brand mark — the same URL the Catalog card shows, so the
            // rail and the catalog speak one visual language.
            logoUrl: m.logoUrl,
            logoLight: m.logoLight,
            kind: "data",
            // EFFECTIVE ticker state (v1.1.2 context menu) — the raw row
            // getter ignores the server ticker_enabled flag, which made
            // row-assigned widgets read permanently "on" and the menu
            // toggle one-way. The effective helper is what the feed page
            // uses for exactly this question.
            onTicker: isOnTicker(prefs, dashboard?.widgets ?? [], id),
          });
        }
      } else if (enabledWidgetIds.has(id)) {
        const m = allWidgets.find((w) => w.id === id);
        if (m) {
          sources.push({
            id,
            name: m.name,
            hex: m.hex,
            icon: m.icon,
            // Product utilities (github, uptime) have real marks too.
            logoUrl: widgetLogoUrl(id),
            kind: "utility",
            // Effective status, NOT the raw row getter: pinned-zone
            // widgets live in widgetsOnTicker/pinnedWidgets and never
            // appear in rows[].sources — the raw getter read them as
            // "off" and inverted the menu toggle.
            onTicker: isOnTicker(prefs, dashboard?.widgets ?? [], id),
          });
        }
      }
    }
    const byId = new Map(sources.map((source) => [source.id, source]));
    return reconcileSidebarOrder(
      prefs.widgets.sidebarOrder,
      sources.map((source) => source.id),
    ).map((id) => byId.get(id)!);
    // `prefs` wholesale: the ticker-row layout lives under
    // prefs.appearance and enabled widgets under prefs.widgets — the
    // list build is cheap, so one broad dep beats two narrow ones
    // that could silently miss a third source of truth later.
  }, [dashboard?.widgets, prefs, allDataWidgetManifests, allWidgets, catalogVersion]);

  // Once the complete server-backed list is known, persist the reconciled
  // order so removed IDs disappear and newly enabled widgets get a stable slot.
  useEffect(() => {
    if (!dashboard) return;
    const nextOrder = sidebarSources.map((source) => source.id);
    if (
      nextOrder.length === prefs.widgets.sidebarOrder.length &&
      nextOrder.every((id, index) => id === prefs.widgets.sidebarOrder[index])
    ) {
      return;
    }
    persistPrefs({
      ...prefs,
      widgets: { ...prefs.widgets, sidebarOrder: nextOrder },
    });
  }, [dashboard, persistPrefs, prefs, sidebarSources]);

  const handleMoveSidebarItem = useCallback(
    (id: string, direction: "up" | "down") => {
      const nextOrder = sidebarSources.map((source) => source.id);
      const from = nextOrder.indexOf(id);
      const to = from + (direction === "up" ? -1 : 1);
      if (from < 0 || to < 0 || to >= nextOrder.length) return;
      [nextOrder[from], nextOrder[to]] = [nextOrder[to], nextOrder[from]];
      persistPrefs({
        ...prefs,
        widgets: { ...prefs.widgets, sidebarOrder: nextOrder },
      });
    },
    [persistPrefs, prefs, sidebarSources],
  );

  // ── Keyboard shortcuts ──────────────────────────────────────
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (document.querySelector('dialog[data-blocks-shortcuts="true"]')) return;
      // Ctrl+, → open settings
      if ((e.ctrlKey || e.metaKey) && e.key === ",") {
        e.preventDefault();
        navigate({ to: "/customize", search: { page: "appearance" } });
        return;
      }

      // Ctrl+T → toggle standalone ticker visibility
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key === "t") {
        e.preventDefault();
        const next = {
          ...prefs,
          ticker: { ...prefs.ticker, showTicker: !prefs.ticker.showTicker },
        };
        setPrefs(next);
        savePrefs(next);
        return;
      }

      // Ctrl+Shift+T → cycle color mode (theme family stays put)
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === "T") {
        e.preventDefault();
        // light → dark → auto, as the Shortcuts page says.
        const cycle: Record<string, "light" | "dark" | "system"> = {
          light: "dark",
          dark: "system",
          system: "light",
        };
        const nextMode = cycle[prefs.appearance.themeMode] ?? "light";
        const next = {
          ...prefs,
          appearance: {
            ...prefs.appearance,
            themeMode: nextMode,
          },
        };
        setPrefs(next);
        savePrefs(next);
        return;
      }

      if (e.key === "Escape") {
        if (auth.loggingIn) { auth.setLoggingIn(false); return; }
        if (auth.sessionExpired) { auth.setSessionExpired(false); return; }
        if (route.isDataWidget || route.isWidget) {
          const segments = location.pathname.split("/").filter(Boolean);
          const tab = segments[2];
          if (tab && tab !== "feed") {
            navigate({ to: "/widget/$id", params: { id: route.activeItem } });
            return;
          }
          navigate({ to: "/feed" });
          return;
        }
        if (route.isCustomize) {
          navigate({ to: "/feed" });
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [auth.loggingIn, auth.sessionExpired, route, location.pathname, navigate, prefs]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Settings handlers ───────────────────────────────────────

  const handleAutostartChange = useCallback(async (enabled: boolean) => {
    try {
      if (enabled) await enableAutostart();
      else await disableAutostart();
      setAutostartOn(enabled);
    } catch (err) {
      console.error("[Scrollr] Autostart toggle failed:", err);
      toast.error("Couldn't update startup settings");
    }
  }, []);

  // ── TopBar ticker-toggle handler ─────────────────────────────
  // Same pref as Settings → Ticker "Show the ticker" — one source of
  // truth for the always-visible chrome control.
  const handleTickerToggle = useCallback(() => {
    persistPrefs({
      ...prefs,
      ticker: { ...prefs.ticker, showTicker: !prefs.ticker.showTicker },
    });
  }, [prefs, persistPrefs]);

  // ── Shell context values (split: stable + volatile) ────────

  const shellStableValue = useMemo(
    () => ({
      prefs,
      onPrefsChange: persistPrefs,
      authenticated: auth.authenticated,
      analyticsStatus,
      onRetryAnalytics,
      tier: auth.tier,
      planCohort,
      freeWidgetLimit,
      subscriptionInfo,
      refreshEntitlement: refreshSubscription,
      onNavigateToUplink: handleNavigateToUplink,
      onLogin: auth.handleLogin,
      onLogout: auth.handleLogout,
      autostartEnabled: autostartOn,
      onAutostartChange: handleAutostartChange,
      appVersion,
      allDataWidgetManifests,
      allWidgets,
    }),
    [
      prefs, persistPrefs, auth.authenticated, auth.tier, subscriptionInfo,
      planCohort, freeWidgetLimit,
      refreshSubscription, handleNavigateToUplink, auth.handleLogin, auth.handleLogout, autostartOn, handleAutostartChange,
      appVersion, allDataWidgetManifests, allWidgets,
      analyticsStatus, onRetryAnalytics,
    ],
  );

  const shellDataValue = useMemo(
    () => ({ widgets, dashboard, dashboardState: dashState, retryDashboard }),
    [widgets, dashboard, dashState, retryDashboard],
  );

  // ── Render ──────────────────────────────────────────────────

  // Resolve color mode for portal-based components (Toaster) that
  // don't inherit the shell's data-theme attribute. Toasts only need
  // light/dark, not the full family — Sonner uses neutral surfaces.
  const resolvedToasterTheme = resolveThemeMode(prefs.appearance.themeMode);

  return (
    <div
      id="app-shell"
      className={clsx(
        // surface-2 is the frame tone: TopBar + Sidebar sit directly
        // on it; route content lives in the inset rounded panel below.
        "flex flex-col h-screen w-screen overflow-hidden bg-surface-2 text-fg",
        !IS_MACOS && "custom-chrome",
      )}
    >
      {/* ── Mandatory update: blocks everything, including sign-in ── */}
      <AnimatePresence>
        {updateGate.updateRequired && (
          <UpdateRequiredOverlay
            appVersion={appVersion}
            minVersion={updateGate.minVersion}
          />
        )}
      </AnimatePresence>

      {/* ── Auth gate: unauthenticated users ── */}
      {showAuthGate && <AuthGate onLogin={auth.handleLogin} />}

      {/* ── Main app shell: authenticated ── */}
      {showApp && (
        <PageIdentityProvider>
          {/* TopBar — primary chrome row spanning the full window.
              Houses the Scrollr brand mark, Spotify-style forward/back
              navigation, page-identity breadcrumb (read from
              PageContext), entityAction, and the ambient ticker
              control. Always visible regardless of route.
              (Always-on-top moved to Customize → App → Window — the
              chrome button wasn't earning its slot.) */}
          <TopBar
            tickerOn={prefs.ticker.showTicker}
            canBack={navHistory.canBack}
            canForward={navHistory.canForward}
            onBack={navHistory.back}
            onForward={navHistory.forward}
            onToggleTicker={handleTickerToggle}
            sidebarCollapsed={sidebarCollapsed}
            onToggleSidebar={toggleSidebarCollapsed}
          />

          {/* Inset gaps on the RIGHT and BOTTOM only — the content
              panel sits flush against the sidebar and TopBar (the
              symmetric gap-1.5 read as lopsided padding around both). */}
          <div className="flex flex-1 min-h-0 overflow-hidden pr-1.5 pb-1.5">
            <Sidebar
              collapsed={sidebarCollapsed}
              isCustomize={route.isCustomize}
              isAccount={route.isAccount}
              isMarketplace={route.isMarketplace}
              isSupport={route.isSupport}
              isUpdates={route.isUpdates}
              isStatus={route.isStatus}
              isUplink={route.isUplink}
              isFeed={route.isFeed}
              activeItem={route.activeItem}
              tier={auth.tier}
              freeWidgetLimit={freeWidgetLimit}
              trialEligible={subscriptionInfo?.trial_eligible === true}
              offerUplink={uplinkState(auth.tier, subscriptionInfo) !== "member"}
              deliveryMode={deliveryMode}
              sources={sidebarSources}
              onNavigateHome={handleNavigateToFeed}
              onNavigateToMarketplace={handleNavigateToMarketplace}
              onNavigateToCustomize={handleNavigateToCustomize}
              onNavigateToAccount={handleNavigateToAccount}
              onNavigateToSupport={handleNavigateToSupport}
              onNavigateToReleases={handleNavigateToReleases}
              onNavigateToStatus={handleNavigateToStatus}
              onNavigateToUplink={handleNavigateToUplink}
              onSelectItem={handleSelectPinned}
              onInfoItem={handleInfoItem}
              onToggleItemTicker={handleToggleItemTicker}
              onToggleItemPin={handleToggleItemPin}
              pinnedWidgetIds={pinnedWidgetIds}
              onMoveItem={handleMoveSidebarItem}
              onRemoveItem={handleRemoveItem}
            />

            {/* Inset content canvas — the rounded panel that holds
                every route. overflow-hidden clips page scroll to the
                radius. */}
            <main className="flex-1 flex flex-col min-w-0 overflow-hidden relative bg-surface rounded-xl border border-edge/50 shadow-sm">
             <BarChassisProvider
               active={
                 route.isDataWidget ||
                 route.isWidget ||
                 route.isFeed ||
                 route.isMarketplace ||
                 route.isCustomize ||
                 route.isSupport ||
                 // Account and Updates joined the section nav, so they
                 // carry a WidgetBar now. Without them here the bar falls
                 // back to its standalone shell, which nests its own px-3
                 // inside the page's px-5 and sits 12px right of the
                 // content it's supposed to align with.
                 route.isAccount ||
                 route.isUpdates ||
                 route.isUplink
               }
             >
              {/* A failed load outranks the stream's state. Cold, Home says
                  it (feed.tsx); warm, this banner does. */}
              {dashboardQuery.isError ? (
                refreshFailed &&
                !refreshBannerDismissed && (
                  <BillingBanner
                    tone="warn"
                    cta="Try again"
                    onCta={retryDashboard}
                    onDismiss={() => setRefreshBannerDismissed(true)}
                  >
                    Couldn&rsquo;t refresh your sources.{" "}
                    {dashboardQuery.dataUpdatedAt > 0
                      ? `Showing what loaded at ${new Date(dashboardQuery.dataUpdatedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`
                      : "Showing what was saved last time."}
                  </BillingBanner>
                )
              ) : (
                <ConnectionBanner deliveryMode={deliveryMode} />
              )}

              {auth.sessionExpired && (
                <BillingBanner
                  tone="warn"
                  cta="Sign in"
                  onCta={auth.handleLogin}
                  onDismiss={() => auth.setSessionExpired(false)}
                >
                  Your session has expired. Sign in again to access your widgets.
                </BillingBanner>
              )}

              {/* Billing banner — trial ending, past-due, or canceling */}
              {auth.authenticated && !billingBannerDismissed && (() => {
                const s = subscriptionInfo;
                if (!s) return null;
                const toAccount = () =>
                  navigate({ to: "/customize", search: { page: "profile" } });
                const dismiss = () => setBillingBannerDismissed(true);
                // Trial ending in ≤3 days
                if (s.status === "trialing" && s.trial_end) {
                  const days = Math.max(0, Math.ceil((s.trial_end * 1000 - Date.now()) / 86_400_000));
                  if (days <= 3) {
                    return (
                      <BillingBanner tone="info" cta="View plan" onCta={s.cardless_trial ? handleNavigateToUplink : toAccount} onDismiss={dismiss}>
                        {days === 0 ? "Your trial ends today." : `Your trial ends in ${days} day${days === 1 ? "" : "s"}.`}
                        {s.cardless_trial
                          ? " Upgrade to keep Scrollr Uplink; your widgets stay either way."
                          : " Your card will be charged automatically."}
                      </BillingBanner>
                    );
                  }
                }
                if (s.status === "past_due") {
                  return (
                    <BillingBanner tone="error" cta="Fix payment" onCta={toAccount} onDismiss={dismiss}>
                      Your payment failed. Update your payment method to keep your plan.
                    </BillingBanner>
                  );
                }
                if (s.status === "canceling") {
                  return (
                    <BillingBanner tone="warn" cta="Manage" onCta={toAccount} onDismiss={dismiss}>
                      Your subscription is set to cancel.
                      {s.current_period_end && ` Access until ${new Date(s.current_period_end).toLocaleDateString("en-US", { month: "short", day: "numeric" })}.`}
                    </BillingBanner>
                  );
                }
                return null;
              })()}

              {activeWidgets && (
                <DowngradePrompt
                  key={JSON.stringify([planCohort, freeWidgetLimit, activeWidgets.map((w) => w.id).sort()])}
                  activeWidgets={activeWidgets}
                  planCohort={planCohort ?? "standard_v2"}
                  freeWidgetLimit={freeWidgetLimit}
                  prefs={prefs}
                  onPrefsChange={persistPrefs}
                  onEntitlementChange={setClaimedEntitlement}
                  onResubscribe={handleNavigateToUplink}
                />
              )}

              {/* Persistent widget-bar chassis: the bar SHELL mounts here,
                  above the routed page, so source swaps can never animate
                  the bar chrome or its separator line — FeedTabs portal
                  their control rows into it (widget-bar/BarChassis.tsx). */}
              <BarChassisSlot />

              <div className="flex-1 min-h-0 overflow-hidden">
                <ShellContext.Provider value={shellStableValue}>
                  <ShellDataContext.Provider value={shellDataValue}>
                    <RouteTransition
                      routeKey={
                        SECTION_PATHS.includes(location.pathname)
                          ? "sections"
                          : location.pathname
                      }
                    >
                      <Outlet />
                    </RouteTransition>
                  </ShellDataContext.Provider>
                </ShellContext.Provider>
              </div>

              <Toaster theme={resolvedToasterTheme} richColors position="bottom-right" />
             </BarChassisProvider>
            </main>
          </div>
        </PageIdentityProvider>
      )}

      {/* Signing-in overlay — shows on ALL states (auth gate triggers login too) */}
      <AnimatePresence>
        {auth.loggingIn && (
          <SigningInOverlay
            authUrl={auth.authUrl}
            onCancel={() => auth.setLoggingIn(false)}
          />
        )}
      </AnimatePresence>

      {/* Toaster must be available in all states */}
      {!showApp && <Toaster theme={resolvedToasterTheme} richColors position="bottom-right" />}
    </div>
  );
}
