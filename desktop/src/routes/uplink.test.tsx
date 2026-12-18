import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "./uplink";
import { ShellContext } from "../shell-context";
import { loadPrefs } from "../preferences";
import { planPill, uplinkState } from "../lib/upgrade";
import type { ShellState } from "../shell-context";
import type { SubscriptionInfo } from "../api/client";
import type { SubscriptionTier } from "../auth";

const m = vi.hoisted(() => ({
  startTrial: vi.fn(async () => ({ trial_ends_at: "2026-12-28T00:00:00Z", tier: "uplink_ultimate" })),
  openCheckout: vi.fn(async () => "checkout" as const),
  openBillingPortal: vi.fn(async () => {}),
  refresh: vi.fn(async () => true),
  monitors: [] as unknown[],
  slots: { used: 3, max: 3, finite: true, atCapacity: true },
}));
vi.mock("../lib/upgrade", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/upgrade")>()),
  startTrial: m.startTrial,
  openCheckout: m.openCheckout,
  openBillingPortal: m.openBillingPortal,
}));
vi.mock("../components/settings/MonitorMap", () => ({ useMonitors: () => m.monitors }));
vi.mock("../components/SlotMeter", () => ({ useSlotUsage: () => m.slots }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", NoopObserver);
  Element.prototype.scrollTo = () => {};
  m.startTrial.mockClear();
  m.openCheckout.mockClear();
  m.openBillingPortal.mockClear();
  m.refresh.mockClear();
  m.monitors = [];
  m.slots = { used: 3, max: 3, finite: true, atCapacity: true };
});
afterEach(cleanup);

const DAY = 86_400;
const sub = (over: Partial<SubscriptionInfo>): SubscriptionInfo => ({
  plan: "free",
  status: "none",
  lifetime: false,
  had_prior_sub: false,
  ...over,
});

function mount(
  tier: SubscriptionTier,
  subscriptionInfo: SubscriptionInfo | null,
  allowance: Pick<ShellState, "planCohort" | "freeWidgetLimit"> = {},
) {
  const shell: ShellState = {
    prefs: loadPrefs(),
    onPrefsChange: vi.fn(),
    authenticated: true,
    tier,
    ...allowance,
    subscriptionInfo,
    refreshEntitlement: m.refresh,
    onLogin: vi.fn(),
    onLogout: vi.fn(),
    autostartEnabled: false,
    onAutostartChange: vi.fn(),
    appVersion: "test",
    allDataWidgetManifests: [],
    allWidgets: [],
  };
  const rootRoute = createRootRoute();
  const uplink = Route.update({ id: "/uplink", path: "/uplink", getParentRoute: () => rootRoute } as never);
  const router = createRouter({
    routeTree: rootRoute.addChildren([uplink]),
    history: createMemoryHistory({ initialEntries: ["/uplink"] }),
  });
  render(
    <ShellContext.Provider value={shell}>
      <RouterProvider router={router} />
    </ShellContext.Provider>,
  );
}

describe("Uplink page — Free", () => {
  it("shows the real bar state, displays and the plan pill", async () => {
    m.monitors = [{}, {}];
    mount("free", sub({ trial_eligible: true }));
    expect(await screen.findByRole("heading", { name: "Upgrade to Scrollr Uplink" })).toBeInTheDocument();
    expect(screen.getByTestId("uplink-status").textContent).toBe(
      "Your bar is at 3/3 Free pages · 2 displays connected",
    );
    expect(screen.getByText("Free plan")).toBeInTheDocument();
    expect(screen.getByText(/Keep your 3 widgets/)).toBeInTheDocument();
    expect(screen.getByText(/Free always includes 3 pages, 10 symbols/)).toBeInTheDocument();
  });

  it("shows one page in the status and comparison for Standard Free", async () => {
    m.slots = { used: 1, max: 1, finite: true, atCapacity: true };
    mount("free", sub({ trial_eligible: true }), { planCohort: "standard_v2", freeWidgetLimit: 1 });
    expect((await screen.findByTestId("uplink-status")).textContent).toBe("Your bar is at 1/1 Free page");
    expect(screen.getByText(/Free always includes 1 page, 10 symbols/)).toBeInTheDocument();
    expect(screen.queryByText(/Founding 1,000/)).toBeNull();
    expect(screen.getByRole("button", { name: "Start 14-day free trial (no card)" })).toBeInTheDocument();
  });

  it("identifies the three-page Founding allowance", async () => {
    mount("free", null, { planCohort: "founding_1000", freeWidgetLimit: 3 });
    expect((await screen.findByTestId("uplink-status")).textContent).toBe("Your bar is at 3/3 Free pages");
    expect(screen.getByText(/Free always includes 3 pages \(Founding 1,000\)/)).toBeInTheDocument();
  });

  it("one display (or none reported, outside Tauri) says nothing about displays", async () => {
    mount("free", sub({ trial_eligible: true }));
    expect((await screen.findByTestId("uplink-status")).textContent).toBe("Your bar is at 3/3 Free pages");
  });

  it("trial: annual is preselected; the trial starts and the entitlement refreshes", async () => {
    mount("free", sub({ trial_eligible: true }));
    const annual = await screen.findByRole("radio", { name: /Annual/ });
    expect(annual).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("button", { name: "Or buy now — $59/yr via Stripe" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Start 14-day free trial (no card)" }));
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1));
    expect(m.startTrial).toHaveBeenCalledTimes(1);
    expect(m.openCheckout).not.toHaveBeenCalled();
  });

  it("monthly updates the buy button and checks out monthly", async () => {
    mount("free", sub({ trial_eligible: true }));
    fireEvent.click(await screen.findByRole("radio", { name: /Monthly/ }));
    fireEvent.click(screen.getByRole("button", { name: "Or buy now — $6.99/mo via Stripe" }));
    await waitFor(() => expect(m.openCheckout).toHaveBeenCalledWith("monthly", true));
    expect(m.startTrial).not.toHaveBeenCalled();
  });

  it("a trial already used offers Upgrade, either interval", async () => {
    mount("free", sub({ trial_eligible: false, status: "canceled", had_prior_sub: true }));
    expect(await screen.findByRole("button", { name: "Upgrade to Scrollr Uplink — $59/yr" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /free trial/ })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /Monthly/ }));
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Scrollr Uplink — $6.99/mo" }));
    await waitFor(() => expect(m.openCheckout).toHaveBeenCalledWith("monthly", true));
  });
});

describe("Uplink page — cardless trial", () => {
  it("shows the days left and converts with the chosen interval", async () => {
    const trial_end = Math.floor(Date.now() / 1000) + 9 * DAY - 60;
    m.slots = { used: 5, max: Infinity, finite: false, atCapacity: false };
    mount("uplink_ultimate", sub({ status: "trialing", cardless_trial: true, trial_end }), {
      planCohort: "standard_v2", freeWidgetLimit: 1,
    });
    expect(await screen.findByText("14-day trial · 9 days left")).toBeInTheDocument();
    expect(screen.getByText("9 days remaining · no card on file")).toBeInTheDocument();
    expect(screen.getByTestId("uplink-status").textContent).toBe("5 widgets on your bar, no page limit");
    expect(screen.getByText(/Free always includes 1 page, 10 symbols/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Scrollr Uplink — $59/yr" }));
    await waitFor(() => expect(m.openCheckout).toHaveBeenCalledWith("annual", true));
  });
});

describe("Uplink page — members", () => {
  it("an active plan gets the membership card and the portal, no buy button", async () => {
    mount(
      "uplink_ultimate",
      sub({ plan: "annual", status: "active", amount: 5900, currency: "usd", interval: "year", current_period_end: "2027-06-01T12:00:00Z" }),
    );
    expect(await screen.findByRole("heading", { name: "Your Scrollr Uplink" })).toBeInTheDocument();
    expect(screen.getByText("Uplink active")).toBeInTheDocument();
    expect(screen.getByText("$59.00/yr")).toBeInTheDocument();
    expect(screen.getByText("Renews")).toBeInTheDocument();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("button", { name: /Upgrade|buy now|free trial/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Manage subscription" }));
    await waitFor(() => expect(m.openBillingPortal).toHaveBeenCalledTimes(1));
  });

  it("past due asks to update the payment method", async () => {
    mount("uplink_ultimate", sub({ plan: "monthly", status: "past_due" }));
    expect(await screen.findByRole("button", { name: "Update payment method" })).toBeInTheDocument();
    expect(screen.getByText("Payment due")).toBeInTheDocument();
  });

  it("lifetime shows no portal", async () => {
    mount("uplink_ultimate", sub({ plan: "lifetime", status: "active", lifetime: true }));
    expect(await screen.findByText("Lifetime access")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manage subscription" })).toBeNull();
  });
});

describe("uplinkState / planPill", () => {
  it("only Free, the cardless trial and canceled can buy", () => {
    expect(uplinkState("free", null)).toBe("free");
    expect(uplinkState("free", sub({ status: "canceled" }))).toBe("canceled");
    expect(uplinkState("uplink_ultimate", sub({ status: "trialing", cardless_trial: true }))).toBe("cardless");
    expect(uplinkState("uplink_ultimate", sub({ status: "trialing" }))).toBe("member"); // Stripe trial
    expect(uplinkState("uplink_ultimate", sub({ status: "canceling" }))).toBe("member");
    expect(uplinkState("free", sub({ status: "past_due" }))).toBe("member");
    expect(uplinkState("uplink_ultimate", null)).toBe("member");
    expect(uplinkState("super_user", null)).toBe("member");
  });

  it("names the state in a few words", () => {
    expect(planPill("free", null)).toBe("Free plan");
    expect(planPill("super_user", null)).toBe("Super User");
    expect(planPill("uplink_ultimate", sub({ lifetime: true }))).toBe("Lifetime");
    expect(planPill("uplink_ultimate", sub({ status: "canceling" }))).toBe("Canceling");
    expect(planPill("uplink_ultimate", sub({ status: "canceled" }))).toBe("Free plan"); // stale token
    const trial_end = Math.floor(Date.now() / 1000) + DAY - 60;
    expect(planPill("uplink_ultimate", sub({ status: "trialing", cardless_trial: true, trial_end }))).toBe(
      "14-day trial · 1 day left",
    );
  });
});
