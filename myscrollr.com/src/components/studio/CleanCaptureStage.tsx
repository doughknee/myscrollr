/**
 * The popped-out stage (`/studio?stage=1&channel=<id>`): the bar on its
 * backdrop and nothing else, for OBS or a second monitor. It follows the
 * workstation on the shared channel, and still shows the last saved state
 * when no workstation is open.
 */

import { useRef, useState } from 'react'
import { StageViewport } from './StageViewport'
import { barUrl, useStudioSync } from './useStudioSync'
import type { StudioState } from '@/lib/studio/types'
import { getThemePalette } from '@/lib/studio/themes'

export function CleanCaptureStage({
  initial,
  channelId,
}: {
  initial: { state: StudioState; fit: boolean }
  channelId: string
}) {
  const [view, setView] = useState(initial)
  const [src] = useState(() => barUrl(initial.state, channelId))
  const frame = useRef<HTMLIFrameElement>(null)
  useStudioSync({
    ...view,
    channelId,
    frame,
    leader: false,
    onRemote: setView,
  })
  const { look, stage } = view.state
  return (
    <div className="studio-root">
      <StageViewport
        src={src}
        frame={frame}
        stage={stage}
        fit={view.fit}
        palette={getThemePalette(look.themeFamily, look.themeMode)}
        clean
      />
    </div>
  )
}
