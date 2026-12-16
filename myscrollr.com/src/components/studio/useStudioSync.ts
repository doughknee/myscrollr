/**
 * Keeps every bar that shows this studio's state in step with it.
 *
 * The bar (desktop/src/embed/boot.ts, `?custom=1&channel=<id>`) takes a
 * `scrollr-studio:sync` message two ways: posted by its parent window, or on
 * the BroadcastChannel `scrollr-studio:<id>`. It announces itself on both
 * when it boots, and whoever holds the state answers by sending it again.
 *
 * The workstation leads: it also broadcasts the raw state so a popped-out
 * stage window can follow the backdrop, width and scale. A stage window
 * follows: it feeds only its own bar and never broadcasts.
 */

import { useCallback, useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import type { StudioState } from '@/lib/studio/types'
import { buildStudioSyncMessage } from '@/lib/studio/dashboardAdapter'
import { parsePresetJson, serializePresetJson } from '@/lib/studio/storage'

const READY = 'scrollr-studio:ready'
const STATE = 'scrollr-studio:state'

export function barUrl(state: StudioState, channelId: string): string {
  const { themeFamily, themeMode, scrollMode, pageControls } = state.look
  return `/bar/?custom=1&channel=${channelId}&theme=${themeFamily}-${themeMode}&mode=${scrollMode}&keypad=${pageControls ? 1 : 0}`
}

export function useStudioSync({
  state,
  fit,
  channelId,
  frame,
  leader,
  onRemote,
}: {
  state: StudioState
  fit: boolean
  channelId: string
  frame: RefObject<HTMLIFrameElement | null>
  leader: boolean
  onRemote?: (view: { state: StudioState; fit: boolean }) => void
}) {
  const latest = useRef({ state, fit, onRemote })
  const channel = useRef<BroadcastChannel | null>(null)

  const push = useCallback(() => {
    const view = latest.current
    const message = buildStudioSyncMessage(view.state)
    frame.current?.contentWindow?.postMessage(message, window.location.origin)
    if (!leader) return
    try {
      channel.current?.postMessage(message)
      channel.current?.postMessage({
        type: STATE,
        state: view.state,
        fit: view.fit,
      })
    } catch {
      /* The channel closes with the page. */
    }
  }, [frame, leader])

  useEffect(() => {
    latest.current = { state, fit, onRemote }
    push()
  }, [state, fit, onRemote, push])

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      const data: unknown = event.data
      if (
        event.origin === window.location.origin &&
        event.source === frame.current?.contentWindow &&
        data !== null &&
        typeof data === 'object' &&
        'scrollrBar' in data &&
        data.scrollrBar === 'studio-ready'
      )
        push()
    }
    window.addEventListener('message', onMessage)

    if (typeof BroadcastChannel !== 'undefined') {
      const opened = new BroadcastChannel('scrollr-studio:' + channelId)
      channel.current = opened
      opened.onmessage = (event: MessageEvent) => {
        const data = event.data as {
          type?: unknown
          state?: unknown
          fit?: unknown
        } | null
        if (data?.type === READY) push()
        if (data?.type === STATE && !leader) {
          // Another tab may be running an older or newer build.
          const next = parsePresetJson(
            serializePresetJson(data.state as StudioState),
          )
          if (next)
            latest.current.onRemote?.({ state: next, fit: data.fit !== false })
        }
      }
      // A stage window opened after the workstation asks for what it missed.
      if (!leader) opened.postMessage({ type: READY })
    }
    return () => {
      window.removeEventListener('message', onMessage)
      channel.current?.close()
      channel.current = null
    }
  }, [channelId, frame, leader, push])
}
