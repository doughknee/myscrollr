export type StudioThemeFamily =
  | 'scrollr'
  | 'catppuccin'
  | 'dracula'
  | 'tokyo-night'
  | 'nord'
  | 'gruvbox'
  | 'solarized'
  | 'rose-pine'
  | 'one'
  | 'everforest'
export type StudioThemeMode = 'dark' | 'light'
export type StudioScrollMode = 'pages' | 'continuous'
export type StudioBackdrop =
  'theme' | 'black' | 'white' | 'chroma-green' | 'chroma-magenta' | 'checker'
export type CrestShape =
  'shield' | 'star' | 'bolt' | 'crown' | 'diamond' | 'stripes' | 'hex' | 'ring'
export interface StudioCrestConfig {
  shape: CrestShape
  primary: string
  accent: string
  monogram: string
  customLogoUrl?: string
}
export type StudioSportLeague = 'NFL' | 'NBA' | 'MLB' | 'NHL' | 'MLS'
export type StudioGameStatus = 'in' | 'final' | 'pre'

export interface StudioGame {
  id: string
  league: StudioSportLeague
  status: StudioGameStatus
  statusShort: string
  shortDetail: string
  homeName: string
  homeCode: string
  homeScore: number
  homeRecord: string
  homeCrest: StudioCrestConfig
  awayName: string
  awayCode: string
  awayScore: number
  awayRecord: string
  awayCrest: StudioCrestConfig
}
export interface StudioHeadline {
  id: string
  source: string
  title: string
  description: string
  minutesAgo: number
}
export interface StudioStock {
  id: string
  symbol: string
  price: number
  percentageChange: number
}
// Editor inputs stay in Fahrenheit regardless of the display unit.
export interface StudioWeatherCity {
  name: string
  temperatureF: number
  highF: number
  lowF: number
  weatherCode: number
  isDay: boolean
  lat: number
  lon: number
  country: string
  // Optional headline shown in place of the high/low range.
  alert?: string
}
export interface StudioLookConfig {
  themeFamily: StudioThemeFamily
  themeMode: StudioThemeMode
  highContrast: boolean
  scrollMode: StudioScrollMode
  tickerSpeed: number
  pageControls: boolean
  onHover: 'keep' | 'slow' | 'pause'
  showClock: boolean
  showWeather: boolean
  timeFormat: '12h' | '24h'
  temperature: 'fahrenheit' | 'celsius'
}
export interface StudioStageConfig {
  width: number
  backdrop: StudioBackdrop
  scale: number
}
export interface StudioState {
  look: StudioLookConfig
  stage: StudioStageConfig
  games: Array<StudioGame>
  headlines: Array<StudioHeadline>
  stocks: Array<StudioStock>
  weatherCities: Array<StudioWeatherCity>
  clockTimezones: Array<string>
}
export interface StudioPreset {
  id: string
  name: string
  description: string
  state: StudioState
}
export interface ThemePalette {
  id: string
  family: StudioThemeFamily
  familyLabel: string
  mode: StudioThemeMode
  surface: string
  surface2: string
  base150: string
  edge: string
  edge2: string
  fg: string
  fg2: string
  fg3: string
  primary: string
  secondary: string
  info: string
  accentPurple: string
  up: string
  down: string
  live: string
  warn: string
  widgetClock: string
  widgetWeather: string
}
