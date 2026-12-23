/**
 * SlotMeter — the widget-slot budget, shared by the Catalog header and
 * the Account page so the two surfaces can't drift (v1.1.2).
 *
 * Slots in use = ENABLED widgets + enabled local widgets — the server
 * gate counts `WHERE enabled = true`, and the downgrade prune disables
 * (never deletes) over-cap rows, so counting disabled rows here would
 * claim slots the server would happily accept. Free-slot widgets (Clock,
 * Weather — the catalog's `free_slot` flag) are not counted.
 */
import { useMemo } from "react";
import clsx from "clsx";
import { useShell, useShellData } from "../shell-context";
import { getMaxWidgets } from "../tierLimits";
import { catalogWidgets, CATEGORY_LABELS, isFreeSlotWidget, slotWidgetCount } from "../marketplace";
import type { WidgetCategory } from "../marketplace";
import { useCatalog } from "../hooks/useCatalog";
import type { DataWidgetRow } from "../api/client";

export interface SlotUsage {
  used: number;
  max: number;
  finite: boolean;
  atCapacity: boolean;
}

/** Pure slot math — exported for tests. */
export function computeSlotUsage(
  enabledDataWidgetCount: number,
  enabledWidgetCount: number,
  max: number,
): SlotUsage {
  const used = enabledDataWidgetCount + enabledWidgetCount;
  return {
    used,
    max,
    finite: Number.isFinite(max),
    atCapacity: used >= max,
  };
}

/** The server counts catalog membership even before this build has a renderer. */
export function billableWidgets(widgets: DataWidgetRow[]) {
  const catalog = catalogWidgets();
  return widgets.flatMap((widget) => {
    if (!widget.enabled) return [];
    const item = catalog.find((entry) => entry.id === widget.widget_type);
    if (!item || isFreeSlotWidget(item.id)) return [];
    const category = CATEGORY_LABELS[item.category as WidgetCategory] ?? item.category;
    return [{ id: item.id, name: item.name || item.id, category }];
  });
}

export function useSlotUsage(): SlotUsage {
  const { prefs, tier, freeWidgetLimit } = useShell();
  const { widgets } = useShellData();
  const catalogVersion = useCatalog();
  return useMemo(
    () =>
      computeSlotUsage(
        billableWidgets(widgets).length,
        slotWidgetCount(prefs.widgets.enabledWidgets),
        getMaxWidgets(tier, freeWidgetLimit),
      ),
    [widgets, prefs.widgets.enabledWidgets, tier, freeWidgetLimit, catalogVersion],
  );
}

/** Human one-liner under the headline. Same voice on every surface. */
export function slotSubline(usage: SlotUsage): string {
  if (!usage.finite) return "Unlimited pages on your plan — add away.";
  if (usage.atCapacity)
    return "Remove a widget to free a page, or upgrade for more.";
  if (usage.used === 0) return "Fresh start — pick your first widget.";
  const open = usage.max - usage.used;
  return `${open} open page${open === 1 ? "" : "s"} — room for more.`;
}

/** A slot is a page on your bar: a news source is a page, a watchlist is
 *  one page, and Clock and Weather ride the edge for free. */
export function slotHeadline(usage: SlotUsage): string {
  if (!usage.finite)
    return `${usage.used} widget${usage.used === 1 ? "" : "s"} added`;
  if (usage.max === 1)
    return usage.atCapacity ? "Your 1 Free page is in use" : "0 of 1 page on your bar used";
  if (usage.atCapacity) return `All ${usage.max} pages on your bar in use`;
  return `${usage.used} of ${usage.max} pages on your bar used`;
}

/** One pill per slot, filled as used. Renders nothing on unlimited plans. */
export function SlotPills({
  usage,
  className,
}: {
  usage: SlotUsage;
  className?: string;
}) {
  if (!usage.finite) return null;
  return (
    <span className={clsx("flex items-center gap-1", className)} aria-hidden>
      {Array.from({ length: usage.max }, (_, i) => (
        <span
          key={i}
          className={clsx(
            "h-1.5 w-4 rounded-full ",
            i < usage.used
              ? usage.atCapacity
                ? "bg-warn"
                : "bg-accent"
              : "bg-edge/60",
          )}
        />
      ))}
    </span>
  );
}
