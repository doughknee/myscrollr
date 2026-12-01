import { lazy } from "react";
import { Trophy } from "lucide-react";
import { SportsHomeRows, sportsHighlight } from "./home";
import type { DataWidgetManifest } from "../../types";

/**
 * Sports data-widget manifest. Kept apart from its feed screen so ticker
 * windows and the website `/bar/` embed do not bundle `FeedTab.tsx`,
 * `ScoresTab`, `ScheduleTab`, `StandingsTab`, or `@floating-ui/react`
 * (SCROLLR-497).
 */
export const sportsDataWidget: DataWidgetManifest = {
  id: "sports",
  name: "Sports",
  tabLabel: "Sports",
  description: "Live scores and game updates",
  hex: "#f97316",
  icon: Trophy,
  info: {
    about:
      "Follow live scores across NFL, NBA, MLB, NHL, MLS, and more. " +
      "Scores update automatically when they change.",
    usage: [
      "Set your favorite team and time window from the top bar.",
      "Live games show a status indicator and scores update automatically.",
      "Final scores highlight the winning team in bold.",
    ],
  },
  FeedTab: lazy(() => import("./FeedTab")),
  HomeRows: SportsHomeRows,
  highlight: sportsHighlight,
};
