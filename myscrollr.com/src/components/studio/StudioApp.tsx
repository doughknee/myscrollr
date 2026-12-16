/**
 * Commercial Studio.
 *
 * `/studio` is the workstation: a toolbar, the live stage, and a tabbed editor
 * for the fake scores, news, prices, clock and weather on the real bar.
 * `/studio?stage=1&channel=<id>` is only the stage, for a capture window.
 *
 * Nothing here reads `window` while rendering: the first render is an empty
 * canvas, on the server and in the browser alike, and the studio boots in an
 * effect.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { CleanCaptureStage } from './CleanCaptureStage'
import { EdgeEditor } from './EdgeEditor'
import { ExportKitPanel } from './ExportKitPanel'
import { LiveStage } from './LiveStage'
import { LookEditor } from './LookEditor'
import { MarketsEditor } from './MarketsEditor'
import { NewsEditor } from './NewsEditor'
import { ScoresEditor } from './ScoresEditor'
import { StudioToolbar } from './StudioToolbar'
import { fetchBinary, saveFile } from './exportFiles'
import {
  bumpScore,
  isReopenable,
  quickFlashTarget,
  tickMarkets,
} from './studioActions'
import { useClipRecorder } from './useClipRecorder'
import { barUrl, useStudioSync } from './useStudioSync'
import './studio.css'
import type { StudioCue, StudioNotify, StudioUpdate } from './studioActions'
import type { StudioState } from '@/lib/studio/types'
import { STUDIO_PRESETS } from '@/lib/studio/presets'
import {
  decodeStateFromHash,
  encodeStateToHash,
  loadStudioState,
  saveStudioState,
} from '@/lib/studio/storage'
import { buildCommercialAssetPack } from '@/lib/studio/zipBuilder'

const TABS = [
  { id: 'scores', label: 'Scores' },
  { id: 'news', label: 'News' },
  { id: 'markets', label: 'Markets' },
  { id: 'edge', label: 'Clock & Weather' },
  { id: 'look', label: 'Look' },
  { id: 'export', label: 'Export' },
] as const
type TabId = (typeof TABS)[number]['id']

const CHANNEL_KEY = 'scrollr:studio:channel'
const FIT_KEY = 'scrollr:studio:fit'

interface Boot {
  stage: boolean
  channelId: string
  state: StudioState
  fit: boolean
}

function readBoot(): Boot {
  const params = new URLSearchParams(window.location.search)
  const asked = params.get('channel') ?? ''
  let channelId = /^[a-zA-Z0-9_-]{1,64}$/.test(asked) ? asked : ''
  let fit = true
  try {
    // Per tab, so two studios side by side do not drive each other's bar.
    channelId ||= window.sessionStorage.getItem(CHANNEL_KEY) ?? ''
    channelId ||= Math.random().toString(36).slice(2, 10)
    window.sessionStorage.setItem(CHANNEL_KEY, channelId)
    fit = window.localStorage.getItem(FIT_KEY) !== '0'
  } catch {
    channelId ||= Math.random().toString(36).slice(2, 10)
  }
  return {
    stage: params.get('stage') === '1',
    channelId,
    fit,
    // A shared link (#s=…) wins over what this browser last saved.
    state:
      decodeStateFromHash(window.location.hash.replace(/^#s=/, '')) ??
      loadStudioState(),
  }
}

interface Toast {
  key: number
  text: string
  undo?: StudioState
}

function Workstation({ boot }: { boot: Boot }) {
  const [state, setState] = useState(boot.state)
  const [fit, setFit] = useState(boot.fit)
  const [tab, setTab] = useState<TabId>('scores')
  const [clean, setClean] = useState(false)
  const [cueDelay, setCueDelay] = useState(false)
  const [packing, setPacking] = useState(false)
  const [toast, setToast] = useState<Toast | null>(null)
  const [src] = useState(() => barUrl(boot.state, boot.channelId))
  const frame = useRef<HTMLIFrameElement>(null)
  const timers = useRef(new Set<number>())
  const edited = useRef(false)

  const update = useCallback<StudioUpdate>((recipe) => setState(recipe), [])
  // One line at a time: a new message replaces the old one.
  const notify = useCallback<StudioNotify>(
    (text, undo) => setToast({ key: Math.random(), text, undo }),
    [],
  )
  const recorder = useClipRecorder(notify)
  useStudioSync({ state, fit, channelId: boot.channelId, frame, leader: true })

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(
      () => setToast(null),
      toast.undo ? 7000 : 2600,
    )
    return () => window.clearTimeout(timer)
  }, [toast])

  // Save edits, never the state the page opened with: a shared link stays a
  // preview until something is changed, and then replaces the saved setup.
  useEffect(() => {
    if (state === boot.state && !edited.current) return
    edited.current = true
    const timer = window.setTimeout(() => {
      // A half-typed field can make a state the engine refuses to reopen.
      if (!isReopenable(state)) return
      saveStudioState(state)
      if (window.location.hash)
        window.history.replaceState(
          null,
          '',
          window.location.pathname + window.location.search,
        )
    }, 250)
    return () => window.clearTimeout(timer)
  }, [state, boot.state])

  useEffect(() => {
    try {
      window.localStorage.setItem(FIT_KEY, fit ? '1' : '0')
    } catch {
      /* Storage may be off; the choice just lasts this visit. */
    }
  }, [fit])

  useEffect(() => {
    const pending = timers.current
    return () => pending.forEach((timer) => window.clearInterval(timer))
  }, [])

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setClean(false)
        return
      }
      if (
        event.key.toLowerCase() !== 'f' ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      )
        return
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
      )
        return
      event.preventDefault()
      setClean((on) => !on)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const cue = useCallback<StudioCue>(
    (label, recipe) => {
      if (!cueDelay) {
        setState(recipe)
        notify(label)
        return
      }
      let left = 3
      notify(`${label} in ${left}`)
      const timer = window.setInterval(() => {
        left -= 1
        if (left > 0) {
          notify(`${label} in ${left}`)
          return
        }
        window.clearInterval(timer)
        timers.current.delete(timer)
        setState(recipe)
        notify(label)
      }, 1000)
      timers.current.add(timer)
    },
    [cueDelay, notify],
  )

  const flash = quickFlashTarget(state)
  const fireFlash = () => {
    if (flash)
      cue(`${flash.team} +3`, (s) => bumpScore(s, flash.game.id, flash.side, 3))
  }
  const tick = () => {
    setState((s) => tickMarkets(s))
    notify('Prices moved')
  }

  function loadPreset(id: string) {
    const preset = STUDIO_PRESETS.find((p) => p.id === id)
    if (!preset) return
    notify(`${preset.name} loaded`, state)
    // The shot's framing (backdrop, width, scale) is not part of a preset.
    setState({ ...structuredClone(preset.state), stage: state.stage })
  }

  function popOut() {
    const { width, scale } = state.stage
    const opened = window.open(
      `/studio?stage=1&channel=${boot.channelId}`,
      'scrollr-stage-' + boot.channelId,
      `popup,width=${Math.min(window.screen.availWidth, Math.round(width * scale))},height=360`,
    )
    if (!opened) notify('Allow pop-ups for this site to open the stage')
  }

  async function share() {
    if (!isReopenable(state)) {
      notify('Finish the empty fields first')
      return
    }
    const url = `${window.location.origin}/studio#s=${encodeStateToHash(state)}`
    try {
      await navigator.clipboard.writeText(url)
      notify('Link copied')
    } catch {
      notify("Couldn't copy the link")
    }
  }

  async function downloadPack() {
    setPacking(true)
    try {
      const zip = await buildCommercialAssetPack(state, { fetchBinary })
      saveFile(zip, 'scrollr-commercial-assets.zip', 'application/zip')
      notify('Asset pack saved to your downloads')
    } catch {
      notify("The asset pack couldn't be built")
    } finally {
      setPacking(false)
    }
  }

  return (
    <div className="studio-root" data-clean={clean || undefined}>
      <div className="st-pinned">
        <StudioToolbar
          onPreset={loadPreset}
          onCleanStage={() => setClean(true)}
          onPopOut={popOut}
          recording={recorder.recording}
          seconds={recorder.seconds}
          onRecord={() => void recorder.toggle()}
          onShare={() => void share()}
          packing={packing}
          onDownloadPack={() => void downloadPack()}
        />
        <LiveStage
          state={state}
          update={update}
          src={src}
          frame={frame}
          fit={fit}
          onFit={setFit}
          clean={clean}
          onExitClean={() => setClean(false)}
          flashTeam={flash?.team ?? null}
          onFlash={fireFlash}
          onTick={tick}
          cueDelay={cueDelay}
          onCueDelay={setCueDelay}
        />
      </div>

      <div className="mx-auto w-full max-w-[1600px] px-3 pb-24 sm:px-4">
        <div
          role="tablist"
          aria-label="Editor"
          className="st-tabs-scroll mb-4 flex overflow-x-auto border-b border-base-300 md:grid md:grid-cols-6"
        >
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`studio-tab-${item.id}`}
              aria-selected={tab === item.id}
              aria-controls="studio-panel"
              className="st-tab"
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div
          role="tabpanel"
          id="studio-panel"
          aria-labelledby={`studio-tab-${tab}`}
        >
          {tab === 'scores' && (
            <ScoresEditor
              state={state}
              update={update}
              notify={notify}
              cue={cue}
            />
          )}
          {tab === 'news' && (
            <NewsEditor state={state} update={update} notify={notify} />
          )}
          {tab === 'markets' && (
            <MarketsEditor
              state={state}
              update={update}
              notify={notify}
              onTick={tick}
            />
          )}
          {tab === 'edge' && <EdgeEditor state={state} update={update} />}
          {tab === 'look' && (
            <LookEditor state={state} update={update} notify={notify} />
          )}
          {tab === 'export' && (
            <ExportKitPanel
              state={state}
              notify={notify}
              packing={packing}
              onDownloadPack={() => void downloadPack()}
            />
          )}
        </div>
      </div>

      {/* Never over a clean stage: it would be in the shot. */}
      <div
        role="status"
        className="pointer-events-none fixed inset-x-0 bottom-5 z-40 flex justify-center px-4"
      >
        {toast && !clean && (
          <div className="pointer-events-auto flex min-h-11 items-center gap-3 rounded-md border border-base-400 bg-base-200 py-1.5 pr-1.5 pl-4 text-sm font-semibold shadow-lg shadow-black/40">
            <span className="tabular-nums">{toast.text}</span>
            {toast.undo ? (
              <button
                type="button"
                className="st-btn st-btn-quiet h-8"
                onClick={() => {
                  if (toast.undo) setState(toast.undo)
                  setToast(null)
                }}
              >
                Undo
              </button>
            ) : (
              <span className="w-2.5" />
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export default function StudioApp() {
  const [boot, setBoot] = useState<Boot | null>(null)
  useEffect(() => setBoot(readBoot()), [])
  if (!boot) return <div className="studio-root" />
  return boot.stage ? (
    <CleanCaptureStage
      initial={{ state: boot.state, fit: boot.fit }}
      channelId={boot.channelId}
    />
  ) : (
    <Workstation boot={boot} />
  )
}
