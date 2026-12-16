import type {
  CrestShape,
  StudioGame,
  StudioHeadline,
  StudioPreset,
  StudioState,
  StudioStock,
} from '@/lib/studio/types'
import { CREST_SWATCHES } from '@/lib/studio/crests'

function crest(index: number, shape: CrestShape, monogram: string) {
  return { ...CREST_SWATCHES[index], shape, monogram }
}

const games: Array<StudioGame> = [
  {
    id: 'metro-bay',
    league: 'NFL',
    status: 'in',
    statusShort: 'Q4',
    shortDetail: 'Q4 0:48',
    awayName: 'Metro Titans',
    awayCode: 'MET',
    awayScore: 27,
    awayRecord: '11-3',
    awayCrest: crest(0, 'shield', 'MT'),
    homeName: 'Bay City Vipers',
    homeCode: 'BCV',
    homeScore: 28,
    homeRecord: '10-4',
    homeCrest: crest(1, 'star', 'V'),
  },
  {
    id: 'summit-harbor',
    league: 'NBA',
    status: 'in',
    statusShort: 'Q4',
    shortDetail: 'Q4 1:12',
    awayName: 'Summit Wolves',
    awayCode: 'SUM',
    awayScore: 108,
    awayRecord: '22-8',
    awayCrest: crest(2, 'bolt', 'W'),
    homeName: 'Harbor Hawks',
    homeCode: 'HAR',
    homeScore: 106,
    homeRecord: '20-9',
    homeCrest: crest(3, 'hex', 'HH'),
  },
  {
    id: 'redwood-canyon',
    league: 'NFL',
    status: 'in',
    statusShort: 'Q4',
    shortDetail: 'Q4 2:09',
    awayName: 'Redwood Aces',
    awayCode: 'RED',
    awayScore: 31,
    awayRecord: '9-5',
    awayCrest: crest(4, 'diamond', 'A'),
    homeName: 'Canyon Kings',
    homeCode: 'CAN',
    homeScore: 34,
    homeRecord: '12-2',
    homeCrest: crest(5, 'crown', 'K'),
  },
  {
    id: 'northstar-river',
    league: 'NBA',
    status: 'in',
    statusShort: 'Q4',
    shortDetail: 'Q4 0:07',
    awayName: 'Northstar United',
    awayCode: 'NSU',
    awayScore: 119,
    awayRecord: '23-7',
    awayCrest: crest(6, 'ring', 'NU'),
    homeName: 'Riverfront FC',
    homeCode: 'RFC',
    homeScore: 118,
    homeRecord: '19-10',
    homeCrest: crest(7, 'stripes', 'R'),
  },
]

const stocks: Array<StudioStock> = [
  { id: 'vertex', symbol: 'VRTX', price: 184.72, percentageChange: 2.48 },
  { id: 'aero', symbol: 'AERO', price: 76.19, percentageChange: -1.23 },
  { id: 'kinet', symbol: 'KINET', price: 128.36, percentageChange: 3.82 },
  { id: 'solar', symbol: 'SOLAR', price: 42.68, percentageChange: -0.74 },
  { id: 'nova', symbol: 'NOVA/USD', price: 3218.45, percentageChange: 5.14 },
  { id: 'luma', symbol: 'LUMA', price: 93.22, percentageChange: 0.89 },
]

function story(
  source: string,
  id: string,
  minutesAgo: number,
  title: string,
  description: string,
): StudioHeadline {
  return { id, source, minutesAgo, title, description }
}

const civic = 'Civic Wire'
const horizon = 'Horizon Press'
const market = 'Market Wire'
const headlines = [
  story(
    civic,
    'trains',
    3,
    'Last train leaves an hour later on game nights',
    'Extra service starts tonight on both stadium lines.',
  ),
  story(
    'Tech Dispatch',
    'replay',
    8,
    'New arena cameras capture a play from 48 angles',
    'Fans can pick their own replay from the seats.',
  ),
  story(
    civic,
    'fan-zone',
    14,
    'Riverwalk opens for the final quarter',
    'Three outdoor screens carry the game through the last whistle.',
  ),
]
const business = [
  story(
    market,
    'opening',
    1,
    'Chipmakers lead the opening rally',
    'Factory orders rose for a third straight month.',
  ),
  story(
    market,
    'cargo',
    6,
    'First electric freight run reaches the coast',
    'The overnight route connects two inland hubs to the port.',
  ),
  story(
    market,
    'stores',
    17,
    'Small shops report a record weekend',
    'Late hours brought a second wave of downtown shoppers.',
  ),
]
const news = [
  story(
    civic,
    'bridge',
    2,
    'East Span reopens two days early',
    'All four lanes are open for the evening drive.',
  ),
  story(
    horizon,
    'orbit',
    4,
    'Research capsule splashes down on target',
    'Recovery crews reached the capsule within minutes.',
  ),
  story(
    civic,
    'bikes',
    9,
    'City adds 12 miles of protected bike lanes',
    'A new route links the lakefront to the library.',
  ),
  story(
    horizon,
    'reef',
    18,
    'Divers find a thriving reef below the ice',
    'A remote camera caught the first glimpse of the colony.',
  ),
  story(
    civic,
    'night',
    25,
    'Observatory opens its roof for the meteor shower',
    'The clearest view comes just after midnight.',
  ),
]

const base: StudioState = {
  look: {
    themeFamily: 'scrollr',
    themeMode: 'dark',
    highContrast: false,
    scrollMode: 'continuous',
    tickerSpeed: 40,
    pageControls: false,
    onHover: 'keep',
    showClock: true,
    showWeather: true,
    timeFormat: '12h',
    temperature: 'fahrenheit',
  },
  stage: { width: 1920, scale: 1, backdrop: 'theme' },
  games,
  headlines,
  stocks: stocks.slice(0, 5),
  weatherCities: [
    {
      name: 'Austin',
      temperatureF: 72,
      highF: 79,
      lowF: 58,
      weatherCode: 0,
      isDay: true,
      lat: 30.267,
      lon: -97.743,
      country: 'US',
    },
  ],
  clockTimezones: [],
}

export const STUDIO_PRESETS: Array<StudioPreset> = [
  {
    id: 'game-night',
    name: 'Game Night Commercial',
    description:
      'Four games in the final minutes, local headlines and markets.',
    state: base,
  },
  {
    id: 'market-open',
    name: 'Market Open',
    description: 'Six opening quotes and the morning business brief.',
    state: structuredClone({
      ...base,
      games: [],
      stocks,
      headlines: business,
      look: { ...base.look, themeFamily: 'tokyo-night' },
    }),
  },
  {
    id: 'breaking-desk',
    name: 'News Desk',
    description: 'Five developing stories with live scores and prices.',
    state: structuredClone({
      ...base,
      games: games.slice(0, 2),
      stocks: stocks.slice(0, 4),
      headlines: news,
      look: { ...base.look, themeFamily: 'one', themeMode: 'light' },
    }),
  },
  {
    id: 'clean-minimal',
    name: 'Minimal Desk',
    description: 'A quiet, slower bar for a close-up.',
    state: structuredClone({
      ...base,
      games: games.slice(0, 2),
      stocks: stocks.slice(0, 3),
      headlines: headlines.slice(0, 2),
      look: {
        ...base.look,
        themeFamily: 'nord',
        tickerSpeed: 20,
        showWeather: false,
      },
    }),
  },
]
export const DEFAULT_STUDIO_STATE: StudioState = structuredClone(base)
