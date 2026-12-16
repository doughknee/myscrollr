import type { StudioState } from '@/lib/studio/types'
import { serializePresetJson } from '@/lib/studio/storage'
import {
  renderEdgeZoneSvg,
  renderFullBarSvg,
  renderGameChipSvg,
  renderRssChipSvg,
  renderScrollrLogoAssets,
  renderTradeChipSvg,
} from '@/lib/studio/svgExport'
import {
  CHIP_GEOMETRY,
  exportTokensCss,
  exportTokensJson,
  getThemePalette,
  withContrast,
} from '@/lib/studio/themes'

const table = Uint32Array.from({ length: 256 }, (_, n) => {
  let crc = n
  for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  return crc
})

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff
  for (const byte of bytes) crc = (crc >>> 8) ^ table[(crc ^ byte) & 255]
  return (crc ^ 0xffffffff) >>> 0
}

interface ZipEntry {
  name: string
  data: Uint8Array | string
}

// ZIP32, stored (method 0), UTF-8 names. Use a fixed DOS date for repeatable packs.
export function buildZip(entries: Array<ZipEntry>): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder()
  const seen = new Set<string>()
  let directoryOffset = 0,
    directorySize = 0
  const files = entries.map((entry) => {
    if (
      !entry.name ||
      /[\ud800-\udfff]/u.test(entry.name) ||
      entry.name.includes('\\') ||
      entry.name.includes(':') ||
      entry.name.includes('\0') ||
      entry.name
        .split('/')
        .some((part) => !part || part === '..' || part === '.') ||
      seen.has(entry.name)
    )
      throw new Error('Invalid or duplicate ZIP path')
    seen.add(entry.name)
    const name = encoder.encode(entry.name)
    if (name.length > 65535) throw new RangeError('ZIP filename too long')
    const data =
      typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data
    const offset = directoryOffset
    directoryOffset += 30 + name.length + data.length
    directorySize += 46 + name.length
    return { name, data, offset }
  })
  const size = directoryOffset + directorySize + 22
  if (files.length >= 65535 || size >= 0xffffffff)
    throw new RangeError('Archive exceeds ZIP32 limits')
  const bytes = new Uint8Array(size)
  const view = new DataView(bytes.buffer)
  let cursor = 0
  function u16(value: number) {
    view.setUint16(cursor, value, true)
    cursor += 2
  }
  function u32(value: number) {
    view.setUint32(cursor, value, true)
    cursor += 4
  }
  function write(data: Uint8Array) {
    bytes.set(data, cursor)
    cursor += data.length
  }
  let central = directoryOffset
  for (const { name, data, offset } of files) {
    const crc = crc32(data)
    function header() {
      u16(20) // required version
      u16(0x800) // UTF-8
      u16(0) // stored
      u16(0)
      u16(33) // 1980-01-01
      u32(crc)
      u32(data.length)
      u32(data.length)
      u16(name.length)
      u16(0) // no extra fields
    }
    cursor = offset
    u32(0x04034b50)
    header()
    write(name)
    write(data)
    cursor = central
    u32(0x02014b50)
    u16(20)
    header()
    u16(0) // comment
    u16(0) // disk
    u16(0) // internal attributes
    u32(0) // external attributes
    u32(offset)
    write(name)
    central = cursor
  }
  cursor = central
  u32(0x06054b50)
  u16(0)
  u16(0)
  u16(files.length)
  u16(files.length)
  u32(directorySize)
  u32(directoryOffset)
  u16(0)
  return bytes
}

const fonts = [
  'plus-jakarta-sans-latin.woff2',
  'ibm-plex-mono-400.woff2',
  'ibm-plex-mono-500.woff2',
  'ibm-plex-mono-600.woff2',
]
async function fetchFont(url: string) {
  if (typeof window === 'undefined') return null
  const response = await fetch(url)
  if (!response.ok) return null
  const data = new Uint8Array(await response.arrayBuffer())
  // A missing file can return the SPA shell with HTTP 200.
  return String.fromCharCode(...data.subarray(0, 4)) === 'wOF2' ? data : null
}

interface PackOptions {
  fetchBinary?: (url: string) => Promise<Uint8Array | null>
  timeLabel?: string
}

export async function buildCommercialAssetPack(
  state: StudioState,
  opts: PackOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const p = withContrast(
    getThemePalette(state.look.themeFamily, state.look.themeMode),
    state.look.highContrast,
  )
  const { markSvg, wordmarkDarkSvg, wordmarkLightSvg } =
    renderScrollrLogoAssets()
  const timeLabel =
    opts.timeLabel ??
    new Date().toLocaleTimeString('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: state.look.timeFormat === '12h',
    })
  const entries: Array<ZipEntry> = [
    {
      name: 'bar-active-theme.svg',
      data: renderFullBarSvg(state, p, { timeLabel }),
    },
    {
      name: 'bar-transparent.svg',
      data: renderFullBarSvg(state, p, { timeLabel, transparentBg: true }),
    },
    ...state.games.map((game, i) => ({
      name: `chips/game-${i + 1}.svg`,
      data: renderGameChipSvg(game, p).svg,
    })),
    ...state.headlines.map((headline, i) => ({
      name: `chips/news-${i + 1}.svg`,
      data: renderRssChipSvg(headline, p).svg,
    })),
    ...state.stocks.map((stock, i) => ({
      name: `chips/stock-${i + 1}.svg`,
      data: renderTradeChipSvg(stock, p).svg,
    })),
    {
      name: 'chips/edge-zone.svg',
      data: renderEdgeZoneSvg(state, p, timeLabel).svg,
    },
    { name: 'logos/scrollr-mark.svg', data: markSvg },
    { name: 'logos/scrollr-wordmark-dark.svg', data: wordmarkDarkSvg },
    { name: 'logos/scrollr-wordmark-light.svg', data: wordmarkLightSvg },
    { name: 'tokens/scrollr-all-themes.json', data: exportTokensJson() },
    { name: 'tokens/active-theme.css', data: exportTokensCss(p) },
    {
      name: 'tokens/chip-geometry.json',
      data: JSON.stringify(CHIP_GEOMETRY, null, 2),
    },
    { name: 'preset.json', data: serializePresetJson(state) },
    {
      name: 'README.txt',
      data: `Scrollr Commercial Studio

Open bar-active-theme.svg for a 64 px strip or place bar-transparent.svg over footage.
The SVG shows a continuous strip even when the live preview cycles through pages.
Move the strip group inside the crop to reveal the remaining chips. The edge stays fixed.
Use the individual SVGs in chips/ to rearrange the shot. Text and generated crests are editable.
Use IBM Plex Mono for numbers and Plus Jakarta Sans for headlines. Available web fonts are in fonts/.
For offline use, embed any linked custom logos before moving the project.
Import preset.json in Studio to resume editing. The exported clock is a still frame.
Scores, news and prices are illustrative. Check names, symbols and rights before publication.
`,
    },
  ]
  const get = opts.fetchBinary ?? fetchFont
  const binaries = await Promise.all(
    fonts.map(async (name) => {
      try {
        return await get('/fonts/' + name)
      } catch {
        return null
      }
    }),
  )
  binaries.forEach((data, i) => {
    if (data?.length) entries.push({ name: 'fonts/' + fonts[i], data })
  })
  return buildZip(entries)
}
