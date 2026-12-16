/** Made-up stocks and crypto, with a button that makes the prices move. */

import { Plus, TrendingUp } from 'lucide-react'
import { Field, NumberInput, RowActions, SectionHeader } from './controls'
import { listEditor, newStock } from './studioActions'
import type { StudioNotify, StudioUpdate } from './studioActions'
import type { StudioState } from '@/lib/studio/types'

export function MarketsEditor({
  state,
  update,
  notify,
  onTick,
}: {
  state: StudioState
  update: StudioUpdate
  notify: StudioNotify
  onTick: () => void
}) {
  const stocks = listEditor(update, 'stocks')

  return (
    <div>
      <SectionHeader
        title="Stocks and crypto"
        detail="Made-up symbols. Check them against real tickers before you publish."
      >
        <button
          type="button"
          className="st-btn"
          disabled={!state.stocks.length}
          title="Move every price a little"
          onClick={onTick}
        >
          <TrendingUp size={16} aria-hidden="true" />
          Nudge Prices Live
        </button>
        <button
          type="button"
          className="st-btn"
          onClick={() => stocks.add(newStock)}
        >
          <Plus size={16} aria-hidden="true" />
          Add Symbol
        </button>
      </SectionHeader>

      {state.stocks.length === 0 && (
        <p className="st-panel px-4 py-8 text-center text-base-content/70">
          No prices on the bar. Add a symbol to show markets.
        </p>
      )}

      <div className="grid items-start gap-4 xl:grid-cols-2">
        {state.stocks.map((stock, index) => {
          const up = stock.percentageChange >= 0
          return (
            <article
              key={stock.id}
              aria-label={stock.symbol || 'New symbol'}
              className="st-panel flex flex-wrap items-end gap-x-3 gap-y-3 px-4 py-3"
            >
              <Field label="Symbol" className="min-w-28 flex-1 basis-28">
                <input
                  className="st-input font-mono font-semibold uppercase"
                  placeholder="VRTX"
                  maxLength={12}
                  aria-invalid={!stock.symbol.trim()}
                  value={stock.symbol}
                  onChange={(event) =>
                    stocks.patch(stock.id, {
                      symbol: event.target.value.toUpperCase(),
                    })
                  }
                />
              </Field>
              <Field label="Price" className="w-28 flex-none">
                <NumberInput
                  min={0.01}
                  max={9_999_999}
                  value={stock.price}
                  onCommit={(price) => stocks.patch(stock.id, { price })}
                />
              </Field>
              <Field label="% change" className="w-24 flex-none">
                <NumberInput
                  min={-99.99}
                  max={9999}
                  value={stock.percentageChange}
                  onCommit={(percentageChange) =>
                    stocks.patch(stock.id, { percentageChange })
                  }
                />
              </Field>
              <p
                className={`flex h-9 w-24 flex-none items-center justify-end font-mono text-sm font-semibold tabular-nums ${
                  up ? 'text-[#22c55e]' : 'text-[#f87171]'
                }`}
              >
                {up ? '▲ +' : '▼ '}
                {stock.percentageChange.toFixed(2)}%
              </p>
              <div className="ml-auto">
                <RowActions
                  name={stock.symbol || 'symbol'}
                  index={index}
                  count={state.stocks.length}
                  onMove={(by) => stocks.move(index, by)}
                  onDuplicate={() => stocks.duplicate(index)}
                  onDelete={() => {
                    notify('Symbol removed', state)
                    stocks.remove(stock.id)
                  }}
                />
              </div>
            </article>
          )
        })}
      </div>
    </div>
  )
}
