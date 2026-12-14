/**
 * Monitors: the map, the per-screen switches, and the Identify button.
 *
 * Rendered by the Ticker page under "Where" (REL-204); the page owns
 * the group, this owns the rows and the Identify button.
 *
 * The map draws PHYSICAL rects: that is the one plane where mixed-DPI
 * screens sit side by side the way Windows' Display settings shows
 * them. Logical rects divide each screen by its own scale, so a 4K
 * screen at 300 % came out a third the size, overlapping its
 * neighbour (REL-203).
 *
 * Screens are numbered in `list_monitors` order, and "Identify" flashes
 * that number on each screen so the user can match switch to glass.
 */
import { Fragment, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { toast } from "sonner";
import { useTauriListener } from "../../hooks/useTauriListener";
import {
  ActionRow,
  RowList,
  SegmentedRow,
  SettingsButton,
  ToggleRow,
} from "./SettingsControls";
import { DEFAULT_DISPLAY } from "../../lib/tickerDisplay";
import { usePlacementFailures } from "../../lib/tickerPlacement";
import { Row } from "./pages/Row";
import type { DisplayPreference } from "../../lib/tickerDisplay";

/** One `list_monitors` entry. `x/y/width/height` are logical (that
 *  screen's own scale); `physical*` are the OS's shared plane. */
export interface MonitorInfo {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  isPrimary: boolean;
  physicalX: number;
  physicalY: number;
  physicalWidth: number;
  physicalHeight: number;
}

/** "Display 3 · 3840 × 2160" — what Windows calls it, at its real size. */
export const monitorLabel = (i: number, m: MonitorInfo) =>
  `Display ${i + 1} · ${m.physicalWidth} × ${m.physicalHeight}`;

/** The attached monitors, re-listed when one is plugged or unplugged. */
export function useMonitors(): MonitorInfo[] {
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  const refresh = () =>
    invoke<MonitorInfo[]>("list_monitors")
      .then(setMonitors)
      .catch(() => {});
  useEffect(() => {
    void refresh();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useTauriListener("monitors-changed", refresh);
  return monitors;
}

export function MonitorMap({
  monitors,
  on,
  onToggle,
}: {
  monitors: MonitorInfo[];
  on: Set<string>;
  /** Click on a screen. Absent = display only. */
  onToggle?: (name: string, checked: boolean) => void;
}) {
  const minX = Math.min(...monitors.map((m) => m.physicalX));
  const minY = Math.min(...monitors.map((m) => m.physicalY));
  const maxX = Math.max(...monitors.map((m) => m.physicalX + m.physicalWidth));
  const maxY = Math.max(...monitors.map((m) => m.physicalY + m.physicalHeight));
  const pad = (maxX - minX) * 0.02;
  return (
    // The switches below are the accessible control; the rects are the
    // pointer shortcut, so the SVG stays one labelled image.
    <svg
      role="img"
      aria-label="Monitor layout"
      viewBox={`${minX - pad} ${minY - pad} ${maxX - minX + pad * 2} ${maxY - minY + pad * 2}`}
      className="mx-auto block h-24 w-full"
    >
      {monitors.map((m, i) => {
        const checked = on.has(m.name);
        // The last screen on stays on (same rule as its switch).
        const locked = checked && on.size === 1;
        return (
          <g
            key={m.name}
            data-monitor={m.name}
            onClick={
              onToggle && !locked ? () => onToggle(m.name, !checked) : undefined
            }
            className={onToggle && !locked ? "cursor-pointer" : undefined}
          >
            <rect
              x={m.physicalX}
              y={m.physicalY}
              width={m.physicalWidth}
              height={m.physicalHeight}
              rx={m.physicalWidth * 0.015}
              vectorEffect="non-scaling-stroke"
              strokeWidth={1.5}
              className={
                checked
                  ? "fill-accent/25 stroke-accent"
                  : "fill-base-250/50 stroke-edge"
              }
            />
            <text
              x={m.physicalX + m.physicalWidth / 2}
              y={m.physicalY + m.physicalHeight / 2}
              textAnchor="middle"
              dominantBaseline="central"
              fontSize={m.physicalHeight * 0.35}
              className={checked ? "fill-fg font-medium" : "fill-fg-4"}
            >
              {i + 1}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/** Flashes each screen's number on it, so switch matches glass. */
export function IdentifyButton() {
  return (
    <SettingsButton
      onClick={() => void invoke("identify_monitors").catch(() => {})}
    >
      Identify
    </SettingsButton>
  );
}

/**
 * v1.9.0: on Free, the bar on a second screen and "Fill this display" are
 * Scrollr Uplink features. Nothing saved is ever taken away: a Free account that
 * already has two screens, or a filled display, keeps them (and may turn
 * them off); only turning a new one on is gated. With one screen on,
 * picking another MOVES the bar there instead of adding it, so a Free bar
 * can still live on any screen. With several already on (saved before),
 * another one is blocked: moving would drop screens they kept.
 */
export function freeMonitorChoice(
  on: Set<string>,
  name: string,
  checked: boolean,
  locked: boolean,
): "toggle" | "move" | "block" {
  if (!locked || !checked || on.has(name)) return "toggle";
  return on.size <= 1 ? "move" : "block";
}

/** Switching this display to Fill needs Scrollr Uplink (a filled one stays). */
export function fillLocked(locked: boolean, pref: DisplayPreference): boolean {
  return locked && pref.mode === "docked";
}

/**
 * The map plus one switch per screen. `chosen` is `window.tickerMonitors`
 * (names; empty means primary, so a fresh install shows the primary
 * switched on with nothing saved). The main window turns the pref into
 * windows (routes/__root.tsx). Renders nothing until the list arrives.
 */
export function MonitorsRows({
  chosen,
  onChange,
  displays = {},
  onDisplayChange,
  freeTier = false,
  onUpgrade,
  upgradeLabel = "Upgrade",
  onSeePlans,
}: {
  chosen: string[];
  onChange: (names: string[]) => void;
  displays?: Record<string, DisplayPreference>;
  onDisplayChange?: (name: string, pref: DisplayPreference) => void;
  /** Free tier: gate new screens and new Fill displays (see freeMonitorChoice). */
  freeTier?: boolean;
  onUpgrade?: () => void;
  upgradeLabel?: string;
  /** Open the Uplink plan page: the gate toasts' action. A setting click
   *  never spends the one trial on its own, so the toast shows the plans. */
  onSeePlans?: () => void;
}) {
  const seePlans = onSeePlans ? { label: "See Uplink", onClick: onSeePlans } : undefined;
  const monitors = useMonitors();
  const failures = usePlacementFailures();
  const [retrying, setRetrying] = useState(false);
  if (monitors.length === 0) return null;

  // A bar that could not be placed stays hidden, so this page is where the
  // failure is seen (SCROLLR-405). Retrying re-runs the same sync the app
  // runs at launch and on a monitor change: serialized and repeatable, and
  // one at a time here.
  const retry = () => {
    if (retrying) return;
    setRetrying(true);
    invoke("sync_ticker_windows", { monitors: chosen, displays })
      .catch(() => {})
      .finally(() => window.setTimeout(() => setRetrying(false), 1500));
  };
  const failedRow = (key: string, label: string) => (
    <ActionRow
      key={key}
      label={label}
      description="The bar stays hidden until it is placed."
      action={retrying ? "Trying again…" : "Try again"}
      tone="accent"
      muted={retrying}
      onClick={retry}
    />
  );
  const failedOn = (name: string) => failures.some((f) => f.monitor === name);
  const unplaced = failures.filter((f) => !monitors.some((m) => m.name === f.monitor));

  const primary = monitors.find((m) => m.isPrimary) ?? monitors[0];
  const on = new Set(chosen.filter((n) => monitors.some((m) => m.name === n)));
  if (
    on.size === 0 &&
    !chosen.some((n) => displays[n]?.mode && displays[n].mode !== "docked")
  )
    on.add(primary.name);

  // Save in detection order so the first ticker window's screen is
  // stable no matter which switch was flipped last.
  const toggle = (name: string, checked: boolean) => {
    const choice = freeMonitorChoice(on, name, checked, freeTier);
    if (choice === "move") {
      onChange([name]);
      toast("Moved the bar to this screen. Show it on every screen with Scrollr Uplink.", {
        action: seePlans,
      });
      return;
    }
    if (choice === "block") {
      toast("More screens are part of Scrollr Uplink. Turn one off to use this screen instead.", {
        action: seePlans,
      });
      return;
    }
    onChange(
      monitors
        .filter((m) => (m.name === name ? checked : on.has(m.name)))
        .map((m) => m.name),
    );
  };

  return (
    <Row id="tickerMonitors">
      {unplaced.length > 0 && failedRow("unplaced", "Couldn’t place the bar")}
      <div className="border-b border-edge/60 px-4 py-3">
        <MonitorMap monitors={monitors} on={on} onToggle={toggle} />
      </div>
      <div className="border-b border-edge/60">
        <RowList>
          {monitors.map((m, i) => {
            const locked = on.size === 1 && on.has(m.name);
            const pref = displays[m.name] ?? DEFAULT_DISPLAY;
            return (
              <Fragment key={m.name}>
                <ToggleRow
                  key={m.name}
                  label={monitorLabel(i, m)}
                  badge={m.isPrimary ? "Primary" : undefined}
                  checked={on.has(m.name)}
                  disabled={locked}
                  title={locked ? "Keep at least one" : undefined}
                  onChange={(v) => toggle(m.name, v)}
                />
                {failedOn(m.name) && failedRow(`${m.name}-failed`, `Couldn’t place the bar on Display ${i + 1}`)}
                {on.has(m.name) && onDisplayChange && (
                  <>
                    <SegmentedRow
                      label={`Display ${i + 1} mode`}
                      description={
                        fillLocked(freeTier, pref)
                          ? "Fill this display for a dedicated screen. Part of Scrollr Uplink."
                          : "Fill this display for a dedicated screen."
                      }
                      value={pref.mode === "docked" ? "docked" : "fill"}
                      options={[
                        { value: "docked", label: "Docked" },
                        { value: "fill", label: "Fill this display" },
                      ]}
                      onChange={(v) => {
                        if (v === "fill" && fillLocked(freeTier, pref)) {
                          // A setting click must not spend the one trial:
                          // say why, and offer the choice explicitly.
                          toast("Fill this display is part of Scrollr Uplink.", {
                            action: seePlans,
                          });
                          return;
                        }
                        onDisplayChange(m.name, {
                          ...pref,
                          mode: v === "docked" ? "docked" : "grid",
                        });
                      }}
                    />
                    {pref.mode !== "docked" && (
                      <>
                        <SegmentedRow
                          label={`Display ${i + 1} layout`}
                          description="Page grid adapts to the screen. Ticker strip uses your Pages or Continuous bar mode."
                          value={pref.mode}
                          options={[
                            { value: "grid", label: "Page grid" },
                            { value: "strip", label: "Ticker strip" },
                          ]}
                          onChange={(v) =>
                            onDisplayChange(m.name, {
                              ...pref,
                              mode: v === "strip" ? "strip" : "grid",
                            })
                          }
                        />
                        <SegmentedRow
                          label={`Display ${i + 1} reading size`}
                          description="Larger text shows fewer items at once."
                          value={String(pref.readingSize)}
                          options={[
                            { value: "100", label: "Auto" },
                            { value: "125", label: "Larger" },
                            { value: "150", label: "Largest" },
                          ]}
                          onChange={(v) =>
                            onDisplayChange(m.name, {
                              ...pref,
                              readingSize: Number(
                                v,
                              ) as DisplayPreference["readingSize"],
                            })
                          }
                        />
                      </>
                    )}
                  </>
                )}
              </Fragment>
            );
          })}
          {freeTier && onUpgrade && (
            <ActionRow
              label="More screens with Scrollr Uplink"
              description="Put the bar on every screen, or fill a display."
              action={upgradeLabel}
              tone="accent"
              onClick={onUpgrade}
            />
          )}
        </RowList>
      </div>
    </Row>
  );
}
