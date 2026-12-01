import { lazy } from "react";
import { TrendingUp } from "lucide-react";
import { FinanceHomeRows, financeHighlight } from "./home";
import type { DataWidgetManifest } from "../../types";

/**
 * Finance data-widget manifest. Kept apart from its feed screen so ticker
 * windows and the website `/bar/` embed do not bundle `FeedTab.tsx`,
 * `@floating-ui/react`, or `sonner` (SCROLLR-497).
 */
export const financeDataWidget: DataWidgetManifest = {
  id: "finance",
  name: "Finance",
  tabLabel: "Finance",
  description: "Real-time stock and crypto prices",
  hex: "#22c55e",
  icon: TrendingUp,
  info: {
    about:
      "Track stocks, ETFs, and cryptocurrencies with live price updates. " +
      "Prices update automatically so your feed always shows the latest.",
    usage: [
      "Open Watchlist, then search the full catalog to add or remove symbols.",
      "Prices update automatically when connected.",
      "Click any symbol to view its chart on Google Finance.",
    ],
  },
  FeedTab: lazy(() => import("./FeedTab")),
  HomeRows: FinanceHomeRows,
  highlight: financeHighlight,
};
