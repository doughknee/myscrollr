/**
 * The website's ticker (SCROLLR-310): the real ticker bundle in a plain
 * page, fed by the anonymous public feed. embed.html loads this; it stands
 * in for Tauri (ticker-shim.html's bootstrap, production-clean), then
 * imports src/main.tsx exactly as the app's ticker window does.
 *
 * Query params:
 *   ?widgets=nfl,npr,stocks,github  catalog ids or short names (default: the
 *                                   sports widget with games tonight, then
 *                                   the starter, Stocks + NPR). The Clock is
 *                                   always on the edge.
 *   ?theme=<family>-<light|dark>    default: Scrollr, following the visitor's
 *                                   colour scheme
 *   ?mode=pages|continuous          default pages
 *   ?keypad=0|1                     the hover keypad (default 1)
 *   ?custom=1&channel=<name>        Studio controller, no public feed
 *   ?fixture=<name>                 src/dev/__fixtures__/dashboard.<name>.json,
 *                                   rebased to now, instead of the feed
 *
 * Data: GET api.myscrollr.com/public/feed?widgets=<the bar's data widgets>
 * (SCROLLR-315; the default's first request is the whole feed, to see which
 * league plays tonight), refreshed every 30 s, timestamps as served; see feed.ts for what it lacks. If it fails or is empty, the
 * `default` fixture rebased to now. Clicks open the item in a new tab;
 * nothing is persisted, nothing is sent anywhere but the feed request.
 *
 * <html data-source="live|fixture:<name>|studio" data-ready> once the bar has
 * drawn with data; the parent page also gets {scrollrBar: "ready", widgets}.
 */
import { loadPrefs } from "../preferences";
import { applyStudioSync, fromController, mergeStudioSettings, validChannel } from "./studioBridge";
import {
  STARTER,
  feedUrl,
  fromPublicFeed,
  isUtility,
  matchEmbedRoute,
  readFeed,
  rebase,
  resolveWidget,
  sportsTonight,
  widgetRows,
} from "./feed";
import type { EmbedDashboard } from "./feed";

type Row = Record<string, unknown>;
type Args = Record<string, any>;

const FEED_URL = "https://api.myscrollr.com/public/feed";
const REFRESH_MS = 30_000;
const MAX_REFRESH_MS = 5 * 60_000;
const LABEL = "ticker";
const STORE_RID = 1;

const params = new URLSearchParams(location.search);
const isCustom = params.get("custom") === "1";
const studioChannelName = params.get("channel");
const forced = params.get("fixture");
const asked = params.has("widgets")
  ? params
      .get("widgets")!
      .split(",")
      .map((s) => resolveWidget(s.trim()))
      .filter((id): id is string => id !== null)
  : null;
const nativeFetch = window.fetch.bind(window);

// ── Data ───────────────────────────────────────────────────────────

// Only bundle the fallback default feed and optional GitHub sample in production
// embed builds (SCROLLR-497), avoiding ~290 kB of dev/test fixture chunks.
const EMBED_FIXTURES: Record<string, () => Promise<{ default: Row }>> = {
  "dashboard.default": () => import("../dev/__fixtures__/dashboard.default.json"),
  "github.board": () => import("../dev/__fixtures__/github.board.json"),
};

const fixtureCache = new Map<string, Promise<Row | null>>();

function loadRawFixture(name: string): Promise<Row | null> {
  let pending = fixtureCache.get(name);
  if (!pending) {
    const load = EMBED_FIXTURES[name];
    if (!load) return Promise.resolve(null);
    pending = load()
      .then((m) => m.default)
      .catch((err) => {
        fixtureCache.delete(name);
        throw err;
      });
    fixtureCache.set(name, pending);
  }
  return pending;
}

/** A bundled fixture, its timestamps shifted as if captured just now. */
async function fixture(name: string): Promise<Row | null> {
  const j = await loadRawFixture(name);
  if (!j) return null;
  const captured = Date.parse(String(j._captured_at));
  return Number.isNaN(captured) ? j : rebase(j, Date.now() - captured);
}

/** News rows for when the public feed has none: the default fixture's, unlinked. */
async function newsRows(): Promise<Row[]> {
  const raw = await loadRawFixture("dashboard.default");
  if (!raw) return [];
  const rss = (raw.data as Row | undefined)?.rss as Row[] | undefined;
  if (!rss?.length) return [];
  const captured = Date.parse(String(raw._captured_at));
  const rows = Number.isNaN(captured) ? rss : rebase(rss, Date.now() - captured);
  return rows.map((r) => ({ ...r, link: "" }));
}

/**
 * The bar's widgets: the page's, or the default's, chosen from the first
 * full feed and then kept, so the bar never swaps a widget under the
 * visitor and every refresh asks for just these (SCROLLR-315).
 */
let ids: string[] | null = asked;

async function live(): Promise<EmbedDashboard | null> {
  try {
    const body = await readFeed(nativeFetch, feedUrl(FEED_URL, ids));
    if (!body) return null;
    const data = body?.data as { finance?: unknown[]; sports?: { sports?: unknown[] }; rss?: unknown[] } | undefined;
    const hasRss = Array.isArray(data?.rss) && data.rss.length > 0;
    const hasAnyData = hasRss || Boolean(data?.finance?.length) || Boolean(data?.sports?.sports?.length);
    if (!hasAnyData) return null;
    ids ??= [sportsTonight(body?.data?.sports?.sports ?? [], Date.now()), ...STARTER].filter(
      (id): id is string => id !== null,
    );
    return fromPublicFeed(body, ids, hasRss ? [] : await newsRows());
  } catch {
    return null;
  }
}

async function fromFixture(name: string): Promise<EmbedDashboard> {
  const fx = ((await fixture(`dashboard.${name}`)) ?? (await fixture("dashboard.default"))) as unknown as EmbedDashboard;
  return asked ? { ...fx, widgets: widgetRows(asked) } : fx;
}

let source = isCustom ? "studio" : forced ? `fixture:${forced}` : "live";
let current: Promise<EmbedDashboard> = isCustom || forced
  ? fromFixture(isCustom ? "default" : forced!)
  : live().then((d) => {
      if (d) return d;
      source = "fixture:default";
      return fromFixture("default");
    });

// ── Store (in memory; seeded, never saved) ─────────────────────────

// The Clock (the visitor's local time) is always on the edge.
const utils = ["clock", ...(asked?.filter((id) => isUtility(id) && id !== "clock") ?? (forced === "github" ? ["github"] : []))];
const theme = /^([a-z-]+)-(light|dark)$/.exec(params.get("theme") ?? "");
const store = new Map<string, unknown>([
  ["scrollr:store-migrated", true],
  // Looks signed in indefinitely so a long-open marketing tab never drops
  // out of its mocked signed-in state (RES-M16). No token ever leaves this page.
  ["scrollr:auth", { accessToken: "embed", refreshToken: null, expiresAt: Number.MAX_SAFE_INTEGER, userSub: "embed" }],
  [
    "scrollr:settings",
    {
      appearance: theme ? { themeFamily: theme[1], themeMode: theme[2] } : undefined,
      ticker: {
        showTicker: true,
        scrollMode: params.get("mode") === "continuous" ? "continuous" : "pages",
        pageControls: params.get("keypad") !== "0",
      },
      widgets: { enabledWidgets: utils, widgetsOnTicker: utils, github: { repos: [] }, pins: [] },
    },
  ],
]);
// App's live store listener consumes complete preferences without loadPrefs().
// Before initStore the cache is empty, so loadPrefs returns desktop defaults.
if (isCustom) {
  document.documentElement.dataset.source = source;
  store.set("scrollr:settings", mergeStudioSettings(loadPrefs(), store.get("scrollr:settings") as Row));
}
// The GitHub page's sample repos and the config that tracks them (the public feed has no GitHub data, SCROLLR-312).
const seeded = utils.includes("github")
  ? fixture("github.board").then((j) => {
      store.set("scrollr:widget:github:board", { repos: j?.repos ?? [], queue: j?.queue ?? [], shipped: j?.shipped ?? [] });
      const s = store.get("scrollr:settings") as { widgets: { github: { repos: unknown } } };
      s.widgets.github.repos = j?.config ?? [];
    })
  : Promise.resolve();

// ── Tauri stand-in ─────────────────────────────────────────────────

const callbacks = new Map<number, (e: unknown) => void>();
const listeners = new Map<number, { event: string; handler: number }>();
let nextId = 1;

function deliver(event: string, payload: unknown) {
  setTimeout(() => {
    for (const [id, l] of listeners) {
      if (l.event === event) callbacks.get(l.handler)?.({ event, id, payload });
    }
  });
}

async function readDashboard(): Promise<EmbedDashboard> {
  // A controller can replace the pending fixture while its chunk downloads.
  const requested = current;
  const result = await requested;
  return requested === current ? result : current;
}

async function reply(url: string): Promise<[number, unknown]> {
  switch (matchEmbedRoute(url, location.origin)) {
    case "dashboard":
      return [200, await readDashboard()];
    case "finance_public":
      // The whole market (SCROLLR-292): what a short watchlist fills from.
      return [200, (await readDashboard()).data.finance ?? []];
    case "catalog":
      return [200, { widgets: [] }];
    case "health":
      return [200, { status: "healthy", database: "healthy", redis: "healthy", services: {} }];
    default:
      return [404, { error: "not in the embed" }];
  }
}

const requests = new Map<number, string | Uint8Array | null>();

function openTab(url: unknown) {
  if (typeof url === "string" && /^https?:\/\//.test(url)) window.open(url, "_blank", "noopener");
}

async function invoke(cmd: string, args: Args = {}): Promise<unknown> {
  switch (cmd) {
    case "plugin:event|listen": {
      const id = nextId++;
      listeners.set(id, { event: args.event, handler: args.handler });
      // Studio can send its first edit between initStore's entries() and
      // React subscribing (notably while fonts load). Replay only to the
      // new listener. The store ignores values already in its read cache.
      if (isCustom && args.event === "store://change") {
        for (const key of ["scrollr:settings", "scrollr:widget:weather:cities", "scrollr:widget:clock:timezones"]) {
          if (!store.has(key)) continue;
          const payload = { resourceId: STORE_RID, key, value: store.get(key), exists: true };
          callbacks.get(args.handler)?.({ event: args.event, id, payload });
        }
      }
      return id;
    }
    case "plugin:event|unlisten":
      listeners.delete(args.eventId);
      return;
    case "plugin:event|emit":
    case "plugin:event|emit_to":
      return deliver(args.event, args.payload);

    case "plugin:store|load":
    case "plugin:store|get_store":
      return STORE_RID;
    case "plugin:store|entries":
      await seeded;
      return [...store.entries()];
    case "plugin:store|keys":
      return [...store.keys()];
    case "plugin:store|get": {
      const v = store.get(args.key);
      return [v ?? null, v !== undefined];
    }
    case "plugin:store|set":
      store.set(args.key, args.value);
      return;
    case "plugin:store|delete":
      return store.delete(args.key);
    case "plugin:store|save":
    case "plugin:store|reload":
      return;

    case "plugin:http|fetch": {
      const rid = nextId++;
      requests.set(rid, args.clientConfig.url);
      return rid;
    }
    case "plugin:http|fetch_send": {
      const url = requests.get(args.rid) as string;
      const [status, body] = await reply(url);
      requests.set(args.rid, new TextEncoder().encode(JSON.stringify(body)));
      return { status, statusText: "", url, headers: [["content-type", "application/json"]], rid: args.rid };
    }
    case "plugin:http|fetch_read_body": {
      const body = requests.get(args.rid);
      if (body instanceof Uint8Array) {
        requests.set(args.rid, null);
        const out = new Uint8Array(body.length + 1); // last byte 0 = more to come
        out.set(body);
        return out;
      }
      requests.delete(args.rid);
      return [1];
    }

    // A cell's link opens in a new tab instead of the system browser.
    case "plugin:shell|open":
      return openTab(args.path);
    case "open_external":
      return openTab(args.url);

    case "plugin:window|get_all_windows":
      return [LABEL];
    case "plugin:window|is_visible":
      return !document.hidden;

    // The bar is docked in the page: what the shared ticker asks Rust
    // for at boot (useTickerDisplay). Keep boot.test.ts in step.
    case "ticker_display":
      return { mode: "docked", readingSize: 100, monitor: "Browser", suspended: false, pageLeader: true };
    // Window, tray, stream and presence commands: nothing to do in a page.
    case "set_ticker_visible":
    case "pin_window":
    case "position_ticker":
    case "set_hide_on_fullscreen":
    case "sync_tray_ticker":
    case "report_screen_state":
    case "set_crash_reports":
    case "start_sse":
    case "stop_sse":
    case "show_app_window":
    case "quit_app":
    case "configure_presence":
    case "sync_ticker_windows":
    case "get_system_info":
      return null;
  }
  if (import.meta.env.DEV) {
    console.warn(`[Scrollr embed] Unhandled Tauri command: ${cmd}`, args);
  }
  return null;
}

const w = window as unknown as Record<string, unknown>;
w.__TAURI_INTERNALS__ = {
  metadata: {
    currentWindow: { label: LABEL },
    currentWebview: { label: LABEL, windowLabel: LABEL },
    windows: [{ label: LABEL }],
    webviews: [{ label: LABEL, windowLabel: LABEL }],
  },
  invoke,
  transformCallback(cb: (e: unknown) => void, once = false) {
    const id = nextId++;
    callbacks.set(id, once ? (e) => { callbacks.delete(id); cb(e); } : cb);
    return id;
  },
  unregisterCallback: (id: number) => callbacks.delete(id),
  convertFileSrc: (p: string) => p,
};
w.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
  unregisterListener: (_event: string, id: number) => listeners.delete(id),
};

// The app's right-click menu is native; the page keeps the browser's own.
window.addEventListener("contextmenu", (e) => e.stopImmediatePropagation(), true);

// ── Refresh + ready ────────────────────────────────────────────────

if (isCustom) {
  const sync = (message: unknown) => applyStudioSync(message, {
    store,
    resourceId: STORE_RID,
    deliver,
    dataset: document.documentElement.dataset,
    setDashboard(dashboard) {
      current = Promise.resolve(dashboard);
    },
  });
  window.addEventListener("message", (event) => {
    if (fromController(event, window)) sync(event.data);
  });
  if (window.parent && window.parent !== window) {
    window.parent.postMessage({ scrollrBar: "studio-ready" }, location.origin);
  }
  if (validChannel(studioChannelName) && typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel("scrollr-studio:" + studioChannelName);
    channel.onmessage = (event) => sync(event.data);
    channel.postMessage({ type: "scrollr-studio:ready" });
    window.addEventListener("pagehide", (event) => {
      if (!event.persisted) channel.close();
    });
  }
} else if (!forced) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let delayMs = REFRESH_MS;

  const scheduleNext = (ms: number) => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => void poll(), ms);
  };

  const poll = async () => {
    if (document.hidden || inFlight) {
      scheduleNext(delayMs);
      return;
    }
    inFlight = true;
    try {
      const d = await live();
      if (d) {
        delayMs = REFRESH_MS;
        source = "live";
        current = Promise.resolve(d);
        deliver("dashboard:snapshot", d);
      } else {
        delayMs = Math.min(MAX_REFRESH_MS, delayMs * 2);
      }
    } finally {
      inFlight = false;
      scheduleNext(delayMs);
    }
  };

  scheduleNext(REFRESH_MS);

  const onVis = () => {
    if (!document.hidden && !inFlight) {
      delayMs = REFRESH_MS;
      scheduleNext(REFRESH_MS);
    }
  };
  document.addEventListener("visibilitychange", onVis);
  window.addEventListener(
    "pagehide",
    () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      document.removeEventListener("visibilitychange", onVis);
    },
    { once: true },
  );
}

void current.then((d) => {
  const root = document.getElementById("root")!;
  // The page around the bar shows which widgets are on it.
  const widgets = [...d.widgets.map((w) => w.widget_type), ...utils];
  const done = () => {
    setTimeout(() => {
      document.documentElement.dataset.source = source;
      document.documentElement.dataset.ready = "";
      window.parent.postMessage({ scrollrBar: "ready", widgets }, "*");
    }, 300);
  };
  if (root.childElementCount) return done();
  const mo = new MutationObserver(() => {
    if (!root.childElementCount) return;
    mo.disconnect();
    done();
  });
  mo.observe(root, { childList: true });
});

void import("./main");
