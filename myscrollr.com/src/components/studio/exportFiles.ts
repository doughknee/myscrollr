/** Browser-side file plumbing for the studio's downloads. */

import { svgToPngBlob } from '@/lib/studio/svgExport'

export function saveFile(
  data: Blob | string | Uint8Array<ArrayBuffer>,
  name: string,
  type = 'application/octet-stream',
) {
  const url = URL.createObjectURL(
    data instanceof Blob ? data : new Blob([data], { type }),
  )
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

const fetched = new Map<string, Promise<Uint8Array | null>>()

/** A self-hosted font file, fetched once. Null when it is not really there. */
export function fetchBinary(url: string): Promise<Uint8Array | null> {
  let pending = fetched.get(url)
  if (!pending) {
    pending = fetch(url)
      .then(async (response) => {
        if (!response.ok) return null
        const data = new Uint8Array(await response.arrayBuffer())
        // A missing file can come back as the SPA shell with HTTP 200.
        return String.fromCharCode(...data.subarray(0, 4)) === 'wOF2'
          ? data
          : null
      })
      .catch(() => null)
    fetched.set(url, pending)
    void pending.then((data) => {
      if (!data) fetched.delete(url)
    })
  }
  return pending
}

export const FONT_FILES = [
  {
    file: 'plus-jakarta-sans-latin.woff2',
    family: 'Plus Jakarta Sans',
    weight: '300 800',
    label: 'Plus Jakarta Sans (variable)',
  },
  {
    file: 'ibm-plex-mono-400.woff2',
    family: 'IBM Plex Mono',
    weight: '400',
    label: 'IBM Plex Mono Regular',
  },
  {
    file: 'ibm-plex-mono-500.woff2',
    family: 'IBM Plex Mono',
    weight: '500',
    label: 'IBM Plex Mono Medium',
  },
  {
    file: 'ibm-plex-mono-600.woff2',
    family: 'IBM Plex Mono',
    weight: '600',
    label: 'IBM Plex Mono SemiBold',
  },
]

// An SVG drawn to a canvas cannot see the page's fonts, so a PNG made from the
// bare export falls back to a system face. Carry the real fonts inside it.
async function fontFaces(): Promise<string> {
  const rules = await Promise.all(
    FONT_FILES.map(async ({ file, family, weight }) => {
      const data = await fetchBinary('/fonts/' + file)
      if (!data) return ''
      let binary = ''
      for (let i = 0; i < data.length; i += 0x8000)
        binary += String.fromCharCode(...data.subarray(i, i + 0x8000))
      return `@font-face{font-family:'${family}';font-weight:${weight};src:url(data:font/woff2;base64,${btoa(binary)}) format('woff2')}`
    }),
  )
  return rules.join('')
}

export async function svgToPng(
  svg: string,
  width: number,
  height: number,
  scale: number,
): Promise<Blob> {
  const css = await fontFaces()
  const source = css
    ? svg.replace(/<svg[^>]*>/, `$&<style>${css}</style>`)
    : svg
  return svgToPngBlob(source, width, height, scale)
}
