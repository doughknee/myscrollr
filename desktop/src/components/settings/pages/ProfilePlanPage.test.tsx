import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const overview = vi.fn();
const navigate = vi.hoisted(() => vi.fn());
const shell = vi.hoisted(() => vi.fn());
vi.mock("../../../shell-context", () => ({ useShell: shell }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../../SlotMeter", () => ({ slotHeadline: () => "", slotSubline: () => "", useSlotUsage: () => ({ used: 0 }) }));
vi.mock("../../../auth", async (importActual) => ({
  ...(await importActual<typeof import("../../../auth")>()),
  getUserIdentity: () => ({ email: null, name: null, username: null }),
}));
vi.mock("../../../api/queries", async (importActual) => ({
  ...(await importActual<typeof import("../../../api/queries")>()),
  userOverviewQueryOptions: () => ({ queryKey: ["user-overview"], queryFn: overview, retry: false }),
}));

import ProfilePlanPage from "./ProfilePlanPage";

const page = (
  tier: import("../../../auth").SubscriptionTier = "free",
  subscriptionInfo: import("../../../api/client").SubscriptionInfo | null = null,
) => {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <ProfilePlanPage authenticated tier={tier} subscriptionInfo={subscriptionInfo} onLogin={() => {}} onLogout={() => {}} />
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  overview.mockReset();
  navigate.mockReset();
  shell.mockReturnValue({});
});

describe("ProfilePlanPage free allowance", () => {
  it.each(["free", "uplink_ultimate"] as const)("keeps the Founding minimum visible on %s", async (tier) => {
    shell.mockReturnValue({ planCohort: "standard_v2", freeWidgetLimit: 1 });
    overview.mockResolvedValue({
      identity: {},
      entitlements: { plan_cohort: "founding_1000", free_widget_limit: 1 },
    });
    page(tier);
    expect(await screen.findByText("Founding 1,000 · 3 free widgets")).toBeInTheDocument();
    expect(screen.queryByText(/Standard Free/)).toBeNull();
  });

  it("prefers the overview allowance to a stale dashboard", async () => {
    shell.mockReturnValue({ planCohort: "founding_1000", freeWidgetLimit: 3 });
    overview.mockResolvedValue({
      identity: {},
      entitlements: { plan_cohort: "standard_v2", free_widget_limit: 1 },
    });
    page();
    expect(await screen.findByText("Standard Free · 1 free widget")).toBeInTheDocument();
    expect(screen.queryByText(/Founding 1,000/)).toBeNull();
  });

  it("uses the dashboard while the overview is loading", () => {
    shell.mockReturnValue({ planCohort: "standard_v2", freeWidgetLimit: 2 });
    overview.mockReturnValue(new Promise(() => {}));
    page();
    expect(screen.getByText("Standard Free · 2 free widgets")).toBeInTheDocument();
  });

  it("does not label a standard Uplink account as Free", () => {
    shell.mockReturnValue({ planCohort: "standard_v2", freeWidgetLimit: 1 });
    overview.mockReturnValue(new Promise(() => {}));
    page("uplink_ultimate");
    expect(screen.queryByText(/Standard Free/)).toBeNull();
  });
});

// UD-10: a failed profile load used to leave empty editable fields with example placeholders.
describe("ProfilePlanPage when the profile does not load", () => {
  it("says so, offers Try again, and shows no placeholder identity", async () => {
    overview.mockRejectedValueOnce(new Error("500"));
    page();
    expect(await screen.findByText("Couldn’t load your profile")).toBeInTheDocument();
    expect(screen.queryByText("you@example.com")).toBeNull();
    expect(screen.queryByText("Add a display name")).toBeNull();

    overview.mockResolvedValueOnce({ identity: { name: "Ada", email: "ada@example.com", username: "ada" } });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect((await screen.findAllByText("ada@example.com")).length).toBe(2);
    expect(screen.queryByText("Couldn’t load your profile")).toBeNull();
  });
});

// Direction 1A: every in-app buy button lands on the Uplink page, not a blind checkout.
describe("ProfilePlanPage upgrade buttons", () => {
  it("Free: Upgrade to Scrollr Uplink opens the plan page", () => {
    overview.mockReturnValue(new Promise(() => {}));
    page();
    fireEvent.click(screen.getByRole("button", { name: "See Uplink" }));
    expect(navigate).toHaveBeenCalledWith({ to: "/uplink" });
  });

  it("cardless trial: Keep Scrollr Uplink opens the plan page", () => {
    overview.mockReturnValue(new Promise(() => {}));
    page("uplink_ultimate", {
      plan: "free", status: "trialing", lifetime: false, had_prior_sub: false, cardless_trial: true,
    });
    expect(screen.getByText("Keep Scrollr Uplink")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Upgrade" }));
    expect(navigate).toHaveBeenCalledWith({ to: "/uplink" });
  });

  it("canceled: See plans opens the plan page", () => {
    overview.mockReturnValue(new Promise(() => {}));
    page("free", { plan: "annual", status: "canceled", lifetime: false, had_prior_sub: true });
    fireEvent.click(screen.getByRole("button", { name: "See plans" }));
    expect(navigate).toHaveBeenCalledWith({ to: "/uplink" });
  });
});
