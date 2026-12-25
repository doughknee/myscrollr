/**
 * The ticker window as a whole: the real `App`, the real bars and the real
 * dashboard query, with only the native layer (Tauri IPC, the store plugin,
 * the network) stood in for.
 *
 * SCROLLR-406: a dashboard that has not loaded, or could not load, is never
 * shown as an empty account. "You haven't added any widgets yet" is a claim
 * about the account, so it needs a dashboard that actually arrived.
 *
 * SCROLLR-407: the display-only utilities (clock, timer, System Monitor…) are
 * told when this window's bar is off or its display is suspended, so they stop.
 * What stopping means is proven in hooks/useWidgetTickerData.hidden.test.ts;
 * here it is that App really passes the same gate it renders the bar by.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

const h = vi.hoisted(() => ({
  authFetch: vi.fn<(...a: unknown[]) => unknown>(),
  emit: vi.fn<(...a: unknown[]) => Promise<void>>(async () => {}),
  signedIn: true,
  /** What the native side answers for `ticker_display` (null: no native display, a docked bar). */
  display: null as Record<string, unknown> | null,
  events: new Map<string, Set<(e: { payload: unknown }) => void>>(),
  storeKeys: new Map<string, (value: unknown) => void>(),
  /** The `active` flag App last gave the utility hook. */
  utilitiesActive: undefined as boolean | undefined,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => (cmd === "ticker_display" ? h.display : null)),
}));
vi.mock("@tauri-apps/api/event", () => ({
  emit: (...a: unknown[]) => h.emit(...a),
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    const set = h.events.get(name) ?? new Set();
    h.events.set(name, set.add(cb));
    return () => set.delete(cb);
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "ticker",
    isVisible: async () => true,
    show: async () => {},
    hide: async () => {},
  }),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ setZoom: async () => {} }),
}));
vi.mock("@tauri-apps/api/menu", () => {
  const item = { new: vi.fn(async () => ({})) };
  return { Menu: { new: vi.fn(async () => ({ popup: async () => {} })) }, Submenu: item, CheckMenuItem: item, MenuItem: item, PredefinedMenuItem: item };
});
// The store plugin: writes go nowhere, and a key's change listener is kept so
// a test can play "the main window saved new settings".
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: class {
    async entries() { return []; }
    async get() { return undefined; }
    async set() {}
    async delete() {}
    async save() {}
    async onKeyChange(key: string, cb: (value: unknown) => void) {
      h.storeKeys.set(key, cb);
      return () => {};
    }
  },
}));
vi.mock("./auth", async (orig) => ({
  ...(await orig<typeof import("./auth")>()),
  isAuthenticated: () => h.signedIn,
  hasRefreshToken: () => h.signedIn,
  isSignedOut: () => !h.signedIn,
  currentUserSub: () => (h.signedIn ? "user-a" : null),
  getValidToken: async () => (h.signedIn ? "token" : null),
  getTier: () => "free",
}));
vi.mock("./api/client", async (orig) => ({
  ...(await orig<typeof import("./api/client")>()),
  authFetch: (...a: unknown[]) => h.authFetch(...a),
  request: vi.fn(async () => ({ data: {} })),
  fetchCatalog: vi.fn(async () => {
    throw new Error("offline"); // the bundled catalog stays
  }),
}));
// Process-owned, and not this file's subject: the stream has its own tests.
vi.mock("./hooks/useSharedSSE", () => ({
  useSharedSSE: () => ({ deliveryMode: "polling", startSSE: vi.fn(), stopSSE: vi.fn() }),
}));
// The real hook, with the gate App hands it written down on the way in.
vi.mock("./hooks/useWidgetTickerData", async (orig) => {
  const actual = await orig<typeof import("./hooks/useWidgetTickerData")>();
  return {
    ...actual,
    useWidgetTickerData: (...args: Parameters<typeof actual.useWidgetTickerData>) => {
      h.utilitiesActive = args[2];
      return actual.useWidgetTickerData(...args);
    },
  };
});

import App from "./App";
import { ApiError } from "./api/client";
import { DASHBOARD_SNAPSHOT_EVENT, queryKeys } from "./api/queries";
import { removeStore, setStore } from "./lib/store";
import { loadPrefs } from "./preferences";
import { createQueryClient } from "./query";
import type { AppPreferences, ScrollMode } from "./preferences";

const game = {
  id: "g-1", league: "NFL", state: "in", start_time: new Date().toISOString(),
  home_team_name: "Bay City Vipers", home_team_score: 28, home_team_logo: "",
  away_team_name: "Metro Titans", away_team_score: 27, away_team_logo: "",
};
/** A signed-in account with one widget on the bar. */
const good = {
  data: { sports: [game] },
  widgets: [{ widget_type: "sports_nfl", enabled: true, ticker_enabled: true, config: { leagues: ["NFL"] } }],
  preferences: { default_widgets_applied: true },
};
/** A signed-in account that really has nothing installed. */
const emptyAccount = { data: {}, widgets: [], preferences: { default_widgets_applied: true } };

const SOURCELESS = /haven.t added any widgets/i;
const FAILED = /couldn.t load your widgets/i;
const LOADING = /loading live data/i;

let client: QueryClient;

// jsdom has no layout and no media queries; the bar asks for both.
vi.stubGlobal("matchMedia", (query: string) => ({
  matches: false, media: query, onchange: null,
  addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {},
  dispatchEvent: () => false,
}));
if (!globalThis.ResizeObserver) {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
}
// A 1920px bar: the pages bar plans a page only for a width it can measure.
Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1920 });

interface Setup {
  /** Utilities on the bar. A new install has the Clock; `[]` is a bar with none. */
  utilities?: string[];
  ticker?: Partial<AppPreferences["ticker"]>;
}

function prefsWith(scrollMode: ScrollMode, { utilities, ticker }: Setup = {}): AppPreferences {
  removeStore("scrollr:settings");
  const fresh = loadPrefs(); // a new install's settings
  return {
    ...fresh,
    ticker: { ...fresh.ticker, scrollMode, ...ticker },
    widgets: utilities ? { ...fresh.widgets, enabledWidgets: utilities, widgetsOnTicker: utilities } : fresh.widgets,
  };
}

function renderApp(scrollMode: ScrollMode, setup?: Setup) {
  setStore("scrollr:settings", prefsWith(scrollMode, setup));
  // The app's own client and retry rule (one retry, none on a 4xx); only the
  // wait before that retry is cut so a cold failure does not take a second.
  client = createQueryClient();
  client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retryDelay: 1 } });
  return render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
}

const emptyState = () => document.querySelector("[data-empty]")?.getAttribute("data-empty") ?? null;
const showsTheGame = () => expect(screen.getAllByText(/Vipers/).length).toBeGreaterThan(0); // the home side, on either bar

beforeEach(() => {
  h.authFetch.mockReset();
  h.emit.mockClear();
  h.signedIn = true;
  h.display = null;
  h.utilitiesActive = undefined;
  h.events.clear();
  removeStore("scrollr:dashboard");
});
afterEach(() => {
  cleanup();
  client?.clear();
});

describe.each<ScrollMode>(["pages", "continuous"])("the %s bar and the dashboard (SCROLLR-406)", (mode) => {
  it("cold load: a calm loading state, not an empty account", async () => {
    h.authFetch.mockReturnValue(new Promise(() => {})); // never answers
    renderApp(mode, { utilities: [] });
    expect(await screen.findByText(LOADING)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true");
    expect(emptyState()).toBe("loading");
    expect(screen.queryByText(SOURCELESS)).toBeNull();
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  it("cold load beside the starter Clock: the Clock shows, and still no claim about the account", async () => {
    h.authFetch.mockReturnValue(new Promise(() => {}));
    renderApp(mode); // a new install: the Clock is already on the bar
    await waitFor(() => expect(document.querySelector("[data-widget=clock]")).not.toBeNull());
    // Pages keeps its loading row beside the edge; the tape simply runs the Clock.
    expect(emptyState()).toBe(mode === "pages" ? "loading" : null);
    expect(screen.queryByText(SOURCELESS)).toBeNull();
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  it.each([
    ["the API answers 500", () => new ApiError(500, "db read failed")],
    ["the machine is offline", () => new TypeError("Failed to fetch")],
  ])("cold failure (%s): says it could not load and offers a retry, never 'no widgets'", async (_, error) => {
    h.authFetch.mockImplementation(async () => {
      throw error();
    });
    renderApp(mode);
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(emptyState()).toBe("failed");
    expect(screen.getByRole("button", { name: /try again/i })).toBeEnabled();
    expect(screen.queryByText(SOURCELESS)).toBeNull();
    // Still loading while the one retry ran; only then did it call it a failure.
    expect(h.authFetch).toHaveBeenCalledTimes(2);
  });

  it("recovery: Try again refetches here, asks the main window to, and the bar fills", async () => {
    h.authFetch.mockRejectedValue(new ApiError(500, "db read failed"));
    renderApp(mode);
    const retry = await screen.findByRole("button", { name: /try again/i });
    h.authFetch.mockReset().mockResolvedValue(good);
    fireEvent.click(retry);
    await waitFor(showsTheGame);
    expect(emptyState()).toBeNull();
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(h.emit).toHaveBeenCalledWith("dashboard-invalidate");
  });

  it("recovery: the main window's next good dashboard replaces the error without a click", async () => {
    h.authFetch.mockRejectedValue(new ApiError(503, "down"));
    renderApp(mode);
    await screen.findByText(FAILED);
    await waitFor(() => expect(h.events.get(DASHBOARD_SNAPSHOT_EVENT)?.size).toBeGreaterThan(0));
    act(() => {
      for (const deliver of h.events.get(DASHBOARD_SNAPSHOT_EVENT)!) deliver({ payload: good });
    });
    await waitFor(showsTheGame);
    expect(emptyState()).toBeNull();
  });

  it("a failed refresh keeps the last good dashboard on the bar", async () => {
    h.authFetch.mockResolvedValue(good);
    renderApp(mode);
    await waitFor(showsTheGame);

    h.authFetch.mockReset().mockRejectedValue(new ApiError(500, "db read failed"));
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.dashboard });
    });
    expect(client.getQueryState(queryKeys.dashboard)?.status).toBe("error");
    showsTheGame();
    expect(emptyState()).toBeNull();
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(screen.queryByText(SOURCELESS)).toBeNull();

    // And when the API is back, the bar never left: the error is simply gone.
    h.authFetch.mockReset().mockResolvedValue(good);
    await act(async () => {
      await client.refetchQueries({ queryKey: queryKeys.dashboard });
    });
    expect(client.getQueryState(queryKeys.dashboard)?.status).toBe("success");
    showsTheGame();
    expect(emptyState()).toBeNull();
  });

  it("an account that really is empty still gets the catalog step, once its dashboard arrived", async () => {
    h.authFetch.mockResolvedValue(emptyAccount);
    renderApp(mode);
    expect(await screen.findByText(SOURCELESS)).toBeInTheDocument();
    expect(emptyState()).toBe("sourceless");
    expect(screen.getByRole("button", { name: /browse the catalog/i })).toBeEnabled();
  });
});

describe("display-only utility polling follows this window's bar (SCROLLR-407)", () => {
  const bar = () => document.querySelector("[data-pages]");
  /** The main window saved new settings: every ticker window hears it. */
  const settingsChange = (next: AppPreferences) => act(() => h.storeKeys.get("scrollr:settings")!(next));

  it("runs while the bar is shown, stops when Show ticker is turned off, and resumes when it is turned back on", async () => {
    h.authFetch.mockResolvedValue(good);
    renderApp("pages");
    await waitFor(showsTheGame);
    expect(h.utilitiesActive).toBe(true);

    settingsChange(prefsWith("pages", { ticker: { showTicker: false } }));
    expect(bar()).toBeNull();
    expect(h.utilitiesActive).toBe(false);

    settingsChange(prefsWith("pages", { ticker: { showTicker: true } }));
    await waitFor(showsTheGame);
    expect(h.utilitiesActive).toBe(true);
  });

  it("stops while this window's display is suspended, with Show ticker still on", async () => {
    h.authFetch.mockResolvedValue(good);
    h.display = { mode: "docked", readingSize: 100, monitor: "DP-1", suspended: true, pageLeader: true };
    renderApp("pages");
    await waitFor(() => expect(h.utilitiesActive).toBe(false));
    expect(bar()).toBeNull();

    // The display comes back: the native side asks every bar to place itself again.
    h.display = { ...h.display, suspended: false };
    await waitFor(() => expect(h.events.get("ticker-reposition")?.size).toBeGreaterThan(0));
    act(() => {
      for (const reposition of h.events.get("ticker-reposition")!) reposition({ payload: null });
    });
    await waitFor(showsTheGame);
    expect(h.utilitiesActive).toBe(true);
  });
});
