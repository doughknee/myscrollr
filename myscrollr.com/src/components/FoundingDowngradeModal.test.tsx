// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import FoundingDowngradeModal, { keepLimit } from './FoundingDowngradeModal'
import type {
  ActiveWidgetItem,
  FoundingDowngradeModalProps,
} from './FoundingDowngradeModal'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const WIDGETS: Array<ActiveWidgetItem> = [
  { id: 'w1', name: 'NBA Scores', category: 'Sports' },
  { id: 'w2', name: 'Bitcoin', category: 'Finance' },
  { id: 'w3', name: 'Tech News', category: 'News' },
  { id: 'w4', name: 'Weather' },
  { id: 'w5', name: 'NFL Scores', category: 'Sports' },
]

const FOUNDING_COPY =
  'As a Founding 1,000 member, choose 3 widgets to keep active'
const STANDARD_COPY = 'Choose 1 widget to keep active'

function props(
  overrides: Partial<FoundingDowngradeModalProps> = {},
): FoundingDowngradeModalProps {
  return {
    open: true,
    planCohort: 'founding_1000',
    freeWidgetLimit: 3,
    activeWidgets: WIDGETS,
    onConfirmKeep: vi.fn(),
    onResubscribe: vi.fn(),
    ...overrides,
  }
}

const mounted: Array<() => void> = []

async function mount(initial: FoundingDowngradeModalProps) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const render = (next: FoundingDowngradeModalProps) =>
    act(() => root.render(<FoundingDowngradeModal {...next} />))
  await render(initial)
  let live = true
  const unmount = () => {
    if (!live) return
    live = false
    act(() => root.unmount())
    container.remove()
  }
  mounted.push(unmount)

  const boxes = () =>
    Array.from(
      container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    )
  const button = (action: string) =>
    container.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!
  return {
    container,
    render,
    unmount,
    dialog: () => container.querySelector<HTMLElement>('[role="dialog"]')!,
    closeButton: () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Close"]')!,
    boxes,
    confirm: () => button('confirm-keep'),
    resubscribe: () => button('resubscribe'),
    pick: (index: number) => act(() => boxes()[index].click()),
  }
}

/** A focusable button outside the modal, removed after the test. */
function outsideButton(parent: HTMLElement = document.body) {
  const element = document.createElement('button')
  parent.appendChild(element)
  mounted.push(() => element.remove())
  return element
}

/** Press Tab (or Shift+Tab) on whatever has focus. */
function pressTab(shiftKey = false) {
  const event = new KeyboardEvent('keydown', {
    key: 'Tab',
    shiftKey,
    bubbles: true,
    cancelable: true,
  })
  act(() => {
    ;(document.activeElement ?? document.body).dispatchEvent(event)
  })
  return event
}

describe('FoundingDowngradeModal', () => {
  afterEach(() => {
    while (mounted.length) mounted.pop()!()
  })

  it('renders nothing while closed', () => {
    expect(
      renderToStaticMarkup(
        <FoundingDowngradeModal {...props({ open: false })} />,
      ),
    ).toBe('')
  })

  it('renders nothing for a Founding member with 3 or fewer active widgets', () => {
    for (const count of [0, 1, 2, 3]) {
      expect(
        renderToStaticMarkup(
          <FoundingDowngradeModal
            {...props({ activeWidgets: WIDGETS.slice(0, count) })}
          />,
        ),
      ).toBe('')
    }
  })

  it('renders nothing for a standard account already within its limit', () => {
    expect(
      renderToStaticMarkup(
        <FoundingDowngradeModal
          {...props({
            planCohort: 'standard_v2',
            freeWidgetLimit: 1,
            activeWidgets: WIDGETS.slice(0, 1),
          })}
        />,
      ),
    ).toBe('')
  })

  it('gives Founding members the 3-widget copy, never the 1-widget copy', () => {
    const html = renderToStaticMarkup(<FoundingDowngradeModal {...props()} />)
    expect(html).toContain('role="dialog"')
    expect(html).toContain(FOUNDING_COPY)
    expect(html).not.toContain('1 widget')
    expect(html).toContain('Selected 0 / 3')
    expect(html).toContain('never deleted')
  })

  it('gives standard accounts the 1-widget copy with no Founding wording', () => {
    const html = renderToStaticMarkup(
      <FoundingDowngradeModal
        {...props({ planCohort: 'standard_v2', freeWidgetLimit: 1 })}
      />,
    )
    expect(html).toContain(STANDARD_COPY)
    expect(html).not.toContain('Founding')
    expect(html).toContain('Selected 0 / 1')
  })

  it('follows a raised standard limit in the copy', () => {
    const html = renderToStaticMarkup(
      <FoundingDowngradeModal
        {...props({ planCohort: 'standard_v2', freeWidgetLimit: 2 })}
      />,
    )
    expect(html).toContain('Choose 2 widgets to keep active')
    expect(html).toContain('Selected 0 / 2')
  })

  it('never drops a Founding member below 3, even if handed a lower limit', () => {
    expect(keepLimit('founding_1000', 1)).toBe(3)
    expect(keepLimit('founding_1000', 5)).toBe(5)
    expect(keepLimit('standard_v2', 1)).toBe(1)
    expect(keepLimit('standard_v2', 0)).toBe(1)
    expect(keepLimit('standard_v2', Number.NaN)).toBe(1)

    const html = renderToStaticMarkup(
      <FoundingDowngradeModal {...props({ freeWidgetLimit: 1 })} />,
    )
    expect(html).toContain(FOUNDING_COPY)
    expect(html).not.toContain('1 widget')
    // 3 active widgets still fit, so there is no modal at all.
    expect(
      renderToStaticMarkup(
        <FoundingDowngradeModal
          {...props({ freeWidgetLimit: 1, activeWidgets: WIDGETS.slice(0, 3) })}
        />,
      ),
    ).toBe('')
  })

  it('lists every active widget with its name and category', async () => {
    const view = await mount(props())
    expect(view.boxes()).toHaveLength(5)
    for (const widget of WIDGETS) {
      expect(view.container.textContent).toContain(widget.name)
    }
    expect(view.container.textContent).toContain('Finance')
    expect(view.boxes().every((box) => !box.checked)).toBe(true)
  })

  it('keeps Confirm disabled until at least one widget is picked', async () => {
    const onConfirmKeep = vi.fn()
    const view = await mount(props({ onConfirmKeep }))
    expect(view.confirm().disabled).toBe(true)
    await act(() => view.confirm().click())
    expect(onConfirmKeep).not.toHaveBeenCalled()

    await view.pick(1)
    expect(view.confirm().disabled).toBe(false)
    expect(view.container.textContent).toContain('Selected 1 / 3')

    await view.pick(1)
    expect(view.confirm().disabled).toBe(true)
    expect(view.container.textContent).toContain('Selected 0 / 3')
  })

  it('stops at the limit, then frees a slot when one is unchecked', async () => {
    const view = await mount(props())
    await view.pick(0)
    await view.pick(2)
    await view.pick(4)
    expect(view.container.textContent).toContain('Selected 3 / 3')
    expect(view.boxes().map((box) => box.checked)).toEqual([
      true,
      false,
      true,
      false,
      true,
    ])
    expect(view.boxes().map((box) => box.disabled)).toEqual([
      false,
      true,
      false,
      true,
      false,
    ])
    expect(view.confirm().disabled).toBe(false)

    await view.pick(2)
    expect(view.container.textContent).toContain('Selected 2 / 3')
    expect(view.boxes().some((box) => box.disabled)).toBe(false)
  })

  it('confirms with exactly the picked ids, in list order, and removes nothing', async () => {
    const onConfirmKeep = vi.fn()
    const onResubscribe = vi.fn()
    const view = await mount(props({ onConfirmKeep, onResubscribe }))
    await view.pick(4)
    await view.pick(0)
    await act(() => view.confirm().click())

    expect(onConfirmKeep).toHaveBeenCalledTimes(1)
    expect(onConfirmKeep).toHaveBeenCalledWith(['w1', 'w5'])
    expect(onResubscribe).not.toHaveBeenCalled()
    expect(view.boxes()).toHaveLength(5)
  })

  it('swaps the choice when only one widget can be kept', async () => {
    const onConfirmKeep = vi.fn()
    const view = await mount(
      props({ planCohort: 'standard_v2', freeWidgetLimit: 1, onConfirmKeep }),
    )
    await view.pick(0)
    await view.pick(3)
    expect(view.boxes().map((box) => box.checked)).toEqual([
      false,
      false,
      false,
      true,
      false,
    ])
    expect(view.boxes().some((box) => box.disabled)).toBe(false)
    expect(view.container.textContent).toContain('Selected 1 / 1')

    await act(() => view.confirm().click())
    expect(onConfirmKeep).toHaveBeenCalledWith(['w4'])
  })

  it('re-subscribes in one click without choosing anything', async () => {
    const onConfirmKeep = vi.fn()
    const onResubscribe = vi.fn()
    const view = await mount(props({ onConfirmKeep, onResubscribe }))
    expect(view.resubscribe().disabled).toBe(false)
    expect(view.resubscribe().textContent).toBe('Re-subscribe to keep all 5')
    await act(() => view.resubscribe().click())
    expect(onResubscribe).toHaveBeenCalledTimes(1)
    expect(onConfirmKeep).not.toHaveBeenCalled()
  })

  it('offers Close and Escape only when onClose is given', async () => {
    const locked = await mount(props())
    expect(locked.container.querySelector('[aria-label="Close"]')).toBeNull()

    const onClose = vi.fn()
    const view = await mount(props({ onClose }))
    const close = view.container.querySelector<HTMLButtonElement>(
      '[aria-label="Close"]',
    )!
    await act(() => close.click())
    expect(onClose).toHaveBeenCalledTimes(1)
    await act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('labels the dialog with the cohort copy', async () => {
    const view = await mount(props())
    const dialog = view.container.querySelector('[role="dialog"]')!
    const labelId = dialog.getAttribute('aria-labelledby')!
    expect(document.getElementById(labelId)?.textContent).toBe(FOUNDING_COPY)
  })

  it('drops a pick whose widget is no longer in the list', async () => {
    const onConfirmKeep = vi.fn()
    const base = props({ onConfirmKeep })
    const view = await mount(base)
    await view.pick(0)
    await view.pick(1)
    expect(view.container.textContent).toContain('Selected 2 / 3')

    await view.render({ ...base, activeWidgets: WIDGETS.slice(1) })
    expect(view.container.textContent).toContain('Selected 1 / 3')
    await act(() => view.confirm().click())
    expect(onConfirmKeep).toHaveBeenCalledWith(['w2'])
  })

  it('does not re-tick a widget that left the list and came back', async () => {
    const onConfirmKeep = vi.fn()
    const base = props({ onConfirmKeep })
    const view = await mount(base)
    await view.pick(0)
    await view.pick(1)

    await view.render({ ...base, activeWidgets: WIDGETS.slice(1) })
    await view.render(base)
    expect(view.container.textContent).toContain('Selected 1 / 3')
    expect(view.boxes().map((box) => box.checked)).toEqual([
      false,
      true,
      false,
      false,
      false,
    ])
    await act(() => view.confirm().click())
    expect(onConfirmKeep).toHaveBeenCalledWith(['w2'])
  })

  it('starts from an empty selection each time it opens', async () => {
    const base = props()
    const view = await mount(base)
    await view.pick(0)
    await view.pick(1)
    expect(view.container.textContent).toContain('Selected 2 / 3')

    await view.render({ ...base, open: false })
    expect(view.container.innerHTML).toBe('')

    await view.render(base)
    expect(view.container.textContent).toContain('Selected 0 / 3')
    expect(view.boxes().some((box) => box.checked)).toBe(false)
    expect(view.confirm().disabled).toBe(true)
  })

  it('forgets the selection when the widgets fit and the modal goes away', async () => {
    const base = props()
    const view = await mount(base)
    await view.pick(0)
    await view.pick(1)

    await view.render({ ...base, activeWidgets: WIDGETS.slice(0, 3) })
    expect(view.container.innerHTML).toBe('')

    await view.render(base)
    expect(view.container.textContent).toContain('Selected 0 / 3')
    expect(view.boxes().some((box) => box.checked)).toBe(false)
  })

  it('trims the selection when the limit shrinks', async () => {
    const onConfirmKeep = vi.fn()
    const base = props({
      planCohort: 'standard_v2',
      freeWidgetLimit: 3,
      onConfirmKeep,
    })
    const view = await mount(base)
    await view.pick(0)
    await view.pick(2)
    await view.pick(4)
    expect(view.container.textContent).toContain('Selected 3 / 3')

    await view.render({ ...base, freeWidgetLimit: 1 })
    expect(view.container.textContent).toContain('Selected 1 / 1')
    expect(view.container.textContent).not.toContain('Selected 3')
    expect(view.boxes().map((box) => box.checked)).toEqual([
      true,
      false,
      false,
      false,
      false,
    ])
    expect(view.boxes().some((box) => box.disabled)).toBe(false)

    // Raising the limit again does not bring the trimmed picks back.
    await view.render({ ...base, freeWidgetLimit: 2 })
    expect(view.container.textContent).toContain('Selected 1 / 2')
    await act(() => view.confirm().click())
    expect(onConfirmKeep).toHaveBeenCalledWith(['w1'])
  })

  it('keeps Tab and Shift+Tab inside a dismissible modal', async () => {
    const outside = outsideButton()
    const view = await mount(props({ onClose: vi.fn() }))
    const first = view.closeButton()
    const last = view.resubscribe()

    last.focus()
    expect(pressTab().defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)

    expect(pressTab(true).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)

    // Between controls inside the modal the browser's own Tab is left alone.
    view.boxes()[1].focus()
    expect(pressTab().defaultPrevented).toBe(false)
    expect(pressTab(true).defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(view.boxes()[1])

    // From the dialog panel itself (where focus lands on open).
    view.dialog().focus()
    expect(pressTab().defaultPrevented).toBe(false)
    expect(pressTab(true).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)

    // Focus that got out behind the modal is pulled back in.
    outside.focus()
    pressTab()
    expect(document.activeElement).toBe(first)
    outside.focus()
    pressTab(true)
    expect(document.activeElement).toBe(last)
  })

  it('keeps Tab and Shift+Tab inside a locked modal, skipping disabled controls', async () => {
    const outside = outsideButton()
    const view = await mount(props())
    expect(view.container.querySelector('[aria-label="Close"]')).toBeNull()
    await view.pick(1)
    await view.pick(2)
    await view.pick(3)
    // At the limit: the first and last checkboxes are disabled.
    expect(view.boxes()[0].disabled).toBe(true)
    const first = view.boxes()[1]
    const last = view.resubscribe()

    last.focus()
    expect(pressTab().defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)

    expect(pressTab(true).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)

    view.confirm().focus()
    expect(pressTab().defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(view.confirm())

    outside.focus()
    pressTab()
    expect(document.activeElement).toBe(first)

    // Escape does not dismiss a locked modal, and focus stays inside it.
    act(() => {
      first.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      )
    })
    expect(view.container.querySelector('[role="dialog"]')).not.toBeNull()
    expect(document.activeElement).toBe(first)
  })

  it('leaves Tab alone while another modal on top has focus', async () => {
    const view = await mount(props())
    const other = document.createElement('div')
    other.setAttribute('role', 'dialog')
    other.setAttribute('aria-modal', 'true')
    document.body.appendChild(other)
    mounted.push(() => other.remove())
    const otherButton = outsideButton(other)

    otherButton.focus()
    expect(pressTab().defaultPrevented).toBe(false)
    expect(pressTab(true).defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(otherButton)
    expect(view.dialog().contains(document.activeElement)).toBe(false)
  })

  it('stops trapping Tab once it is closed', async () => {
    const outside = outsideButton()
    const base = props({ onClose: vi.fn() })
    const view = await mount(base)
    await view.render({ ...base, open: false })

    outside.focus()
    expect(pressTab().defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(outside)
  })

  it('returns focus to where it was when a dismissible modal closes', async () => {
    const trigger = outsideButton()
    trigger.focus()
    const base = props({ onClose: vi.fn() })
    const view = await mount(base)
    view.closeButton().focus()
    expect(document.activeElement).toBe(view.closeButton())

    await view.render({ ...base, open: false })
    expect(view.container.innerHTML).toBe('')
    expect(document.activeElement).toBe(trigger)
  })

  it('returns focus when a locked modal goes away', async () => {
    const trigger = outsideButton()
    trigger.focus()
    const base = props()
    const view = await mount(base)
    view.boxes()[0].focus()

    // The widgets now fit the limit, so the lock lifts.
    await view.render({ ...base, activeWidgets: WIDGETS.slice(0, 3) })
    expect(view.container.innerHTML).toBe('')
    expect(document.activeElement).toBe(trigger)
  })

  it('returns focus when the modal is unmounted while open', async () => {
    const trigger = outsideButton()
    trigger.focus()
    const view = await mount(props())
    view.resubscribe().focus()

    view.unmount()
    expect(document.activeElement).toBe(trigger)
  })

  it('does not pull focus back from something that took it on close', async () => {
    const trigger = outsideButton()
    const elsewhere = outsideButton()
    trigger.focus()
    const base = props({ onClose: vi.fn() })
    const view = await mount(base)

    elsewhere.focus()
    await view.render({ ...base, open: false })
    expect(document.activeElement).toBe(elsewhere)
  })

  it('blocks Close, Escape, and Re-subscribe while a save is in flight', async () => {
    const onClose = vi.fn()
    const onResubscribe = vi.fn()
    const view = await mount(props({ onClose, onResubscribe, busy: true }))

    expect(view.closeButton().disabled).toBe(true)
    expect(view.resubscribe().disabled).toBe(true)
    act(() => {
      view.closeButton().click()
      view.resubscribe().click()
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      )
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(onResubscribe).not.toHaveBeenCalled()
  })
})
