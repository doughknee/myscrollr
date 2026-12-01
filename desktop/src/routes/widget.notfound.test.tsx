import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as queries from "../api/queries";
import { loadPrefs } from "../preferences";
import { ShellContext, type ShellState } from "../shell-context";
import { Route } from "./widget.$id.index";

class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", NoopObserver);
  Element.prototype.scrollTo = () => {};
});
afterEach(cleanup);

describe("unknown widget route", () => {
  it("says so in the empty-state style and leads back to the catalog", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["dashboard"], {});
    const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()();
    const widget = Route.update({ id: "/widget/$id/", path: "/widget/$id/", getParentRoute: () => rootRoute } as never);
    const catalog = createRoute({ getParentRoute: () => rootRoute, path: "/catalog", component: () => <p>Catalog page</p> });
    const router = createRouter({
      routeTree: rootRoute.addChildren([widget, catalog]),
      history: createMemoryHistory({ initialEntries: ["/widget/retired_thing"] }),
      context: { queryClient },
    });
    render(<QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>);
    expect(await screen.findByRole("heading", { name: "Widget not found" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Browse the Catalog" }));
    expect(await screen.findByText("Catalog page")).toBeInTheDocument();
  });
});

describe("widget route offline / 500 resilience (SCROLLR-495)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips /dashboard prefetch for local utility widgets when offline", async () => {
    const queryFn = vi.fn().mockRejectedValue(new Error("HTTP 500"));
    vi.spyOn(queries, "dashboardQueryOptions").mockReturnValue({
      queryKey: ["dashboard"],
      queryFn,
    } as unknown as ReturnType<typeof queries.dashboardQueryOptions>);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()();
    const widget = Route.update({ id: "/widget/$id/", path: "/widget/$id/", getParentRoute: () => rootRoute } as never);
    const router = createRouter({
      routeTree: rootRoute.addChildren([widget]),
      history: createMemoryHistory({ initialEntries: ["/widget/clock"] }),
      context: { queryClient },
    });

    const shellStub = { prefs: loadPrefs() } as unknown as ShellState;
    render(
      <ShellContext.Provider value={shellStub}>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </ShellContext.Provider>,
    );

    expect(
      await screen.findByLabelText(/add time zone/i, {}, { timeout: 5_000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/something went wrong/i)).not.toBeInTheDocument();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it("renders inline retry state instead of RouteError for data widgets when /dashboard fails", async () => {
    const queryFn = vi.fn().mockRejectedValue(new Error("HTTP 500"));
    vi.spyOn(queries, "dashboardQueryOptions").mockReturnValue({
      queryKey: ["dashboard"],
      queryFn,
    } as unknown as ReturnType<typeof queries.dashboardQueryOptions>);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()();
    const widget = Route.update({ id: "/widget/$id/", path: "/widget/$id/", getParentRoute: () => rootRoute } as never);
    const router = createRouter({
      routeTree: rootRoute.addChildren([widget]),
      history: createMemoryHistory({ initialEntries: ["/widget/finance_stocks"] }),
      context: { queryClient },
    });

    render(<QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>);

    expect(await screen.findByRole("button", { name: /try again/i })).toBeInTheDocument();
    expect(screen.queryByText(/something went wrong/i)).not.toBeInTheDocument();
  });
});
