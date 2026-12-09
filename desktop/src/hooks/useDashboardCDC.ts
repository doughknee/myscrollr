/**
 * Unified CDC merge engine — processes all SSE CDC events and merges
 * them directly into the TanStack Query dashboard cache.
 *
 * Called from both the ticker window (App.tsx) and the main window
 * (__root.tsx) so both QueryClients stay current with identical logic.
 *
 * In polling mode (non-Ultimate tiers) the SSE connection never starts,
 * so this hook registers its listener but never fires — zero overhead.
 *
 * In SSE mode (Ultimate tier) CDC events arrive via the Tauri event
 * bus and are merged in-place, giving instant UI updates without
 * waiting for the next polling cycle.
 */
import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useTauriListener } from "./useTauriListener";
import { queryKeys } from "../api/queries";
import { CDC_TABLES, SSE_REFETCH_DELAY_MS, SSE_REFETCH_MAX_WAIT_MS } from "../cdc";
import type { CDCTableConfig } from "../cdc";
import { isTickerLabel } from "../lib/windowRole";
import type { DashboardResponse } from "../types";

// ── SSE Payload Types ────────────────────────────────────────────

interface CDCRecord {
  action: "insert" | "update" | "delete";
  record: Record<string, unknown>;
  changes: Record<string, unknown>;
  metadata: { table_name: string };
}

interface SSEPayload {
  data?: CDCRecord[];
}

// ── CDC merge provenance tracking ────────────────────────────────
// Track dashboard references produced by local SSE CDC merges so
// `__root.tsx` never echoes them back through disk-backed `LazyStore`
// or re-broadcasts them to ticker windows that already merged the
// exact same event locally (SCROLLR-493).
const cdcMergedDashboards = new WeakSet<DashboardResponse>();

export function isCDCMergedDashboard(
  dashboard: DashboardResponse | undefined,
): boolean {
  return !!dashboard && cdcMergedDashboards.has(dashboard);
}

// ── Merge helpers ────────────────────────────────────────────────

/** Apply CDC records for a single table config into the data slice.
 *
 * Exported so `useDashboardCDC.test.ts` can exercise this pure function
 * directly. Not part of the public API — callers outside the hook and
 * its test should keep using the hook. */
export function mergeTableRecords(
  items: unknown[],
  records: CDCRecord[],
  config: CDCTableConfig,
): unknown[] {
  let next = [...items];

  for (const cdc of records) {
    if (!cdc || typeof cdc.record !== "object" || cdc.record === null) continue;
    const record = cdc.record as unknown;

    if (cdc.action === "delete") {
      const key = config.keyOf(record);
      next = next.filter((item) => config.keyOf(item) !== key);
    } else {
      // insert or update — validate first
      if (config.validate && !config.validate(cdc.record)) continue;

      const key = config.keyOf(record);
      const idx = next.findIndex((item) => config.keyOf(item) === key);
      if (idx >= 0) {
        next[idx] = record;
      } else if (config.allowInsert !== false) {
        next.push(record);
        if (next.length > config.maxItems) next.shift();
      }
    }
  }

  if (config.sort) {
    next.sort(config.sort);
  }

  return next;
}

/** Apply CDC records for user_widgets into the widgets array. */
export function mergeWidgetRecords(
  widgets: DashboardResponse["widgets"],
  records: CDCRecord[],
): NonNullable<DashboardResponse["widgets"]> {
  const updated = [...(widgets ?? [])];

  for (const cdc of records) {
    if (!cdc || typeof cdc.record !== "object" || cdc.record === null) continue;
    const type = cdc.record.widget_type as string | undefined;
    if (!type) continue;

    const idx = updated.findIndex((ch) => ch.widget_type === type);

    if (cdc.action === "delete") {
      if (idx !== -1) updated.splice(idx, 1);
    } else if (idx !== -1) {
      // CDC payloads come straight from Postgres replication, so these are
      // raw column names. Since the rename they match the wire exactly.
      updated[idx] = {
        ...updated[idx],
        enabled: cdc.record.enabled as boolean,
        ticker_enabled: cdc.record.ticker_enabled as boolean,
      };
    }
  }

  return updated;
}

// ── Hook ─────────────────────────────────────────────────────────

/**
 * Listens for `sse-event` Tauri events and merges CDC records into
 * the dashboard QueryClient cache. Call once per window.
 */
export function useDashboardCDC(): void {
  const queryClient = useQueryClient();

  // Debounce state for the safety-net refetch. Production SSE throughput
  // can hit ~47 events/sec; without coalescing, every event scheduled its
  // own `setTimeout(invalidate, 500)` and we'd queue ~24 simultaneous
  // refetch timers per burst. Trailing-edge debounce collapses a burst
  // into one refetch fired after the storm settles, capped by a max-wait
  // deadline so a continuous stream cannot starve the refetch forever.
  const pendingSafetyRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const safetyDeadlineRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pendingSafetyRef.current) clearTimeout(pendingSafetyRef.current);
      pendingSafetyRef.current = null;
      safetyDeadlineRef.current = null;
    };
  }, []);

  useTauriListener<SSEPayload>(
    "sse-event",
    (event) => {
      const raw = event.payload?.data;
      if (!Array.isArray(raw)) return;
      const records = raw.filter((r): r is CDCRecord =>
        Boolean(r && typeof r === "object"),
      );
      if (records.length === 0) return;

      // ── Merge into dashboard cache ──────────────────────────
      // structuralSharing (replaceEqualDeep) may store a different reference
      // than the one the updater returned, so track the stored object.
      let didChange = false;
      const stored = queryClient.setQueryData<DashboardResponse>(
        queryKeys.dashboard,
        (old) => {
          if (!old) return old;

          let dataChanged = false;
          let nextData = old.data;
          let nextWidgets = old.widgets;

          // 1. DataWidgetRow data tables (trades, games, rss_items)
          for (const config of CDC_TABLES) {
            const relevant = records.filter(
              (r) => r.metadata?.table_name === config.table,
            );
            if (relevant.length === 0) continue;

            const current =
              (nextData?.[config.dataKey] as unknown[] | undefined) ?? [];
            const merged = mergeTableRecords(current, relevant, config);

            nextData = { ...nextData, [config.dataKey]: merged };
            dataChanged = true;
          }

          // 2. user_widgets table
          const widgetRecords = records.filter(
            (r) => r.metadata?.table_name === "user_widgets",
          );
          if (widgetRecords.length > 0 && nextWidgets) {
            nextWidgets = mergeWidgetRecords(nextWidgets, widgetRecords);
            dataChanged = true;
          }

          if (!dataChanged) return old;

          const merged: DashboardResponse = {
            ...old,
            data: nextData,
            widgets: nextWidgets,
          };
          didChange = true;
          return merged;
        },
      );
      if (didChange && stored) cdcMergedDashboards.add(stored);

      // ── Safety-net refetch ──────────────────────────────────
      // A full dashboard re-fetch after a short delay ensures the
      // optimistic cache stays consistent with the server. Trailing-edge
      // debounced so a burst of CDC events produces one refetch, not
      // one-per-event. Only the main window runs it: it is the single
      // poller and broadcasts the result through the store, so a ticker
      // window refetching too turned a burst into N+1 identical requests
      // (SCROLLR-463). Every window still applies the merge above.
      if (isTickerLabel(getCurrentWindow().label)) return;
      const now = Date.now();
      if (safetyDeadlineRef.current === null) {
        safetyDeadlineRef.current = now + SSE_REFETCH_MAX_WAIT_MS;
      }
      const remaining = safetyDeadlineRef.current - now;
      if (remaining <= 0) {
        if (pendingSafetyRef.current) {
          clearTimeout(pendingSafetyRef.current);
          pendingSafetyRef.current = null;
        }
        safetyDeadlineRef.current = null;
        queryClient.invalidateQueries({ queryKey: queryKeys.dashboard });
        return;
      }
      if (pendingSafetyRef.current) clearTimeout(pendingSafetyRef.current);
      const delay = Math.min(SSE_REFETCH_DELAY_MS, remaining);
      pendingSafetyRef.current = setTimeout(() => {
        pendingSafetyRef.current = null;
        safetyDeadlineRef.current = null;
        queryClient.invalidateQueries({ queryKey: queryKeys.dashboard });
      }, delay);
    },
    [queryClient],
  );
}
