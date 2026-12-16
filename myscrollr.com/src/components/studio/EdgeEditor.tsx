/** The fixed zone at the end of the bar: the clock and the weather. */

import {
  Cloud,
  CloudLightning,
  CloudRain,
  CloudSun,
  Snowflake,
  Sun,
} from 'lucide-react'
import { Field, NumberInput, Segmented, Setting, Toggle } from './controls'
import type { StudioUpdate } from './studioActions'
import type { StudioState, StudioWeatherCity } from '@/lib/studio/types'
import { DEFAULT_STUDIO_STATE } from '@/lib/studio/presets'

const ZONES = [
  ['America/New_York', 'New York'],
  ['America/Chicago', 'Chicago'],
  ['America/Denver', 'Denver'],
  ['America/Los_Angeles', 'Los Angeles'],
  ['Europe/London', 'London'],
  ['Europe/Paris', 'Paris'],
  ['Asia/Tokyo', 'Tokyo'],
  ['Australia/Sydney', 'Sydney'],
]

// WMO weather codes, as the bar reads them.
const CONDITIONS = [
  { code: 0, label: 'Clear', Icon: Sun },
  { code: 2, label: 'Partly Cloudy', Icon: CloudSun },
  { code: 3, label: 'Overcast', Icon: Cloud },
  { code: 63, label: 'Rain', Icon: CloudRain },
  { code: 95, label: 'Storm', Icon: CloudLightning },
  { code: 73, label: 'Snow', Icon: Snowflake },
]

export function EdgeEditor({
  state,
  update,
}: {
  state: StudioState
  update: StudioUpdate
}) {
  const { look, clockTimezones } = state
  const city = state.weatherCities.at(0)
  const setLook = (change: Partial<StudioState['look']>) =>
    update((s) => ({ ...s, look: { ...s.look, ...change } }))
  const setCity = (change: Partial<StudioWeatherCity>) =>
    update((s) => ({
      ...s,
      weatherCities: [
        {
          ...(s.weatherCities.at(0) ?? DEFAULT_STUDIO_STATE.weatherCities[0]),
          ...change,
        },
        ...s.weatherCities.slice(1),
      ],
    }))

  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <section aria-label="Clock" className="st-panel px-4 py-2">
        <div className="flex min-h-12 items-center justify-between gap-4">
          <h2 className="text-base font-bold tracking-tight">Clock</h2>
          <Toggle
            label="Show on the bar"
            checked={look.showClock}
            onChange={(showClock) => setLook({ showClock })}
          />
        </div>
        <fieldset
          disabled={!look.showClock}
          className="divide-y divide-base-300 border-t border-base-300"
        >
          <Setting label="Format">
            <Segmented
              label="Clock format"
              className="font-mono"
              value={look.timeFormat}
              options={[
                { value: '12h', label: '12h' },
                { value: '24h', label: '24h' },
              ]}
              onChange={(timeFormat) => setLook({ timeFormat })}
            />
          </Setting>
          <div className="py-3">
            <p className="text-sm font-semibold">More clocks</p>
            <p className="mb-3 text-[13px] text-base-content/70">
              Local time is always first. Add the cities your viewers are in.
            </p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {ZONES.map(([zone, label]) => {
                const on = clockTimezones.includes(zone)
                return (
                  <button
                    key={zone}
                    type="button"
                    className="st-btn"
                    aria-pressed={on}
                    onClick={() =>
                      update((s) => ({
                        ...s,
                        clockTimezones: on
                          ? s.clockTimezones.filter((z) => z !== zone)
                          : [...s.clockTimezones, zone],
                      }))
                    }
                  >
                    {label}
                  </button>
                )
              })}
            </div>
          </div>
        </fieldset>
      </section>

      <section aria-label="Weather" className="st-panel px-4 py-2">
        <div className="flex min-h-12 items-center justify-between gap-4">
          <h2 className="text-base font-bold tracking-tight">Weather</h2>
          <Toggle
            label="Show on the bar"
            checked={look.showWeather}
            onChange={(showWeather) => setLook({ showWeather })}
          />
        </div>
        <fieldset
          disabled={!look.showWeather}
          className="divide-y divide-base-300 border-t border-base-300"
        >
          <Setting label="Shown in">
            <Segmented
              label="Temperature unit"
              className="font-mono"
              value={look.temperature}
              options={[
                { value: 'fahrenheit', label: '°F' },
                { value: 'celsius', label: '°C' },
              ]}
              onChange={(temperature) => setLook({ temperature })}
            />
          </Setting>
          <div className="grid grid-cols-3 gap-3 py-3 sm:grid-cols-[minmax(0,1fr)_5.5rem_5.5rem_5.5rem]">
            <Field label="City" className="col-span-3 sm:col-span-1">
              <input
                className="st-input"
                value={city?.name ?? ''}
                onChange={(event) => setCity({ name: event.target.value })}
              />
            </Field>
            <Field label="Now °F">
              <NumberInput
                min={-130}
                max={150}
                value={city?.temperatureF ?? 72}
                onCommit={(temperatureF) => setCity({ temperatureF })}
              />
            </Field>
            <Field label="High °F">
              <NumberInput
                min={-130}
                max={150}
                value={city?.highF ?? 79}
                onCommit={(highF) => setCity({ highF })}
              />
            </Field>
            <Field label="Low °F">
              <NumberInput
                min={-130}
                max={150}
                value={city?.lowF ?? 58}
                onCommit={(lowF) => setCity({ lowF })}
              />
            </Field>
          </div>
          <div className="py-3">
            <p className="mb-2 text-sm font-semibold">Sky</p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {CONDITIONS.map(({ code, label, Icon }) => (
                <button
                  key={code}
                  type="button"
                  className="st-btn justify-start"
                  aria-pressed={city?.weatherCode === code}
                  onClick={() => setCity({ weatherCode: code })}
                >
                  <Icon size={16} aria-hidden="true" />
                  {label}
                </button>
              ))}
            </div>
          </div>
          <Setting label="Time of day">
            <Segmented
              label="Time of day"
              value={city?.isDay === false ? 'night' : 'day'}
              options={[
                { value: 'day', label: 'Day' },
                { value: 'night', label: 'Night' },
              ]}
              onChange={(time) => setCity({ isDay: time === 'day' })}
            />
          </Setting>
          <div className="py-3">
            <Field label="Weather alert (a few words, replaces the high and low)">
              <input
                className="st-input"
                placeholder="Storm watch"
                maxLength={24}
                value={city?.alert ?? ''}
                onChange={(event) => setCity({ alert: event.target.value })}
              />
            </Field>
          </div>
        </fieldset>
      </section>
    </div>
  )
}
