/** How the bar looks and moves: theme, motion, and the preset file. */

import { FileDown, FileUp, RotateCcw } from 'lucide-react'
import { Segmented, Setting, Toggle } from './controls'
import { saveFile } from './exportFiles'
import type { StudioNotify, StudioUpdate } from './studioActions'
import type { StudioState } from '@/lib/studio/types'
import { DEFAULT_STUDIO_STATE } from '@/lib/studio/presets'
import { parsePresetJson, serializePresetJson } from '@/lib/studio/storage'
import { THEME_PALETTES } from '@/lib/studio/themes'

export function LookEditor({
  state,
  update,
  notify,
}: {
  state: StudioState
  update: StudioUpdate
  notify: StudioNotify
}) {
  const { look } = state
  const setLook = (change: Partial<StudioState['look']>) =>
    update((s) => ({ ...s, look: { ...s.look, ...change } }))
  const themes = THEME_PALETTES.filter((p) => p.mode === look.themeMode)

  async function importPreset(file: File | undefined) {
    if (!file) return
    // Room for a logo on every team; anything bigger is not a preset.
    const text =
      file.size > 16 * 1024 * 1024 ? '' : await file.text().catch(() => '')
    const next = parsePresetJson(text)
    if (!next) {
      notify("That file isn't a Studio preset")
      return
    }
    notify('Preset loaded', state)
    update(() => next)
  }

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <section aria-label="Theme" className="st-panel px-4 py-3">
        <div className="mb-3 flex min-h-9 flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-bold tracking-tight">Theme</h2>
          <Segmented
            label="Light or dark"
            value={look.themeMode}
            options={[
              { value: 'dark', label: 'Dark' },
              { value: 'light', label: 'Light' },
            ]}
            onChange={(themeMode) => setLook({ themeMode })}
          />
        </div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
          {themes.map((palette) => (
            <button
              key={palette.id}
              type="button"
              aria-pressed={palette.family === look.themeFamily}
              className="flex h-18 cursor-pointer flex-col justify-between rounded-md border border-base-400 p-3 text-left hover:border-base-content/60 aria-pressed:outline-2 aria-pressed:outline-offset-2 aria-pressed:outline-base-content"
              style={{ backgroundColor: palette.surface, color: palette.fg }}
              onClick={() => setLook({ themeFamily: palette.family })}
            >
              <span className="text-[13px] font-bold">
                {palette.familyLabel}
              </span>
              <span className="flex gap-1.5" aria-hidden="true">
                {[
                  palette.base150,
                  palette.primary,
                  palette.secondary,
                  palette.info,
                ].map((color, i) => (
                  <span
                    key={i}
                    className="size-3.5 rounded-full border"
                    style={{
                      backgroundColor: color,
                      borderColor: palette.edge2,
                    }}
                  />
                ))}
              </span>
            </button>
          ))}
        </div>
      </section>

      <div className="flex flex-col gap-4">
        <section
          aria-label="Motion"
          className="st-panel divide-y divide-base-300 px-4 py-1"
        >
          <Setting label="Motion">
            <Segmented
              label="Motion"
              value={look.scrollMode}
              options={[
                { value: 'pages', label: 'Pages' },
                { value: 'continuous', label: 'Continuous' },
              ]}
              onChange={(scrollMode) => setLook({ scrollMode })}
            />
          </Setting>
          <Setting label="Speed" hint="Continuous only, in pixels a second">
            <Segmented
              label="Speed"
              value={look.tickerSpeed}
              disabled={look.scrollMode !== 'continuous'}
              options={[
                { value: 20, label: 'Slow 20', title: '20 px/s' },
                { value: 40, label: 'Normal 40', title: '40 px/s' },
                { value: 80, label: 'Fast 80', title: '80 px/s' },
              ]}
              onChange={(tickerSpeed) => setLook({ tickerSpeed })}
            />
          </Setting>
          <Setting label="Under the mouse" hint="Continuous only">
            <Segmented
              label="Under the mouse"
              value={look.onHover}
              disabled={look.scrollMode !== 'continuous'}
              options={[
                { value: 'keep', label: 'Keep moving' },
                { value: 'slow', label: 'Slow down' },
                { value: 'pause', label: 'Pause' },
              ]}
              onChange={(onHover) => setLook({ onHover })}
            />
          </Setting>
          <Setting label="Pager controls" hint="Arrows and dots in Pages">
            <Toggle
              label={look.pageControls ? 'On' : 'Off'}
              checked={look.pageControls}
              onChange={(pageControls) => setLook({ pageControls })}
            />
          </Setting>
          <Setting label="High contrast" hint="Brighter secondary text">
            <Toggle
              label={look.highContrast ? 'On' : 'Off'}
              checked={look.highContrast}
              onChange={(highContrast) => setLook({ highContrast })}
            />
          </Setting>
        </section>

        <section aria-label="Preset file" className="st-panel px-4 py-3">
          <h2 className="text-base font-bold tracking-tight">Preset file</h2>
          <p className="mb-3 text-[13px] text-base-content/70">
            Everything on this page in one file, to back up or hand off.
          </p>
          <div className="flex flex-wrap gap-2">
            <label className="st-btn">
              <FileUp size={16} aria-hidden="true" />
              Import
              <input
                type="file"
                accept="application/json,.json"
                className="sr-only"
                onChange={(event) => {
                  void importPreset(event.target.files?.[0])
                  event.target.value = ''
                }}
              />
            </label>
            <button
              type="button"
              className="st-btn"
              onClick={() =>
                saveFile(
                  serializePresetJson(state),
                  'scrollr-studio-preset.json',
                  'application/json',
                )
              }
            >
              <FileDown size={16} aria-hidden="true" />
              Export
            </button>
            <button
              type="button"
              className="st-btn st-btn-quiet"
              onClick={() => {
                notify('Reset to the default setup', state)
                update(() => structuredClone(DEFAULT_STUDIO_STATE))
              }}
            >
              <RotateCcw size={16} aria-hidden="true" />
              Reset to Default
            </button>
          </div>
        </section>
      </div>
    </div>
  )
}
