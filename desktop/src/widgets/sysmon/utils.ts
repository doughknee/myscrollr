/**
 * Shared sysmon utilities — temp sensor finders and formatters.
 *
 * Used by both the sysmon FeedTab and the ticker data hook.
 */
import type { SystemInfo } from "../../hooks/useSysmonData";
import { formatBytes } from "../../utils/format";

// ── Types ───────────────────────────────────────────────────────

type ComponentTemp = SystemInfo["components"][number];

export interface TempReading {
  temp: number;
  critical: number | null;
}

// ── Sensor finders ──────────────────────────────────────────────

/** Find CPU package/die temperature sensor. */
export function findCpuTemp(components?: ComponentTemp[]): TempReading | null {
  const m = (components ?? []).find((c) =>
    /package id|^tctl$|^tdie$/i.test(c.label),
  );
  return m ? { temp: m.temp, critical: m.critical } : null;
}

/** Find GPU temperature sensor (AMD edge/junction, nvidia, intel). */
export function findGpuTemp(components?: ComponentTemp[]): TempReading | null {
  const m = (components ?? []).find((c) =>
    /^edge$|^junction$|gpu/i.test(c.label),
  );
  return m ? { temp: m.temp, critical: m.critical } : null;
}

/**
 * Usage color — returns a semantic CSS color token based on usage percentage.
 * Up < 50%, warning < 75%, down >= 75%.
 */
export function usageColor(pct: number): string {
  if (pct < 50) return "var(--color-up)";
  if (pct < 75) return "var(--color-warning)";
  return "var(--color-down)";
}

/** Usage color as Tailwind text class — same thresholds as usageColor. */
export function usageColorClass(pct: number): string {
  if (pct < 50) return "text-up";
  if (pct < 75) return "text-warning";
  return "text-down";
}

/** Temperature color class based on distance from critical threshold. */
export function tempColorClass(temp: number, critical: number | null): string {
  if (critical && temp >= critical * 0.9) return "text-down";
  if (temp >= 80) return "text-down";
  if (temp >= 60) return "text-warning";
  return "text-up";
}

/** Format MHz as GHz when >= 1000, otherwise MHz. */
export function formatFreq(mhz: number): string {
  if (mhz >= 1000) return `${(mhz / 1000).toFixed(1)} GHz`;
  return `${mhz} MHz`;
}

/** Format watts, rounding to nearest integer. */
export function formatWatts(w: number): string {
  return `${Math.round(w)}W`;
}

/** Format network throughput from bytes per interval. */
export function formatRate(bytesPerInterval: number, intervalMs: number): string {
  return `${formatBytes(Math.round(bytesPerInterval / (intervalMs / 1000)))}/s`;
}
