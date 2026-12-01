import { lazy } from "react";
import { Rss } from "lucide-react";
import { RssHomeRows } from "./home";
import type { DataWidgetManifest } from "../../types";

/**
 * News/RSS data-widget manifest. Kept apart from its feed screen so ticker
 * windows and the website `/bar/` embed do not bundle `FeedTab.tsx`,
 * `FeedManager.tsx`, `sonner`, or `@floating-ui/react` (SCROLLR-497).
 */
export const rssDataWidget: DataWidgetManifest = {
  id: "rss",
  name: "News",
  tabLabel: "News",
  description: "Articles from your favorite feeds",
  hex: "#a855f7",
  icon: Rss,
  info: {
    about:
      "Collect articles from your favorite websites into one place. " +
      "New articles appear automatically as they are published.",
    usage: [
      "Manage feeds from the Feeds view (Custom RSS).",
      "Articles are sorted by publish date, newest first.",
      "Click any article to open it in your browser.",
    ],
  },
  FeedTab: lazy(() => import("./FeedTab")),
  HomeRows: RssHomeRows,
};
