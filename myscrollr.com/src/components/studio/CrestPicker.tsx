/** A team's crest: a shape, two colours and a monogram, or an uploaded logo. */

import { Upload, X } from 'lucide-react'
import { Field } from './controls'
import type { StudioCrestConfig } from '@/lib/studio/types'
import {
  CREST_SHAPES,
  CREST_SWATCHES,
  crestToDataUrl,
  safeLogoUrl,
} from '@/lib/studio/crests'

const LOGO_TYPES = ['image/png', 'image/svg+xml', 'image/webp']
const LOGO_LIMIT = 256 * 1024

function hex(value: string, fallback: string) {
  return /^#[a-f\d]{6}$/i.test(value) ? value : fallback
}

export function CrestPicker({
  crest,
  team,
  onChange,
  onNotice,
}: {
  crest: StudioCrestConfig
  team: string
  onChange: (crest: StudioCrestConfig) => void
  onNotice: (text: string) => void
}) {
  const set = (change: Partial<StudioCrestConfig>) =>
    onChange({ ...crest, ...change })
  const uploaded = Boolean(crest.customLogoUrl)

  function upload(file: File | undefined) {
    if (!file) return
    if (!LOGO_TYPES.includes(file.type)) {
      onNotice('Use a PNG, SVG or WebP logo')
      return
    }
    if (file.size > LOGO_LIMIT) {
      onNotice('That logo is over 256 KB')
      return
    }
    const reader = new FileReader()
    reader.onerror = () => onNotice("That logo couldn't be read")
    reader.onload = () => {
      const url = safeLogoUrl(String(reader.result))
      if (url) set({ customLogoUrl: url })
      else onNotice("That logo couldn't be read")
    }
    reader.readAsDataURL(file)
  }

  return (
    <div className="flex flex-wrap items-start gap-x-6 gap-y-4 border-t border-base-300 bg-base-150 px-4 py-4">
      <div className="flex flex-none flex-col items-center gap-3">
        <img
          src={crestToDataUrl(crest)}
          alt={`${team} crest`}
          width={72}
          height={72}
          className="size-18 object-contain"
        />
        <label className="st-btn">
          <Upload size={16} aria-hidden="true" />
          Upload logo
          <input
            type="file"
            accept={LOGO_TYPES.join(',')}
            className="sr-only"
            onChange={(event) => {
              upload(event.target.files?.[0])
              event.target.value = ''
            }}
          />
        </label>
        {uploaded ? (
          <button
            type="button"
            className="st-btn st-btn-quiet"
            onClick={() => set({ customLogoUrl: undefined })}
          >
            <X size={16} aria-hidden="true" />
            Remove logo
          </button>
        ) : (
          <p className="text-xs text-base-content/70">
            PNG, SVG or WebP, up to 256 KB
          </p>
        )}
      </div>

      {/* An uploaded logo replaces the drawn crest, so its controls rest. */}
      <fieldset
        disabled={uploaded}
        className="flex min-w-0 flex-1 basis-80 flex-col gap-4"
      >
        <div className="flex flex-col gap-1.5">
          <span className="st-label">Shape</span>
          <div className="flex flex-wrap gap-2">
            {CREST_SHAPES.map((shape) => (
              <button
                key={shape.id}
                type="button"
                className="st-btn st-btn-square"
                title={shape.label}
                aria-label={shape.label}
                aria-pressed={shape.id === crest.shape}
                onClick={() => set({ shape: shape.id })}
              >
                <img
                  src={crestToDataUrl({
                    ...crest,
                    shape: shape.id,
                    monogram: '',
                    customLogoUrl: undefined,
                  })}
                  alt=""
                  width={24}
                  height={24}
                />
              </button>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="st-label">Colours</span>
          <div className="flex flex-wrap items-center gap-2">
            {CREST_SWATCHES.map((pair) => (
              <button
                key={pair.primary}
                type="button"
                className="st-swatch"
                style={{
                  background: `linear-gradient(135deg, ${pair.primary} 50%, ${pair.accent} 50%)`,
                }}
                aria-label={`Colours ${pair.primary} and ${pair.accent}`}
                aria-pressed={
                  pair.primary === crest.primary && pair.accent === crest.accent
                }
                onClick={() => set(pair)}
              />
            ))}
            <label className="ml-2 flex items-center gap-2 text-[13px] font-semibold">
              <input
                type="color"
                className="st-swatch p-0"
                value={hex(crest.primary, '#172554')}
                onChange={(event) => set({ primary: event.target.value })}
              />
              Main
            </label>
            <label className="flex items-center gap-2 text-[13px] font-semibold">
              <input
                type="color"
                className="st-swatch p-0"
                value={hex(crest.accent, '#fbbf24')}
                onChange={(event) => set({ accent: event.target.value })}
              />
              Trim
            </label>
          </div>
        </div>
        <Field label="Letters" className="w-24">
          <input
            className="st-input font-mono uppercase"
            maxLength={3}
            value={crest.monogram}
            onChange={(event) =>
              set({ monogram: event.target.value.toUpperCase() })
            }
          />
        </Field>
      </fieldset>
    </div>
  )
}
