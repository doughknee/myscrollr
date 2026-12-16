/**
 * The stage: the real bar on a backdrop, the controls that frame the shot
 * above it, and the cues that make it move below it.
 *
 * Clean Stage is this same bar grown to fill the window. The iframe is never
 * remounted, so the ticker keeps its place when the mode flips.
 */

import { Moon, Sun, TrendingUp, X, Zap } from 'lucide-react'
import { BACKDROPS, StageViewport, backdropStyle } from './StageViewport'
import { Segmented, Toggle } from './controls'
import type { RefObject } from 'react'
import type { StudioUpdate } from './studioActions'
import type {
  StudioBackdrop,
  StudioState,
  ThemePalette,
} from '@/lib/studio/types'
import { getThemePalette } from '@/lib/studio/themes'

const WIDTHS = [1280, 1440, 1920]

function BackdropSwatches({
  value,
  palette,
  onChange,
}: {
  value: StudioBackdrop
  palette: ThemePalette
  onChange: (backdrop: StudioBackdrop) => void
}) {
  return (
    <div role="group" aria-label="Backdrop" className="flex items-center gap-2">
      {BACKDROPS.map((option) => (
        <button
          key={option.id}
          type="button"
          className="st-swatch"
          style={{
            ...backdropStyle(option.id, palette),
            backgroundSize: '10px 10px',
          }}
          title={option.hex ? `${option.label} ${option.hex}` : option.label}
          aria-label={option.label}
          aria-pressed={option.id === value}
          onClick={() => onChange(option.id)}
        />
      ))}
    </div>
  )
}

export function LiveStage({
  state,
  update,
  src,
  frame,
  fit,
  onFit,
  clean,
  onExitClean,
  flashTeam,
  onFlash,
  onTick,
  cueDelay,
  onCueDelay,
}: {
  state: StudioState
  update: StudioUpdate
  src: string
  frame: RefObject<HTMLIFrameElement | null>
  fit: boolean
  onFit: (fit: boolean) => void
  clean: boolean
  onExitClean: () => void
  /** The team the quick cue scores for, or null with no live game. */
  flashTeam: string | null
  onFlash: () => void
  onTick: () => void
  cueDelay: boolean
  onCueDelay: (on: boolean) => void
}) {
  const { look, stage } = state
  const palette = getThemePalette(look.themeFamily, look.themeMode)
  const setStage = (change: Partial<StudioState['stage']>) =>
    update((s) => ({ ...s, stage: { ...s.stage, ...change } }))
  const setLook = (change: Partial<StudioState['look']>) =>
    update((s) => ({ ...s, look: { ...s.look, ...change } }))
  const setBackdrop = (backdrop: StudioBackdrop) => setStage({ backdrop })

  return (
    <section
      aria-label="Live stage"
      className="border-b border-base-300 bg-base-100"
    >
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 px-3 py-2 sm:px-4">
        <div className="flex items-center gap-3">
          <span className="st-label">Backdrop</span>
          <BackdropSwatches
            value={stage.backdrop}
            palette={palette}
            onChange={setBackdrop}
          />
        </div>
        <div className="flex items-center gap-3">
          <span className="st-label">Width</span>
          <Segmented
            label="Stage width"
            className="font-mono tabular-nums"
            value={fit ? 0 : stage.width}
            options={[
              { value: 0, label: 'Fit' },
              ...WIDTHS.map((width) => ({ value: width, label: width + 'px' })),
            ]}
            onChange={(width) => {
              onFit(width === 0)
              if (width) setStage({ width })
            }}
          />
        </div>
        <div className="flex items-center gap-3">
          <span className="st-label">Scale</span>
          <Segmented
            label="Stage scale"
            className="font-mono tabular-nums"
            value={stage.scale}
            options={[1, 1.5, 2].map((scale) => ({
              value: scale,
              label: scale + '×',
            }))}
            onChange={(scale) => setStage({ scale })}
          />
        </div>
      </div>

      {/* The reserved box keeps the page still while the bar fills the window. */}
      <div className="relative h-40">
        <StageViewport
          src={src}
          frame={frame}
          stage={stage}
          fit={fit}
          palette={palette}
          clean={clean}
        >
          {clean && (
            <div className="group absolute inset-x-0 bottom-0 flex h-28 items-end justify-center pb-6">
              <div className="pointer-events-none flex items-center gap-1 rounded-full border border-base-350 bg-base-100 p-1.5 opacity-0 shadow-lg shadow-black/40 transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
                <button
                  type="button"
                  className="st-btn st-btn-quiet rounded-full"
                  onClick={onExitClean}
                >
                  <X size={16} aria-hidden="true" />
                  Exit
                </button>
                <button
                  type="button"
                  className="st-btn st-btn-strong rounded-full"
                  disabled={!flashTeam}
                  onClick={onFlash}
                >
                  <Zap size={16} aria-hidden="true" />
                  Fire Cue
                </button>
                <div className="px-3">
                  <BackdropSwatches
                    value={stage.backdrop}
                    palette={palette}
                    onChange={setBackdrop}
                  />
                </div>
              </div>
            </div>
          )}
        </StageViewport>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 sm:px-4">
        <button
          type="button"
          className="st-btn st-btn-strong"
          disabled={!flashTeam}
          title={
            flashTeam
              ? `${flashTeam} score 3`
              : 'Set a game to Live to flash a score'
          }
          onClick={onFlash}
        >
          <Zap size={16} aria-hidden="true" />
          Quick Score Flash
        </button>
        <Toggle
          label="3s delay"
          title="Count down 3 seconds before a score changes"
          checked={cueDelay}
          onChange={onCueDelay}
        />
        <button
          type="button"
          className="st-btn"
          disabled={!state.stocks.length}
          title="Move every price a little"
          onClick={onTick}
        >
          <TrendingUp size={16} aria-hidden="true" />
          Tick Markets
        </button>
        <div className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-2">
          <Segmented
            label="Motion"
            value={look.scrollMode}
            options={[
              { value: 'pages', label: 'Pages' },
              { value: 'continuous', label: 'Continuous' },
            ]}
            onChange={(scrollMode) => setLook({ scrollMode })}
          />
          <Segmented
            label="Light or dark"
            value={look.themeMode}
            options={[
              {
                value: 'dark',
                label: (
                  <>
                    <Moon size={14} aria-hidden="true" />
                    Dark
                  </>
                ),
              },
              {
                value: 'light',
                label: (
                  <>
                    <Sun size={14} aria-hidden="true" />
                    Light
                  </>
                ),
              },
            ]}
            onChange={(themeMode) => setLook({ themeMode })}
          />
        </div>
      </div>
    </section>
  )
}
