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

  // Switching to Free locks Crypto and falls back to an unlocked page
  const free = [...host.querySelectorAll('button')].find((b) =>
    b.textContent.startsWith('Free'),
  )!
  await act(() => free.click())
  expect(cryptoBtn.disabled).toBe(true)
  expect(host.textContent).toContain('KC 24 · BUF 21')
})
