/** Record this tab to a WebM file with the browser's own screen capture. */

import { useCallback, useEffect, useRef, useState } from 'react'
import { saveFile } from './exportFiles'

export function useClipRecorder(notify: (text: string) => void) {
  const [startedAt, setStartedAt] = useState<number | null>(null)
  const [seconds, setSeconds] = useState(0)
  const recorder = useRef<MediaRecorder | null>(null)

  useEffect(() => {
    if (startedAt === null) return
    const timer = window.setInterval(
      () => setSeconds(Math.floor((Date.now() - startedAt) / 1000)),
      250,
    )
    return () => window.clearInterval(timer)
  }, [startedAt])

  // Leaving the studio ends the capture and frees the browser's share bar.
  useEffect(
    () => () => {
      const active = recorder.current
      if (!active) return
      active.onstop = null
      active.stream.getTracks().forEach((track) => track.stop())
    },
    [],
  )

  const toggle = useCallback(async () => {
    if (recorder.current) {
      recorder.current.stop()
      return
    }
    // Absent on insecure origins and in browsers without screen capture.
    const media = navigator.mediaDevices as MediaDevices | undefined
    if (typeof MediaRecorder === 'undefined' || !media?.getDisplayMedia) {
      notify("This browser can't record the screen")
      return
    }
    let stream: MediaStream
    try {
      stream = await media.getDisplayMedia({
        video: { frameRate: 60 },
        audio: false,
        preferCurrentTab: true,
      } as DisplayMediaStreamOptions)
    } catch {
      notify('Recording cancelled')
      return
    }
    const stopTracks = () => stream.getTracks().forEach((track) => track.stop())
    let next: MediaRecorder
    try {
      next = new MediaRecorder(stream, {
        mimeType: ['video/webm;codecs=vp9', 'video/webm'].find((type) =>
          MediaRecorder.isTypeSupported(type),
        ),
        videoBitsPerSecond: 20_000_000,
      })
    } catch {
      stopTracks()
      notify("This browser can't record the screen")
      return
    }
    const chunks: Array<Blob> = []
    next.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data)
    }
    next.onstop = () => {
      stopTracks()
      recorder.current = null
      setStartedAt(null)
      setSeconds(0)
      if (!chunks.length) {
        notify('Nothing was recorded')
        return
      }
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
      saveFile(
        new Blob(chunks, { type: 'video/webm' }),
        `scrollr-clip-${stamp}.webm`,
      )
      notify('Clip saved to your downloads')
    }
    // The browser's own "Stop sharing" button ends the clip too.
    stream.getVideoTracks()[0].addEventListener('ended', () => {
      if (next.state !== 'inactive') next.stop()
    })
    recorder.current = next
    next.start(1000)
    setSeconds(0)
    setStartedAt(Date.now())
    notify('Recording. Press F for a clean stage')
  }, [notify])

  return { recording: startedAt !== null, seconds, toggle }
}
