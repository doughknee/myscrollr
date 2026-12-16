import type {
  StudioCrestConfig,
  StudioGame,
  StudioHeadline,
  StudioState,
  StudioStock,
  ThemePalette,
} from '@/lib/studio/types'
import { escapeXml, renderCrestSvg, safeLogoUrl } from '@/lib/studio/crests'
import { tradeSeries } from '@/lib/studio/dashboardAdapter'
import {
  BAR_HEIGHT,
  CHIP_HEIGHT,
  CHIP_MAX_WIDTH,
  CHIP_RADIUS,
  FONT_MONO,
  FONT_SANS,
  FONT_SIZES,
  LEAGUE_COLORS,
  withContrast,
} from '@/lib/studio/themes'

interface Drawing {
  width: number
  height: number
  svg: string
}
interface Chip {
  width: number
  content: string
}

function svg(width: number, height: number, body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${FONT_MONO}, monospace">${body}</svg>`
}

function label(
  x: number,
  y: number,
  value: string,
  size: number,
  color: string,
  weight = 600,
  anchor = 'start',
  sans = false,
) {
  return `<text x="${x}" y="${y}" font-size="${size}" fill="${color}" font-weight="${weight}" text-anchor="${anchor}"${sans ? ` font-family="${FONT_SANS}, sans-serif"` : ''}>${escapeXml(value)}</text>`
}

function short(value: string, limit: number) {
  const chars = Array.from(value)
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : value
}

function divider(x: number, p: ThemePalette) {
  return `<path d="M${x} 0v50" stroke="${p.edge2}"/>`
}

function layer(chip: Chip, p: ThemePalette, id: string, x = 0, y = 0) {
  return `<g id="chip-${id}" transform="translate(${x} 0)">
 <rect y="${y}" width="${chip.width}" height="${CHIP_HEIGHT}" rx="${CHIP_RADIUS}" fill="${p.surface2}"/>
 <g transform="translate(0 ${y})">${chip.content}</g>
 <rect x=".5" y="${y + 0.5}" width="${chip.width - 1}" height="49" rx="7.5" fill="none" stroke="${p.edge2}"/>
 </g>`
}

function drawing(chip: Chip, p: ThemePalette, id: string): Drawing {
  return {
    width: chip.width,
    height: CHIP_HEIGHT,
    svg: svg(chip.width, CHIP_HEIGHT, layer(chip, p, id)),
  }
}

function crestAt(crest: StudioCrestConfig, x: number) {
  const url = safeLogoUrl(crest.customLogoUrl)
  // Keep original artwork editable as paths and live text.
  return url
    ? `<image x="${x}" y="3" width="26" height="26" href="${escapeXml(url)}"/>`
    : `<g transform="translate(${x} 3) scale(.40625)">${renderCrestSvg(crest).replace(/^<svg[^>]*>|<\/svg>$/g, '')}</g>`
}

function gameChip(game: StudioGame, p: ThemePalette): Chip {
  const accent = LEAGUE_COLORS[game.league]
  const live = game.status === 'in'
  const status = live
    ? game.shortDetail || game.statusShort
    : game.status === 'final'
      ? 'Final'
      : 'In 45m'
  const sideWidth = (name: string) =>
    Math.min(239, 89 + Math.ceil(name.length * 8.5))
  const away = sideWidth(game.awayName),
    home = sideWidth(game.homeName)
  const end = 46 + away + home
  const team = (
    x: number,
    width: number,
    name: string,
    record: string,
    crest: StudioCrestConfig,
    score: number,
    other: number,
  ) => {
    const leading = score >= other || game.status === 'pre'
    const color = leading ? p.fg : p.fg2
    return `<g transform="translate(${x} 0)">
 ${divider(0, p)}${crestAt(crest, 8)}
 ${label(40, 21, short(name, Math.floor((width - 85) / 8.5)), FONT_SIZES.team, color, leading ? 600 : 500)}
 ${game.status === 'pre' ? '' : label(width - 10, 21, String(score), FONT_SIZES.score, color, leading ? 700 : 500, 'end')}
 ${label(40, 42, short(record, 14), FONT_SIZES.detail, p.fg3, 500)}</g>`
  }
  return {
    width: end + 106,
    content: `
 <path d="M8 0H46V50H8Q0 50 0 42V8Q0 0 8 0Z" fill="${accent}"/>
 ${label(23, 29, game.league, 10, '#ffffff', 700, 'middle')}
 ${team(46, away, game.awayName, game.awayRecord, game.awayCrest, game.awayScore, game.homeScore)}
 ${team(46 + away, home, game.homeName, game.homeRecord, game.homeCrest, game.homeScore, game.awayScore)}
 ${divider(end, p)}
 ${live ? `<circle cx="${end + 14}" cy="25" r="3.5" fill="${p.live}"/>` : ''}
 ${label(end + (live ? 59 : 53), 29, short(status, 10), 12, p.fg2, 600, 'middle')}`,
  }
}

export function renderGameChipSvg(
  game: StudioGame,
  palette: ThemePalette,
): Drawing {
  return drawing(gameChip(game, palette), palette, 'game')
}

function tradeChip(stock: StudioStock, p: ThemePalette): Chip {
  const { sparkline, day_low: low, day_high: high } = tradeSeries(stock)
  const up = stock.percentageChange >= 0
  const color = up ? p.up : p.down
  // An editor can briefly clear a quote while typing a replacement.
  const position = (value: number) =>
    high > low ? (value - low) / (high - low) : 0.5
  const points = sparkline
    .map(
      (v, i) => `${(i * 2).toFixed(1)},${(25 - 16 * position(v)).toFixed(2)}`,
    )
    .join(' ')
  const symbol = short(stock.symbol, 12)
  const price = stock.price.toFixed(2)
  const change = (up ? '▲+' : '▼') + stock.percentageChange.toFixed(2) + '%'
  const chartX = 22 + symbol.length * 8.5
  const width = Math.min(
    CHIP_MAX_WIDTH,
    Math.ceil(
      Math.max(264, chartX + 90 + price.length * 8.5 + change.length * 7),
    ),
  )
  const dot = 78 + (width - 156) * position(stock.price)
  return {
    width,
    content: `
 ${label(10, 21, symbol, 14, p.fg)}
 <polyline transform="translate(${chartX} 0)" points="${points}" fill="none" stroke="${color}" stroke-width="1.7" stroke-linejoin="round"/>
 ${label(chartX + 58, 21, price, 14, p.fg, 500)}
 ${label(width - 10, 21, change, 11, color, 600, 'end')}
 <g>${label(10, 42, low.toFixed(2), 10, p.fg3)}
 <path d="M78 38H${width - 78}" stroke="${p.edge2}" stroke-width="4" stroke-linecap="round"/>
 <path d="M78 38H${dot}" stroke="${color}" stroke-width="3" stroke-linecap="round"/>
 <circle cx="${dot}" cy="38" r="4" fill="${color}"/>
 ${label(width - 10, 42, high.toFixed(2), 10, p.fg3, 600, 'end')}</g>`,
  }
}
export function renderTradeChipSvg(
  stock: StudioStock,
  palette: ThemePalette,
): Drawing {
  return drawing(tradeChip(stock, palette), palette, 'stock')
}

function rssChip(
  h: StudioHeadline,
  p: ThemePalette,
  available = CHIP_MAX_WIDTH,
): Chip {
  const source = short(h.source.toUpperCase(), 18)
  const tab = 20 + source.length * 6.2
  const width = Math.min(
    CHIP_MAX_WIDTH,
    available,
    Math.ceil(
      tab + 70 + Math.max(260, h.title.length * 8, h.description.length * 6.5),
    ),
  )
  const room = width - tab - 70
  const age = Math.max(0, Math.min(359, Math.floor(h.minutesAgo)))
  return {
    width,
    content: `
 ${label(10, 29, source, 10, p.fg2, 700)}${divider(tab, p)}
 ${label(tab + 10, 21, short(h.title, Math.floor(room / 8)), 13, p.fg, 600, 'start', true)}
 ${label(tab + 10, 39, short(h.description, Math.floor(room / 6.5)), 11, p.fg3, 500, 'start', true)}
 ${divider(width - 46, p)}${label(width - 23, 29, age + 'm', 12, p.fg2, 600, 'middle')}`,
  }
}
export function renderRssChipSvg(
  headline: StudioHeadline,
  palette: ThemePalette,
): Drawing {
  return drawing(rssChip(headline, palette), palette, 'news')
}
function weatherIcon(code: number, isDay: boolean) {
  if (code === 0) return isDay ? '☀' : '☾'
  if (code <= 2) return isDay ? '⛅' : '☾'
  if (code === 45 || code === 48) return '█'
  if (code >= 95) return '⚡'
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return '❄'
  if (code >= 51) return '☂'
  return '☁'
}

function edgeChip(
  state: StudioState,
  p: ThemePalette,
  timeLabel?: string,
): Chip {
  const { look } = state
  let width = 0,
    content = ''
  function cell(name: string, value: string, accent: string) {
    if (width) content += divider(width, p)
    content += `<g transform="translate(${width} 0)"><rect x="10" y="10" width="3" height="30" rx="1.5" fill="${accent}"/>${label(21, 18, short(name.toUpperCase(), 16), 10, p.fg3)}${label(21, 39, short(value, 14), 14, p.fg)}</g>`
    width += Math.max(
      118,
      32 +
        Math.ceil(
          Math.max(
            Math.min(name.length, 16) * 6.2,
            Math.min(value.length, 14) * 8.5,
          ),
        ),
    )
  }
  if (look.showClock) {
    const instant = new Date()
    const time = (timeZone?: string) =>
      new Intl.DateTimeFormat('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        hour12: look.timeFormat === '12h',
        timeZone,
      }).format(instant)
    cell('Local', timeLabel ?? time(), p.widgetClock)
    for (const zone of state.clockTimezones)
      cell(
        zone.split('/').at(-1)!.replaceAll('_', ' '),
        time(zone),
        p.widgetClock,
      )
  }
  if (look.showWeather) {
    const temp = (f: number) =>
      look.temperature === 'fahrenheit'
        ? Math.round(f) + '°F'
        : Math.round(((f - 32) * 5) / 9) + '°C'
    for (const city of state.weatherCities) {
      const icon = weatherIcon(city.weatherCode, city.isDay)
      cell(city.name, icon + ' ' + temp(city.temperatureF), p.widgetWeather)
    }
  }
  return { width, content }
}

export function renderEdgeZoneSvg(
  state: StudioState,
  palette: ThemePalette,
  timeLabel?: string,
): Drawing {
  palette = withContrast(palette, state.look.highContrast)
  const edge = edgeChip(state, palette, timeLabel)
  return edge.width
    ? drawing(edge, palette, 'edge-zone')
    : { width: 1, height: CHIP_HEIGHT, svg: svg(1, CHIP_HEIGHT, '') }
}

export function renderFullBarSvg(
  state: StudioState,
  palette: ThemePalette,
  opts: { width?: number; timeLabel?: string; transparentBg?: boolean } = {},
): string {
  palette = withContrast(palette, state.look.highContrast)
  const width = Math.max(1, Math.round(opts.width ?? state.stage.width))
  const y = (BAR_HEIGHT - CHIP_HEIGHT) / 2
  const edge = edgeChip(state, palette, opts.timeLabel)
  const edgeX = Math.max(0, width - edge.width - 8)
  const background = opts.transparentBg
    ? ''
    : `<rect id="background" width="${width}" height="${BAR_HEIGHT}" fill="${palette.base150}"/>`
  // Start on complete chips. Keep the overflow as editable layers beyond
  // the crop so the same strip can be panned in post.
  const limit = Math.max(0, (edge.width ? edgeX : width) - 8)
  const deferred: Array<{ chip: Chip; id: string }> = []
  let x = 8,
    strip = ''
  function append(chip: Chip, id: string) {
    if (x + chip.width > limit) {
      deferred.push({ chip, id })
      return
    }
    strip += layer(chip, palette, id, x, y)
    x += chip.width + 8
  }
  const { games, stocks, headlines } = state
  for (
    let i = 0;
    i < Math.max(games.length, stocks.length, headlines.length);
    i++
  ) {
    if (games[i]) append(gameChip(games[i], palette), 'game-' + (i + 1))
    if (stocks[i]) append(tradeChip(stocks[i], palette), 'stock-' + (i + 1))
    if (headlines[i]) {
      const room = limit - x
      append(
        rssChip(headlines[i], palette, room >= 300 ? room : CHIP_MAX_WIDTH),
        'news-' + (i + 1),
      )
    }
  }
  if (strip) x = Math.max(x, limit + 8)
  for (const { chip, id } of deferred) {
    strip += layer(chip, palette, id, x, y)
    x += chip.width + 8
  }
  const viewport = 'viewport-' + limit
  return svg(
    width,
    BAR_HEIGHT,
    `${background}
 <defs><clipPath id="${viewport}"><rect width="${limit}" height="${BAR_HEIGHT}"/></clipPath></defs>
 <g clip-path="url(#${viewport})"><g id="strip">${strip}</g></g>
 ${edge.width ? layer(edge, palette, 'edge-zone', edgeX, y) : ''}`,
  )
}

// Mirror public/favicon.svg. The website build cannot import public assets as modules.
const markSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 639 639" width="639" height="639">
  <g transform="translate(0,639) scale(0.1,-0.1)" fill="#34d399" stroke="none">
    <path d="M4870 6321 c-100 -32 -157 -70 -215 -140 l-29 -36 41 37 c329 291
807 -68 501 -375 -132 -132 -60 -130 -1750 -66 -1538 57 -1544 57 -1792 9
-1687 -328 -1763 -2552 -101 -2980 253 -65 227 -64 1750 -65 1531 0 1427 4
1568 -66 371 -184 376 -666 9 -858 -160 -83 43 -75 -2157 -81 -2131 -6 -2047
-4 -2225 -61 -234 -74 -312 -243 -250 -539 54 -254 193 -701 256 -821 145
-275 578 -316 759 -72 l28 38 -39 -36 c-279 -257 -732 -25 -564 289 84 158
228 208 560 195 354 -13 3176 -93 3313 -93 895 0 1529 475 1690 1264 188 928
-386 1701 -1383 1862 -108 18 -198 19 -1510 19 l-1395 0 -78 22 c-556 158
-528 849 38 968 60 12 287 15 1525 15 1678 0 1780 4 1990 72 190 61 284 172
283 333 -2 156 -215 857 -302 991 -105 164 -326 238 -521 175z"/>
  </g>
  <circle cx="492" cy="39" r="20" fill="#141420" />
  <circle cx="97" cy="599" r="20" fill="#141420" />
</svg>`
export function renderScrollrLogoAssets() {
  const mark = markSvg.replace(/^<svg[^>]*>|<\/svg>$/g, '')
  function wordmark(color: string) {
    return svg(
      362,
      96,
      `<g id="mark" transform="translate(4 4) scale(.13772)">${mark}</g><g id="wordmark">${label(108, 73, 'Scrollr', 72, color, 800, 'start', true)}</g>`,
    )
  }
  return {
    markSvg,
    wordmarkDarkSvg: wordmark('#141420'),
    wordmarkLightSvg: wordmark('#ffffff'),
  }
}

// SVG used as an Image cannot fetch linked resources. Inline HTTPS logos
// before decoding so a failed cross-origin read cannot silently erase a crest.
async function embedLogos(source: string) {
  if (!source.includes('<image')) return source
  const doc = new DOMParser().parseFromString(source, 'image/svg+xml')
  const images = Array.from(doc.querySelectorAll('image'))
  for (const image of images) {
    const url = safeLogoUrl(image.getAttribute('href') ?? '')
    if (!url || /^data:/i.test(url)) continue
    const response = await fetch(url, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
    const blob = await response.blob()
    if (!response.ok || !blob.type.startsWith('image/'))
      throw new Error('Unable to embed linked logo')
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(new Error('Unable to read linked logo'))
      reader.readAsDataURL(blob)
    })
    image.setAttribute('href', data)
  }
  return new XMLSerializer().serializeToString(doc)
}

export async function svgToPngBlob(
  source: string,
  width: number,
  height: number,
  scale = 1,
  bgColor?: string,
): Promise<Blob> {
  if (typeof document === 'undefined')
    throw new Error('PNG export needs a browser')
  if (![width, height, scale].every((n) => Number.isFinite(n) && n > 0))
    throw new RangeError('Invalid PNG dimensions')
  if (
    width * scale > 32768 ||
    height * scale > 32768 ||
    width * height * scale * scale > 33554432
  )
    throw new RangeError('PNG dimensions exceed canvas limits')
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas is unavailable')
  const url = URL.createObjectURL(
    new Blob([await embedLogos(source)], {
      type: 'image/svg+xml;charset=utf-8',
    }),
  )
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    if (bgColor) {
      ctx.fillStyle = bgColor
      ctx.fillRect(0, 0, canvas.width, canvas.height)
    }
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) =>
          blob ? resolve(blob) : reject(new Error('PNG encoding failed')),
        'image/png',
      ),
    )
  } finally {
    URL.revokeObjectURL(url)
  }
}
