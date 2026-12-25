import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { UnitsPrefs, WidgetPrefs } from "../preferences";
import { fetchSysmonData } from "./useSysmonData";
import type { SystemInfo } from "./useSysmonData";
import {
  LS_CLOCK_TIMEZONES,
  LS_TIMER_STATE,
  LS_WEATHER_CITIES,
  LS_UPTIME_MONITORS,
  LS_GITHUB_BOARD,
} from "../constants";
import { getStore, onStoreChange } from "../lib/store";
import { formatBytes, timeAgo, truncate } from "../utils/format";
import {
  weatherCodeToIcon,
  weatherCodeToLabel,
  formatTemp,
} from "../widgets/weather/types";
import { findCpuTemp, findGpuTemp } from "../widgets/sysmon/utils";
import { tzLabel } from "../widgets/clock/storage";
import type {
  ClockChipData,
  WeatherChipData,
  SysmonChipData,
  UptimeChipData,
  GitHubChipData,
  WidgetTickerData,
} from "../types";
import type { TimerState } from "../widgets/timer/types";
import type { SavedCity } from "../widgets/weather/types";
import { loadMonitors } from "../widgets/uptime/types";
import { loadBoard, nextFlash, repoChip, sameRepo, thingsFor } from "../widgets/github/types";
import type { FlashMemo } from "../widgets/github/types";
import type { GitHubBoardRepo } from "../api/client";
import { GITHUB_DEFAULTS, inQuietHours, migrateGitHub } from "../widgets/github/config";
import type { GitHubWidgetConfig } from "../widgets/github/config";

// Per window: each ticker flashes a repo once per worthy change.
const githubFlash = new Map<string, FlashMemo>();

/**
 * One tracked repo on the bar (SCROLLR-312): its pills worst first, the
 * dot, the age and the most urgent link. Quiet hours empty the pills (the
 * slot greys, the page goes) and nothing flashes; the flash fires on the
 * worst state changing or more PRs needing you (308's rule).
 */
export function githubChip(
  r: GitHubBoardRepo,
  cfg: GitHubWidgetConfig = GITHUB_DEFAULTS,
  quiet = false,
  now = Date.now(),
): GitHubChipData {
  const t = cfg.repos.find((x) => sameRepo(x.repo, r.repo));
  const chip = repoChip(r, t, quiet, now);
  const needs = chip.pills.some((p) => p.kind === "you") ? r.prs?.needs_you ?? 0 : 0;
  // The memo follows what the bar shows: leaving quiet hours with something waiting flashes once.
  const memo = nextFlash(githubFlash.get(chip.id), chip.worst, needs);
  githubFlash.set(chip.id, memo);
  const loud = cfg.flash && !quiet;
  return { ...chip, flash: loud ? memo.token : undefined, flashTone: loud ? memo.tone : undefined };
}

const EMPTY: WidgetTickerData = {
  clock: [],
  timer: [],
  weather: [],
  sysmon: [],
  uptime: [],
  github: [],
  githubThings: [],
};

// ── Time formatting helpers ─────────────────────────────────────

const formatters = new Map<string, Intl.DateTimeFormat>();

/**
 * One formatter per locale, zone and option set. Constructing one costs far
 * more than formatting with it, and the clock rebuilds every chip each second
 * (four formatters per zone). A bad zone throws before it is stored.
 */
export function formatterFor(
  locale: string | undefined,
  opts: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = `${locale ?? ""}|${JSON.stringify(opts)}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, opts);
    formatters.set(key, f);
  }
  return f;
}

function formatTime(
  date: Date,
  tz: string | undefined,
  format: string,
): string {
  const opts: Intl.DateTimeFormatOptions = {
    hour: "numeric",
    minute: "2-digit",
    hour12: format === "12h",
    ...(tz ? { timeZone: tz } : {}),
  };
  return formatterFor("en-US", opts).format(date);
}

/**
 * The zone's date, e.g. "Fri, Sep 4".
 *
 * Date only. This used to lead with the zone's short name ("CDT \u00B7 Fri,
 * Sep 4"), but the chip's detail row already ends with the numeric
 * offset, so the row read "CDT \u00B7 Fri, Sep 4 \u00B7 GMT-5" \u2014 the same zone
 * named twice, and for a non-local zone the name is often just "GMT+9"
 * again. The offset is the one that is unambiguous; the name goes.
 */
function formatDetail(date: Date, tz: string | undefined): string {
  return formatterFor("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(tz ? { timeZone: tz } : {}),
  }).format(date);
}

function tzShortLabel(tz: string): string {
  const city = tzLabel(tz);
  // Abbreviate long city names for ticker chips
  if (city.length > 10) {
    const words = city.split(" ");
    return words
      .map((w) => w[0])
      .join("")
      .toUpperCase();
  }
  return city;
}

// ── Timer helpers ───────────────────────────────────────────────

function getTimerChipData(
  state: TimerState,
  longBreakEvery: number,
): ClockChipData | null {
  const isRunning = state.startedAt != null;
  const elapsed = isRunning
    ? state.bankedMs + (Date.now() - state.startedAt!)
    : state.bankedMs;

  if (!isRunning && elapsed === 0) return null; // No active timer

  const isCountUp = state.mode === "stopwatch";
  const totalMs = isCountUp
    ? elapsed
    : Math.max(0, state.targetSecs * 1000 - elapsed);
  const totalSecs = Math.floor(totalMs / 1000);
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  const value = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;

  const mode = state.mode.charAt(0).toUpperCase() + state.mode.slice(1);
  const sessions = state.completedSessions ?? 0;
  const detail =
    state.mode === "pomodoro"
      ? `${mode} \u00B7 ${sessions}/${longBreakEvery} sessions`
      : mode;

  return {
    id: "timer",
    kind: "timer",
    label: "Timer",
    value,
    detail,
    // Spine inputs. A stopwatch counts UP with no target, so it has no
    // fraction to draw and deliberately reports neither — the chip
    // hides the spine rather than inventing a finish line.
    remainingSec: isCountUp ? undefined : Math.floor(totalMs / 1000),
    totalSec: isCountUp ? undefined : state.targetSecs,
    // startedAt === null is the pause marker: elapsed time is banked
    // and the clock isn't running.
    paused: !isRunning,
    endsAt:
      isCountUp || !isRunning ? undefined : formatEndTime(Date.now() + totalMs),
  };
}

/** "3:10 PM" — when a running timer will finish. */
function formatEndTime(ts: number): string {
  return formatterFor(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(ts);
}

/**
 * Is it night in this zone?
 *
 * A flat hour window rather than real sunrise/sunset: a clock chip has
 * no location, only a timezone, and a timezone covers too much latitude
 * to place the sun. 20:00-06:00 is the "would it be rude to call"
 * window, which is what the dimming is actually communicating.
 *
 * Weather chips do NOT use this — they get isDay from the provider,
 * which knows where the city is.
 */
function isNightIn(now: Date, tz: string | undefined): boolean {
  try {
    const hour = Number(
      formatterFor("en-US", {
        hour: "numeric",
        hour12: false,
        timeZone: tz,
      }).format(now),
    );
    if (!Number.isFinite(hour)) return false;
    return hour >= 20 || hour < 6;
  } catch {
    // Invalid timezone strings are user-supplied. No dimming beats a
    // crashed ticker.
    return false;
  }
}

/** "UTC-4" for the detail row. Empty when the zone can't be resolved. */
function utcOffsetLabel(now: Date, tz: string | undefined): string {
  try {
    const parts = formatterFor("en-US", {
      timeZone: tz,
      timeZoneName: "shortOffset",
    }).formatToParts(now);
    return parts.find((p) => p.type === "timeZoneName")?.value ?? "";
  } catch {
    return "";
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  for (const k of Object.keys(ao)) {
    if (!deepEqual(ao[k], bo[k])) return false;
  }
  for (const k of Object.keys(bo)) {
    if (bo[k] !== undefined && !(k in ao)) return false;
  }
  return true;
}

/**
 * Merge freshly built chips into the data, keeping the same object when
 * nothing on them changed. The clock rebuilds every second, but its chips
 * read hours and minutes: handing React a new object each second re-rendered
 * the whole bar and rebuilt every Continuous chip, 59 times a minute for
 * nothing (SCROLLR-463, PF-8).
 */
export function mergeChips(prev: WidgetTickerData, patch: Partial<WidgetTickerData>): WidgetTickerData {
  for (const k of Object.keys(patch) as (keyof WidgetTickerData)[]) {
    if (!deepEqual(prev[k], patch[k])) return { ...prev, ...patch };
  }
  return prev;
}

// ── Visibility ──────────────────────────────────────────────────

/** How often a window with utilities on asks the OS whether it is still on screen. */
const VISIBLE_CHECK_MS = 2_000;

/**
 * Is this window on screen? Asked only for what the app cannot know by itself:
 * hide-on-fullscreen hides the native window without a word to the webview
 * (`useProductActivity` asks the same question). A bar the app turned off
 * (Show ticker, a suspended display) never gets here: the caller passes
 * `active` false and this stops asking too, so a hidden bar makes no IPC call
 * at all (SCROLLR-407). A failed or missing answer counts as visible: showing
 * too much beats freezing a bar.
 */
function useWindowVisible(active: boolean): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    if (!active) return;
    // A bar that was just turned back on is on screen until the OS says
    // otherwise: an old "hidden" must not hold back its first refresh.
    setVisible(true);
    let stopped = false;
    const check = () => {
      try {
        void getCurrentWindow()
          .isVisible()
          .then((v) => {
            if (!stopped) setVisible(v !== false);
          })
          .catch(() => {});
      } catch {
        /* no native window (tests, a plain browser) */
      }
    };
    check();
    const id = setInterval(check, VISIBLE_CHECK_MS);
    document.addEventListener("visibilitychange", check);
    return () => {
      stopped = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", check);
    };
  }, [active]);
  return visible;
}

// ── Shared store keys ───────────────────────────────────────────

/** Every store key a utility chip is built from; other windows write them. */
const UTILITY_STORE_KEYS = [
  LS_CLOCK_TIMEZONES,
  LS_TIMER_STATE,
  LS_WEATHER_CITIES,
  LS_UPTIME_MONITORS,
  LS_GITHUB_BOARD,
];

// ── Hook ────────────────────────────────────────────────────────

export function useWidgetTickerData(
  widgetPrefs: WidgetPrefs,
  /** App-wide °F/°C and 12h/24h (`prefs.appearance.units`). */
  units: UnitsPrefs,
  /**
   * Is this window's bar being shown: Show ticker on and its display not
   * suspended. While false nothing here draws or polls: no clock or timer
   * tick, no System Monitor probe, no visibility probe, no state update. The
   * chips are display-only, so nothing else waits on them. What does keep
   * running is this window's copy of the shared stores (see below), and the
   * stream, which belongs to the process and is not touched here.
   */
  active = true,
): WidgetTickerData {
  const [data, setData] = useState<WidgetTickerData>(EMPTY);
  const sysInfoRef = useRef<SystemInfo | null>(null);
  // The System Monitor read in flight, if any. Held across pauses: a bar
  // turned off and on during a slow sensor call joins that call instead of
  // stacking another one on the OS.
  const sysmonRead = useRef<Promise<SystemInfo> | null>(null);

  // Keep this window's copy of the shared stores current for as long as it
  // lives, shown or not. The store copies another window's write into this
  // window's cache only for a key somebody here has subscribed to, and never
  // replays what it missed (lib/store). If the subscription followed the bar,
  // a ticker that starts hidden would come back with whatever was on disk at
  // launch: after a sign-out in the main window, the previous account's
  // GitHub pull requests. These listeners draw nothing; drawing is gated below.
  useEffect(() => {
    const offs = UTILITY_STORE_KEYS.map((key) => onStoreChange(key, () => {}));
    return () => offs.forEach((off) => off());
  }, []);

  const enabledWidgets = useMemo(
    () => new Set(widgetPrefs.widgetsOnTicker),
    [widgetPrefs.widgetsOnTicker],
  );
  // Off, suspended or hidden behind a fullscreen app: stop every timer below;
  // showing again rebuilds at once. `active` is known here and now; the OS
  // answer (fullscreen) is only asked for while the bar is on.
  const onScreen = useWindowVisible(active && enabledWidgets.size > 0);
  const visible = active && onScreen;
  // The GitHub config (SCROLLR-312), stable across renders that did not change it.
  const githubJson = JSON.stringify(widgetPrefs.github ?? null);
  const githubCfg = useMemo(() => migrateGitHub(JSON.parse(githubJson)), [githubJson]);

  // ── Build clock chips ─────────────────────────────────────────
  const buildClockChips = useCallback((): ClockChipData[] => {
    if (!enabledWidgets.has("clock")) return [];
    const chips: ClockChipData[] = [];
    const now = new Date();
    const format = units.timeFormat;

    // Local time, then every tracked world clock: if you track it, it's
    // on the ticker (docs/CHIP_SPEC.md §8 — no per-item selection).
    chips.push({
      id: "clock-local",
      kind: "clock",
      label: "Local",
      value: formatTime(now, undefined, format),
      detail: formatDetail(now, undefined),
      night: isNightIn(now, undefined),
      offset: utcOffsetLabel(now, undefined),
    });

    const tzs = getStore<string[]>(LS_CLOCK_TIMEZONES, []);
    for (const tz of Array.isArray(tzs) ? tzs : []) {
      chips.push({
        id: `clock-${tz}`,
        kind: "clock",
        label: tzShortLabel(tz),
        value: formatTime(now, tz, format),
        detail: formatDetail(now, tz),
        night: isNightIn(now, tz),
        offset: utcOffsetLabel(now, tz),
      });
    }

    return chips;
  }, [enabledWidgets, units.timeFormat]);

  // ── Build timer chips ─────────────────────────────────────────
  const buildTimerChips = useCallback((): ClockChipData[] => {
    if (!enabledWidgets.has("timer")) return [];

    const state = getStore<TimerState | null>(LS_TIMER_STATE, null);
    if (!state) return [];

    const chip = getTimerChipData(
      state,
      widgetPrefs.timer.pomodoro.longBreakEvery,
    );
    return chip ? [chip] : [];
  }, [widgetPrefs.timer, enabledWidgets]);

  // ── Build weather chips ───────────────────────────────────────
  const buildWeatherChips = useCallback((): WeatherChipData[] => {
    if (!enabledWidgets.has("weather")) return [];
    const chips: WeatherChipData[] = [];
    const unit = units.temperature;

    const cities = getStore<SavedCity[]>(LS_WEATHER_CITIES, []);

    for (const city of Array.isArray(cities) ? cities : []) {
      const name = city.location.name;
      const w = city.weather;
      const temp =
        w?.temperature != null
          ? formatTemp(w.temperature, unit, true)
          : "--";
      const feelsLike =
        w?.feelsLike != null
          ? formatTemp(w.feelsLike, unit, true)
          : "--";
      const icon =
        w?.weatherCode != null ? weatherCodeToIcon(w.weatherCode) : "\u2601";
      const condition =
        w?.weatherCode != null ? weatherCodeToLabel(w.weatherCode) : "";

      chips.push({
        id: `weather-${name}`,
        label: truncate(name, 12),
        temp,
        unit,
        icon,
        detail: condition
          ? `${condition} \u00B7 Feels ${feelsLike}`
          : undefined,
        // Range bar inputs. Celsius as the provider sends it, NOT
        // the formatted string — the bar does arithmetic. `unit` says how
        // to print low/high (formatTempRange).
        tempValue: w?.temperature,
        high: w?.tempMax,
        low: w?.tempMin,
        // Provider-reported, not computed from the clock: sunrise and
        // sunset move with latitude and season, so a hardcoded hour
        // range would be wrong for most of the planet most of the year.
        night: w?.isDay === false,
        alert: w?.alert,
      });
    }

    return chips;
  }, [enabledWidgets, units.temperature]);

  // ── Build sysmon chips ────────────────────────────────────────
  const buildSysmonChips = useCallback((): SysmonChipData[] => {
    if (!enabledWidgets.has("sysmon")) return [];
    const info = sysInfoRef.current;
    if (!info) return [];

    const cfg = widgetPrefs.sysmon;
    const chips: SysmonChipData[] = [];
    const tu = units.temperature;

    if (cfg.ticker.cpu) {
      const pct = Math.round(info.cpuUsage);
      const freq = info.cpuFreqMhz
        ? `${(info.cpuFreqMhz / 1000).toFixed(1)} GHz`
        : "";
      const sensor = findCpuTemp(info.components);
      const temp = sensor ? formatTemp(sensor.temp, tu, true) : "";
      chips.push({
        id: "sysmon-cpu",
        label: "CPU",
        value: `${pct}%`,
        percent: pct,
        detail: [freq, temp].filter(Boolean).join(" \u00B7 ") || undefined,
        hot: pct >= 80,
      });
    }

    if (cfg.ticker.memory) {
      const pct = Math.round((info.memUsed / info.memTotal) * 100);
      const used = formatBytes(info.memUsed);
      const total = formatBytes(info.memTotal);
      chips.push({
        id: "sysmon-mem",
        label: "RAM",
        value: `${pct}%`,
        percent: pct,
        detail: `${used} / ${total}`,
        hot: pct >= 85,
      });
    }

    if (cfg.ticker.gpu && info.gpuUsage != null) {
      const pct = Math.round(info.gpuUsage);
      const clock = info.gpuClockMhz ? `${info.gpuClockMhz} MHz` : "";
      const sensor = findGpuTemp(info.components);
      const temp = sensor ? formatTemp(sensor.temp, tu, true) : "";
      chips.push({
        id: "sysmon-gpu",
        label: "GPU",
        value: `${pct}%`,
        percent: pct,
        detail: [clock, temp].filter(Boolean).join(" \u00B7 ") || undefined,
        hot: pct >= 80,
      });
    }

    if (cfg.ticker.gpuPower && info.gpuPowerWatts != null) {
      const watts = Math.round(info.gpuPowerWatts);
      const cap = info.gpuPowerCapWatts
        ? `/ ${Math.round(info.gpuPowerCapWatts)}W`
        : "";
      chips.push({
        id: "sysmon-pwr",
        label: "GPU",
        value: `${watts}W`,
        detail: cap ? `${watts}W ${cap} TDP` : undefined,
        hot: false,
      });
    }

    return chips;
  }, [widgetPrefs.sysmon, enabledWidgets, units.temperature]);

  /**
   * "45s" / "4m" / "2h11m" — short enough for a chip's value slot.
   *
   * Deliberately coarse above an hour: a monitor that's been down for
   * two hours doesn't need the seconds, and a value that reflows every
   * second would jiggle the whole rail.
   */
  function compactDuration(ms: number): string {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    if (totalSec < 60) return `${totalSec}s`;
    const totalMin = Math.floor(totalSec / 60);
    if (totalMin < 60) return `${totalMin}m`;
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    return mins === 0 ? `${hours}h` : `${hours}h${mins}m`;
  }

  // ── Build uptime chips ────────────────────────────────────────
  const buildUptimeChips = useCallback((): UptimeChipData[] => {
    if (!enabledWidgets.has("uptime")) return [];
    const monitors = loadMonitors();
    if (monitors.length === 0) return [];

    const chips: UptimeChipData[] = [];

    for (const mon of monitors) {
      const uptimeStr =
        mon.uptimePercent != null
          ? `${mon.uptimePercent.toFixed(mon.uptimePercent === 100 ? 0 : 1)}%`
          : "--";

      const statusLabel =
        mon.status.charAt(0).toUpperCase() + mon.status.slice(1);
      const respTime = mon.responseTime != null ? `${mon.responseTime}ms` : "";
      const checked = timeAgo(mon.lastChecked, { suffix: true });
      const detail = [statusLabel, respTime, checked]
        .filter(Boolean)
        .join(" \u00B7 ");

      chips.push({
        id: `uptime-${mon.id}`,
        label: truncate(mon.name, 20),
        status: mon.status,
        uptime: uptimeStr,
        detail: detail || undefined,
        heartbeats:
          mon.recentHeartbeats.length > 0 ? mon.recentHeartbeats : undefined,
        // Down chips show how long it's been down instead of an uptime
        // percentage — see UptimeChipData.outageFor.
        outageFor:
          mon.status === "down" && mon.downSince
            ? compactDuration(Date.now() - new Date(mon.downSince).getTime())
            : undefined,
        responseAvg: respTime ? `${respTime} avg` : undefined,
      });
    }

    return chips;
  }, [enabledWidgets]);

  // ── Build github chips, and the page's fill ───────────────────
  const buildGithub = useCallback((): Pick<WidgetTickerData, "github" | "githubThings"> => {
    if (!enabledWidgets.has("github")) {
      githubFlash.clear();
      return { github: [], githubThings: [] };
    }
    const quiet = inQuietHours(githubCfg.quietHours);
    // Only repos still tracked, in config order: a removed one leaves at once.
    const board = loadBoard();
    const github = githubCfg.repos.flatMap((t) => {
      const r = board.repos.find((b) => sameRepo(b.repo, t.repo));
      return r ? [githubChip(r, githubCfg, quiet)] : [];
    });
    // Prune flash memos for repos no longer tracked so `githubFlash` stays bounded (PERF-19).
    const activeIds = new Set(github.map((c) => c.id));
    for (const key of githubFlash.keys()) {
      if (!activeIds.has(key)) githubFlash.delete(key);
    }
    return { github, githubThings: quiet ? [] : thingsFor(board, githubCfg.repos) };
  }, [enabledWidgets, githubCfg]);

  // ── Polling intervals ─────────────────────────────────────────

  useEffect(() => {
    const hasClock = enabledWidgets.has("clock");
    const hasTimer = enabledWidgets.has("timer");
    const hasWeather = enabledWidgets.has("weather");
    const hasSysmon = enabledWidgets.has("sysmon");
    const hasUptime = enabledWidgets.has("uptime");
    const hasGithub = enabledWidgets.has("github");

    if (
      !hasClock &&
      !hasTimer &&
      !hasWeather &&
      !hasSysmon &&
      !hasUptime &&
      !hasGithub
    ) {
      setData(EMPTY);
      return;
    }
    if (!visible) return;

    const patch = (p: Partial<WidgetTickerData>) => setData((prev) => mergeChips(prev, p));

    // Build initial data
    const refresh = () => {
      setData({
        clock: buildClockChips(),
        timer: buildTimerChips(),
        weather: buildWeatherChips(),
        sysmon: buildSysmonChips(),
        uptime: buildUptimeChips(),
        ...buildGithub(),
      });
    };

    // Clock: update every second
    const clockInterval = hasClock
      ? setInterval(() => {
          patch({ clock: buildClockChips() });
        }, 1000)
      : null;

    // Timer: update every second while enabled for live elapsed time
    const timerInterval = hasTimer
      ? setInterval(() => {
          patch({ timer: buildTimerChips() });
        }, 1000)
      : null;

    // Weather: listen for store changes instead of polling
    // (weatherQueryOptions in __root.tsx writes to LS_WEATHER_CITIES on every fetch)
    const unsubWeatherCities = hasWeather
      ? onStoreChange<SavedCity[]>(LS_WEATHER_CITIES, () => {
          patch({ weather: buildWeatherChips() });
        })
      : null;

    // Timer: listen for store changes
    const unsubTimerState = hasTimer
      ? onStoreChange<TimerState | null>(LS_TIMER_STATE, () => {
          patch({ timer: buildTimerChips() });
        })
      : null;

    // Clock: listen for store changes (timezones)
    const unsubClockTimezones = hasClock
      ? onStoreChange<string[]>(LS_CLOCK_TIMEZONES, () => {
          patch({ clock: buildClockChips() });
        })
      : null;

    // Uptime: listen for store changes (monitor data written by FeedTab)
    const unsubUptimeMonitors = hasUptime
      ? onStoreChange(LS_UPTIME_MONITORS, () => {
          patch({ uptime: buildUptimeChips() });
        })
      : null;

    // GitHub: listen for store changes (repo data written by FeedTab)
    const unsubGithubRepos = hasGithub
      ? onStoreChange(LS_GITHUB_BOARD, () => {
          patch(buildGithub());
        })
      : null;

    // Sysmon: poll Tauri IPC every 2 s (same cadence as the feed tab;
    // fixed since REL-206 dropped the inert "Every Ns" select), with an
    // in-flight guard so slow WMI/sensor calls never stack overlapping polls.
    let cancelled = false;
    let sysmonInFlight = false;
    const pollSysmon = async () => {
      if (sysmonInFlight) return;
      sysmonInFlight = true;
      try {
        sysmonRead.current ??= fetchSysmonData().finally(() => {
          sysmonRead.current = null;
        });
        // Kept even if this run was cancelled meanwhile: it is the newest
        // reading there is, and the next resume paints from it.
        sysInfoRef.current = await sysmonRead.current;
        if (!cancelled) patch({ sysmon: buildSysmonChips() });
      } catch {
        /* ignore IPC failures */
      } finally {
        sysmonInFlight = false;
      }
    };

    const sysmonMs = 2_000;
    const sysmonInterval = hasSysmon
      ? setInterval(() => {
          void pollSysmon();
        }, sysmonMs)
      : null;

    // Uptime: re-read cached store data at the FeedTab's fixed poll
    // cadence (the FeedTab does the actual fetching)
    const uptimeMs = 60_000;
    const uptimeInterval = hasUptime
      ? setInterval(() => {
          patch({ uptime: buildUptimeChips() });
        }, uptimeMs)
      : null;

    // GitHub: same, every minute (the store is written only on a change,
    // so this is what moves the chip's age)
    const githubMs = 60_000;
    const githubInterval = hasGithub
      ? setInterval(() => {
          patch(buildGithub());
        }, githubMs)
      : null;

    // First build, on every start: a cold launch, a resume, a changed
    // setting. Everything that can be built here and now is, at once: the
    // clock must never sit on the time the bar was hidden at, nor weather or
    // GitHub wait, because a sensor call is slow or stuck. System Monitor is
    // drawn from its last reading (none yet on a cold launch) and patched in
    // by itself whenever its read lands.
    refresh();
    if (hasSysmon) void pollSysmon();

    return () => {
      cancelled = true;
      if (clockInterval) clearInterval(clockInterval);
      if (timerInterval) clearInterval(timerInterval);
      unsubWeatherCities?.();
      unsubTimerState?.();
      unsubClockTimezones?.();
      unsubUptimeMonitors?.();
      unsubGithubRepos?.();
      if (sysmonInterval) clearInterval(sysmonInterval);
      if (uptimeInterval) clearInterval(uptimeInterval);
      if (githubInterval) clearInterval(githubInterval);
    };
    // Suppressed: JSON.stringify stabilizes the dep by value instead of reference,
    // so the effect only re-runs when the array contents actually change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    JSON.stringify(widgetPrefs.widgetsOnTicker),
    visible,
    buildClockChips,
    buildTimerChips,
    buildWeatherChips,
    buildSysmonChips,
    buildUptimeChips,
    buildGithub,
  ]);

  return data;
}
