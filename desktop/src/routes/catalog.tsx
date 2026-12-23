/**
 * Catalog — one route, two views (design_handoff_catalog/, REL-215).
 *
 * The HUB is where you arrive: a search hero, one tile per kind, what's
 * new, what's yours. A tile or a typed query drops into the DIRECTORY: a
 * kind rail on the left, grouped rows on the right. Both are sub-states
 * of this one route — `?kind=` / `?q=` select the directory, neither is
 * the hub — so Back and deep links work and the two views never drift
 * on gating, slots or the open panel.
 *
 * Rules (the design's Behavior card):
 *   - typing anywhere → directory results grouped by kind; clearing the
 *     field returns to the last kind, not the hub;
 *   - picking a kind in the rail clears the query;
 *   - + adds in place; ✓ removes with a toast undo; the row body opens
 *     the slide-over panel;
 *   - zero matches → request card + closest group;
 *   - at slot cap, + opens the upgrade prompt for signed-in users and
 *     the cap reads on the sidebar chip, the rail and the hub line.
 */
import { useCallback, useMemo, useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { AnimatePresence } from "motion/react";
import { toast } from "sonner";
import { openCheckout, startTrial } from "../lib/upgrade";
import type { CheckoutPlan } from "../lib/upgrade";
import { ApiError } from "../api/client";

import {
  CATEGORY_LABELS,
  canonicalOrder,
  catalogItemById,
  getCatalogItems,
} from "../marketplace";
import type { CatalogItem } from "../marketplace";
import { dashboardQueryOptions, financeCatalogOptions } from "../api/queries";
import { TIER_LABELS } from "../auth";
import { useShell, useShellData } from "../shell-context";
import { useCatalog } from "../hooks/useCatalog";
import { useAddWidget } from "../hooks/useAddWidget";
import { useRemoveWidget } from "../hooks/useRemoveWidget";
import { pagesRoomLine, tierMeets } from "../tierLimits";
import { useSlotUsage } from "../components/SlotMeter";
import WidgetPanel from "../components/marketplace/WidgetPanel";
import UpgradeModal from "../components/marketplace/UpgradeModal";
import CatalogHub from "../components/marketplace/CatalogHub";
import CatalogDirectory from "../components/marketplace/CatalogDirectory";
import { kindFromSearch } from "../components/marketplace/catalogSearch";
import type { CatalogKind, CatalogSort } from "../components/marketplace/catalogSearch";
import QueryErrorBanner from "../components/QueryErrorBanner";
import RouteError from "../components/RouteError";
import PageLayout from "../components/layout/PageLayout";

// ── Route ───────────────────────────────────────────────────────

export interface CatalogSearch {
  /** Open panel — deep-links and survives reload. */
  widget?: string;
  /** Directory kind. "all" or a category; anything else reads as all. */
  kind?: string;
  /** Directory query. Present (even with a kind) → search results. */
  q?: string;
  sort?: CatalogSort;
}

const SORTS: CatalogSort[] = ["az", "popular", "new"];

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v ? v : undefined;

export const Route = createFileRoute("/catalog")({
  component: CatalogPage,
  errorComponent: RouteError,
  validateSearch: (search: Record<string, unknown>): CatalogSearch => {
    const out: CatalogSearch = {};
    const widget = str(search.widget);
    const kind = str(search.kind);
    const q = str(search.q);
    const sort = str(search.sort);
    if (widget) out.widget = widget;
    if (kind) out.kind = kind;
    if (q) out.q = q;
    if (sort && (SORTS as string[]).includes(sort)) out.sort = sort as CatalogSort;
    return out;
  },
});

// ── Page ────────────────────────────────────────────────────────

function CatalogPage() {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const { authenticated, onLogin } = useShell();
  const { widgets } = useShellData();
  const { error: dashboardError } = useQuery(dashboardQueryOptions());
  // The symbol list the Stocks / Crypto watchlists search; only fetched
  // once someone is actually searching.
  const { data: symbols = [] } = useQuery({
    ...financeCatalogOptions(),
    enabled: Boolean(search.q),
  });

  const removeWidget = useRemoveWidget();

  // The catalog is the one surface whose entire content IS the catalog,
  // so it subscribes: a refresh must swap the shelves underneath it.
  const catalogVersion = useCatalog();
  // Hidden entries are off the shelves but still resolve by id, so a
  // widget someone already has keeps its name, colour and page — and the
  // hub's "Custom RSS" chip can open the hidden entry's panel.
  const allItems = useMemo(() => {
    const order = canonicalOrder();
    const rank = (i: CatalogItem) => {
      const at = order.indexOf(i.id);
      return at === -1 ? Number.MAX_SAFE_INTEGER : at;
    };
    return getCatalogItems()
      .filter((i) => !i.hidden)
      .sort((a, b) => rank(a) - rank(b));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalogVersion]);
  const customRss = useMemo(
    () => catalogItemById("rss_custom") ?? null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [catalogVersion],
  );

  const view: "hub" | "dir" = search.kind || search.q ? "dir" : "hub";
  const kind = kindFromSearch(search.kind);
  const query = search.q ?? "";

  // ── Navigation ────────────────────────────────────────────────

  const go = useCallback(
    (next: CatalogSearch, replace = false) =>
      void navigate({ to: "/catalog", search: next, replace }),
    [navigate],
  );

  const goHub = useCallback(() => go({}), [go]);
  const goKind = useCallback(
    (k: CatalogKind) => go({ kind: k, ...(search.sort ? { sort: search.sort } : {}) }),
    [go, search.sort],
  );
  // Typing: the first keystroke enters the directory (a history entry
  // Back can return from); the rest rewrite it in place. Clearing goes
  // back to the last kind, never to the hub.
  const onQueryChange = useCallback(
    (q: string) => {
      const base = search.sort ? { sort: search.sort } : {};
      if (q === "") {
        go({ ...base, kind: search.kind ?? "all" }, true);
        return;
      }
      go(
        { ...base, ...(search.kind ? { kind: search.kind } : {}), q },
        Boolean(search.q),
      );
    },
    [go, search.kind, search.q, search.sort],
  );
  const onSortChange = useCallback(
    (sort: CatalogSort | undefined) =>
      go(
        {
          kind: search.kind ?? "all",
          ...(search.q ? { q: search.q } : {}),
          ...(sort ? { sort } : {}),
        },
        true,
      ),
    [go, search.kind, search.q],
  );

  const setOpen = useCallback(
    (item: CatalogItem | null) =>
      go(
        {
          ...(search.kind ? { kind: search.kind } : {}),
          ...(search.q ? { q: search.q } : {}),
          ...(search.sort ? { sort: search.sort } : {}),
          ...(item ? { widget: item.id } : {}),
        },
        true,
      ),
    [go, search.kind, search.q, search.sort],
  );

  // The widget panel is a native <dialog>. Close it before opening the
  // upgrade modal, or the top layer makes the modal inert.
  const closePanel = useCallback(() => {
    if (search.widget) setOpen(null);
  }, [search.widget, setOpen]);
  const { addWidget, addedIds, lockedFor, openUpsell, planLine, slots, upgradeModal } =
    useWidgetActions(closePanel);

  const onUpgrade = useCallback(() => {
    if (!authenticated) void openCheckout("annual", false);
    else openUpsell(null);
  }, [authenticated, openUpsell]);
  const onRequestWidget = useCallback(
    () => void navigate({ to: "/support" }),
    [navigate],
  );

  // At capacity (or gated) the + opens the upgrade modal, named for this
  // widget; signed out it opens the panel, where sign-in lives.
  const handleAdd = useCallback(
    (item: CatalogItem) => {
      const { tierLocked, slotLocked } = lockedFor(item);
      if (!authenticated) {
        setOpen(item);
        return;
      }
      if (tierLocked || slotLocked) {
        openUpsell(item);
        return;
      }
      void addWidget(item);
    },
    [addWidget, authenticated, lockedFor, setOpen, openUpsell],
  );

  // Symbol rows ("Add AAPL to your Stocks"). Appending to a widget the user
  // already has needs no slot; only creating one goes through the usual gate.
  const symbolActions = useMemo(
    () => ({
      widgets,
      gated: (item: CatalogItem) => {
        const { tierLocked, slotLocked } = lockedFor(item);
        return !authenticated || tierLocked || slotLocked;
      },
      onCreate: (
        item: CatalogItem,
        config: Record<string, unknown>,
        label: string,
      ) =>
        void addWidget(item, {
          config,
          message: `${item.name} added to your bar with ${label}`,
        }),
      onGate: setOpen,
    }),
    [widgets, lockedFor, authenticated, addWidget, setOpen],
  );

  const handleRemove = useCallback(
    (item: CatalogItem) => void removeWidget(item),
    [removeWidget],
  );

  // ── Panel ─────────────────────────────────────────────────────

  const openItem = useMemo(() => {
    if (!search.widget) return null;
    return (
      allItems.find((i) => i.id === search.widget) ??
      // Hidden entries (Custom RSS) open from the hub's "Something else?"
      catalogItemById(search.widget) ??
      null
    );
  }, [allItems, search.widget]);

  const related = useMemo(() => {
    if (!openItem) return [];
    return allItems
      .filter((i) => i.category === openItem.category && i.id !== openItem.id)
      .slice(0, 3);
  }, [allItems, openItem]);

  const gating = openItem
    ? lockedFor(openItem)
    : { added: false, tierLocked: false, slotLocked: false };

  const crumb = query
    ? `Search “${query.trim()}”`
    : kind === "all"
      ? "All widgets"
      : CATEGORY_LABELS[kind];

  const shared = {
    items: allItems,
    addedIds,
    slots,
    capped: slots.atCapacity,
    planLine,
    onOpen: setOpen,
    onAdd: handleAdd,
    onRemove: handleRemove,
    onUpgrade,
    onCustomRss: customRss ? () => setOpen(customRss) : undefined,
    onRequestWidget,
  };

  return (
    <PageLayout
      // While the panel is open the page IS that widget, so the title
      // takes its name and "Catalog" steps back to being the parent —
      // otherwise the breadcrumb reads "Catalog / Catalog".
      title={openItem ? openItem.name : view === "dir" ? crumb : "Catalog"}
      width="wide"
      fillHeight={view === "dir"}
      noContentPadding={view === "dir"}
      parentLabel={openItem || view === "dir" ? "Catalog" : undefined}
      onParentClick={
        openItem ? () => setOpen(null) : view === "dir" ? goHub : undefined
      }
    >
      {dashboardError && (
        <div className="mx-5 mt-4">
          <QueryErrorBanner error={dashboardError} />
        </div>
      )}

      {view === "hub" ? (
        <CatalogHub
          {...shared}
          onSearch={onQueryChange}
          onKind={goKind}
          onSeeAllNew={() => go({ kind: "all", sort: "new" })}
        />
      ) : (
        <CatalogDirectory
          {...shared}
          kind={kind}
          query={query}
          sort={search.sort}
          authenticated={authenticated}
          onLogin={onLogin}
          onQueryChange={onQueryChange}
          onKindChange={goKind}
          onSortChange={onSortChange}
          onOverview={goHub}
          symbols={symbols}
          symbolActions={symbolActions}
        />
      )}

      <WidgetPanel
        item={openItem}
        added={gating.added}
        tierLocked={gating.tierLocked}
        slotLocked={gating.slotLocked}
        planLine={planLine}
        authenticated={authenticated}
        related={related}
        onClose={() => setOpen(null)}
        onAdd={handleAdd}
        onRemove={(item) => {
          void removeWidget(item);
          setOpen(null);
        }}
        onOpenWidget={(item) => {
          void navigate({ to: "/widget/$id", params: { id: item.id } });
        }}
        onSignIn={onLogin}
        onUpgrade={() => (authenticated ? openUpsell(openItem) : onUpgrade())}
        onPick={setOpen}
      />

      {upgradeModal}
    </PageLayout>
  );
}

/** The catalog and widget info page share the gate, upgrade prompt and
 *  post-trial add so neither surface can skip the cardless trial. */
export function useWidgetActions(closePanel?: () => void) {
  const navigate = useNavigate();
  const { prefs, authenticated, tier, freeWidgetLimit, subscriptionInfo, refreshEntitlement } = useShell();
  const { widgets } = useShellData();
  const addWidget = useAddWidget();

  // Every Upgrade intent here opens one modal: the trial when the account
  // may still take it, else one-click checkout. Signed out, Upgrade goes
  // straight to the website (checkout needs an account).
  const [upsell, setUpsell] = useState<{ item: CatalogItem | null } | null>(null);
  const [trialRefused, setTrialRefused] = useState(false);
  const trialEligible = subscriptionInfo?.trial_eligible === true && !trialRefused;

  const openUpsell = useCallback(
    (item: CatalogItem | null) => {
      closePanel?.();
      setUpsell({ item });
    },
    [closePanel],
  );

  // ── Gating ────────────────────────────────────────────────────

  // Deliberately two different sets. "Added" counts every row so a
  // disabled widget still reads as added and can't be added twice; the
  // slot meter counts enabled rows only, matching the server's gate.
  const addedIds = useMemo(
    () =>
      new Set([
        ...widgets.map((w) => w.widget_type),
        ...prefs.widgets.enabledWidgets,
      ]),
    [widgets, prefs.widgets.enabledWidgets],
  );

  const slots = useSlotUsage();
  const capped = slots.atCapacity;
  const planLine = pagesRoomLine(tier, TIER_LABELS, freeWidgetLimit);

  const lockedFor = useCallback(
    (item: CatalogItem) => {
      const added = addedIds.has(item.id);
      const tierLocked =
        authenticated &&
        item.requiredTier !== "free" &&
        !tierMeets(tier, item.requiredTier);
      return {
        added,
        tierLocked,
        // Free-slot widgets (Clock, Weather) never hit the cap.
        slotLocked: capped && !added && !tierLocked && !item.freeSlot,
      };
    },
    [addedIds, authenticated, tier, capped],
  );

  const onTrial = useCallback(async () => {
    try {
      await startTrial();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setTrialRefused(true);
        toast.error("Your free trial has already been used.");
      } else {
        toast.error("Couldn't start your trial. Try again in a moment.");
      }
      return;
    }
    // Pull the new tier into the token before adding: the server checks
    // the page limit against it. If that failed, adding now would only hit
    // the old limit; the shell's focus/poll checks catch up shortly.
    const refreshed = (await refreshEntitlement?.().catch(() => false)) ?? false;
    const item = upsell?.item;
    setUpsell(null);
    if (!refreshed) {
      toast("Your trial has started. Scrollr Uplink turns on here in a moment — then add it again.");
      return;
    }
    if (item && !addedIds.has(item.id)) await addWidget(item);
  }, [refreshEntitlement, upsell, addedIds, addWidget]);

  const onCheckout = useCallback(async (plan: CheckoutPlan) => {
    const via = await openCheckout(plan, authenticated);
    if (via === "failed") {
      toast.error("Couldn't open your browser. Try again in a moment.");
      return;
    }
    setUpsell(null);
    toast(via === "checkout"
      ? "Checkout opened in your browser. Scrollr Uplink turns on here as soon as you pay."
      : "Plans opened in your browser.");
  }, [authenticated]);

  const onReplace = useCallback(() => {
    setUpsell(null);
    void navigate({ to: "/catalog", search: {} });
    toast("Remove a widget under “In your ticker”, then add the new one.");
  }, [navigate]);

  const upgradeModal = (
    <AnimatePresence>
      {upsell && (
        <UpgradeModal
          key="upgrade"
          item={upsell.item}
          trialEligible={trialEligible}
          planLine={planLine}
          onClose={() => setUpsell(null)}
          onTrial={onTrial}
          onCheckout={onCheckout}
          onReplace={onReplace}
          onComparePlans={() => {
            setUpsell(null);
            void navigate({ to: "/uplink" });
          }}
        />
      )}
    </AnimatePresence>
  );

  return { addWidget, addedIds, lockedFor, openUpsell, planLine, slots, upgradeModal };
}
