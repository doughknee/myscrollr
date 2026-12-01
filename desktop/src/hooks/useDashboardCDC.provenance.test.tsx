/**
 * CDC provenance + malformed payloads (SCROLLR-493). TanStack Query's
 * structuralSharing can store a different reference than the updater returned,
 * so provenance must be tracked on what the cache actually holds.
 */
import { describe, it, expect, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const h = vi.hoisted(() => ({
  handler: null as null | ((e: { payload: unknown }) => void),
}));

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "ticker" }) }));
vi.mock("./useTauriListener", () => ({
  useTauriListener: (_event: string, handler: (e: { payload: unknown }) => void) => {
    h.handler = handler;
  },
}));

import { useDashboardCDC, isCDCMergedDashboard } from "./useDashboardCDC";
import { queryKeys } from "../api/queries";

const valid = {
  action: "update",
  record: { symbol: "AAPL", price: 201 },
  changes: {},
  metadata: { table_name: "trades" },
};

function setup() {
  const qc = new QueryClient();
  const initial = { data: { finance: [{ symbol: "AAPL", price: 200 }] } };
  qc.setQueryData(queryKeys.dashboard, initial);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  renderHook(() => useDashboardCDC(), { wrapper });
  return qc;
}

describe("useDashboardCDC provenance", () => {
  it("marks the dashboard the cache actually stores after a merge", () => {
    const qc = setup();
    expect(isCDCMergedDashboard(qc.getQueryData(queryKeys.dashboard))).toBe(false);
    act(() => h.handler!({ payload: { data: [valid] } }));
    expect(isCDCMergedDashboard(qc.getQueryData(queryKeys.dashboard))).toBe(true);
  });

  it("merges the valid record when the batch contains null entries", () => {
    const qc = setup();
    expect(() =>
      act(() => h.handler!({ payload: { data: [null, valid] } })),
    ).not.toThrow();
    const d = qc.getQueryData(queryKeys.dashboard) as { data: { finance: { price: number }[] } };
    expect(d.data.finance[0].price).toBe(201);
  });
});
