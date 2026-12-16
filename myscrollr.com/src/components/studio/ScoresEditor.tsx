/** Fictional games, their crests, and the buttons that score on cue. */

import { useState } from 'react'
import { Plus } from 'lucide-react'
import { CrestPicker } from './CrestPicker'
import {
  Field,
  NumberInput,
  RowActions,
  SectionHeader,
  Segmented,
} from './controls'
import {
  LIVE_CLOCKS,
  bumpScore,
  clockFields,
  listEditor,
  newGame,
  teamCode,
} from './studioActions'
import type {
  Side,
  StudioCue,
  StudioNotify,
  StudioUpdate,
} from './studioActions'
import type {
  StudioGame,
  StudioSportLeague,
  StudioState,
} from '@/lib/studio/types'
import { crestToDataUrl } from '@/lib/studio/crests'
import { LEAGUE_COLORS } from '@/lib/studio/themes'

const LEAGUES = Object.keys(LEAGUE_COLORS) as Array<StudioSportLeague>
const STATUSES = [
  { value: 'in', label: 'Live' },
  { value: 'final', label: 'Final' },
  { value: 'pre', label: 'Upcoming' },
] as const
const POINTS = [1, 2, 3, 6, 7]

function TeamRow({
  game,
  side,
  crestOpen,
  onCrest,
  onPatch,
  onScore,
}: {
  game: StudioGame
  side: Side
  crestOpen: boolean
  onCrest: () => void
  onPatch: (change: Partial<StudioGame>) => void
  onScore: (by: number) => void
}) {
  const where = side === 'home' ? 'Home' : 'Away'
  const name = game[`${side}Name`]
  const set = (field: 'Name' | 'Code' | 'Score' | 'Record', value: unknown) =>
    onPatch({ [side + field]: value } as Partial<StudioGame>)
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
      <button
        type="button"
        className="st-btn st-btn-square size-10"
        aria-label={`${name} crest`}
        aria-expanded={crestOpen}
        title="Change the crest"
        onClick={onCrest}
      >
        <img
          src={crestToDataUrl(game[`${side}Crest`])}
          alt=""
          width={28}
          height={28}
          className="size-7 object-contain"
        />
      </button>
      <input
        className="st-input min-w-36 flex-1 basis-40 font-semibold"
        aria-label={`${where} team`}
        placeholder={`${where} team`}
        value={name}
        onChange={(event) =>
          onPatch({
            [side + 'Name']: event.target.value,
            [side + 'Code']: teamCode(event.target.value),
          } as Partial<StudioGame>)
        }
      />
      <input
        className="st-input w-20 flex-none font-mono tabular-nums"
        aria-label={`${where} record`}
        placeholder="11-3"
        value={game[`${side}Record`]}
        onChange={(event) => set('Record', event.target.value)}
      />
      <NumberInput
        className="w-18 flex-none text-center text-base font-semibold"
        aria-label={`${where} score`}
        integer
        min={0}
        max={999}
        value={game[`${side}Score`]}
        onCommit={(score) => set('Score', score)}
      />
      <div
        role="group"
        aria-label={`Score for ${name}`}
        className="flex flex-none gap-1"
      >
        {POINTS.map((points) => (
          <button
            key={points}
            type="button"
            className="st-btn w-10 px-0 font-mono tabular-nums"
            aria-label={`${name} plus ${points}`}
            onClick={() => onScore(points)}
          >
            +{points}
          </button>
        ))}
      </div>
    </div>
  )
}

export function ScoresEditor({
  state,
  update,
  notify,
  cue,
}: {
  state: StudioState
  update: StudioUpdate
  notify: StudioNotify
  cue: StudioCue
}) {
  const games = listEditor(update, 'games')
  // One crest editor open at a time, as "<game id>:<side>".
  const [openCrest, setOpenCrest] = useState('')

  return (
    <div>
      <SectionHeader
        title="Games"
        detail="Made-up teams. A score button flashes that score on the bar."
      >
        <button
          type="button"
          className="st-btn"
          onClick={() => games.add(newGame)}
        >
          <Plus size={16} aria-hidden="true" />
          Add Game
        </button>
      </SectionHeader>

      {state.games.length === 0 && (
        <p className="st-panel px-4 py-8 text-center text-base-content/70">
          No games on the bar. Add one to show scores.
        </p>
      )}

      <div className="grid items-start gap-4 xl:grid-cols-2">
        {state.games.map((game, index) => {
          const title = `${game.awayName} at ${game.homeName}`
          const live = game.status === 'in'
          return (
            <article key={game.id} aria-label={title} className="st-panel">
              <div className="flex flex-wrap items-end gap-x-3 gap-y-2 border-b border-base-300 px-4 py-3">
                <Field label="League" className="w-22 flex-none">
                  <select
                    className="st-input font-mono"
                    value={game.league}
                    onChange={(event) => {
                      const league = event.target.value as StudioSportLeague
                      games.patch(game.id, {
                        league,
                        // Carry the clock across only if it was changed.
                        ...(game.shortDetail === LIVE_CLOCKS[game.league]
                          ? clockFields(LIVE_CLOCKS[league])
                          : {}),
                      })
                    }}
                  >
                    {LEAGUES.map((league) => (
                      <option key={league}>{league}</option>
                    ))}
                  </select>
                </Field>
                <div className="flex min-w-56 flex-1 flex-col gap-1.5 sm:flex-none">
                  <span className="st-label">Status</span>
                  <Segmented
                    label="Game status"
                    value={game.status}
                    options={STATUSES}
                    onChange={(status) =>
                      games.patch(game.id, {
                        status,
                        ...(status === 'in' && !game.shortDetail.trim()
                          ? clockFields(LIVE_CLOCKS[game.league])
                          : {}),
                      })
                    }
                  />
                </div>
                <Field label="Clock" className="w-28 flex-none">
                  <input
                    className="st-input font-mono tabular-nums"
                    placeholder={LIVE_CLOCKS[game.league]}
                    disabled={!live}
                    value={
                      live
                        ? game.shortDetail
                        : game.status === 'final'
                          ? 'Final'
                          : 'In 45m'
                    }
                    onChange={(event) =>
                      games.patch(game.id, clockFields(event.target.value))
                    }
                  />
                </Field>
                <div className="ml-auto">
                  <RowActions
                    name={title}
                    index={index}
                    count={state.games.length}
                    onMove={(by) => games.move(index, by)}
                    onDuplicate={() => games.duplicate(index)}
                    onDelete={() => {
                      notify('Game removed', state)
                      games.remove(game.id)
                    }}
                  />
                </div>
              </div>

              {(['away', 'home'] as const).map((side) => {
                const key = `${game.id}:${side}`
                return (
                  <div
                    key={side}
                    className="border-b border-base-300 last:border-b-0"
                  >
                    <TeamRow
                      game={game}
                      side={side}
                      crestOpen={openCrest === key}
                      onCrest={() => setOpenCrest(openCrest === key ? '' : key)}
                      onPatch={(change) => games.patch(game.id, change)}
                      onScore={(points) =>
                        cue(`${game[`${side}Name`]} +${points}`, (s) =>
                          bumpScore(s, game.id, side, points),
                        )
                      }
                    />
                    {openCrest === key && (
                      <CrestPicker
                        crest={game[`${side}Crest`]}
                        team={game[`${side}Name`]}
                        onNotice={notify}
                        onChange={(crest) =>
                          games.patch(game.id, {
                            [side + 'Crest']: crest,
                          } as Partial<StudioGame>)
                        }
                      />
                    )}
                  </div>
                )
              })}
            </article>
          )
        })}
      </div>
    </div>
  )
}
