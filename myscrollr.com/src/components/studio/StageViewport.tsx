/**
 * The real Scrollr bar on a backdrop, sized without ever overflowing.
 *
 * The bar is an iframe laid out at its true width and 64px height, then
 * scaled with a CSS transform inside a box that has the scaled size. When the
 * chosen width and scale are wider than the room there is, the whole thing is
 * shown smaller rather than scrolled or clipped.
 */

import { useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode, RefObject } from 'react'
import type {
  StudioBackdrop,
  StudioStageConfig,
  ThemePalette,
} from '@/lib/studio/types'
import { BAR_HEIGHT } from '@/lib/studio/themes'

export const BACKDROPS: Array<{
  id: StudioBackdrop
  label: string
  hex?: string
}> = [
  { id: 'theme', label: 'Theme surface' },
  { id: 'black', label: 'Pure black', hex: '#000000' },
  { id: 'white', label: 'Pure white', hex: '#FFFFFF' },
  { id: 'chroma-green', label: 'Chroma green', hex: '#00FF00' },
  { id: 'chroma-magenta', label: 'Chroma magenta', hex: '#FF00FF' },
  { id: 'checker', label: 'Checkerboard' },
]

export function backdropStyle(
  backdrop: StudioBackdrop,
  palette: ThemePalette,
): CSSProperties {
  if (backdrop === 'checker')
    return {
      backgroundColor: '#1b1b25',
      backgroundImage:
        'conic-gradient(#2c2c3a 25%, transparent 0 50%, #2c2c3a 0 75%, transparent 0)',
      backgroundSize: '20px 20px',
    }
  return {
    backgroundColor:
      BACKDROPS.find((option) => option.id === backdrop)?.hex ??
      palette.surface,
  }
}

export function StageViewport({
  src,
  frame,
  stage,
  fit,
  palette,
  clean,
  children,
}: {
  src: string
  frame: RefObject<HTMLIFrameElement | null>
  stage: StudioStageConfig
  /** The bar spans the room there is, instead of a fixed pixel width. */
  fit: boolean
  palette: ThemePalette
  /** Fill the window: no margin, no readout. */
  clean: boolean
  children?: ReactNode
}) {
  const box = useRef<HTMLDivElement>(null)
  const [room, setRoom] = useState({ width: 0, height: 0 })

  useLayoutEffect(() => {
    const element = box.current
    if (!element) return
    const measure = () =>
      setRoom({ width: element.clientWidth, height: element.clientHeight })
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [clean])

  const available = Math.max(0, room.width - (clean ? 0 : 32))
  const barWidth = fit
    ? Math.max(320, Math.floor(available / stage.scale))
    : stage.width
  const natural = barWidth * stage.scale
  // Shrink for a short window too, so a capture is never cropped.
  const shown = Math.min(
    1,
    available > 0 ? available / natural : 1,
    room.height > 0 ? room.height / (BAR_HEIGHT * stage.scale) : 1,
  )
  const zoom = stage.scale * shown

  return (
    <div
      ref={box}
      data-stage={clean ? 'clean' : 'preview'}
      data-backdrop={stage.backdrop}
      className={`flex items-center justify-center overflow-hidden ${
        clean ? 'fixed inset-0 z-50' : 'absolute inset-0'
      }`}
      style={backdropStyle(stage.backdrop, palette)}
    >
      <div
        className="flex-none overflow-hidden"
        style={{ width: barWidth * zoom, height: BAR_HEIGHT * zoom }}
      >
        <iframe
          ref={frame}
          src={src}
          title="Live Scrollr bar"
          className="block origin-top-left border-0"
          style={{
            width: barWidth,
            height: BAR_HEIGHT,
            transform: `scale(${zoom})`,
          }}
        />
      </div>
      {!clean && (
        <p className="pointer-events-none absolute top-1.5 right-3 rounded bg-black/65 px-1.5 py-0.5 font-mono text-[11px] text-white/90 tabular-nums sm:right-4">
          {barWidth} × {BAR_HEIGHT}
          {stage.scale !== 1 && ` at ${stage.scale}×`}
          {shown < 1 && `, ${Math.round(shown * 100)}%`}
        </p>
      )}
      {children}
    </div>
  )
}
