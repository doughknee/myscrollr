import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPrefs } from "../../preferences";

class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", NoopObserver);
});

vi.mock("../../shell-context", () => ({
  useShell: () => ({
    prefs: loadPrefs(),
    onPrefsChange: vi.fn(),
  }),
}));

vi.mock("../../hooks/useDataWidgetConfig", () => ({
  useDataWidgetConfig: () => ({
    widget: { id: 1, widget_type: "news_bbc", enabled: true, ticker_enabled: true, config: {} },
    updateConfig: vi.fn(),
  }),
}));

vi.mock("../../lib/store", () => ({
  getStore: vi.fn((_k: string, fallback: unknown) => fallback),
  setStore: vi.fn(),
  onStoreChange: vi.fn(() => vi.fn()),
}));

vi.mock("../../api/queries", async (orig) => {
  const actual = await orig<typeof import("../../api/queries")>();
  return {
    ...actual,
    dashboardQueryOptions: () => ({
      queryKey: ["dashboard"],
      queryFn: async () => ({
        data: {
          rss: [
            {
              id: 1,
              guid: "g1",
              feed_url: "https://feeds.bbci.co.uk/news/rss.xml",
              title: "Safe headline",
              description: "Summary",
              link: "javascript:alert(1)",
              source_name: "BBC News",
              published_at: new Date().toISOString(),
              created_at: new Date().toISOString(),
            },
          ],
        },
        widgets: [
          {
            id: 1,
            widget_type: "news_bbc",
            enabled: true,
            ticker_enabled: true,
            config: { feeds: [{ url: "https://feeds.bbci.co.uk/news/rss.xml" }] },
          },
        ],
      }),
    }),
    rssCatalogOptions: () => ({
      queryKey: ["catalogs", "rss"],
      // Malformed non-array payload (UI-11)
      queryFn: async () => ({ feeds: [] }) as unknown as [],
    }),
  };
});

const { default: RssFeedTab } = await import("./FeedTab");

afterEach(cleanup);

describe("RssFeedTab defensive guards (UI-11 / SEC-3.2)", () => {
  it("survives a non-array /rss/feeds payload and strips unsafe javascript: hrefs", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <RssFeedTab
          mode="comfort"
          widgetId="news_bbc"
          feedContext={{ __dashboardLoaded: true, __hasConfig: true }}
        />
      </QueryClientProvider>,
    );

    const headline = await screen.findByText("Safe headline");
    const link = headline.closest("a");
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBeNull();
  });
});
