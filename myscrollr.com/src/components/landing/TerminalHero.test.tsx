// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TerminalHero } from './TerminalHero'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  triggerDownload: vi.fn(),
}))
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  Link: ({ children }: { children: unknown }) => children,
}))
vi.mock('@/lib/getDownloadInfo', () => ({
  triggerDownload: mocks.triggerDownload,
}))

const OPEN = {
  claimed: 700,
  cap: 1000,
  remaining: 300,
  open: true,
  cutoff_at: '2999-01-01T00:00:00Z',
}
const FULL = { ...OPEN, claimed: 1000, remaining: 0, open: false }

const SLOT = '[data-slot="founding-counter"]'

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  }
}

const mounted: Array<() => Promise<void>> = []

/** Mount the hero with a stubbed fetch; `settle` lets the request land. */
async function mountHero(fetchMock: (url: string) => Promise<unknown>) {
  vi.stubGlobal('fetch', fetchMock)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(() => root.render(<TerminalHero />))
  mounted.push(async () => {
    await act(() => root.unmount())
    container.remove()
  })
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  return { container, settle }
}

function buttonLabels(container: HTMLElement) {
  return Array.from(container.querySelectorAll('button')).map((b) =>
    // The corner sticker ("FREE") lives inside the download button.
    (b.firstChild?.textContent ?? '').trim(),
  )
}

afterEach(async () => {
  for (const unmount of mounted.splice(0)) await unmount()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('TerminalHero founding counter', () => {
  it('shows the live count above the download button', async () => {
    const fetchMock = vi.fn((_url: string) =>
      Promise.resolve(jsonResponse(OPEN)),
    )
    const { container, settle } = await mountHero(fetchMock)
    await settle()

    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/founding-slots$/)

    const pill = container.querySelector(`${SLOT} [data-state="open"]`)
    expect(pill?.textContent).toContain('700 / 1,000 Founding Spots Claimed')
    expect(pill?.textContent).toContain('300 left')

    const download = container.querySelector('button')!
    expect(
      pill!.compareDocumentPosition(download) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('keeps every piece of hero copy and both buttons', async () => {
    const { container, settle } = await mountHero(
      vi.fn(() => Promise.resolve(jsonResponse(OPEN))),
    )
    await settle()

    const text = container.textContent
    expect(container.querySelector('h1')?.textContent).toBe(
      'Your live desktop tickerfor everything you follow',
    )
    expect(text).toContain('／／ LIVE DESKTOP TICKER')
    expect(text).toContain('FREE · OPEN SOURCE · MAC / WIN / LINUX')
    expect(text).toContain('The moment it happens, you already know.')
    expect(text).toContain(
      'the ticker is already running at the bottom of this page ↓',
    )
    expect(text).toContain(
      "that's the app. it stays on top of everything, including this site",
    )
    const labels = buttonLabels(container)
    expect(labels).toHaveLength(2)
    expect(labels[0]).toMatch(/^Download (Scrollr|for )/)
    expect(labels[1]).toBe('See the widgets ↓')
  })

  it('holds the same slot while the count loads, so nothing moves', async () => {
    let land: (value: unknown) => void = () => {}
    const fetchMock = vi.fn(
      () => new Promise((resolve) => (land = resolve)),
    )
    const { container, settle } = await mountHero(fetchMock)

    const slot = container.querySelector(SLOT)!
    const slotClass = slot.className
    expect(slotClass).toContain('min-h-13')
    expect(slotClass).toContain('sm:min-h-8')
    // Loading: an invisible placeholder, never a made-up number.
    expect(slot.querySelector('[data-state="loading"]')).not.toBeNull()
    expect(slot.textContent).toBe('')
    const buttonsBefore = buttonLabels(container)

    land(jsonResponse(OPEN))
    await settle()

    expect(container.querySelector(SLOT)).toBe(slot)
    expect(slot.className).toBe(slotClass)
    expect(slot.querySelector('[data-state="open"]')).not.toBeNull()
    expect(buttonLabels(container)).toEqual(buttonsBefore)
  })

  it('keeps the slot and the buttons when the count is unavailable', async () => {
    for (const fetchMock of [
      vi.fn(() => Promise.reject(new Error('offline'))),
      vi.fn(() => Promise.resolve(jsonResponse({}, 503))),
      vi.fn(() => Promise.resolve(jsonResponse({ claimed: 'lots' }))),
    ]) {
      const { container, settle } = await mountHero(fetchMock)
      await settle()

      const slot = container.querySelector(SLOT)!
      expect(slot.className).toContain('min-h-13')
      expect(slot.textContent).toBe('')
      expect(container.textContent).not.toContain('Founding')
      expect(buttonLabels(container)).toHaveLength(2)
    }
  })

  it('shows the closed pill once every spot is claimed', async () => {
    const { container, settle } = await mountHero(
      vi.fn(() => Promise.resolve(jsonResponse(FULL))),
    )
    await settle()

    expect(
      container.querySelector(`${SLOT} [data-state="closed"]`)?.textContent,
    ).toBe('All 1,000 Founding Spots Claimed')
  })

  it('prerenders the hero copy with an empty counter slot', () => {
    const html = renderToStaticMarkup(<TerminalHero />)
    expect(html).toContain('Your live desktop ticker')
    expect(html).toContain('for everything you follow')
    expect(html).toContain('Download Scrollr')
    expect(html).toContain('data-slot="founding-counter"')
    expect(html).toContain('data-state="loading"')
    expect(html).not.toContain('Founding Spots')
  })
})
