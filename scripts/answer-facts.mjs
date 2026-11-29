// Current figures that answer the questions people ask answer engines, read
// from the committed weekly pulse. One registry feeds the answer pages and the
// `## Current figures` block of public/llms.txt, so a figure cannot read one
// way on a page and another way in the agent file.
//
// Every `read` is pure: no clock and no file reads. It returns null when its
// input is missing or too old to state, and the consumer then leaves the
// figure out instead of printing a placeholder.

import { CHOKEPOINT_REGISTRY } from '../src/config/chokepoint-registry.ts';
import {
  chokepointAnswerReading,
  chokepointScoreReading,
  formatScoreNumber,
} from './crawlable-chokepoint-live.mjs';
import { CHOKEPOINT_SCORE_BANDS, TRAFFIC_STATUS_BANDS } from './crawlable-live-tools.mjs';

export const HOW_MANY_WARS_PATH = '/crises/how-many-wars/';
export const MILITARY_FLIGHTS_PATH = '/tools/live-military-flights/';
export const FREE_OSINT_TOOL_PATH = '/tools/free-osint-tool/';
export const ANSWER_PAGE_ROUTES = Object.freeze([HOW_MANY_WARS_PATH, MILITARY_FLIGHTS_PATH, FREE_OSINT_TOOL_PATH]);

const CII_TOP_COUNT = 5;
const CII_TIED_NAMES_MAX = 2;
const CHOKEPOINT_RED_NAMES_MAX = 3;
// The freeze carries an earlier reading forward no further than this.
const MILITARY_AIR_MAX_AGE_MS = 14 * 86_400_000;
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

export function listPhrase(items) {
  if (items.length <= 1) return items.join('');
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

function isoDay(value) {
  const day = String(value ?? '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
}

const SCORE_BAND_DEFINITION = (() => {
  const clauses = CHOKEPOINT_SCORE_BANDS.map((band, index) => {
    const floor = index === 0 ? null : CHOKEPOINT_SCORE_BANDS[index - 1].below;
    if (floor === null) return `Below ${band.below} is ${band.label}`;
    if (!Number.isFinite(band.below)) return `${floor} or higher is ${band.label}`;
    return `${floor} to ${band.below - 1} is ${band.label}`;
  });
  return `${clauses.slice(0, -1).join(', ')}, and ${clauses.at(-1)}`;
})();

/**
 * The UCDP war list grouped into conflicts. A conflict is a pair of warring
 * sides (a UCDP dyad), keyed without regard to which side UCDP lists first.
 * The pulse names each country's deadliest pair, so a country counts under
 * that pair, and countries that share it (Russia and Ukraine, Saudi Arabia and
 * Yemen) count once. A country whose pair UCDP has not identified is its own
 * conflict: an unnamed pair cannot be shown to match another. Every pair has a
 * government on one side, since the list holds state-based fighting only, and
 * government names arrive normalised (scripts/shared/ucdp-state-parties.cjs),
 * so one government matches itself across countries.
 *
 * A group's deaths and events are its countries' totals across every
 * state-based pair there, not the deaths of the one pair.
 *
 * @param {{ conflicts: Array<{ name: string, code: string | null, deaths: number, events: number, sideA: string, sideB: string }> }} activeWars
 */
export function activeWarConflicts(activeWars) {
  const groups = new Map();
  for (const row of activeWars.conflicts) {
    const identified = Boolean(row.sideA && row.sideB);
    const key = identified ? [row.sideA, row.sideB].sort().join('\u0000') : `\u0001${row.name}`;
    const group = groups.get(key) ?? {
      sideA: identified ? row.sideA : '',
      sideB: identified ? row.sideB : '',
      countries: [],
      deaths: 0,
      events: 0,
    };
    group.countries.push(row);
    group.deaths += row.deaths;
    group.events += row.events;
    groups.set(key, group);
  }
  return [...groups.values()].sort((left, right) => right.deaths - left.deaths
    || left.countries[0].name.localeCompare(right.countries[0].name, 'en-US'));
}

export const ACTIVE_WARS_DEFINITION = 'Each country counts under the pair of warring sides that caused the most deaths there (a UCDP dyad). Countries that share that pair count as one conflict, and a country whose pair UCDP has not yet identified counts on its own.';

function activeWarsSource(activeWars) {
  const version = String(activeWars.candidateVersion ?? '').trim();
  return `UCDP GED, candidate release${version ? ` ${version}` : ''}`;
}

export const MILITARY_AIR_CREDIT = 'adsb.lol (ODbL, https://adsb.lol/) and Wingbits';

export const MILITARY_AIR_DEFINITION = 'It counts aircraft whose transponder address adsb.lol lists as military, plus Wingbits tracks that World Monitor matches to a military address block or call sign. Aircraft flying with transponders switched off or beyond receiver range are not counted, and the figure is one instant: it rises and falls through the day.';

/**
 * The pulse's global military air reading with its instant split out, or null
 * when the pulse holds none it can state: not worldwide, no aircraft, or older
 * than the freeze would carry. Aged against the capture, never the clock.
 */
export function militaryAirReading(livePulse) {
  const reading = livePulse?.militaryAir;
  const capturedMs = Date.parse(String(reading?.capturedAt ?? ''));
  const pulseMs = livePulse?.capturedAtMs;
  if (reading?.coverage !== 'global' || !Number.isInteger(reading.total) || reading.total <= 0) return null;
  if (!Number.isFinite(capturedMs) || !Number.isFinite(pulseMs) || pulseMs - capturedMs > MILITARY_AIR_MAX_AGE_MS) return null;
  const instant = new Date(capturedMs);
  const iso = instant.toISOString();
  return {
    ...reading,
    day: iso.slice(0, 10),
    time: `${iso.slice(11, 16)} UTC`,
    dayLabel: `${MONTH_NAMES[instant.getUTCMonth()]} ${instant.getUTCDate()}, ${instant.getUTCFullYear()}`,
  };
}

const TRAFFIC_BAND_DEFINITION = (() => {
  const bounded = TRAFFIC_STATUS_BANDS.filter((band) => Number.isFinite(band.below));
  const clauses = bounded.map((band) => `under ${band.below}% ${band.label.toLowerCase()}`);
  return `${clauses.join(', ')}, otherwise ${TRAFFIC_STATUS_BANDS.at(-1).label.toLowerCase()}`;
})();

/**
 * @typedef {{ livePulse: object, activeWars: object | null, ciiRanking: object | null, crises: object[] }} AnswerInputs
 *   `activeWars` is the pulse's UCDP list after normalizeActiveWars (null when
 *   absent or older than its freshness limit); `ciiRanking` is
 *   buildCiiRankingEntries over the same pulse; `crises` is the crisis
 *   registry, which /crises/ also counts.
 * @typedef {{ id: string, path: string, question: string, label: string, value: string,
 *   compactValue?: string, sentence: string, asOf: string, source: string, definition: string }} AnswerFact
 *   `compactValue` is a shorter `value` for a line too long to state in full.
 */
export const ANSWER_FACTS = Object.freeze([
  {
    id: 'active-wars',
    path: HOW_MANY_WARS_PATH,
    question: 'How many wars are there right now?',
    label: 'Armed conflicts',
    read({ activeWars }) {
      if (!activeWars?.conflicts?.length) return null;
      const conflicts = activeWarConflicts(activeWars).length;
      const countries = activeWars.countryCount;
      return {
        value: `${plural(conflicts, 'armed conflict')} in ${plural(countries, 'country', 'countries')}`,
        sentence: `In ${activeWars.monthLabel}, the latest month of UCDP conflict data, World Monitor counts ${plural(conflicts, 'armed conflict')} across ${plural(countries, 'country', 'countries')} that each recorded at least ${activeWars.threshold} deaths in fighting with a government on at least one side.`,
        asOf: activeWars.referenceMonth,
        source: activeWarsSource(activeWars),
        definition: ACTIVE_WARS_DEFINITION,
      };
    },
  },
  {
    id: 'hormuz-status',
    path: '/chokepoints/strait-of-hormuz/',
    question: 'Is the Strait of Hormuz open right now?',
    label: 'Strait of Hormuz',
    read({ livePulse }) {
      const pulse = livePulse?.chokepoints?.hormuz_strait;
      const reading = chokepointAnswerReading(pulse);
      const portwatchDay = isoDay(pulse?.officialLatestDate);
      if (reading === null || portwatchDay === null) return null;
      return {
        value: `${reading.traffic}, ships at ${reading.share} of normal`,
        sentence: `${reading.traffic}: ships through the Strait of Hormuz averaged ${reading.share} of their year-earlier level in the seven days to ${reading.day} (IMF PortWatch). World Monitor's disruption score is ${reading.score}/100 (${reading.band}).`,
        asOf: portwatchDay,
        source: `IMF PortWatch; World Monitor score ${reading.score}/100 ${reading.band}`,
        definition: `The share is the PortWatch seven-day average of daily transits against the daily average for the twelve months that ended a year earlier: ${TRAFFIC_BAND_DEFINITION}. It measures traffic, not an official open or closed declaration.`,
      };
    },
  },
  {
    id: 'chokepoints-disrupted',
    path: '/chokepoints/',
    question: 'Which shipping chokepoints are disrupted?',
    label: 'Shipping chokepoints',
    read({ livePulse }) {
      const rows = CHOKEPOINT_REGISTRY
        .map((chokepoint) => ({ chokepoint, pulse: livePulse?.chokepoints?.[chokepoint.id] }))
        .map((row) => ({ ...row, scored: chokepointScoreReading(row.pulse), asOf: isoDay(row.pulse?.asOf) }))
        .filter((row) => row.scored !== null && row.asOf !== null);
      if (rows.length === 0) return null;
      const count = (band) => {
        const total = rows.filter((row) => row.scored.band === band).length;
        return `${total} ${total === 1 ? 'is' : 'are'} ${band}`;
      };
      const red = rows.filter((row) => row.scored.band === 'Red').map((row) => row.chokepoint.displayName);
      const named = red.length > 0 && red.length <= CHOKEPOINT_RED_NAMES_MAX ? listPhrase(red) : '';
      return {
        value: `${red.length} of ${rows.length} rated Red${named ? `: ${named}` : ''}`,
        sentence: `Chokepoints rated Red: ${red.length} of ${rows.length}${named ? ` (${named})` : ''}. ${count('Yellow')} and ${count('Green')}.`,
        asOf: rows.map((row) => row.asOf).sort().at(-1),
        source: 'World Monitor disruption score',
        definition: `The disruption score runs from 0 to 100. ${SCORE_BAND_DEFINITION}. It is a risk signal, not an official open or closed declaration.`,
      };
    },
  },
  {
    id: 'cii-top-five',
    path: '/country-instability-index/',
    question: 'Which countries are most unstable right now?',
    label: 'Country Instability Index',
    read({ ciiRanking }) {
      const entries = ciiRanking?.entries ?? [];
      const asOf = isoDay(ciiRanking?.updatedAt);
      if (entries.length < CII_TOP_COUNT || asOf === null) return null;
      const top = entries.slice(0, CII_TOP_COUNT);
      const cutoff = top.at(-1).score;
      const tied = entries.slice(CII_TOP_COUNT).filter((entry) => entry.score === cutoff);
      const cutoffLabel = formatScoreNumber(cutoff);
      const tiedCount = plural(tied.length, 'more country', 'more countries');
      const namesTied = tied.length > 0 && tied.length <= CII_TIED_NAMES_MAX;
      const tiedNames = namesTied ? listPhrase(tied.map((entry) => entry.country.name)) : tiedCount;
      const leaders = listPhrase(top.map((entry) => `${entry.country.name} ${formatScoreNumber(entry.score)}`));
      return {
        value: `${leaders}${tied.length === 0 ? '' : `; ${tiedNames} also ${cutoffLabel}`}`,
        ...(namesTied ? { compactValue: `${leaders}; ${tiedCount} also ${cutoffLabel}` } : {}),
        sentence: `The highest Country Instability Index scores, out of 100, are ${leaders}.${tied.length === 0 ? '' : ` ${tiedNames} also ${tied.length === 1 ? 'scores' : 'score'} ${cutoffLabel}.`}`,
        asOf,
        source: `World Monitor CII ${ciiRanking.methodologyVersion}`,
        definition: `A 0-100 score of current country stress from conflict, unrest, security and information signals, for ${entries.length} Tier-1 countries.`,
      };
    },
  },
  {
    id: 'crisis-trackers',
    path: '/crises/',
    question: 'What conflicts and crises are active?',
    label: 'Crisis trackers',
    read({ livePulse, crises }) {
      const trackers = crises?.length ?? 0;
      const asOf = isoDay(livePulse?.capturedAt);
      if (trackers === 0 || asOf === null) return null;
      return {
        value: `${plural(trackers, 'tracker')}, each a fixed set of countries`,
        sentence: `World Monitor maintains ${plural(trackers, 'bounded crisis tracker')}, each covering a fixed, named set of countries.`,
        asOf,
        source: 'World Monitor crisis registry',
        definition: `A tracker is a fixed set of countries, not a count of wars. For the war count, see ${HOW_MANY_WARS_PATH}.`,
      };
    },
  },
  {
    id: 'military-air',
    path: MILITARY_FLIGHTS_PATH,
    question: 'Where can I see live military flights?',
    label: 'Military aircraft tracked',
    read({ livePulse }) {
      const reading = militaryAirReading(livePulse);
      if (reading === null) return null;
      return {
        value: `${reading.total} worldwide at ${reading.time}`,
        sentence: `At ${reading.time} on ${reading.dayLabel}, World Monitor tracked ${reading.total} military aircraft worldwide in adsb.lol and Wingbits flight-tracking data, leaving out any reported on the ground.`,
        asOf: reading.day,
        source: MILITARY_AIR_CREDIT,
        definition: MILITARY_AIR_DEFINITION,
      };
    },
  },
].map((spec) => Object.freeze(spec)));

function readSpec({ id, path, question, label, read }, inputs) {
  const reading = read(inputs);
  return reading === null ? null : { id, path, question, label, ...reading };
}

/**
 * @param {AnswerInputs} inputs
 * @returns {AnswerFact[]}
 */
export function readAnswerFacts(inputs) {
  return ANSWER_FACTS.flatMap((spec) => readSpec(spec, inputs) ?? []);
}

export function answerFact(id, inputs) {
  const spec = ANSWER_FACTS.find((entry) => entry.id === id);
  if (!spec) throw new Error(`unknown answer fact ${id}`);
  return readSpec(spec, inputs);
}
