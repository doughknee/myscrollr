import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CATALOG_SNAPSHOT, pickerWidgets } from './catalog'

describe('catalog snapshot', () => {
  it('contains every server catalog widget in server order', () => {
    const server = readFileSync(
      new URL('../../../api/internal/platform/widgets.go', import.meta.url),
      'utf8',
    )
    const serverIds = [...server.matchAll(/\bID:\s*"([^"]+)"/g)].map(
      ([, id]) => id,
    )
    const marketing = readFileSync(
      new URL('./catalog.ts', import.meta.url),
      'utf8',
    )
    const snapshotStart = marketing.indexOf('export const CATALOG_SNAPSHOT')
    const snapshotEnd = marketing.indexOf('export const CATEGORY_ACCENT')
    if (snapshotStart < 0 || snapshotEnd < 0) {
      throw new Error('CATALOG_SNAPSHOT block not found')
    }
    const snapshot = marketing.slice(snapshotStart, snapshotEnd)
    const marketingIds = [...snapshot.matchAll(/\['([^']+)'/g)].map(
      ([, id]) => id,
    )
    expect(marketingIds).toEqual(serverIds)
  })

  it('flags exactly the widgets the server marks FreeSlot', () => {
    const server = readFileSync(
      new URL('../../../api/internal/platform/widgets.go', import.meta.url),
      'utf8',
    )
    const serverFree = [
      ...server.matchAll(/\bID:\s*"([^"]+)"[^\n]*\n[^\n]*FreeSlot:\s*true/g),
    ].map(([, id]) => id)
    expect(serverFree).toEqual(['clock', 'weather'])
    expect(
      CATALOG_SNAPSHOT.filter((w) => w.free_slot).map((w) => w.id),
    ).toEqual(serverFree)
  })

  it('keeps a hidden utility removable only while selected', () => {
    const ids = (active: Array<string>) =>
      pickerWidgets(CATALOG_SNAPSHOT, active).map((w) => w.id)
    for (const id of ['timer', 'uptime', 'github']) {
      expect(ids([])).not.toContain(id)
      expect(ids([id])).toContain(id)
    }
    expect(ids([])).toContain('rss_custom')
  })

  it('flags exactly the widgets the server marks Hidden', () => {
    const server = readFileSync(
      new URL('../../../api/internal/platform/widgets.go', import.meta.url),
      'utf8',
    )
    const serverHidden = [
      ...server.matchAll(/\bID:\s*"([^"]+)"[^\n]*\bHidden:\s*true/g),
    ].map(([, id]) => id)
    expect(serverHidden).toEqual(['rss_custom', 'timer', 'uptime', 'github'])
    expect(CATALOG_SNAPSHOT.filter((w) => w.hidden).map((w) => w.id)).toEqual(
      serverHidden,
    )
  })
})
