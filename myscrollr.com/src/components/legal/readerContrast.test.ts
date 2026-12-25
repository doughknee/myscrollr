import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// SCROLLR-509. The legal reader shipped with text at 1.6:1 to 4.48:1 on the
// light panel ("Last updated" was #a3a4ab on white, 2.48:1). axe in a real
// browser is the acceptance check; this is the cheap guard that runs in CI:
// it reads the colour classes out of the route and the tokens out of the
// stylesheet, and does the WCAG arithmetic for both default themes.

const read = (relative: string) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')

// Comments are stripped: the route's own note names the classes it bans.
const route = read('../../routes/legal.tsx')
  .split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n')
const styles = read('../../styles.css')

const AA_NORMAL_TEXT = 4.5

type Rgb = [number, number, number]

function tokens(block: string): Record<string, string> {
  const found: Record<string, string> = {}
  for (const [, name, value] of block.matchAll(
    /--color-([a-z0-9-]+):\s*(#[0-9a-f]{6})\s*;/gi,
  )) {
    found[name] = value
  }
  return found
}

function blockAfter(css: string, opener: string): string {
  const start = css.indexOf(opener)
  if (start === -1) throw new Error(`no "${opener}" block in styles.css`)
  return css.slice(start, css.indexOf('}', start))
}

const light = tokens(blockAfter(styles, '@theme {'))
const dark = { ...light, ...tokens(blockAfter(styles, '\n.dark {')) }

const rgb = (hex: string): Rgb => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
]

/** `foreground` at `alpha` over an opaque `background`, as the compositor blends it. */
const over = (foreground: Rgb, background: Rgb, alpha: number): Rgb =>
  foreground.map((channel, i) =>
    Math.round(channel * alpha + background[i] * (1 - alpha)),
  ) as Rgb

function luminance(color: Rgb): number {
  const [r, g, b] = color.map((channel) => {
    const v = channel / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

/**
 * Every surface text in the route sits on: the page, the reader's panel, the
 * active / hovered ledger row (`bg-primary/5`) and the two callout tints
 * (`bg-warning/5`, `bg-info/5`, over the panel).
 */
function surfaces(theme: Record<string, string>): Record<string, Rgb> {
  const page = rgb(theme['base-100'])
  const panel = rgb(theme.panel)
  return {
    page,
    panel,
    'ledger row': over(rgb(theme.primary), page, 0.05),
    'warning callout': over(rgb(theme.warning), panel, 0.05),
    'info callout': over(rgb(theme.info), panel, 0.05),
  }
}

const THEMES = { light, dark }

const textLines = route.split('\n')

describe('legal reader contrast', () => {
  it('parses the tokens it needs from styles.css', () => {
    for (const theme of Object.values(THEMES)) {
      for (const name of [
        'base-content',
        'base-100',
        'panel',
        'primary',
        'primary-ink',
        'warning',
        'info',
      ]) {
        expect(theme[name], name).toMatch(/^#[0-9a-f]{6}$/i)
      }
    }
    expect(dark['base-content']).not.toBe(light['base-content'])
  })

  it('every base-content tint in the route clears AA on every surface, light and dark', () => {
    const tints = new Set(
      textLines.flatMap((line) =>
        [...line.matchAll(/text-base-content\/(\d+)/g)].map(([, n]) =>
          Number(n),
        ),
      ),
    )
    expect(tints.size).toBeGreaterThan(0)
    for (const [themeName, theme] of Object.entries(THEMES)) {
      for (const [surfaceName, surface] of Object.entries(surfaces(theme))) {
        for (const tint of tints) {
          const color = over(rgb(theme['base-content']), surface, tint / 100)
          expect(
            contrast(color, surface),
            `text-base-content/${tint} on the ${themeName} ${surfaceName}`,
          ).toBeGreaterThanOrEqual(AA_NORMAL_TEXT)
        }
      }
    }
  })

  it('the old tints really did fail, so the arithmetic matches what axe measured', () => {
    const white = rgb(light.panel)
    const at = (tint: number) =>
      contrast(over(rgb(light['base-content']), white, tint / 100), white)
    expect(at(40)).toBeCloseTo(2.48, 1)
    expect(at(60)).toBeLessThan(AA_NORMAL_TEXT)
    expect(contrast(rgb(light.primary), white)).toBeLessThan(2)
  })

  it('accent text uses the ink token, which clears AA, never the raw brand colour', () => {
    expect(route).not.toMatch(/\btext-primary(?!-ink)/)
    expect(route).toMatch(/\btext-primary-ink\b/)
    for (const [themeName, theme] of Object.entries(THEMES)) {
      for (const [surfaceName, surface] of Object.entries(surfaces(theme))) {
        expect(
          contrast(rgb(theme['primary-ink']), surface),
          `text-primary-ink on the ${themeName} ${surfaceName}`,
        ).toBeGreaterThanOrEqual(AA_NORMAL_TEXT)
      }
    }
  })

  it('accent text is never faded: an opacity or alpha on the ink drops it under AA in light', () => {
    expect(route).not.toMatch(/text-primary-ink\/\d+/)
    for (const line of textLines) {
      if (line.includes('text-primary-ink')) {
        expect(line).not.toMatch(/\bopacity-\d+/)
      }
    }
  })

  it('callout copy is neutral ink; the state colour stays on the icon, border and tint', () => {
    // Bare `text-warning` / `text-info` colour the icon; a `/NN` tint was the copy.
    expect(route).not.toMatch(/text-(warning|info)\/\d+/)
  })
})
