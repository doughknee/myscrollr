/** The studio's top bar: what this is, a starting point, and the way out. */

import { Circle, Download, ExternalLink, Link2, Maximize2 } from 'lucide-react'
import ScrollrSVG from '@/components/ScrollrSVG'
import { STUDIO_PRESETS } from '@/lib/studio/presets'

function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export function StudioToolbar({
  onPreset,
  onCleanStage,
  onPopOut,
  recording,
  seconds,
  onRecord,
  onShare,
  packing,
  onDownloadPack,
}: {
  onPreset: (id: string) => void
  onCleanStage: () => void
  onPopOut: () => void
  recording: boolean
  seconds: number
  onRecord: () => void
  onShare: () => void
  packing: boolean
  onDownloadPack: () => void
}) {
  return (
    <header className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 border-b border-base-300 bg-base-100 px-3 py-2 sm:px-4 lg:h-12 lg:flex-nowrap lg:py-0">
      <div className="order-1 flex flex-none items-center gap-2.5 lg:order-none">
        <ScrollrSVG width={22} height={22} />
        <h1 className="text-sm font-bold tracking-tight whitespace-nowrap">
          Commercial Studio
        </h1>
      </div>

      {/* A preset loads a starting point; it is an action, not a mode. */}
      <div className="order-3 min-w-40 flex-1 lg:order-none lg:min-w-0 lg:flex-none">
        <select
          aria-label="Load a preset"
          className="st-input lg:w-44 2xl:hidden"
          value=""
          onChange={(event) => onPreset(event.target.value)}
        >
          <option value="" disabled>
            Presets
          </option>
          {STUDIO_PRESETS.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.name}
            </option>
          ))}
        </select>
        <div
          role="group"
          aria-label="Load a preset"
          className="hidden items-center gap-1 2xl:flex"
        >
          {STUDIO_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="st-btn st-btn-quiet"
              title={preset.description}
              onClick={() => onPreset(preset.id)}
            >
              {preset.name}
            </button>
          ))}
        </div>
      </div>

      <div className="order-2 ml-auto flex flex-none items-center gap-1.5 lg:order-none">
        <button
          type="button"
          className="st-btn max-md:w-9 max-md:px-0"
          aria-label="Clean Stage"
          title="Show only the stage (F)"
          onClick={onCleanStage}
        >
          <Maximize2 size={15} aria-hidden="true" />
          <span className="max-md:hidden xl:hidden">Clean</span>
          <span className="max-xl:hidden">Clean Stage</span>
          <kbd className="rounded border border-base-400 px-1 font-mono text-xs text-base-content/70 max-xl:hidden">
            F
          </kbd>
        </button>
        <button
          type="button"
          className="st-btn max-md:w-9 max-md:px-0"
          aria-label="Pop Out Stage"
          title="Open the stage in its own window, for OBS or a second monitor"
          onClick={onPopOut}
        >
          <ExternalLink size={15} aria-hidden="true" />
          <span className="max-md:hidden xl:hidden">Pop out</span>
          <span className="max-xl:hidden">Pop Out Stage</span>
        </button>
        <button
          type="button"
          className="st-btn max-md:w-9 max-md:px-0 xl:w-28"
          aria-label={recording ? 'Stop recording' : 'Record Clip'}
          aria-pressed={recording}
          title={
            recording ? 'Stop and save the clip' : 'Record this tab to a WebM'
          }
          onClick={onRecord}
        >
          {recording ? (
            <>
              <span
                aria-hidden="true"
                className="size-2.5 flex-none animate-pulse-dot rounded-full bg-secondary"
              />
              <span className="font-mono tabular-nums max-md:hidden">
                {clock(seconds)}
              </span>
            </>
          ) : (
            <>
              <Circle
                size={11}
                aria-hidden="true"
                className="fill-base-content/70 text-base-content/70"
              />
              <span className="max-md:hidden xl:hidden">Record</span>
              <span className="max-xl:hidden">Record Clip</span>
            </>
          )}
        </button>
        <button
          type="button"
          className="st-btn max-md:w-9 max-md:px-0"
          aria-label="Share Link"
          title="Copy a link that opens this exact setup"
          onClick={onShare}
        >
          <Link2 size={15} aria-hidden="true" />
          <span className="max-md:hidden xl:hidden">Share</span>
          <span className="max-xl:hidden">Share Link</span>
        </button>
      </div>

      <button
        type="button"
        className="st-btn st-btn-primary order-4 lg:order-none"
        disabled={packing}
        title="Layered SVGs, logos, fonts and theme colours in one .zip"
        onClick={onDownloadPack}
      >
        <Download size={15} aria-hidden="true" />
        <span className="hidden lg:inline xl:hidden">Download</span>
        <span className="lg:hidden xl:inline">Download Asset Pack</span>
        <span className="font-mono text-xs">.zip</span>
      </button>
    </header>
  )
}
