/** Made-up headlines: who published it, what it says, how fresh it is. */

import { Plus } from 'lucide-react'
import {
  Field,
  NumberInput,
  RowActions,
  SectionHeader,
  Segmented,
} from './controls'
import { listEditor, newHeadline } from './studioActions'
import type { StudioNotify, StudioUpdate } from './studioActions'
import type { StudioState } from '@/lib/studio/types'

const AGES = [
  { value: 0, label: 'Just now' },
  { value: 5, label: '5m' },
  { value: 18, label: '18m' },
  { value: 45, label: '45m' },
  { value: 120, label: '2h' },
]
const OUTLETS = ['Civic Wire', 'Tech Dispatch', 'Horizon Press', 'Market Wire']

export function NewsEditor({
  state,
  update,
  notify,
}: {
  state: StudioState
  update: StudioUpdate
  notify: StudioNotify
}) {
  const headlines = listEditor(update, 'headlines')
  const outlets = Array.from(
    new Set([...state.headlines.map((h) => h.source), ...OUTLETS]),
  )

  return (
    <div>
      <SectionHeader title="Headlines" detail="Made-up outlets and stories.">
        <button
          type="button"
          className="st-btn"
          onClick={() => headlines.add(newHeadline)}
        >
          <Plus size={16} aria-hidden="true" />
          Add Headline
        </button>
      </SectionHeader>
      <datalist id="studio-outlets">
        {outlets.map((outlet) => (
          <option key={outlet} value={outlet} />
        ))}
      </datalist>

      {state.headlines.length === 0 && (
        <p className="st-panel px-4 py-8 text-center text-base-content/70">
          No headlines on the bar. Add one to show news.
        </p>
      )}

      <div className="flex flex-col gap-4">
        {state.headlines.map((headline, index) => (
          <article
            key={headline.id}
            aria-label={headline.title}
            className="st-panel flex flex-col gap-3 px-4 py-3"
          >
            <div className="flex flex-wrap items-end gap-x-3 gap-y-3">
              <Field label="Outlet" className="w-44 flex-none max-sm:flex-1">
                <input
                  className="st-input"
                  list="studio-outlets"
                  value={headline.source}
                  onChange={(event) =>
                    headlines.patch(headline.id, { source: event.target.value })
                  }
                />
              </Field>
              <div className="sm:order-last">
                <RowActions
                  name={headline.title}
                  index={index}
                  count={state.headlines.length}
                  onMove={(by) => headlines.move(index, by)}
                  onDuplicate={() => headlines.duplicate(index)}
                  onDelete={() => {
                    notify('Headline removed', state)
                    headlines.remove(headline.id)
                  }}
                />
              </div>
              <Field label="Headline" className="flex-1 basis-64">
                <input
                  className="st-input font-semibold"
                  value={headline.title}
                  onChange={(event) =>
                    headlines.patch(headline.id, { title: event.target.value })
                  }
                />
              </Field>
            </div>
            <div className="flex flex-wrap items-end gap-x-3 gap-y-3">
              <Field label="Summary line" className="flex-1 basis-64">
                <input
                  className="st-input"
                  placeholder="Optional"
                  value={headline.description}
                  onChange={(event) =>
                    headlines.patch(headline.id, {
                      description: event.target.value,
                    })
                  }
                />
              </Field>
              <div className="flex flex-col gap-1.5">
                <span className="st-label">Published, minutes ago</span>
                <div className="flex flex-wrap items-center gap-2">
                  <NumberInput
                    className="w-18 flex-none"
                    aria-label="Minutes ago"
                    integer
                    min={0}
                    max={359}
                    value={headline.minutesAgo}
                    onCommit={(minutesAgo) =>
                      headlines.patch(headline.id, { minutesAgo })
                    }
                  />
                  <Segmented
                    label="Published"
                    value={headline.minutesAgo}
                    options={AGES}
                    onChange={(minutesAgo) =>
                      headlines.patch(headline.id, { minutesAgo })
                    }
                  />
                </div>
              </div>
            </div>
          </article>
        ))}
      </div>
    </div>
  )
}
