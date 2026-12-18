// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { UplinkCapabilityLab } from './UplinkCapabilityLab'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(async () => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(() =>
    root.render(
      <UplinkCapabilityLab freePages={3} freeSymbols={10} uplinkSymbols={50} />,
    ),
  )
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
})

const tabs = () => [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
const panels = () => [
  ...host.querySelectorAll<HTMLElement>('[role="tabpanel"]'),
]
const shown = () => panels().filter((panel) => !panel.hasAttribute('inert'))

it('keeps every pane mounted so switching tabs cannot resize the stage', async () => {
  expect(tabs().map((tab) => tab.textContent)).toEqual([
    '3 → ∞Unlimited pages',
    'DEDICATEDFill this display',
    '1 → ALLEvery monitor',
    '10 → 50Full watchlists',
  ])
  expect(panels()).toHaveLength(4)
  expect(shown()).toHaveLength(1)
  expect(shown()[0].id).toBe(tabs()[0].getAttribute('aria-controls'))

  await act(() => tabs()[3].click())

  expect(panels()).toHaveLength(4)
  expect(shown()).toHaveLength(1)
  expect(shown()[0].id).toBe(tabs()[3].getAttribute('aria-controls'))
  expect(tabs()[3].getAttribute('aria-selected')).toBe('true')
  expect(tabs()[0].getAttribute('aria-selected')).toBe('false')
})

it('moves between tabs with the arrow keys', async () => {
  tabs()[0].focus()
  await act(() =>
    tabs()[0].dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
    ),
  )
  expect(document.activeElement).toBe(tabs()[3])
  expect(tabs()[3].getAttribute('aria-selected')).toBe('true')
})

it('locks the pages past the Free limit without adding or removing a tile', async () => {
  const tiles = () => [...host.querySelectorAll<HTMLElement>('[data-locked]')]
  const locked = () => tiles().filter((tile) => tile.dataset.locked === 'true')
  expect(tiles()).toHaveLength(6)
  expect(locked()).toHaveLength(0)

  const free = [...host.querySelectorAll('button')].find((button) =>
    button.textContent.startsWith('Free'),
  )!
  expect(free.textContent).toBe('Free (3 pages)')
  await act(() => free.click())

  expect(tiles()).toHaveLength(6)
  expect(locked().map((tile) => tile.textContent)).toEqual([
    'CryptoLocked',
    'NBALocked',
    'MLB + moreLocked',
  ])
  expect(free.getAttribute('aria-pressed')).toBe('true')
})

it('counts the watchlist remainder from the plan limits', () => {
  expect(host.textContent).toContain('+ 37 more symbols')
  expect(host.textContent).toContain('50 symbols per watchlist instead of 10')
})

it('switches the single-widget ticker bar preview when clicking an unlocked page', async () => {
  const cryptoBtn = [...host.querySelectorAll('button')].find((b) =>
    b.textContent.startsWith('Crypto'),
  )!
  await act(() => cryptoBtn.click())
  expect(host.textContent).toContain('BTC 97,410')
  expect(host.textContent).toContain('ETH 3,640')

  // Switching to Free locks Crypto and falls back to the first page
  const free = [...host.querySelectorAll('button')].find((b) =>
    b.textContent.startsWith('Free'),
  )!
  await act(() => free.click())
  expect(cryptoBtn.disabled).toBe(true)
  expect(cryptoBtn.getAttribute('aria-pressed')).toBe('false')
  expect(host.textContent).toContain('NVDA 138.42')
  expect(host.textContent).not.toContain('BTC 97,410')
})

// ── A Free allowance of one page ───────────────────────────────

const pageTiles = () => [...host.querySelectorAll<HTMLElement>('[data-locked]')]
const tileButton = (name: string) =>
  pageTiles()
    .map((tile) => tile.querySelector('button')!)
    .find((button) => button.textContent.startsWith(name))!
const planButton = (name: 'Free' | 'Uplink') =>
  [...host.querySelectorAll('button')].find((button) =>
    button.textContent.startsWith(`${name} (`),
  )!
const pressedTiles = () =>
  pageTiles()
    .map((tile) => tile.querySelector('button')!)
    .filter((button) => button.getAttribute('aria-pressed') === 'true')
    .map((button) => button.textContent)
const barLabel = () =>
  host
    .querySelector('[aria-label^="Scrollr ticker bar showing the "]')!
    .getAttribute('aria-label')

async function renderLab(freePages?: number) {
  await act(() =>
    root.render(
      <UplinkCapabilityLab
        freePages={freePages}
        freeSymbols={10}
        uplinkSymbols={50}
      />,
    ),
  )
}

it('previews a 1-page Free bar in the singular, with only the first page open', async () => {
  await renderLab(1)
  expect(tabs()[0].textContent).toBe('1 → ∞Unlimited pages')
  expect(planButton('Free').textContent).toBe('Free (1 page)')
  expect(host.textContent).not.toContain('1 pages')

  // The preview opens on NFL, the second page, which 1-page Free locks.
  expect(pressedTiles()).toEqual(['NFLPage 2'])
  await act(() => planButton('Free').click())

  expect(pageTiles().map((tile) => tile.dataset.locked)).toEqual([
    'false',
    'true',
    'true',
    'true',
    'true',
    'true',
  ])
  // The locked page is not the one on show: the bar falls back to page 1.
  expect(pressedTiles()).toEqual(['StocksPage 1'])
  expect(tileButton('NFL').disabled).toBe(true)
  expect(barLabel()).toContain('the Stocks page')
  expect(host.textContent).toContain('NVDA 138.42')
  expect(host.textContent).not.toContain('KC 24 · BUF 21')
  expect(host.textContent).toContain(
    'Free: 1 page on your bar · swap it out to add another',
  )

  // Uplink brings the earlier choice back.
  await act(() => planButton('Uplink').click())
  expect(pressedTiles()).toEqual(['NFLPage 2'])
})

it('says 1 page when no allowance is passed in', async () => {
  await renderLab()
  expect(planButton('Free').textContent).toBe('Free (1 page)')
  expect(tabs()[0].textContent).toBe('1 → ∞Unlimited pages')
})

it('keeps the plural for a Founding 1,000 allowance', () => {
  expect(planButton('Free').textContent).toBe('Free (3 pages)')
  expect(host.textContent).toContain(
    'Free: 3 pages on your bar · swap one out to add another',
  )
})

it('never shows a page as active once the allowance shrinks below it', async () => {
  // Signed in as Founding 1,000 with the third page open on Free...
  await act(() => planButton('Free').click())
  await act(() => tileButton('NPR News').click())
  expect(pressedTiles()).toEqual(['NPR NewsPage 3'])

  // ...then the account turns out to keep 1 page.
  await renderLab(1)
  expect(tileButton('NPR News').disabled).toBe(true)
  expect(pressedTiles()).toEqual(['StocksPage 1'])
  expect(barLabel()).toContain('the Stocks page')
})

it('treats a broken allowance as 1 page', async () => {
  for (const broken of [0, -2, Number.NaN, 0.4]) {
    await renderLab(broken)
    expect(planButton('Free').textContent).toBe('Free (1 page)')
  }
  await renderLab(2.9)
  expect(planButton('Free').textContent).toBe('Free (2 pages)')
})
