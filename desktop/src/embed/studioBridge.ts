import { isThemeFamily, isThemeMode } from "../preferences";
import type { EmbedDashboard } from "./feed";

type Row = Record<string, unknown>;

function record(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function validChannel(name: string | null): name is string {
  return name !== null && /^[a-zA-Z0-9_-]{1,64}$/.test(name);
}

export function fromController(event: MessageEvent, host: Window): boolean {
  return event.origin === host.location.origin && event.source !== null &&
    (event.source === host.parent || event.source === host.opener);
}

// Only merge the documented sections. Arrays are replacements, including [].
export function mergeStudioSettings(previous: unknown, patch: Row) {
  const base = record(previous) ? previous : {};
  const section = (name: string, allowed: Record<string, (v: unknown) => boolean>) => {
    const next = { ...(record(base[name]) ? base[name] : {}) };
    const changes = patch[name];
    if (record(changes)) {
      for (const [key, valid] of Object.entries(allowed)) {
        if (valid(changes[key])) next[key] = changes[key];
      }
    }
    return next;
  };
  const bool = (v: unknown) => typeof v === "boolean";
  const strings = (v: unknown) => Array.isArray(v) && v.every((entry) => typeof entry === "string");
  const appearance = section("appearance", {
    themeFamily: isThemeFamily, themeMode: isThemeMode, highContrast: bool,
  });
  if (record(patch.appearance) && record(patch.appearance.units)) {
    const { temperature, timeFormat } = patch.appearance.units;
    const units = { ...(record(appearance.units) ? appearance.units : {}) };
    if (temperature === "fahrenheit" || temperature === "celsius") units.temperature = temperature;
    if (timeFormat === "12h" || timeFormat === "24h") units.timeFormat = timeFormat;
    appearance.units = units;
  }
  const ticker = section("ticker", {
    showTicker: bool, pageControls: bool,
    tickerSpeed: (v) => typeof v === "number" && Number.isFinite(v) && v > 0,
    scrollMode: (v) => v === "pages" || v === "continuous",
    onHover: (v) => v === "keep" || v === "slow" || v === "pause",
  });
  const widgets = section("widgets", {
    enabledWidgets: strings, widgetsOnTicker: strings, pins: Array.isArray,
  });
  return { ...base, appearance, ticker, widgets };
}

interface StudioHost {
  store: Map<string, unknown>;
  resourceId: number;
  deliver: (event: string, payload: unknown) => void;
  setDashboard: (dashboard: EmbedDashboard) => void;
  dataset: DOMStringMap;
}

export function applyStudioSync(message: unknown, host: StudioHost) {
  if (!record(message) || message.type !== "scrollr-studio:sync") return;
  const { dashboard, settings, weatherCities, clockTimezones } = message;
  const { store, resourceId, dataset, deliver } = host;

  function write(key: string, value: unknown) {
    store.set(key, value);
    deliver("store://change", { resourceId, key, value, exists: true });
  }

  if (record(dashboard) && record(dashboard.data) && Array.isArray(dashboard.widgets)
      && dashboard.widgets.every(record) && record(dashboard.preferences)) {
    host.setDashboard(dashboard as unknown as EmbedDashboard);
    deliver("dashboard:snapshot", dashboard);
  }
  if (record(settings)) {
    const key = "scrollr:settings";
    const next = mergeStudioSettings(store.get(key), settings);
    const { themeFamily, themeMode } = next.appearance;
    if (record(settings.appearance) && ("themeFamily" in settings.appearance || "themeMode" in settings.appearance)) {
      const mode = themeMode === "light" || themeMode === "dark" ? themeMode : dataset.mode ?? "dark";
      dataset.theme = `${themeFamily ?? "scrollr"}-${mode}`;
      dataset.mode = mode;
    }
    write(key, next);
  }
  if (Array.isArray(weatherCities) && weatherCities.every((city) =>
    record(city) && record(city.location) && typeof city.location.name === "string"
  )) write("scrollr:widget:weather:cities", weatherCities);
  if (Array.isArray(clockTimezones) && clockTimezones.every((tz) => typeof tz === "string")) {
    write("scrollr:widget:clock:timezones", clockTimezones);
  }
}
