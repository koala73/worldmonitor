export type ArchetypeId =
  | 'chokepoint'
  | 'seismic'
  | 'faultline'
  | 'safehaven'
  | 'thermal'
  | 'signal'
  | 'horizon';

export interface RecapMeta {
  headlinesEnglish: number;
  publishers: number;
  coveragePct: number;
  slotsLoaded: number;
  slotsTotal: number;
  headlinesMultilingual: number;
  languages: number;
  verifiedEvents: number;
  majorEvents: number;
  contextEvents: number;
  topics: number;
  places: number;
  structuredRecords: number;
  geocodedRecords: number;
  nullCoordRecords: number;
  chokepoints: number;
  measuredValues: number;
  seriesCount: number;
  storylines: number;
  caveats: {
    ucdpThrough: string;
    unhcrSnapshot: string;
    portwatchThrough: string;
    brentThrough: string;
    marketsThrough: string;
    era5Through: string;
    noaaThrough: string;
    suezNote: string;
    noFabricated: string;
    lensNotes: string;
  };
}

export interface MonthHighlight {
  id: string;
  date: string;
  month: number;
  tag: string;
  headline: string;
  toll: string;
  breadth: number;
}

export interface ChokepointSummary {
  name: string;
  wmId: string | null;
  lon: number;
  lat: number;
  feb: number;
  trough: number;
  dec: number;
  dropPct: number;
}

export interface HazardAnchor {
  id: string;
  label: string;
  short: string;
  lat: number;
  lon: number;
  date: string;
  month: number;
  toll: string;
  detail: string;
  source: string;
  kind: 'quake' | 'flood' | 'outbreak' | 'fire';
}

export interface DecoyDay {
  date: string;
  label: string;
  transits: number;
  brent: number | null;
  tag?: string;
  headline?: string;
  eventId?: string;
  breadth?: number;
}

export interface UcdpTopCountry {
  name: string;
  ucdpName: string;
  events: number;
  bestDeaths: number;
  lat: number | null;
  lon: number | null;
}

export interface UnhcrRow {
  key: string;
  label: string;
  value: number;
}

export interface InfraLedgerItem {
  id: string;
  date: string;
  month: number;
  tag: string;
  headline: string;
  source: string;
  breadth: number;
}

export interface CountryHighlightCard {
  label: string;
  value: string;
  detail: string;
  tone: 'signal' | 'critical' | 'elevated' | 'orbital';
}

export interface CountryTopEvent {
  id: string;
  date: string;
  month: number;
  tag: string;
  headline: string;
  toll: string;
  tollAsOf?: string;
  source?: string;
  tier?: string;
}

/** One row of the lazily loaded full-year story list; `country` is null for stories credited to no country. */
export interface ChronicleEvent extends CountryTopEvent {
  country: string | null;
}

export interface Recap2026Chronicle {
  schemaVersion: number;
  generatedAt: string;
  events: ChronicleEvent[];
}

export interface CountrySensors2026 {
  conflicts: number;
  conflictDeaths: number;
  wildfires: number;
  floods: number;
  storms: number;
  volcanoes: number;
  quakesM5: number;
  maxQuakeMag: number | null;
  gdacsAlerts: number;
}

export interface CountryHotspot2026 {
  name: string;
  count: number;
  deaths: number;
}

export interface CountryCoMention2026 {
  code: string;
  name: string;
  pct: number;
}

export interface CountryPeakDay2026 {
  date: string;
  articles: number;
  outlets: number;
}

export type TelemetryPin2026 = [number, number, 'c' | 'w' | 'f' | 'q'];

export interface CountryWindow2026 {
  code: string;
  name: string;
  region: string;
  centroid: [number, number];
  bbox: [number, number, number, number];
  attentionRank: number | null;
  totalMentions: number;
  outlets: number;
  monthlyMentions: number[];
  surgeRatio: number;
  peakDay: CountryPeakDay2026 | null;
  coMentions: CountryCoMention2026[];
  sensors: CountrySensors2026;
  hotspots: CountryHotspot2026[];
  pins: TelemetryPin2026[];
  /** Empty when the country has no story of its own in the archive. */
  definingMoment: string;
  topEvents: CountryTopEvent[];
  /** Which question leads the page; null when no figure was recorded. */
  lead: CountryQuestionId | null;
  /** False when the lead figure is ordinary; it is then set at normal size. */
  leadStandsOut: boolean;
  headline: string;
  /** True when no figure stands out and the headline is the country's own top story, a full sentence. */
  headlineIsStory: boolean;
  questions: CountryQuestion[];
  resilience?: { rank: number; of: number; asOf: string };
  cope?: { rank: number; of: number; growthPct: number; outlier: boolean; verdict: string };
  nearestQuake: {
    mag: number;
    km: number;
    place: string;
    date: string;
  };
  chokepoint: {
    name: string;
    seriesKey: string;
    wmId: string | null;
    febMean: number;
    troughMean: number;
    avgDay?: number;
    dropPct: number;
    direct?: boolean;
  };
  events2026: {
    scope: 'global' | 'domestic' | 'none';
    total: number;
    major: number;
    involved?: number;
    top: CountryTopEvent | null;
  };
  ucdp: {
    scope: 'global' | 'region' | 'domestic' | 'none' | 'ucdp_note';
    events: number;
    bestDeaths: number;
    caveat: string;
  };
  archetypeId: ArchetypeId;
  explorerCountry: string;
}

export type CountryQuestionId = 'hit' | 'economy' | 'depend' | 'noticed';

export interface QuestionSpark {
  a: Array<number | null>;
  b?: Array<number | null>;
  aLabel: string;
  bLabel?: string;
  caption: string;
  fixed?: [number, number];
}

export interface CountryQuestion {
  id: CountryQuestionId;
  kind: string;
  big: string;
  label: string;
  big2?: string;
  label2?: string;
  lines: string[];
  /** Where this country sits among the others, in words. */
  rank?: string;
  /** Key into `lenses.strips`, with this country's value on that strip. */
  strip?: string;
  value?: number;
  /** An estimate rather than a measurement; shown apart from the lines. */
  note?: string;
  spark?: QuestionSpark;
}

export interface LensStrip {
  values: number[];
  scale: 'linear' | 'log';
  lo: string;
  hi: string;
}

export interface RecapLenses {
  strips: Record<string, LensStrip>;
  /** [country code, resilience rank, IMF growth estimate for 2026] */
  scatter: { points: Array<[string, number, number]>; of: number; resilienceAsOf: string };
  portBandPct: number;
  snapshotTakenAt: string;
}

export interface Recap2026Core {
  schemaVersion: number;
  generatedAt: string;
  meta: RecapMeta;
  lenses: RecapLenses;
  beat01: {
    months: string[];
    topics: Array<{ name: string; rawName: string; total: number; monthly: number[] }>;
    monthHighlights: MonthHighlight[][];
    dailyHeadlines: Array<[string, number]>;
    peakNewsDay: { date: string; articles: number };
  };
  beat02: {
    hormuzSummary: {
      febMean: number;
      marMean: number;
      dropPct: number;
      junMean: number;
      decMean: number;
      brentPreWar: number;
      brentPeak: number;
      brentPeakDate: string;
      brentPeak2: number;
      brentPeak2Date: string;
    };
    hormuzDaily: Array<[string, number | null, number | null]>;
    blackSea: {
      kerchDaily: Array<[string, number | null]>;
      bosporusDaily: Array<[string, number | null]>;
      kerchMarMean: number;
      kerchSepMean: number;
      bosporusJanMean: number;
      bosporusNovMean: number;
      bosporusDropPct: number;
    };
    redSea: {
      babDaily: Array<[string, number | null]>;
      suezDaily: Array<[string, number | null]>;
      babFebMean: number;
      babNovMean: number;
      suezJanMean: number;
      suezNovMean: number;
    };
    chokepoints: ChokepointSummary[];
  };
  beat03: { window: DecoyDay[] };
  beat04: {
    counts: {
      usgs: number;
      usgsM7: number;
      gdacs: number;
      eonet: number;
      nullCoords: number;
    };
    packedPoints: number[];
    anchors: HazardAnchor[];
    era5AnomalyMonthly: number[];
    noaaMonthly: Array<[string, number]>;
    augPeak: {
      era5MeanC: number;
      era5AnoC: number;
      noaaAugAnoC: number;
      noaaNovAnoC: number;
    };
  };
  beat05: {
    ucdpTotalEvents: number;
    ucdpTotalBestDeaths: number;
    ucdpThrough: string;
    packedCells: number[];
    topCountries: UcdpTopCountry[];
    unhcrSnapshotDate: string;
    unhcr: UnhcrRow[];
  };
  beat06: {
    heroPair: {
      over: {
        id: string;
        title: string;
        date: string;
        sites: number;
        metricLabel: string;
        rationale: string;
      };
      under: {
        id: string;
        title: string;
        date: string;
        headlines7d: number;
        breadth4d: number;
        metricLabel: string;
        rationale: string;
      };
    };
    secondaryContrasts: Array<{
      overLabel: string;
      overValue: string;
      underLabel: string;
      underValue: string;
      explorerHash: string;
    }>;
  };
  beat07: {
    sp500Daily: Array<[string, number]>;
    dgs10Daily: Array<[string, number]>;
    sp500Stats: {
      low: number;
      lowDate: string;
      high: number;
      highDate: string;
      nov5Pct: number;
    };
    dgs10High: { value: number; date: string };
    infraLedger: InfraLedgerItem[];
  };
  beat08: {
    artemis: {
      id: string;
      date: string;
      month: number;
      breadth: number;
      account: string;
      milestones: Array<{ t: number; label: string; detail: string }>;
    };
    spaceEventCount: number;
  };
  windows: Record<string, CountryWindow2026>;
}

export interface InspectStoryline {
  id: string;
  title: string;
  subtitle: string;
  summary: string;
  dateStart: string;
  dateEnd: string;
  eventCount: number;
  headlineMetrics: Array<{
    label: string;
    value: string | number;
    unit?: string;
    source: string;
    period?: string;
    as_of?: string;
  }>;
  seriesKeys: string[];
  caveats: string[];
}

export interface InspectWideItem {
  id: string;
  date: string;
  account: string;
  rationale: string;
  source: string;
  url: string;
  sites?: number | null;
}

export interface InspectFeaturedEvent {
  id: string;
  date: string;
  tier: string;
  topic: string;
  place: string;
  countries: string;
  account: string;
  significance: string;
  toll: string;
  tollAsOf: string;
  sourcePrimary: string;
  urlPrimary: string;
  sourceSecondary: string;
  urlSecondary: string;
  breadth: number | null;
  linkedSeries: string;
}

export interface Recap2026Inspect {
  schemaVersion: number;
  storylines: InspectStoryline[];
  wideCoverage: InspectWideItem[];
  chokepointsMonthly: Array<ChokepointSummary & { id: string; seriesKey: string; months: number[] }>;
  featuredEvents: Record<string, InspectFeaturedEvent>;
  invariants: string[];
}

export interface BeatDefinition {
  index: number;
  code: string;
  eyebrow: string;
  headline: string; // STRICT <= 25 words, zero insider jargon
  heroStat: string;
  heroCaption: string;
  footnote?: string;
  wmCtaLabel: string;
  wmUrl: string;
  explorerHash: string;
  explorerLabel: string;
  storylineIds: string[];
  featuredEventIds: string[];
  tone: 'signal' | 'critical' | 'elevated' | 'sober' | 'orbital';
  camera: { lon: number; lat: number; zoom: number; tint: string };
}
