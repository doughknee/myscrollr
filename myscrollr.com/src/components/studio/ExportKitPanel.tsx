/**
 * Everything a motion designer takes away: the one-click pack, stills of the
 * bar and of each chip, the brand marks and fonts, and the theme's colours.
 */

import { useMemo, useState } from 'react'
import { Download } from 'lucide-react'
import { FONT_FILES, copyText, saveFile, svgToPng } from './exportFiles'
import type { StudioNotify } from './studioActions'
import type { StudioState } from '@/lib/studio/types'
import {
  renderEdgeZoneSvg,
  renderFullBarSvg,
  renderGameChipSvg,
  renderRssChipSvg,
  renderScrollrLogoAssets,
  renderTradeChipSvg,
} from '@/lib/studio/svgExport'
import {
  BAR_HEIGHT,
  CHIP_GEOMETRY,
  exportTokensCss,
  getThemePalette,
  withContrast,
} from '@/lib/studio/themes'

const SVG = 'image/svg+xml'

/** Drawn inline so the page's fonts apply; ids go, as chips repeat them. */
function Preview({ svg, className }: { svg: string; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`block [&>svg]:block [&>svg]:h-auto [&>svg]:max-w-full ${className ?? ''}`}
      dangerouslySetInnerHTML={{ __html: svg.replace(/ id="[^"]*"/g, '') }}
    />
  )
}

function Heading({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="mb-4">
      <h2 className="text-base font-bold tracking-tight">{title}</h2>
      <p className="text-[13px] text-base-content/70">{detail}</p>
    </div>
  )
}

export function ExportKitPanel({
  state,
  notify,
  packing,
  onDownloadPack,
}: {
  state: StudioState
  notify: StudioNotify
  packing: boolean
  onDownloadPack: () => void
}) {
  const { look, stage, games, headlines, stocks } = state
  const [busyFiles, setBusyFiles] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const palette = useMemo(
    () =>
      withContrast(
        getThemePalette(look.themeFamily, look.themeMode),
        look.highContrast,
      ),
    [look.themeFamily, look.themeMode, look.highContrast],
  )
  const chips = useMemo(() => {
    const edge = renderEdgeZoneSvg(state, palette)
    return [
      ...games.map((game, i) => ({
        file: `chip-game-${i + 1}`,
        title: `${game.awayName} at ${game.homeName}`,
        ...renderGameChipSvg(game, palette),
      })),
      ...headlines.map((headline, i) => ({
        file: `chip-news-${i + 1}`,
        title: headline.title,
        ...renderRssChipSvg(headline, palette),
      })),
      ...stocks.map((stock, i) => ({
        file: `chip-stock-${i + 1}`,
        title: stock.symbol,
        ...renderTradeChipSvg(stock, palette),
      })),
      ...(edge.width > 1
        ? [{ file: 'chip-edge-zone', title: 'Clock and weather', ...edge }]
        : []),
    ]
  }, [state, palette, games, headlines, stocks])
  const logos = useMemo(() => {
    const { markSvg, wordmarkDarkSvg, wordmarkLightSvg } =
      renderScrollrLogoAssets()
    return [
      { file: 'scrollr-mark.svg', svg: markSvg, tile: '#141420' },
      {
        file: 'scrollr-wordmark-dark.svg',
        svg: wordmarkDarkSvg,
        tile: '#f6f7fb',
      },
      {
        file: 'scrollr-wordmark-light.svg',
        svg: wordmarkLightSvg,
        tile: '#141420',
      },
    ]
  }, [])
  const colors = Object.entries(palette).filter(([, value]) =>
    /^#[a-f\d]{6}$/i.test(value),
  )

  async function png(
    svg: string,
    width: number,
    height: number,
    scale: number,
    file: string,
  ) {
    setBusyFiles((prev) => {
      const next = new Set(prev)
      next.add(file)
      return next
    })
    try {
      saveFile(await svgToPng(svg, width, height, scale), file)
      notify(`${file} saved`)
    } catch {
      notify("That PNG couldn't be made. The SVG still works")
    } finally {
      setBusyFiles((prev) => {
        const next = new Set(prev)
        next.delete(file)
        return next
      })
    }
  }
  async function copy(text: string, said: string) {
    notify((await copyText(text)) ? said : "Couldn't copy that")
  }

  const bar = (transparentBg: boolean) =>
    renderFullBarSvg(state, palette, { transparentBg })
  const size = (scale: number) =>
    `${stage.width * scale} × ${BAR_HEIGHT * scale}`

  return (
    <div className="flex flex-col gap-4">
      <section
        aria-label="Commercial asset pack"
        className="st-panel flex flex-wrap items-center gap-x-10 gap-y-5 px-5 py-5"
      >
        <div className="min-w-0 flex-1 basis-96">
          <h2 className="text-base font-bold tracking-tight">
            Commercial asset pack
          </h2>
          <p className="mb-4 text-[13px] text-base-content/70">
            One .zip for After Effects, Figma or Illustrator, built from what is
            on the bar right now.
          </p>
          <dl className="grid gap-x-8 gap-y-2 text-[13px] sm:grid-cols-2">
            {[
              ['bar-*.svg', 'The full bar, solid and transparent'],
              [`chips/ (${chips.length})`, 'Every chip as its own layered SVG'],
              ['logos/', 'Scrollr mark, dark and light wordmarks'],
              ['fonts/', 'Plus Jakarta Sans and IBM Plex Mono'],
              [
                'tokens/',
                'All 20 theme palettes, this theme as CSS, chip sizes',
              ],
              ['preset.json', 'This setup, to reopen in the studio'],
            ].map(([file, what]) => (
              <div key={file} className="flex gap-3">
                <dt className="w-28 flex-none font-mono font-medium">{file}</dt>
                <dd className="text-base-content/70">{what}</dd>
              </div>
            ))}
          </dl>
        </div>
        <button
          type="button"
          className="st-btn st-btn-primary h-11 px-5 text-sm"
          disabled={packing}
          onClick={onDownloadPack}
        >
          <Download size={18} aria-hidden="true" />
          Download Asset Pack
          <span className="font-mono text-xs">.zip</span>
        </button>
      </section>

      <section aria-label="Full bar stills" className="st-panel px-5 py-5">
        <Heading
          title="Full bar"
          detail={`A still of the whole bar at the stage width, ${stage.width} px. Chips that don't fit stay in the SVG, past the crop.`}
        />
        <div className="grid gap-3 md:grid-cols-2">
          {[false, true].map((transparent) => {
            const kind = transparent ? 'transparent' : 'solid'
            return (
              <div
                key={kind}
                role="group"
                aria-label={`${kind} bar`}
                className="flex flex-wrap items-center gap-2 rounded-md border border-base-300 px-3 py-2.5"
              >
                <p className="mr-auto w-24 text-sm font-semibold capitalize">
                  {kind}
                </p>
                <button
                  type="button"
                  className="st-btn"
                  onClick={() =>
                    saveFile(bar(transparent), `scrollr-bar-${kind}.svg`, SVG)
                  }
                >
                  SVG
                </button>
                {[2, 4].map((scale) => {
                  const file = `scrollr-bar-${kind}@${scale}x.png`
                  return (
                    <button
                      key={scale}
                      type="button"
                      className="st-btn"
                      disabled={busyFiles.has(file)}
                      onClick={() =>
                        png(
                          bar(transparent),
                          stage.width,
                          BAR_HEIGHT,
                          scale,
                          file,
                        )
                      }
                    >
                      PNG {scale}×
                      <span className="font-mono text-xs text-base-content/70 tabular-nums">
                        {size(scale)}
                      </span>
                    </button>
                  )
                })}
              </div>
            )
          })}
        </div>
      </section>

      <section aria-label="Chips" className="st-panel px-5 py-5">
        <Heading
          title="Chips"
          detail="Each chip on its own, with live text and layers you can edit."
        />
        <div className="grid gap-3 lg:grid-cols-2">
          {chips.map((chip) => (
            <figure
              key={chip.file}
              className="flex flex-col overflow-hidden rounded-md border border-base-300"
            >
              <div
                className="flex min-h-20 items-center justify-center px-3 py-3"
                style={{ backgroundColor: palette.base150 }}
              >
                <Preview svg={chip.svg} />
              </div>
              <figcaption className="flex items-center gap-2 border-t border-base-300 px-3 py-2">
                <span className="mr-auto min-w-0 truncate text-[13px] font-semibold">
                  {chip.title}
                </span>
                <button
                  type="button"
                  className="st-btn"
                  aria-label={`${chip.title} SVG`}
                  onClick={() => saveFile(chip.svg, chip.file + '.svg', SVG)}
                >
                  SVG
                </button>
                <button
                  type="button"
                  className="st-btn"
                  aria-label={`${chip.title} PNG 2×`}
                  disabled={busyFiles.has(chip.file + '@2x.png')}
                  onClick={() =>
                    png(
                      chip.svg,
                      chip.width,
                      chip.height,
                      2,
                      chip.file + '@2x.png',
                    )
                  }
                >
                  PNG 2×
                </button>
              </figcaption>
            </figure>
          ))}
        </div>
      </section>

      <section
        aria-label="Brand marks and fonts"
        className="st-panel px-5 py-5"
      >
        <Heading
          title="Brand marks and fonts"
          detail="The Scrollr logo and the two typefaces the bar is set in."
        />
        <div className="grid gap-3 md:grid-cols-3">
          {logos.map((logo) => (
            <figure
              key={logo.file}
              className="flex flex-col overflow-hidden rounded-md border border-base-300"
            >
              <div
                className="flex h-24 items-center justify-center px-6"
                style={{ backgroundColor: logo.tile }}
              >
                <Preview
                  svg={logo.svg}
                  className="[&>svg]:max-h-12 [&>svg]:w-auto"
                />
              </div>
              <figcaption className="flex items-center gap-2 border-t border-base-300 px-3 py-2">
                <span className="mr-auto min-w-0 truncate font-mono text-[13px]">
                  {logo.file}
                </span>
                <button
                  type="button"
                  className="st-btn"
                  aria-label={`Download ${logo.file}`}
                  onClick={() => saveFile(logo.svg, logo.file, SVG)}
                >
                  SVG
                </button>
              </figcaption>
            </figure>
          ))}
        </div>
        <ul className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {FONT_FILES.map((font) => (
            <li key={font.file}>
              <a
                className="st-btn h-11 w-full justify-between"
                href={'/fonts/' + font.file}
                download
              >
                <span
                  className="truncate"
                  style={{
                    fontFamily: `'${font.family}'`,
                    fontWeight: Number(font.weight) || 600,
                  }}
                >
                  {font.label}
                </span>
                <span className="font-mono text-xs text-base-content/70">
                  .woff2
                </span>
              </a>
            </li>
          ))}
        </ul>
      </section>

      <section
        aria-label="Theme colours and sizes"
        className="st-panel px-5 py-5"
      >
        <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
          <div className="mr-auto">
            <Heading
              title={`${palette.familyLabel} ${palette.mode}`}
              detail="The active theme. Click a colour to copy its hex."
            />
          </div>
          <button
            type="button"
            className="st-btn"
            onClick={() => copy(exportTokensCss(palette), 'CSS tokens copied')}
          >
            Copy CSS Tokens
          </button>
          <button
            type="button"
            className="st-btn"
            onClick={() =>
              copy(JSON.stringify(palette, null, 2), 'JSON tokens copied')
            }
          >
            Copy JSON Tokens
          </button>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
          {colors.map(([token, value]) => (
            <button
              key={token}
              type="button"
              className="st-btn h-12 justify-start gap-3 px-2"
              aria-label={`Copy ${token} ${value}`}
              onClick={() => copy(value, `${value} copied`)}
            >
              <span
                aria-hidden="true"
                className="size-8 flex-none rounded border border-base-400"
                style={{ backgroundColor: value }}
              />
              <span className="flex min-w-0 flex-col items-start gap-1">
                <span className="truncate text-xs text-base-content/70">
                  {token}
                </span>
                <span className="font-mono text-[13px] tabular-nums">
                  {value}
                </span>
              </span>
            </button>
          ))}
        </div>
        <dl className="mt-5 grid grid-cols-2 gap-x-8 gap-y-3 border-t border-base-300 pt-4 sm:grid-cols-3 xl:grid-cols-6">
          {[
            ['Bar height', CHIP_GEOMETRY.barHeight + ' px'],
            ['Chip height', CHIP_GEOMETRY.chipHeight + ' px'],
            ['Chip radius', CHIP_GEOMETRY.chipRadius + ' px'],
            ['Chip max width', CHIP_GEOMETRY.chipMaxWidth + ' px'],
            ['Headlines', CHIP_GEOMETRY.fontSans],
            ['Numbers', CHIP_GEOMETRY.fontMono],
          ].map(([name, value]) => (
            <div key={name}>
              <dt className="text-xs text-base-content/70">{name}</dt>
              <dd className="font-mono text-sm font-medium tabular-nums">
                {value}
              </dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  )
}
