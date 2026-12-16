import type { CrestShape, StudioCrestConfig } from '@/lib/studio/types'

const outlines: Record<CrestShape, string> = {
  shield: 'M32 4 58 13 55 38Q50 52 32 60Q14 52 9 38L6 13Z',
  star: 'M32 4 41 19 59 23 47 37 49 56 32 49 15 56 17 37 5 23 23 19Z',
  bolt: 'M24 5H54L43 20H59L18 59 23 43H6Z',
  crown: 'M5 12 20 22 32 6 44 22 59 12 53 53H11Z',
  diamond: 'M32 4 60 32 32 60 4 32Z',
  stripes: 'M14 9H59L55 17H11ZM10 22H54L47 44H4ZM4 49H46L43 56H2Z',
  hex: 'M32 4 56 18V46L32 60 8 46V18Z',
  ring: 'M32 5A27 27 0 1 1 32 59A27 27 0 1 1 32 5Z',
}
export const CREST_SHAPES = (Object.keys(outlines) as Array<CrestShape>).map(
  (id) => ({ id, label: id[0].toUpperCase() + id.slice(1) }),
)
export const CREST_SWATCHES = [
  { primary: '#172554', accent: '#fbbf24' },
  { primary: '#064e3b', accent: '#5eead4' },
  { primary: '#312e81', accent: '#c4b5fd' },
  { primary: '#881337', accent: '#fda4af' },
  { primary: '#7c2d12', accent: '#fed7aa' },
  { primary: '#4a044e', accent: '#f0abfc' },
  { primary: '#083344', accent: '#67e8f9' },
  { primary: '#1c1917', accent: '#bef264' },
]

export function escapeXml(value: string): string {
  return Array.from(value, (c) => {
    if (c === '&') return '&amp;'
    if (c === '<') return '&lt;'
    if (c === '>') return '&gt;'
    if (c === '"') return '&quot;'
    if (c === "'") return '&apos;'
    const n = c.codePointAt(0)!
    return (n < 32 && ![9, 10, 13].includes(n)) ||
      (n >= 0xd800 && n <= 0xdfff) ||
      n === 65534 ||
      n === 65535
      ? '�'
      : c
  }).join('')
}

export function safeLogoUrl(url?: string): string | undefined {
  if (!url || /[\s<>"]/.test(url)) return undefined
  if (
    /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|svg\+xml)(?:;charset=utf-8)?(?:;base64,[a-z\d+/]+={0,2}|,[^,].*)$/i.test(
      url,
    )
  )
    return url
  if (!/^https:\/\//i.test(url)) return undefined
  try {
    const parsed = new URL(url)
    if (!parsed.username && !parsed.password && parsed.hostname) return url
  } catch {
    return undefined
  }
  return undefined
}

export function renderCrestSvg(crest: StudioCrestConfig, size = 64): string {
  const primary = /^#[a-f\d]{6}$/i.test(crest.primary)
    ? crest.primary
    : '#172554'
  const accent = /^#[a-f\d]{6}$/i.test(crest.accent) ? crest.accent : '#fbbf24'
  const luma = [1, 3, 5].reduce((sum, offset, i) => {
    const channel = parseInt(primary.slice(offset, offset + 2), 16) / 255
    return (
      sum +
      [0.2126, 0.7152, 0.0722][i] *
        (channel <= 0.04045
          ? channel / 12.92
          : ((channel + 0.055) / 1.055) ** 2.4)
    )
  }, 0)
  const ink = luma > 0.179 ? '#111111' : '#ffffff'
  const letters = Array.from(crest.monogram.trim()).slice(0, 3)
  const px = Number.isFinite(size) ? Math.max(1, size) : 64
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 64 64">
 <path d="${outlines[crest.shape]}" fill="${primary}" stroke="${accent}" stroke-width="4" stroke-linejoin="round"/>
 <circle cx="32" cy="32" r="18" fill="${primary}" stroke="${accent}" stroke-width="2"/>
 <text x="32" y="32" text-anchor="middle" dy=".35em" font-family="Plus Jakarta Sans, sans-serif" font-size="${letters.length > 2 ? 12 : letters.length === 2 ? 17 : 24}" font-weight="800" fill="${ink}">${escapeXml(letters.join(''))}</text>
</svg>`
}

export function crestToDataUrl(crest: StudioCrestConfig): string {
  return (
    safeLogoUrl(crest.customLogoUrl) ??
    'data:image/svg+xml;charset=utf-8,' +
      encodeURIComponent(renderCrestSvg(crest))
  )
}
