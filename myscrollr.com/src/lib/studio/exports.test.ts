// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  CREST_SHAPES,
  crestToDataUrl,
  renderCrestSvg,
} from '@/lib/studio/crests'
import { DEFAULT_STUDIO_STATE } from '@/lib/studio/presets'
import { parsePresetJson } from '@/lib/studio/storage'
import {
  renderEdgeZoneSvg,
  renderFullBarSvg,
  renderGameChipSvg,
  renderRssChipSvg,
  renderScrollrLogoAssets,
  renderTradeChipSvg,
  svgToPngBlob,
} from '@/lib/studio/svgExport'
import { getThemePalette } from '@/lib/studio/themes'
import { buildCommercialAssetPack, buildZip } from '@/lib/studio/zipBuilder'

const state = DEFAULT_STUDIO_STATE
const palette = getThemePalette('scrollr', 'dark')
function xml(svg: string) {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml')
  expect(doc.querySelector('parsererror')).toBeNull()
  expect(doc.documentElement.localName).toBe('svg')
  return doc
}

describe('SVG assets', () => {
  it('keeps a zero quote editable without non-finite chart coordinates', () => {
    const asset = renderTradeChipSvg({ ...state.stocks[0], price: 0 }, palette)
    expect(asset.svg).not.toMatch(/NaN|Infinity/)
  })
  it('bounds canvas allocations and reflects high contrast and snow', async () => {
    await expect(svgToPngBlob('<svg/>', 1920, 64, 100)).rejects.toThrow(
      RangeError,
    )
    const winter = structuredClone(state)
    winter.weatherCities[0].weatherCode = 75
    const first = renderEdgeZoneSvg(winter, palette, '09:00').svg
    expect(first).toContain('❄')
    winter.look.highContrast = true
    expect(renderEdgeZoneSvg(winter, palette, '09:00').svg).not.toBe(first)
  })
  it('draws eight distinct editable emblems and only allows image or HTTPS overrides', () => {
    const crest = { ...state.games[0].homeCrest, monogram: '<&' }
    const paths = CREST_SHAPES.map(({ id }) => {
      const doc = xml(renderCrestSvg({ ...crest, shape: id }))
      expect(doc.querySelector('text')?.textContent).toBe('<&')
      return doc.querySelector('path')?.getAttribute('d')
    })
    expect(new Set(paths).size).toBe(8)
    for (const customLogoUrl of [
      'javascript:alert(1)',
      'data:text/html,x',
      'http://bad.test',
      'https://user:pass@example.org',
    ]) {
      expect(crestToDataUrl({ ...crest, customLogoUrl })).toBe(
        crestToDataUrl(crest),
      )
    }
    for (const customLogoUrl of [
      'https://images.test/a.png',
      'data:image/png;base64,YQ==',
    ]) {
      expect(crestToDataUrl({ ...crest, customLogoUrl })).toBe(customLogoUrl)
    }
  })
  it('preserves text, chip geometry, transparent background and unique named groups', () => {
    const edited = structuredClone(state)
    edited.headlines[0].title = '“A & B” <script> 🎬'
    edited.games[0].homeName = 'Marks & <Co>'
    edited.games[0].id = '"><script/>'
    const doc = xml(
      renderFullBarSvg(edited, palette, {
        width: 1440,
        timeLabel: '9:41 AM',
        transparentBg: true,
      }),
    )
    expect(doc.documentElement.getAttribute('width')).toBe('1440')
    expect(doc.documentElement.getAttribute('height')).toBe('64')
    expect(doc.querySelector('script,#background')).toBeNull()
    expect(doc.documentElement.textContent).toContain(edited.headlines[0].title)
    expect(doc.documentElement.textContent).toContain('9:41 AM')
    const groups = Array.from(doc.querySelectorAll('g[id^="chip-"]'))
    expect(groups).toHaveLength(13)
    expect(new Set(groups.map((g) => g.id)).size).toBe(groups.length)
    for (const group of groups)
      expect(
        group.querySelector('rect[y="7"][height="50"][rx="8"]'),
      ).not.toBeNull()
    for (const asset of [
      renderGameChipSvg(edited.games[0], palette),
      renderRssChipSvg(edited.headlines[0], palette),
      renderTradeChipSvg(edited.stocks[0], palette),
      renderEdgeZoneSvg(edited, palette),
    ]) {
      expect(asset.width).toBeLessThanOrEqual(640)
      expect(asset.height).toBe(50)
      expect(xml(asset.svg).documentElement.getAttribute('width')).toBe(
        String(asset.width),
      )
    }
  })
  it('uses the original mark in both wordmarks', () => {
    const path = xml(readFileSync('public/favicon.svg', 'utf8'))
      .querySelector('path')
      ?.getAttribute('d')
    for (const logo of Object.values(renderScrollrLogoAssets()))
      expect(xml(logo).querySelector('path')?.getAttribute('d')).toEqual(path)
  })
})

// Read the directory independently and use its offsets to locate stored entries.
function unpack(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u32 = (offset: number) => view.getUint32(offset, true)
  const u16 = (offset: number) => view.getUint16(offset, true)
  const end = bytes.length - 22
  expect(u32(end)).toBe(0x06054b50)
  let offset = u32(end + 16)
  expect(offset + u32(end + 12)).toBe(end)
  const files = new Map<string, Uint8Array>()
  for (let i = 0; i < u16(end + 10); i++) {
    expect(u32(offset)).toBe(0x02014b50)
    const local = u32(offset + 42)
    expect(u32(local)).toBe(0x04034b50)
    expect(u32(local + 14)).toBe(u32(offset + 16))
    const length = u16(offset + 28)
    const name = new TextDecoder().decode(
      bytes.subarray(offset + 46, offset + 46 + length),
    )
    const start = local + 30 + length
    files.set(name, bytes.slice(start, start + u32(offset + 24)))
    offset += 46 + length
  }
  expect(offset).toBe(end)
  return files
}

describe('ZIP', () => {
  it('writes the standard CRC-32 test vector, UTF-8 paths and raw bytes', () => {
    const archive = buildZip([
      { name: '数字.txt', data: '123456789' },
      { name: 'binary', data: Uint8Array.of(0, 128, 255) },
    ])
    expect(new DataView(archive.buffer).getUint32(14, true)).toBe(0xcbf43926)
    const files = unpack(archive)
    expect(new TextDecoder().decode(files.get('数字.txt'))).toBe('123456789')
    expect(Array.from(files.get('binary')!)).toEqual([0, 128, 255])
    expect(unpack(buildZip([])).size).toBe(0)
    expect(() => buildZip([{ name: '../bad', data: '' }])).toThrow()
  })
  it('keeps every SVG and reimportable preset even with missing fonts', async () => {
    const files = unpack(
      await buildCommercialAssetPack(state, {
        timeLabel: '12:34',
        fetchBinary: (url) => {
          if (url.includes('400')) return Promise.reject(new Error('offline'))
          return Promise.resolve(
            url.includes('600') ? null : Uint8Array.of(0, 255),
          )
        },
      }),
    )
    expect(files.size).toBe(25)
    for (const [name, bytes] of files) {
      if (name.endsWith('.svg')) xml(new TextDecoder().decode(bytes))
    }
    expect(Array.from(files.keys())).toEqual(
      expect.arrayContaining([
        'chips/game-4.svg',
        'chips/news-3.svg',
        'chips/stock-5.svg',
        'chips/edge-zone.svg',
        'bar-transparent.svg',
        'bar-active-theme.svg',
        'fonts/ibm-plex-mono-500.woff2',
        'fonts/plus-jakarta-sans-latin.woff2',
        'README.txt',
        'tokens/chip-geometry.json',
      ]),
    )
    expect(
      parsePresetJson(new TextDecoder().decode(files.get('preset.json'))),
    ).toEqual(state)
  })
})
