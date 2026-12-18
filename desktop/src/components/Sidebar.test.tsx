/**
 * Sidebar slot chip — the single add-source affordance doubles as
 * the slot meter: "N of M slots used" states, upgrade flip at cap,
 * plain + on unlimited tiers. See REL-25.
 */
import { describe, it, expect, vi } from "vitest";
import { cleanup, render, screen, fireEvent } from "@testing-library/react";
import { TrendingUp } from "lucide-react";
import Sidebar from "./Sidebar";
import type { DashboardState } from "../api/queries";

// The widget list's loading state comes from the shared dashboard query.
const dash = vi.hoisted(() => ({ state: "ready" as DashboardState, retry: vi.fn() }));
vi.mock("../hooks/useDashboardState", () => ({ useDashboardState: () => dash }));
import type { SubscriptionTier } from "../auth";
import type { DeliveryHealth } from "../hooks/useDeliveryHealth";

function renderSidebar(opts: {
  tier: SubscriptionTier;
  freeWidgetLimit?: number;
  sourceCount: number;
  isFeed?: boolean;
  isUpdates?: boolean;
  isStatus?: boolean;
  collapsed?: boolean;
  health?: DeliveryHealth;
  trialEligible?: boolean;
  offerUplink?: boolean;
}) {
  const onNavigateToUplink = vi.fn();
  const onNavigateToMarketplace = vi.fn();
  const onNavigateHome = vi.fn();
  const onNavigateToReleases = vi.fn();
  const onNavigateToStatus = vi.fn();
  const onMoveItem = vi.fn();
  const sources = Array.from({ length: opts.sourceCount }, (_, i) => ({
    id: `src-${i}`,
    name: `Source ${i}`,
    hex: "#34d399",
    icon: TrendingUp,
    kind: "data" as const,
    onTicker: false,
  }));
  const { container } = render(
    <div id="app-shell">
      <Sidebar
        isCustomize={false}
        isAccount={false}
        isMarketplace={false}
        isSupport={false}
        isUpdates={opts.isUpdates ?? false}
        collapsed={opts.collapsed ?? false}
        isStatus={opts.isStatus ?? false}
        isFeed={opts.isFeed ?? false}
        activeItem=""
        tier={opts.tier}
        freeWidgetLimit={opts.freeWidgetLimit}
        trialEligible={opts.trialEligible}
        offerUplink={opts.offerUplink}
        onNavigateToUplink={onNavigateToUplink}
        health={
          opts.health ?? {
            state: "live",
            ageMs: 0,
            label: "Live",
            description: "Connected",
          }
        }
        sources={sources}
        onNavigateHome={onNavigateHome}
        onNavigateToMarketplace={onNavigateToMarketplace}
        onNavigateToCustomize={() => {}}
        onNavigateToAccount={() => {}}
        onNavigateToSupport={() => {}}
        onNavigateToReleases={onNavigateToReleases}
        onNavigateToStatus={onNavigateToStatus}
        onSelectItem={() => {}}
        onInfoItem={() => {}}
        onToggleItemTicker={() => {}}
        onToggleItemPin={() => {}}
        onMoveItem={onMoveItem}
        onRemoveItem={() => {}}
      />
    </div>,
  );
  return {
    container,
    onNavigateToMarketplace,
    onNavigateHome,
    onNavigateToReleases,
    onNavigateToStatus,
    onMoveItem,
    onNavigateToUplink,
  };
}

describe("Sidebar Uplink row", () => {
  it("offers Uplink to Free with the trial pill, and opens the plan page", () => {
    const { onNavigateToUplink } = renderSidebar({ tier: "free", sourceCount: 1, trialEligible: true });
    expect(screen.getByText("14d free")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Uplink/ }));
    expect(onNavigateToUplink).toHaveBeenCalledOnce();
  });

  it("no pill once the trial is used; still offered during the cardless trial", () => {
    renderSidebar({ tier: "free", sourceCount: 1 });
    expect(screen.getByRole("button", { name: /Uplink/ })).toBeInTheDocument();
    expect(screen.queryByText("14d free")).toBeNull();
    cleanup();
    renderSidebar({ tier: "uplink_ultimate", sourceCount: 1, offerUplink: true });
    expect(screen.getByRole("button", { name: /Uplink/ })).toBeInTheDocument();
  });

  it("collapsed, the row is labelled Scrollr Uplink", () => {
    renderSidebar({ tier: "free", sourceCount: 1, collapsed: true });
    expect(screen.getByRole("button", { name: "Scrollr Uplink" })).toBeInTheDocument();
  });

  it("paying members get it in the account menu, not the rail", async () => {
    const { onNavigateToUplink } = renderSidebar({ tier: "uplink_ultimate", sourceCount: 1 });
    expect(screen.queryByRole("button", { name: /^Uplink/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Account and app. Connection status: Live." }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Scrollr Uplink" }));
    expect(onNavigateToUplink).toHaveBeenCalledOnce();
  });
});

describe("Sidebar slot chip", () => {
  it("offers the first Standard page, then links to the catalog with the trial available", () => {
    renderSidebar({ tier: "free", freeWidgetLimit: 1, sourceCount: 0 });
    expect(screen.getByRole("button", { name: "0 of 1 page on your bar used — add a widget" })).toBeInTheDocument();
    cleanup();
    const { onNavigateToMarketplace } = renderSidebar({
      tier: "free", freeWidgetLimit: 1, sourceCount: 1, trialEligible: true,
    });
    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(screen.getByText("14d free")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Your 1 Free page is in use — get more pages" }));
    expect(onNavigateToMarketplace).toHaveBeenCalledOnce();
  });

  it("shows used/cap and the add affordance below the cap", () => {
    renderSidebar({ tier: "free", freeWidgetLimit: 3, sourceCount: 2 });
    expect(
      screen.getByRole("button", {
        name: "2 of 3 pages on your bar used — add a widget",
      }),
    ).toBeInTheDocument();
  });

  it("flips to the upgrade affordance at cap", () => {
    renderSidebar({ tier: "free", freeWidgetLimit: 3, sourceCount: 3 });
    expect(
      screen.getByRole("button", {
        name: "All 3 pages on your bar used — get more pages",
      }),
    ).toBeInTheDocument();
  });

  it("shows a plain add affordance on unlimited tiers", () => {
    renderSidebar({ tier: "uplink_ultimate", freeWidgetLimit: 1, sourceCount: 5 });
    expect(
      screen.getByRole("button", { name: "Add a widget" }),
    ).toBeInTheDocument();
  });

  it("navigates to the catalog on click", () => {
    const { onNavigateToMarketplace } = renderSidebar({
      tier: "free",
      sourceCount: 2,
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: "2 of 3 pages on your bar used — add a widget",
      }),
    );
    expect(onNavigateToMarketplace).toHaveBeenCalledOnce();
  });

  it("renders exactly one add affordance (no ghost rows, no top CTA)", () => {
    renderSidebar({ tier: "free", sourceCount: 1 });
    const addButtons = screen.queryAllByRole("button", {
      name: /add a widget|add source|empty slot/i,
    });
    expect(addButtons).toHaveLength(1);
  });
});

describe("Sidebar home row", () => {
  it("is present even with zero sources", () => {
    renderSidebar({ tier: "free", sourceCount: 0 });
    expect(screen.getByRole("button", { name: "Home" })).toBeInTheDocument();
  });

  it("navigates home on click", () => {
    const { onNavigateHome } = renderSidebar({ tier: "free", sourceCount: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    expect(onNavigateHome).toHaveBeenCalledOnce();
  });

  it("is marked current on the feed route", () => {
    renderSidebar({ tier: "free", sourceCount: 1, isFeed: true });
    expect(screen.getByRole("button", { name: "Home" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("keeps the moving indicator outside the scrollable widget list", () => {
    const { container } = renderSidebar({
      tier: "free",
      sourceCount: 1,
      isFeed: true,
    });
    const aside = container.querySelector("aside");
    const indicator = Array.from(aside?.children ?? []).find(
      (child) => child.getAttribute("aria-hidden") === "true",
    );

    expect(indicator).toBeInTheDocument();
  });

  it("is not marked current off the feed route", () => {
    renderSidebar({ tier: "free", sourceCount: 1, isFeed: false });
    expect(screen.getByRole("button", { name: "Home" })).not.toHaveAttribute(
      "aria-current",
    );
  });
});

describe("Sidebar account menu", () => {
  it("keeps connection status visible and accessible on the collapsed chip", () => {
    renderSidebar({ tier: "free", sourceCount: 0 });
    expect(
      screen.getByRole("button", {
        name: "Account and app. Connection status: Live.",
      }),
    ).toBeInTheDocument();
  });

  it("opens Status and What's new destinations", async () => {
    const { onNavigateToReleases, onNavigateToStatus } = renderSidebar({
      tier: "free",
      sourceCount: 0,
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: "Account and app. Connection status: Live.",
      }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: /Status/ }));
    expect(onNavigateToStatus).toHaveBeenCalledOnce();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Account and app. Connection status: Live.",
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "What's new" }),
    );
    expect(onNavigateToReleases).toHaveBeenCalledOnce();
    // Two full open/animate/query cycles on an animated menu. Comfortably
    // under a second on an idle machine, but it was already the slowest
    // test in the suite and would intermittently blow the 5s default once
    // enough files ran in parallel — a timeout, never an assertion
    // failure. The budget is the fix; the test itself is sound.
  }, 20_000);

  it("marks Status as an active account destination", () => {
    renderSidebar({ tier: "free", sourceCount: 0, isStatus: true });
    expect(
      screen.getByRole("button", {
        name: "Account and app. Connection status: Live.",
      }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("shows the tier without the redundant plan suffix", () => {
    // Rendered expanded rather than clicking a toggle: the collapse
    // button moved to the TopBar, so the rail no longer owns that
    // state. Only the chip's caption is under test here.
    renderSidebar({ tier: "super_user", sourceCount: 0, collapsed: false });
    expect(screen.getByText("Super User")).toBeInTheDocument();
    expect(screen.queryByText("Super User plan")).not.toBeInTheDocument();
  });
});

describe("Sidebar widget ordering", () => {
  it("moves widgets from their right-click menu and guards the list edges", async () => {
    const { onMoveItem } = renderSidebar({ tier: "free", sourceCount: 3 });

    fireEvent.contextMenu(screen.getByRole("button", { name: "Source 1" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move up" }));
    expect(onMoveItem).toHaveBeenCalledWith("src-1", "up");

    fireEvent.contextMenu(screen.getByRole("button", { name: "Source 0" }));
    expect(await screen.findByRole("menuitem", { name: "Move up" })).toBeDisabled();
  });
});

// ── On-air mark: what is on the ticker, at a glance, with a one-click toggle ──

describe("Sidebar ticker mark", () => {
  function renderWithTicker(collapsed = false) {
    const onToggleItemTicker = vi.fn();
    const onSelectItem = vi.fn();
    const sources = [
      { id: "sports_mlb", name: "MLB", hex: "#3b82f6", icon: TrendingUp, kind: "data" as const, onTicker: true },
      { id: "clock", name: "Clock", hex: "#6366f1", icon: TrendingUp, kind: "utility" as const, onTicker: false },
    ];
    render(
      <div id="app-shell">
        <Sidebar
          isCustomize={false} isAccount={false} isMarketplace={false} isSupport={false}
          isUpdates={false} collapsed={collapsed} isStatus={false} isFeed={false}
          activeItem="" tier="free"
          health={{ state: "live", ageMs: 0, label: "Live", description: "Connected" }}
          sources={sources}
          onNavigateHome={() => {}} onNavigateToMarketplace={() => {}} onNavigateToCustomize={() => {}}
          onNavigateToAccount={() => {}} onNavigateToSupport={() => {}} onNavigateToReleases={() => {}}
          onNavigateToStatus={() => {}} onSelectItem={onSelectItem} onInfoItem={() => {}}
          onToggleItemTicker={onToggleItemTicker} onToggleItemPin={() => {}} onMoveItem={() => {}} onRemoveItem={() => {}}
        />
      </div>,
    );
    return { onToggleItemTicker, onSelectItem };
  }

  it("shows each source's ticker state as a switch you can read without opening anything", () => {
    renderWithTicker();
    const on = screen.getByRole("switch", { name: /MLB: On the ticker/ });
    const off = screen.getByRole("switch", { name: /Clock: Off the ticker/ });
    expect(on).toHaveAttribute("aria-checked", "true");
    expect(off).toHaveAttribute("aria-checked", "false");
  });

  it("toggles on one click without navigating to the widget", () => {
    const { onToggleItemTicker, onSelectItem } = renderWithTicker();
    fireEvent.click(screen.getByRole("switch", { name: /Clock: Off the ticker/ }));
    expect(onToggleItemTicker).toHaveBeenCalledWith(expect.objectContaining({ id: "clock" }));
    expect(onSelectItem).not.toHaveBeenCalled();
  });

  it("marks only the OFF rows when collapsed, and leaves on rows clean", () => {
    renderWithTicker(true);
    const marks = screen.getAllByTestId("ticker-mark");
    expect(marks).toHaveLength(1);
    expect(marks[0].dataset.on).toBe("false");
    // No switch in the collapsed rail: the row's context menu is the toggle.
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("recedes a row that is off the ticker, so on is the normal look", () => {
    renderWithTicker();
    const off = screen.getByRole("button", { name: "Clock" });
    const on = screen.getByRole("button", { name: "MLB" });
    expect(off.dataset.offTicker).toBe("true");
    expect(on.dataset.offTicker).toBeUndefined();
  });
});

describe("Sidebar widget list while the dashboard loads (UD-4)", () => {
  it("shows placeholders while pending, a retry when it failed, nothing when ready", () => {
    dash.state = "pending";
    const { container } = renderSidebar({ tier: "free", sourceCount: 0 });
    expect(screen.getByRole("status", { name: "Loading your widgets" })).toBeInTheDocument();
    container.remove();

    dash.state = "failed";
    renderSidebar({ tier: "free", sourceCount: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(dash.retry).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("status", { name: "Loading your widgets" })).toBeNull();

    dash.state = "ready";
  });
});
