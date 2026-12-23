import { StrictMode, useState } from "react";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import { queryKeys } from "../api/queries";
import { DowngradePrompt, useFoundingClaim, useFoundingPlan } from "../routes/__root";
import { catalogVersion } from "../marketplace";
import { loadPrefs } from "../preferences";
import type { DashboardResponse } from "../types";
import FoundingDowngradeModal from "./FoundingDowngradeModal";
import type { FoundingDowngradeModalProps } from "./FoundingDowngradeModal";

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "app" }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn() } }));

// jsdom lacks the native dialog methods. Mirror their open state for role queries.
const prototype = HTMLDialogElement.prototype;
const originalShowModal = prototype.showModal;
const originalClose = prototype.close;
beforeAll(() => {
  prototype.showModal = function () { this.open = true; };
  prototype.close = function () { this.open = false; };
});
afterAll(() => {
  prototype.showModal = originalShowModal;
  prototype.close = originalClose;
});

const widgets = [
  { id: "stocks", name: "Stocks", category: "Finance" },
  { id: "nba", name: "NBA", category: "Sports" },
  { id: "crypto", name: "Crypto", category: "Finance" },
  { id: "npr", name: "NPR" },
];

function props(overrides: Partial<FoundingDowngradeModalProps> = {}): FoundingDowngradeModalProps {
  return {
    open: true,
    planCohort: "standard_v2",
    freeWidgetLimit: 1,
    activeWidgets: widgets,
    onConfirmKeep: vi.fn(),
    onResubscribe: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

const keep = () => screen.getByRole("button", { name: "Keep selected" });
const resubscribe = () => screen.getByRole("button", { name: /Re-subscribe/ });
const choices = () => screen.getAllByRole("checkbox");

describe("FoundingDowngradeModal", () => {
  it("stays unmounted when closed or within either cohort's allowance", () => {
    const initial = props();
    const { container, rerender } = render(<FoundingDowngradeModal {...initial} open={false} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<FoundingDowngradeModal {...initial} activeWidgets={widgets.slice(0, 1)} />);
    expect(container).toBeEmptyDOMElement();
    for (const count of [0, 1, 2, 3]) {
      rerender(
        <FoundingDowngradeModal
          {...initial}
          planCohort="founding_1000"
          activeWidgets={widgets.slice(0, count)}
        />,
      );
      expect(container).toBeEmptyDOMElement();
    }
  });

  it("swaps the one standard choice in a single click and sends the widget ID", () => {
    const initial = props();
    render(<FoundingDowngradeModal {...initial} />);
    const dialog = screen.getByRole("dialog", { name: "Choose 1 widget to keep active" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleDescription(/switched off, never deleted/);
    expect(within(dialog).getByText("Sports")).toBeInTheDocument();
    expect(keep()).toBeDisabled();
    const [stocks, nba] = choices();
    fireEvent.click(stocks);
    expect(stocks).toBeChecked();
    fireEvent.click(nba);
    expect(stocks).not.toBeChecked();
    expect(nba).toBeChecked();
    fireEvent.click(keep());
    expect(initial.onConfirmKeep).toHaveBeenCalledWith(["nba"]);
    fireEvent.click(nba);
    expect(keep()).toBeDisabled();
  });

  it("protects the Founding minimum, caps at three and lets a member change their mind", () => {
    const initial = props({ planCohort: "founding_1000", freeWidgetLimit: 1 });
    render(<FoundingDowngradeModal {...initial} />);
    expect(screen.getByRole("dialog")).toHaveAccessibleName(
      "As a Founding 1,000 member, choose 3 widgets to keep active",
    );
    const [stocks, nba, crypto, npr] = choices();
    fireEvent.click(stocks);
    fireEvent.click(nba);
    fireEvent.click(crypto);
    expect(screen.getByText("Selected 3 / 3")).toBeInTheDocument();
    expect(npr).toBeDisabled();
    fireEvent.click(nba);
    expect(npr).toBeEnabled();
    fireEvent.click(npr);
    fireEvent.click(keep());
    expect(initial.onConfirmKeep).toHaveBeenCalledWith(["stocks", "crypto", "npr"]);
  });

  it("honors a raised allowance, drops stale choices on refresh and resets on close", () => {
    const initial = props({ freeWidgetLimit: 2.8 });
    const { rerender } = render(<FoundingDowngradeModal {...initial} />);
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Choose 2 widgets to keep active");
    fireEvent.click(choices()[0]);
    fireEvent.click(choices()[1]);
    rerender(<FoundingDowngradeModal {...initial} activeWidgets={widgets.slice(1)} />);
    rerender(<FoundingDowngradeModal {...initial} />);
    expect(choices()[0]).not.toBeChecked();
    fireEvent.click(keep());
    expect(initial.onConfirmKeep).toHaveBeenCalledWith(["nba"]);
    rerender(<FoundingDowngradeModal {...initial} open={false} />);
    rerender(<FoundingDowngradeModal {...initial} />);
    expect(keep()).toBeDisabled();
  });

  it("locks all actions during save and keeps the selection for an inline retry", () => {
    const initial = props();
    const { rerender } = render(<FoundingDowngradeModal {...initial} />);
    fireEvent.click(choices()[0]);
    rerender(<FoundingDowngradeModal {...initial} busy />);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("status")).toHaveTextContent("Saving…");
    for (const box of choices()) expect(box).toBeDisabled();
    expect(keep()).toBeDisabled();
    expect(resubscribe()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(initial.onClose).not.toHaveBeenCalled();
    rerender(<FoundingDowngradeModal {...initial} error="Save failed. Try again." />);
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Save failed. Try again.");
    expect(within(dialog).queryByRole("status")).not.toBeInTheDocument();
    expect(choices()[0]).toBeChecked();
    expect(keep()).toBeEnabled();
    fireEvent.click(keep());
    expect(initial.onConfirmKeep).toHaveBeenCalledWith(["stocks"]);
  });

  it("recovers focus after a native close while saving, then allows a normal close", () => {
    const initial = props();
    const { rerender } = render(<FoundingDowngradeModal {...initial} busy />);
    const dialog = screen.getByRole("dialog") as HTMLDialogElement;
    expect(dialog).toHaveAttribute("data-blocks-shortcuts", "true");
    const nativeClose = () => {
      dialog.close();
      fireEvent(dialog, new Event("close"));
    };
    nativeClose();
    expect(dialog.open).toBe(true);
    expect(dialog).toHaveFocus();
    expect(initial.onClose).not.toHaveBeenCalled();
    rerender(<FoundingDowngradeModal {...initial} />);
    nativeClose();
    expect(initial.onClose).toHaveBeenCalledOnce();
  });

  it("handles Escape inside the dialog and returns focus to the opener", () => {
    const initial = props();
    const shortcut = vi.fn();
    const view = (open: boolean) => (
      <div onKeyDown={shortcut}>
        <button>Choose widgets</button>
        <FoundingDowngradeModal {...initial} open={open} />
      </div>
    );
    const { rerender } = render(view(false));
    const opener = screen.getByRole("button");
    opener.focus();
    rerender(view(true));
    expect(choices()[0]).toHaveFocus();
    fireEvent.keyDown(choices()[0], { key: "Escape" });
    expect(initial.onClose).toHaveBeenCalledTimes(1);
    expect(shortcut).not.toHaveBeenCalled();
    rerender(view(false));
    expect(opener).toHaveFocus();
  });

  it("allows returning to Uplink without sending a keep request", () => {
    const initial = props({ onClose: undefined });
    render(<FoundingDowngradeModal {...initial} />);
    expect(screen.queryByRole("button", { name: "Close" })).not.toBeInTheDocument();
    fireEvent.click(resubscribe());
    expect(initial.onResubscribe).toHaveBeenCalledTimes(1);
    expect(initial.onConfirmKeep).not.toHaveBeenCalled();
  });
});

describe("Founding session and save", () => {
  const standard = { plan_cohort: "standard_v2", free_widget_limit: 1 } as const;
  const founding = { plan_cohort: "founding_1000", free_widget_limit: 3 } as const;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function session() {
    vi.useFakeTimers();
    const client = new QueryClient();
    client.setQueryData(queryKeys.dashboard, { preferences: standard });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const hook = renderHook((signedIn: boolean) => useFoundingClaim(signedIn), {
      initialProps: true,
      wrapper: ({ children }) => (
        <StrictMode><QueryClientProvider client={client}>{children}</QueryClientProvider></StrictMode>
      ),
    });
    return { ...hook, invalidate };
  }

  it("claims once per session, refreshing both caches only for a change", async () => {
    const claim = vi.spyOn(api, "claimFoundingSlot")
      .mockResolvedValueOnce(standard)
      .mockResolvedValue(founding);
    const { rerender, result, invalidate } = session();
    await act(() => vi.advanceTimersByTimeAsync(0));
    rerender(true);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(result.current.settled).toBe(true);
    expect(result.current.claimedEntitlement).toEqual(standard);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(invalidate).not.toHaveBeenCalled();
    rerender(false);
    expect(result.current.settled).toBe(false);
    expect(result.current.claimedEntitlement).toBeUndefined();
    rerender(true);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(claim).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.dashboard });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.userOverview });
  });

  it.each([[503, 2], [403, 1]])("bounds claim attempts for HTTP %i", async (status, attempts) => {
    const claim = vi.spyOn(api, "claimFoundingSlot").mockRejectedValue(new api.ApiError(status, "failed"));
    const { result, invalidate } = session();
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(claim).toHaveBeenCalledTimes(attempts);
    expect(result.current.settled).toBe(true);
    expect(result.current.claimedEntitlement).toBeNull();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("cancels a scheduled retry on logout", async () => {
    const claim = vi.spyOn(api, "claimFoundingSlot").mockRejectedValue(new TypeError("offline"));
    const { rerender } = session();
    await act(() => vi.advanceTimersByTimeAsync(0));
    rerender(false);
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(claim).toHaveBeenCalledOnce();
  });

  it("reopens from the banner, retains failed choices, and refreshes both caches on save", async () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const save = vi.spyOn(api.dataWidgetsApi, "keep")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ ...standard, kept: ["nba"], disabled: ["stocks"] });
    render(
      <QueryClientProvider client={client}>
        <DowngradePrompt
          activeWidgets={widgets.slice(0, 2).map((w) => ({ ...w, category: w.category ?? "" }))}
          planCohort="standard_v2"
          freeWidgetLimit={1}
          prefs={loadPrefs()}
          onPrefsChange={vi.fn()}
          onEntitlementChange={vi.fn()}
          onResubscribe={vi.fn()}
        />
      </QueryClientProvider>,
    );
    fireEvent.keyDown(choices()[0], { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Choose widgets" }));
    fireEvent.click(choices()[1]);
    fireEvent.click(keep());
    expect(await screen.findByRole("alert")).toHaveTextContent(/try again/i);
    expect(choices()[1]).toBeChecked();
    expect(invalidate).not.toHaveBeenCalled();
    fireEvent.click(keep());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(save.mock.calls.map(([ids]) => ids)).toEqual([["nba"], ["nba"]]);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.dashboard });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.userOverview });
    expect(screen.queryByText("Choose widgets")).toBeNull();
  });
});

describe("root downgrade gating with the dashboard cache", () => {
  const standard = { plan_cohort: "standard_v2", free_widget_limit: 1 } as const;
  const founding = { plan_cohort: "founding_1000", free_widget_limit: 3 } as const;
  const row = (widget_type: string, enabled = true): api.DataWidgetRow => ({
    widget_type, enabled, ticker_enabled: true, id: 1, config: {}, created_at: "", updated_at: "",
  });

  afterEach(() => { vi.restoreAllMocks(); });

  function mountPlan({
    rows = [row("sports_nfl"), row("sports_nba")],
    local = ["clock", "weather"],
    initial = standard as Partial<api.FoundingEntitlement>,
    updatedAt = Date.now(),
    claim = Promise.resolve<api.FoundingEntitlement>(initial as api.FoundingEntitlement),
  } = {}) {
    const client = new QueryClient();
    const snapshot = { data: {}, widgets: rows, preferences: initial };
    client.setQueryData(queryKeys.dashboard, snapshot, { updatedAt });
    const claimSlot = vi.spyOn(api, "claimFoundingSlot").mockReturnValue(claim);
    const save = vi.spyOn(api.dataWidgetsApi, "keep").mockRejectedValue(new Error("unexpected keep"));
    const update = vi.spyOn(api.dataWidgetsApi, "update").mockImplementation(async (id) => row(id, false));
    const refresh = vi.fn(async (): Promise<DashboardResponse> => { throw new Error("offline"); });
    const changed = vi.fn();

    function Shell() {
      const [prefs, setPrefs] = useState(() => {
        const base = loadPrefs();
        return { ...base, widgets: { ...base.widgets, enabledWidgets: local, widgetsOnTicker: local } };
      });
      const dashboard = useQuery<DashboardResponse>({
        queryKey: queryKeys.dashboard, queryFn: refresh, retry: false, refetchOnMount: false,
      });
      const plan = useFoundingPlan(true, "free", dashboard, prefs.widgets.enabledWidgets, catalogVersion());
      return (
        <>
          <output data-testid="plan">{plan.planCohort} / {plan.freeWidgetLimit}</output>
          {plan.activeWidgets && (
            <DowngradePrompt
              activeWidgets={plan.activeWidgets}
              planCohort={plan.planCohort ?? "standard_v2"}
              freeWidgetLimit={plan.freeWidgetLimit}
              prefs={prefs}
              onPrefsChange={(next) => { changed(next); setPrefs(next); }}
              onEntitlementChange={plan.setClaimedEntitlement}
              onResubscribe={vi.fn()}
            />
          )}
        </>
      );
    }
    render(<QueryClientProvider client={client}><Shell /></QueryClientProvider>);
    const cached = () => client.getQueryData<typeof snapshot>(queryKeys.dashboard)!;
    const refreshFailed = () => waitFor(() =>
      expect(client.getQueryState(queryKeys.dashboard)?.status).toBe("error"));
    return { client, cached, refreshFailed, save, update, changed, claimSlot, snapshot };
  }

  function expectNoPrompt() {
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Choose widgets" })).toBeNull();
  }

  it("does not make an old snapshot actionable when patching its entitlement", async () => {
    const { client, cached, refreshFailed, snapshot } = mountPlan({
      updatedAt: 0, initial: founding, claim: Promise.resolve(standard),
    });
    await refreshFailed();
    expect(cached().preferences).toEqual(standard);
    expect(client.getQueryState(queryKeys.dashboard)?.dataUpdatedAt).toBe(0);
    expectNoPrompt();
    // A real dashboard load can now open the same over-limit widget set.
    act(() => { client.setQueryData(queryKeys.dashboard, { ...snapshot, preferences: standard }); });
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("waits for the claim before asking a Standard account to choose", async () => {
    let resolve!: (value: api.FoundingEntitlement) => void;
    const claim = new Promise<api.FoundingEntitlement>((done) => { resolve = done; });
    const { claimSlot } = mountPlan({ claim });
    await waitFor(() => expect(claimSlot).toHaveBeenCalledOnce());
    expectNoPrompt();
    await act(async () => resolve(standard));
    expect(await screen.findByRole("dialog")).toHaveAccessibleName("Choose 1 widget to keep active");
  });

  it("keeps a successful Founding claim through a failed refresh and stale dashboard data", async () => {
    const { client, cached, refreshFailed, snapshot } = mountPlan({ claim: Promise.resolve(founding) });
    await refreshFailed();
    expect(cached().preferences).toEqual(founding);
    await waitFor(() => expect(screen.getByTestId("plan")).toHaveTextContent("founding_1000 / 3"));
    expectNoPrompt();
    await act(async () => {
      client.setQueryData(queryKeys.dashboard, snapshot);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByTestId("plan")).toHaveTextContent("founding_1000 / 3");
    expectNoPrompt();
  });

  it("shows neither picker nor banner for three Founding widgets, including a local utility", async () => {
    const { claimSlot } = mountPlan({ initial: founding, local: ["clock", "weather", "timer"] });
    await waitFor(() => expect(claimSlot).toHaveBeenCalledOnce());
    expectNoPrompt();
  });

  it("counts a local utility alongside one server widget and preserves exempt utilities", async () => {
    const { save, update, changed, refreshFailed } = mountPlan({
      rows: [row("sports_nfl")], local: ["clock", "timer", "weather"],
    });
    save.mockResolvedValue({ ...standard, kept: ["sports_nfl"], disabled: [] });
    await screen.findByRole("dialog");
    expect(choices()).toHaveLength(2);
    expect(screen.getByRole("checkbox", { name: /Timer/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: /NFL/ }));
    fireEvent.click(keep());
    await refreshFailed();
    expect(save).toHaveBeenCalledWith(["sports_nfl"]);
    expect(update).not.toHaveBeenCalled();
    expect(changed.mock.calls[0][0].widgets).toMatchObject({
      enabledWidgets: ["clock", "weather"], widgetsOnTicker: ["clock", "weather"],
    });
    await waitFor(expectNoPrompt);
  });

  it("keeps only a local widget without posting an empty keep list", async () => {
    const { save, update, changed, cached, refreshFailed } = mountPlan({
      rows: [row("sports_nfl"), row("sports_nba"), row("sports_nhl", false)],
      local: ["timer", "sysmon", "weather"],
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: /Timer/ }));
    fireEvent.click(keep());
    await refreshFailed();
    expect(save).not.toHaveBeenCalled();
    expect(update.mock.calls).toEqual([
      ["sports_nfl", { enabled: false }], ["sports_nba", { enabled: false }],
    ]);
    expect(changed.mock.calls[0][0].widgets.enabledWidgets).toEqual(["timer", "weather"]);
    expect(cached().widgets.every((w) => !w.enabled)).toBe(true);
    await waitFor(expectNoPrompt);
  });

  it("refreshes dashboard state if a local-only disable fails partway through", async () => {
    const { client, update, changed } = mountPlan({
      rows: [row("sports_nfl"), row("sports_nba")],
      local: ["timer", "weather"],
    });
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    update
      .mockResolvedValueOnce({ ...row("sports_nfl"), enabled: false })
      .mockRejectedValueOnce(new Error("network timeout"));
    fireEvent.click(await screen.findByRole("checkbox", { name: /Timer/ }));
    fireEvent.click(keep());
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t save your selection");
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.dashboard });
    expect(changed).not.toHaveBeenCalled();
  });

  it("splits mixed choices and merges the server response even if the refresh fails", async () => {
    const { save, cached, changed, refreshFailed } = mountPlan({
      rows: [row("sports_nfl"), row("sports_nba"), row("sports_nhl")],
      local: ["timer", "sysmon", "clock"], initial: founding,
    });
    save.mockResolvedValue({ ...founding, free_widget_limit: 4, kept: ["sports_nfl"], disabled: ["sports_nba", "sports_nhl"] });
    fireEvent.click(await screen.findByRole("checkbox", { name: /Timer/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /NFL/ }));
    fireEvent.click(keep());
    await refreshFailed();
    expect(save).toHaveBeenCalledWith(["sports_nfl"]);
    expect(changed.mock.calls[0][0].widgets.enabledWidgets).toEqual(["timer", "clock"]);
    expect(cached().widgets.map((w) => w.enabled)).toEqual([true, false, false]);
    expect(cached().preferences).toEqual({ ...founding, free_widget_limit: 4 });
    await waitFor(expectNoPrompt);
  });

  it("does not open the picker when a legacy server omits plan_cohort and claim 404s", async () => {
    const claim = Promise.reject(new api.ApiError(404, "not found"));
    claim.catch(() => {});
    const { claimSlot } = mountPlan({
      rows: [row("sports_mlb"), row("finance_stocks"), row("news_bbc"), row("news_npr")],
      initial: {},
      claim,
    });
    await waitFor(() => expect(claimSlot).toHaveBeenCalledOnce());
    expectNoPrompt();
  });
});
