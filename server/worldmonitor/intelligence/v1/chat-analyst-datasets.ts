/**
 * World Monitor datasets WM Analyst loads when the question asks for them
 * (#12011).
 *
 * The analyst's fixed context covered news, risk scores, forecasts, markets
 * and energy. Asked about earthquakes, fires, military activity, chokepoints,
 * cyber threats, internet outages, sanctions, displacement, airport delays,
 * focal points or US macro series, it answered "no data" while the dashboard
 * around it showed the data.
 *
 * Each dataset here is one seeded Redis payload (the same key the dashboard
 * and the MCP tool read) rendered as a short block. A block loads only when
 * the question names its subject, so a question about anything else reads no
 * extra key and gets the prompt it got before. A block is scoped to the
 * countries and regions the question names.
 *
 * Every payload carries third-party text. Every string that reaches a block
 * goes through `sanitizeForPromptLine`, the rule chat-analyst-context.ts sets
 * for all feed-derived prompt content.
 */
// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../../../../api/_sentry-edge.js';
import { isAppOwnedRedisKey } from '../../../../api/_redis-key-ownership.js';
import { logCacheReadError, readCachedEnvelopeJson } from '../../../_shared/redis';
import { unwrapEnvelope } from '../../../_shared/seed-envelope';
import { sanitizeForPromptLine } from '../../../_shared/llm-sanitize.js';
import { displayNameForIso2, normalizeCountryToIso2 } from '../../../_shared/country-normalize';
import { unM49RegionCountries } from '../../../_shared/un-m49-regions';
import ISO2_TO_ISO3 from '../../../../shared/iso2-to-iso3.js';
import { DASHBOARD_LAYER_LABELS, DASHBOARD_PANEL_NAMES } from '../../../../shared/dashboard-vocabulary.generated';
import { getEntityIndex } from '../../../../shared/entity-extraction-core.js';
import { FocalPointCore } from '../../../../shared/analysis-focal-points';
import {
  crossSourceSignalsToSignalSummary,
  filterFocalPointsByCountry,
  insightsToFocalClusters,
} from '../../../../shared/analysis-mcp-adapters';
import { hasGeoScope, matchPlaces, resolveGeoScope, type GeoScope } from './chat-analyst-geo-scope';
import { normalizePhrase } from './chat-analyst-vocabulary';

export type AnalystDatasetId =
  | 'earthquakes'
  | 'wildfires'
  | 'naturalEvents'
  | 'militaryPosture'
  | 'chokepoints'
  | 'cyberThreats'
  | 'internetOutages'
  | 'sanctions'
  | 'displacement'
  | 'aviationDelays'
  | 'focalPoints'
  | 'macroSeries'
  | 'diseaseOutbreaks'
  | 'conflictEvents';

export interface AnalystDatasetBlock {
  /** An `AnalystDatasetId`, or the id of a block only the data router loads. */
  id: string;
  /** Source chip shown under the answer. */
  label: string;
  /** False when the payload could not be read: the block then says so. */
  loaded: boolean;
  /** The full prompt section, heading included. */
  text: string;
}

/** A question may load this many dataset blocks; the first ones it names win. */
export const MAX_DATASET_BLOCKS = 4;
/** No block's body may exceed this many characters. */
export const MAX_DATASET_BLOCK_CHARS = 1800;

export const DATASET_SECTION_PREFIX = 'World Monitor Data: ';
export const DEFAULT_DATASET_FAILURE_LINE =
  'This dataset did not load for this answer. That is a loading failure, not a reading of zero: do not report it as "none" and do not rebuild it from the other sections. Say that it could not be loaded.';
const DAY_MS = 86_400_000;

// ── Small readers ────────────────────────────────────────────────────────────

export type Row = Record<string, unknown>;

export function isRow(v: unknown): v is Row {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function rows(v: unknown): Row[] {
  return Array.isArray(v) ? v.filter(isRow) : [];
}

/** Feed text, line-collapsed and capped. */
export function clean(v: unknown, max = 80): string {
  return typeof v === 'string' ? sanitizeForPromptLine(v).slice(0, max).trim() : '';
}

/** A finite number from a number or a numeric string (seeders write both). */
export function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function int(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** `1 transit`, `3 transits`. */
export function plural(n: number, noun: string, many = `${noun}s`): string {
  return `${int(n)} ${Math.round(n) === 1 ? noun : many}`;
}

/** The text cut at a line end, so a block never stops mid-figure. */
export function capLines(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf('\n', max);
  return cut > 0 ? text.slice(0, cut) : text.slice(0, max);
}

export function utcMinute(ms: number | null): string {
  if (ms === null || ms <= 0) return 'time unknown';
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? 'time unknown' : `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function utcDay(ms: number | null): string {
  if (ms === null || ms <= 0) return 'date unknown';
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? 'date unknown' : d.toISOString().slice(0, 10);
}

/** `SOME_ENUM_PREFIX_MAJOR` → `major`. */
export function enumWord(v: unknown, prefix: string): string {
  const s = typeof v === 'string' ? v : '';
  const tail = s.startsWith(prefix) ? s.slice(prefix.length) : s;
  return clean(tail.toLowerCase().replace(/_/g, ' '), 40);
}

export function countBy<T>(items: readonly T[], key: (item: T) => string): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const k = key(item);
    if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

export function snapshotLine(fetchedAt: number | null): string {
  return fetchedAt ? `Snapshot ${utcMinute(fetchedAt)}.` : '';
}

// ── Question scope ───────────────────────────────────────────────────────────

export interface DatasetBuildInput {
  /** The places the question names, or null when it names none. */
  scope: GeoScope | null;
  /** The question, normalized with `normalizePhrase` and space-padded. */
  question: string;
  nowMs: number;
  /** When the payload was published, from its seed envelope. */
  fetchedAt: number | null;
}

export function scopeLabel(scope: GeoScope): string {
  return [...scope.countries.map((c) => c.label), ...scope.regions.map((r) => r.label)].join(', ');
}

/** ISO2 codes the scope covers: named countries and each named region's members. */
export function scopeCodes(scope: GeoScope): Set<string> {
  return new Set([
    ...scope.countries.map((c) => c.code),
    ...scope.regions.flatMap((r) => r.members.map((m) => m.code)),
  ]);
}

export function textInScope(scope: GeoScope, text: string): boolean {
  return text !== '' && matchPlaces(scope, text, undefined).score > 0;
}

export function countryName(code: unknown): string {
  return clean(displayNameForIso2(code) ?? (typeof code === 'string' ? code : ''), 40);
}

// ── Earthquakes ──────────────────────────────────────────────────────────────

function quakeLine(q: Row): string {
  const depth = num(q.depthKm);
  return `- M${(num(q.magnitude) ?? 0).toFixed(1)}, ${clean(q.place, 90) || 'location not given'}`
    + `${depth !== null ? `, ${Math.round(depth)} km deep` : ''}, ${utcMinute(num(q.occurredAt))}`;
}

export function buildEarthquakes(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.earthquakes)) return null;
  const quakes = rows(data.earthquakes).filter((q) => num(q.magnitude) !== null && num(q.occurredAt) !== null);
  const byMagnitude = (a: Row, b: Row) => (num(b.magnitude)! - num(a.magnitude)!) || (num(b.occurredAt)! - num(a.occurredAt)!);
  const last24 = quakes.filter((q) => num(q.occurredAt)! >= input.nowMs - DAY_MS).sort(byMagnitude);
  const m5 = last24.filter((q) => num(q.magnitude)! >= 5).length;

  const lines = [
    `The feed holds magnitude 4.5 and larger earthquakes worldwide for the past 7 days (${quakes.length} in total). ${snapshotLine(input.fetchedAt)}`.trim(),
    last24.length
      ? `Last 24 hours: ${last24.length} at M4.5+, ${m5} of them M5.0 or larger. Largest:`
      : 'Last 24 hours: no earthquake of magnitude 4.5 or larger.',
    ...last24.slice(0, 6).map(quakeLine),
  ];
  if (input.scope) {
    const inScope = quakes.filter((q) => textInScope(input.scope!, clean(q.place, 120))).sort(byMagnitude);
    lines.push(inScope.length
      ? `Past 7 days naming ${scopeLabel(input.scope)}:`
      : `Past 7 days: no M4.5+ earthquake in the feed names ${scopeLabel(input.scope)}.`);
    lines.push(...inScope.slice(0, 5).map(quakeLine));
  } else {
    const week = [...quakes].sort(byMagnitude).slice(0, 3);
    if (week.length) lines.push('Largest in the past 7 days:', ...week.map(quakeLine));
  }
  return lines.join('\n');
}

// ── Fire detections ──────────────────────────────────────────────────────────

const CONTROL_STAGES: Record<string, string> = { OC: 'out of control', BH: 'being held', UC: 'under control', EX: 'extinguished' };

export function buildWildfires(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.fireDetections)) return null;
  const all = rows(data.fireDetections);
  // The dashboard key holds the strongest detections and the count they were drawn from.
  const total = Math.max(num(isRow(data.pagination) ? data.pagination.totalCount : null) ?? 0, all.length);
  const inScope = (d: Row) => !input.scope || textInScope(input.scope, clean(d.region, 60));
  const satellite = all.filter((d) => d.source === 'firms' && inScope(d));
  // Canadian agency-reported wildfires; prescribed burns are not wildfires.
  // They are filed by province, so a question about Canada takes them all.
  const canada = input.scope?.countries.some((c) => c.code === 'CA') ?? false;
  const agency = all.filter((d) => d.source === 'cwfis' && d.kind !== 'prescribed' && (canada || inScope(d)));

  const lines = [
    `Satellite thermal detections cover a set of monitored regions, not the whole world, and include gas flares and industrial heat in oil-producing regions, so a count is not a count of wildfires. ${snapshotLine(input.fetchedAt)}`.trim(),
    total > all.length
      ? `Active detections tracked: ${int(total)}. The figures below cover the ${int(all.length)} strongest, the set the map draws.`
      : `Active detections tracked: ${int(total)}.`,
  ];
  if (input.scope && satellite.length === 0 && agency.length === 0) {
    lines.push(`None of ${total > all.length ? 'the strongest detections' : 'them'} is filed under ${scopeLabel(input.scope)}.`);
    return lines.join('\n');
  }
  const newest = Math.max(0, ...satellite.map((d) => num(d.detectedAt) ?? 0));
  if (satellite.length > 0) {
    lines.push(`${int(satellite.length)} satellite fire detections${input.scope ? ` in ${scopeLabel(input.scope)}` : ''}${newest ? `, newest ${utcMinute(newest)}` : ''}. By region (detections, strongest fire radiative power):`);
    const byRegion = new Map<string, { count: number; maxFrp: number }>();
    for (const d of satellite) {
      const region = clean(d.region, 40) || 'Unnamed region';
      const entry = byRegion.get(region) ?? { count: 0, maxFrp: 0 };
      entry.count += 1;
      entry.maxFrp = Math.max(entry.maxFrp, num(d.frp) ?? 0);
      byRegion.set(region, entry);
    }
    for (const [region, { count, maxFrp }] of [...byRegion.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 8)) {
      lines.push(`- ${region}: ${int(count)}, max ${maxFrp.toFixed(0)} MW`);
    }
  } else {
    lines.push(`0 satellite fire detections${input.scope ? ` in ${scopeLabel(input.scope)}` : ''}.`);
  }
  if (agency.length) {
    lines.push('Canada, agency-reported active wildfires, largest by area:');
    const largest = [...agency].sort((a, b) => (num(b.fireSize) ?? 0) - (num(a.fireSize) ?? 0)).slice(0, 5);
    for (const fire of largest) {
      const stage = CONTROL_STAGES[clean(fire.stageOfControl, 4)] ?? '';
      lines.push(`- ${clean(fire.region, 40) || 'Canada'}: ${int(num(fire.fireSize) ?? 0)} ha${stage ? `, ${stage}` : ''}, status dated ${utcDay(num(fire.detectedAt))}`);
    }
  }
  return lines.join('\n');
}

// ── Other natural events (storms, volcanoes, floods, droughts) ───────────────

const ALERT_RANK: Record<string, number> = { red: 3, orange: 2, green: 1 };

export function buildNaturalEvents(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.events)) return null;
  const open = rows(data.events).filter((e) => e.closed !== true);
  const describe = (e: Row) => `${clean(e.title, 140)} ${clean(e.description, 140)}`;
  const selected = (input.scope ? open.filter((e) => textInScope(input.scope!, describe(e))) : open)
    .sort((a, b) => (ALERT_RANK[clean(b.alertLevel, 10).toLowerCase()] ?? 0) - (ALERT_RANK[clean(a.alertLevel, 10).toLowerCase()] ?? 0)
      // Tracked icebergs fill the feed; a storm or an eruption is what gets asked about.
      || Number(a.category === 'seaLakeIce') - Number(b.category === 'seaLakeIce')
      || (num(b.date) ?? 0) - (num(a.date) ?? 0));

  const lines = [`Open natural events (storms, volcanoes, floods, droughts): ${open.length}. ${snapshotLine(num(data.fetchedAt) ?? input.fetchedAt)}`.trim()];
  if (input.scope && selected.length === 0) lines.push(`None of them names ${scopeLabel(input.scope)}.`);
  for (const e of selected.slice(0, 8)) {
    const alert = clean(e.alertLevel, 10);
    // "severeStorms" reads as "severe storms"; a title's leading alert emoji repeats the alert level.
    const category = clean(e.category, 24).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase() || 'event';
    const title = clean(e.title, 120).replace(/^[^\p{L}\p{N}]+/u, '');
    lines.push(`- ${category}: ${title}${alert ? `, ${alert.toLowerCase()} alert` : ''}, since ${utcDay(num(e.date))}`);
  }
  return lines.join('\n');
}

// ── Military posture ─────────────────────────────────────────────────────────

/** Display names for the posture theaters (server/worldmonitor/military/v1/_shared.ts POSTURE_THEATERS). */
export const POSTURE_THEATER_NAMES: Readonly<Record<string, string>> = {
  'iran-theater': 'Iran theater',
  'taiwan-theater': 'Taiwan Strait',
  'baltic-theater': 'Baltic theater',
  'blacksea-theater': 'Black Sea',
  'korea-theater': 'Korean Peninsula',
  'south-china-sea': 'South China Sea',
  'east-med-theater': 'Eastern Mediterranean',
  'israel-gaza-theater': 'Israel/Gaza',
  'yemen-redsea-theater': 'Yemen/Red Sea',
};

const AIRCRAFT_TYPES: ReadonlyArray<[string, string]> = [
  ['fighters', 'fighters'], ['bombers', 'bombers'], ['tankers', 'tankers'], ['awacs', 'early-warning'],
  ['reconnaissance', 'reconnaissance'], ['transport', 'transport'], ['drones', 'drones'],
];

/** `data` is the theater posture payload; `activity` the optional per-type breakdown. Either may be missing. */
export function buildMilitaryPosture(data: unknown, activity: unknown, input: DatasetBuildInput): string | null {
  const hasPosture = isRow(data) && Array.isArray(data.theaters);
  const hasActivity = isRow(activity)
    && (isRow(activity.stats) || Array.isArray(activity.surges) || Array.isArray(activity.theaterActivity));
  if (!hasPosture && !hasActivity) return null;

  const theaters = hasPosture ? rows(data.theaters) : [];
  const breakdown = new Map(rows(isRow(activity) ? activity.theaterActivity : null).map((t) => [clean(t.theaterId, 40), t]));
  const lines: string[] = [];

  if (hasPosture) {
    const assessedAt = Math.max(0, ...theaters.map((t) => num(t.assessedAt) ?? 0)) || input.fetchedAt;
    const above = theaters.filter((t) => ['elevated', 'critical'].includes(clean(t.postureLevel, 12)));
    lines.push(
      `Posture per watched theater, from military aircraft seen broadcasting a transponder signal and vessels tracked inside its bounds. Assessed ${utcMinute(assessedAt)}.`,
      // Without this a zero read as "the operation is over" in a real answer.
      'Aircraft flying without a transponder are not counted: a low count shows what is visible, not that nothing is flying.',
      above.length
        ? `${above.length} of ${theaters.length} theaters are above normal posture.`
        : `All ${theaters.length} theaters are at normal posture: no theater is elevated or critical.`,
    );
  } else {
    lines.push('Aircraft flying without a transponder are not counted: a low count shows what is visible, not that nothing is flying.');
  }
  if (hasActivity) {
    const stats = isRow(activity.stats) ? activity.stats : {};
    const total = num(stats.totalFlights);
    const surges = rows(activity.surges);
    if (total !== null) lines.push(`Military flights tracked worldwide: ${int(total)}. Surges flagged against the recent baseline: ${surges.length || 'none'}.`);
    for (const s of surges.slice(0, 4)) {
      lines.push(`- Surge: ${clean(POSTURE_THEATER_NAMES[clean(s.theaterId, 40)] ?? s.theaterName ?? s.theaterId, 40)} ${clean(s.type ?? s.surgeType, 30)} ${clean(s.description ?? s.summary, 140)}`.trim());
    }
  }
  for (const t of theaters) {
    const id = clean(t.theater, 40);
    const flights = num(t.activeFlights) ?? 0;
    const flags = Array.isArray(t.activeOperations)
      ? t.activeOperations.map((f) => clean(String(f).replace(/_/g, ' '), 30)).filter(Boolean)
      : [];
    lines.push(`- ${POSTURE_THEATER_NAMES[id] ?? id}: ${clean(t.postureLevel, 12) || 'unknown'}; ${plural(flights, 'military flight')}, ${plural(num(t.trackedVessels) ?? 0, 'tracked vessel')}${flags.length ? `; flags: ${flags.join(', ')}` : ''}`);
  }
  // The type mix comes from a second payload on its own clock. Equal counts do
  // not make it the same observation, so it never sits on a posture line: it
  // is its own block, with its own time and its own totals.
  const mixIds = hasPosture ? theaters.map((t) => clean(t.theater, 40)) : [...breakdown.keys()];
  const mixes = mixIds.flatMap((id) => {
    const mix = breakdown.get(id);
    const typed = mix ? AIRCRAFT_TYPES.flatMap(([key, label]) => ((num(mix[key]) ?? 0) > 0 ? [`${num(mix[key])} ${label}`] : [])) : [];
    if (!mix || typed.length === 0) return [];
    const total = num(mix.totalFlights);
    return [`- ${POSTURE_THEATER_NAMES[id] ?? id}: ${total !== null ? `${plural(total, 'flight')} ` : ''}(${typed.join(', ')})`];
  });
  if (mixes.length) {
    const countedAt = Math.max(0, ...[...breakdown.values()].map((t) => num(t.assessedAt) ?? 0)) || (isRow(activity) ? num(activity.fetchedAt) : null);
    lines.push(`Aircraft types, from a separate count of the same theaters taken at ${utcMinute(countedAt)}. Its totals can differ from the flight counts above, and neither count replaces the other:`, ...mixes);
  }
  return lines.length ? lines.join('\n') : null;
}

// ── Chokepoints ──────────────────────────────────────────────────────────────

interface ChokepointName { id: string; name: string; aliases: readonly string[] }

/** The 13 tracked chokepoints (ids match shared/geo-data.ts STRATEGIC_WATERWAYS). */
export const CHOKEPOINTS: readonly ChokepointName[] = [
  { id: 'hormuz_strait', name: 'Strait of Hormuz', aliases: ['hormuz', 'persian gulf'] },
  { id: 'bab_el_mandeb', name: 'Bab el-Mandeb', aliases: ['bab el mandeb', 'bab al mandab', 'bab al mandeb', 'red sea'] },
  { id: 'suez', name: 'Suez Canal', aliases: ['suez', 'red sea'] },
  { id: 'malacca_strait', name: 'Strait of Malacca', aliases: ['malacca'] },
  { id: 'taiwan_strait', name: 'Taiwan Strait', aliases: ['taiwan strait'] },
  { id: 'panama', name: 'Panama Canal', aliases: ['panama canal'] },
  { id: 'bosphorus', name: 'Bosphorus', aliases: ['bosphorus', 'bosporus', 'turkish straits'] },
  { id: 'gibraltar', name: 'Strait of Gibraltar', aliases: ['strait of gibraltar', 'gibraltar strait'] },
  { id: 'cape_of_good_hope', name: 'Cape of Good Hope', aliases: ['cape of good hope'] },
  { id: 'dover_strait', name: 'Dover Strait', aliases: ['dover strait', 'strait of dover', 'english channel'] },
  { id: 'korea_strait', name: 'Korea Strait', aliases: ['korea strait'] },
  { id: 'kerch_strait', name: 'Kerch Strait', aliases: ['kerch'] },
  { id: 'lombok_strait', name: 'Lombok Strait', aliases: ['lombok'] },
];

function chokepointLine(name: string, summary: Row | undefined, flow: Row | undefined): string {
  const parts: string[] = [];
  if (summary) {
    const latest = num(summary.officialLatestTotal);
    const avg = num(summary.officialAvg7d);
    const baseline = num(summary.baselineAvgDaily);
    const wow = num(summary.wowChangePct);
    if (latest !== null) {
      parts.push(`${plural(latest, 'transit')} on ${clean(summary.officialLatestDate, 10) || 'the latest counted day'}`
        + `${avg !== null && baseline !== null ? ` (7-day average ${avg.toFixed(1)}/day, one-year baseline ${baseline.toFixed(1)}/day)` : ''}`
        + `${wow !== null ? `, ${wow > 0 ? '+' : ''}${wow.toFixed(1)}% week on week` : ''}`);
    }
    const risk = clean(summary.riskLevel, 12);
    const incidents = num(summary.incidentCount7d);
    if (risk) parts.push(`risk ${risk}${incidents ? `, ${plural(incidents, 'incident')} in 7 days` : ''}`);
  }
  if (flow) {
    const current = num(flow.currentMbd);
    const baseline = num(flow.baselineMbd);
    if (current !== null && baseline !== null) {
      const hazard = clean(flow.hazardAlertLevel, 10);
      parts.push(`oil flow ${current} mb/d, baseline ${baseline} mb/d, ${flow.disrupted === true ? 'disrupted' : 'not disrupted'}${hazard ? `, hazard alert ${hazard.toLowerCase()}` : ''}`);
    }
  }
  return `- ${name}: ${parts.length ? parts.join('; ') : 'no current reading'}`;
}

/** `summaries` is the transit-summaries payload; `flows` the oil-flow estimates. Either may be missing. */
export function buildChokepoints(summaries: unknown, flows: unknown, input: DatasetBuildInput): string | null {
  const summaryById = isRow(summaries) && isRow(summaries.summaries) ? summaries.summaries : null;
  const flowById = isRow(flows) ? flows : null;
  if (!summaryById && !flowById) return null;
  const summaryOf = (id: string) => (summaryById && isRow(summaryById[id]) ? summaryById[id] as Row : undefined);
  const flowOf = (id: string) => (flowById && isRow(flowById[id]) ? flowById[id] as Row : undefined);

  const named = CHOKEPOINTS.filter((c) => [normalizePhrase(c.name), ...c.aliases].some((p) => input.question.includes(` ${p} `)));
  const measured = CHOKEPOINTS.filter((c) => flowOf(c.id));
  const disrupted = measured.filter((c) => flowOf(c.id)!.disrupted === true);
  const flagged = CHOKEPOINTS.filter((c) => !named.includes(c)
    && (flowOf(c.id)?.disrupted === true || clean(summaryOf(c.id)?.riskLevel, 12) === 'critical'));
  const quiet = CHOKEPOINTS.filter((c) => !named.includes(c) && !flagged.includes(c) && (summaryOf(c.id) || flowOf(c.id)));

  const lines = [
    `Transit counts are official daily vessel counts, which trail by about a week. ${snapshotLine(input.fetchedAt)}`.trim(),
  ];
  if (measured.length) {
    lines.push(`Oil-flow estimates mark ${disrupted.length} of ${measured.length} measured chokepoints disrupted${disrupted.length ? `: ${disrupted.map((c) => c.name).join(', ')}` : ''}.`);
  }
  if (named.length) lines.push('Chokepoints the question names:', ...named.map((c) => chokepointLine(c.name, summaryOf(c.id), flowOf(c.id))));
  if (flagged.length) lines.push(named.length ? 'Other chokepoints disrupted or at critical risk:' : 'Disrupted or at critical risk:', ...flagged.slice(0, named.length ? 4 : 8).map((c) => chokepointLine(c.name, summaryOf(c.id), flowOf(c.id))));
  if (quiet.length) lines.push(`Neither disrupted nor at critical risk: ${quiet.map((c) => c.name).join(', ')}.`);
  return lines.join('\n');
}

// ── Cyber threat indicators ──────────────────────────────────────────────────

// Indicators themselves (IPs, domains, URLs) are malicious infrastructure and
// stay out of the prompt: an answer the panel renders must not carry one.
export function buildCyberThreats(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.threats)) return null;
  const all = rows(data.threats);
  const codes = input.scope ? scopeCodes(input.scope) : null;
  const threats = codes ? all.filter((t) => codes.has(clean(t.country, 2).toUpperCase())) : all;
  const severity = (t: Row) => enumWord(t.severity, 'CRITICALITY_LEVEL_');
  const critical = threats.filter((t) => severity(t) === 'critical');

  const lines = [
    `Active indicators of compromise (malware hosts, command-and-control servers, phishing and malicious URLs): ${int(all.length)} worldwide. ${snapshotLine(input.fetchedAt)}`.trim(),
  ];
  if (codes) {
    lines.push(threats.length
      ? `Hosted in ${scopeLabel(input.scope!)}: ${int(threats.length)}.`
      : `None is hosted in ${scopeLabel(input.scope!)}.`);
    if (threats.length === 0) return lines.join('\n');
  }
  const mix = (pairs: Array<[string, number]>, cap: number) => pairs.slice(0, cap).map(([k, n]) => `${int(n)} ${k}`).join(', ');
  lines.push(`By severity: ${mix(countBy(threats, severity), 4)}.`);
  // Severity and type as two separate tallies left the model to guess which type was critical.
  const type = (t: Row) => enumWord(t.type, 'CYBER_THREAT_TYPE_');
  const typeSplit = (name: string, count: number) => {
    const levels = countBy(threats.filter((t) => type(t) === name), severity);
    if (levels.length === 0) return '';
    return ` (${levels.length === 1 && levels[0]![1] === count ? `all ${levels[0]![0]}` : mix(levels, 4)})`;
  };
  lines.push(`By type: ${countBy(threats, type).slice(0, 5).map(([k, n]) => `${int(n)} ${k}${typeSplit(k, n)}`).join(', ')}.`);
  const hosts = countBy(critical.filter((t) => clean(t.country, 2)), (t) => countryName(t.country));
  if (hosts.length) lines.push(`Critical-severity indicators by hosting country: ${mix(hosts.map(([k, n]) => [`in ${k}`, n]), 8)}.`);
  // A family name is one or two words; the feed also files network notes there.
  const families = countBy(threats, (t) => {
    const family = clean(t.malwareFamily, 30);
    return /^[\p{L}\p{N}][\p{L}\p{N} ._-]{1,28}$/u.test(family) && !family.includes('=') ? family : '';
  });
  // "206 Cobaltstrike" under a "families" heading was read as 206 families.
  if (families.length) lines.push(`Indicators tied to a named malware family: ${families.slice(0, 6).map(([k, n]) => `${k} on ${int(n)}`).join(', ')}.`);
  const newest = Math.max(0, ...threats.map((t) => num(t.lastSeenAt) ?? 0));
  if (newest) lines.push(`Most recent sighting: ${utcMinute(newest)}.`);
  return lines.join('\n');
}

// ── Internet outages ─────────────────────────────────────────────────────────

/** `outages` is the outage list; `anomalies` and `ddos` are companions. Any of the three may be missing. */
export function buildInternetOutages(outages: unknown, anomalies: unknown, ddos: unknown, input: DatasetBuildInput): string | null {
  const hasOutages = isRow(outages) && Array.isArray(outages.outages);
  const hasAnomalies = isRow(anomalies) && Array.isArray(anomalies.anomalies);
  const hasDdos = isRow(ddos) && (Array.isArray(ddos.vector) || Array.isArray(ddos.topTargetLocations));
  if (!hasOutages && !hasAnomalies && !hasDdos) return null;

  const lines: string[] = [];
  if (hasOutages) {
    const all = rows(outages.outages).sort((a, b) => (num(b.detectedAt) ?? 0) - (num(a.detectedAt) ?? 0));
    const ongoing = (o: Row) => (num(o.endedAt) ?? 0) === 0 || num(o.endedAt)! > input.nowMs;
    const listed = input.scope ? all.filter((o) => textInScope(input.scope!, `${clean(o.country, 60)} ${clean(o.title, 120)}`)) : all;

    lines.push(
      `Confirmed internet outages in the past 28 days: ${all.length}; ongoing now: ${all.filter(ongoing).length || 'none'}. ${snapshotLine(input.fetchedAt)}`.trim(),
    );
    if (input.scope && listed.length === 0) lines.push(`None of them is in ${scopeLabel(input.scope)}.`);
    for (const o of listed.slice(0, 6)) {
      const ended = num(o.endedAt);
      const cause = enumWord(o.cause, '');
      lines.push(`- ${clean(o.country, 50) || clean(o.title, 80)}: ${enumWord(o.severity, 'OUTAGE_SEVERITY_')} ${enumWord(o.outageType, '')} outage`.replace(/\s+/g, ' ')
        + `${cause ? `, cause ${cause}` : ''}, began ${utcMinute(num(o.detectedAt))}, ${ongoing(o) ? 'ongoing' : `ended ${utcMinute(ended)}`}`
        + `${clean(o.description, 160) ? `. ${clean(o.description, 160)}` : ''}`);
    }
  }
  if (hasAnomalies) {
    const list = rows(anomalies.anomalies);
    const live = list.filter((a) => (num(a.endDate) ?? 0) === 0);
    const where = [...new Set(list.map((a) => clean(a.locationName, 40) || clean(a.asnName, 40)).filter(Boolean))].slice(0, 6);
    lines.push(`Traffic anomalies in the past week: ${list.length}; still open: ${live.length || 'none'}${where.length ? `. Networks and locations: ${where.join(', ')}` : ''}.`);
  }
  if (hasDdos && !input.scope) {
    const top = (list: unknown, name: string) => rows(list).slice(0, 3)
      .flatMap((r) => (clean(r[name], 40) && num(r.percentage) !== null ? [`${clean(r[name], 40)} ${num(r.percentage)!.toFixed(0)}%`] : []));
    const vectors = top(ddos.vector, 'label');
    const targets = top(ddos.topTargetLocations, 'countryName');
    if (vectors.length || targets.length) {
      lines.push(`DDoS attacks over the past 7 days${vectors.length ? `, top vectors: ${vectors.join(', ')}` : ''}${targets.length ? `; most-targeted countries: ${targets.join(', ')}` : ''}.`);
    }
  } else if (hasDdos && input.scope) {
    // The ranking is short: a named place either holds a rank in it or is outside it.
    const ranked = rows(ddos.topTargetLocations);
    const codes = scopeCodes(input.scope);
    const mine = ranked.flatMap((r, i) => (codes.has(clean(r.countryCode, 2).toUpperCase()) && num(r.percentage) !== null
      ? [`${clean(r.countryName, 40) || countryName(r.countryCode)} ${num(r.percentage)!.toFixed(1)}% (rank ${i + 1})`] : []));
    if (mine.length) lines.push(`DDoS attacks over the past 7 days, share aimed at ${scopeLabel(input.scope)}: ${mine.join(', ')}.`);
    else if (ranked.length) lines.push(`DDoS attacks over the past 7 days: ${scopeLabel(input.scope)} is not among the ${ranked.length} most-targeted countries.`);
  }
  return lines.length ? lines.join('\n') : null;
}

// ── Sanctions ────────────────────────────────────────────────────────────────

const SANCTIONS_LISTS: Readonly<Record<string, string>> = {
  SDN: 'US OFAC SDN list',
  CONSOLIDATED: 'US OFAC consolidated list',
  'sema-ca': 'Canada sanctions list',
  'CSL-EL': 'US Entity List',
  'CSL-DPL': 'US Denied Persons List',
  'CSL-UVL': 'US Unverified List',
  'CSL-MEU': 'US Military End-User List',
  'CSL-DTC': 'US arms-export debarred list',
  'CSL-ACN': 'US sanctions-evaders list',
  'US-1260H': 'US Chinese military companies list',
  'US-889': 'US Section 889 list',
  'US-FCC': 'US FCC Covered List',
  'US-UFLPA': 'US forced-labor entity list',
};

const SANCTIONS_WINDOW_DAYS = 7;

function listName(id: unknown): string {
  const key = typeof id === 'string' ? id : '';
  return SANCTIONS_LISTS[key] ?? (clean(key, 30) || 'unnamed list');
}

/** `changes` is the designation change log; `pressure` the standing totals. Either may be missing. */
export function buildSanctions(changes: unknown, pressure: unknown, input: DatasetBuildInput): string | null {
  const log = isRow(changes) && Array.isArray(changes.events) ? changes : null;
  const totals = isRow(pressure) ? pressure : null;
  if (!log && !totals) return null;
  const codes = input.scope ? scopeCodes(input.scope) : null;
  const lines: string[] = [];

  if (log) {
    // The window ends at the log's own snapshot, the definition the MCP tool uses.
    const snapshotAt = num(log.fetchedAt) ?? input.nowMs;
    const since = snapshotAt - SANCTIONS_WINDOW_DAYS * DAY_MS;
    // A designation concerns a place it is filed under or whose program names
    // it ("IRAN-EO13902" on an entity based in the UAE).
    const concerns = (e: Row) => (Array.isArray(e.cc) && e.cc.some((c) => codes!.has(String(c).toUpperCase())))
      || (Array.isArray(e.pr) && textInScope(input.scope!, e.pr.map((p) => clean(p, 40).replace(/[^\p{L}]+/gu, ' ')).join(' ')));
    const recent = rows(log.events).filter((e) => (num(e.at) ?? 0) >= since && (!codes || concerns(e)));
    const where = codes ? ` naming ${scopeLabel(input.scope!)}` : '';
    lines.push(`List changes detected in the ${SANCTIONS_WINDOW_DAYS} days to ${utcMinute(snapshotAt)}${where}: ${recent.length || 'none'}.`);
    if (recent.length) {
      lines.push(`By list: ${countBy(recent, (e) => `${listName(e.list)} ${clean(e.op, 10)}`).slice(0, 8).map(([k, n]) => `${k} ${n}`).join('; ')}.`);
      // A list's own effective date is the news; one detection run can also
      // re-file years-old entries, which sort last.
      const newestFirst = [...recent].sort((a, b) => (num(b.effectiveAt) ?? 0) - (num(a.effectiveAt) ?? 0) || (num(b.at) ?? 0) - (num(a.at) ?? 0));
      const perList = new Map<string, number>();
      const shown = newestFirst.filter((e) => {
        const key = `${e.list} ${e.op}`;
        perList.set(key, (perList.get(key) ?? 0) + 1);
        return perList.get(key)! <= 2;
      }).slice(0, 8);
      lines.push('Most recent by effective date:');
      for (const e of shown) {
        const countries = Array.isArray(e.cc) ? e.cc.map(countryName).filter(Boolean).slice(0, 3).join(', ') : '';
        const programs = Array.isArray(e.pr) ? e.pr.map((p) => clean(p, 24)).filter(Boolean).slice(0, 2).join(', ') : '';
        const effective = num(e.effectiveAt);
        lines.push(`- ${clean(e.op, 10) || 'changed'}, ${listName(e.list)}: ${clean(e.name, 60) || 'unnamed entry'}`
          + `${countries ? ` (${countries})` : ''}${programs ? `, program ${programs}` : ''}`
          + `${effective ? `, effective ${utcDay(effective)}` : ''}, detected ${utcDay(num(e.at))}`);
      }
    }
    const gaps = rows(log.gaps).filter((g) => (num(g.to) ?? 0) >= since && ['unavailable', 'held'].includes(clean(g.reason, 24)));
    if (gaps.length) lines.push(`Change detection was interrupted in that window for: ${[...new Set(gaps.map((g) => listName(g.list)))].join(', ')}.`);
  }
  if (totals) {
    const total = num(totals.totalCount);
    const fresh = num(totals.newEntryCount);
    // Without the change log, a "new since the previous snapshot: 0" here was
    // read as "no new sanctions this week" in a real answer.
    if (total !== null) lines.push(`Standing designations tracked: ${int(total)}${fresh !== null && log ? `; new since the previous snapshot: ${int(fresh)}` : ''}.`);
    const countries = rows(totals.countries).filter((c) => !codes || codes.has(clean(c.countryCode, 2).toUpperCase()));
    const listed = countries.slice(0, 5).flatMap((c) => (num(c.entryCount) !== null
      ? [`${clean(c.countryName, 40) || countryName(c.countryCode)} ${int(num(c.entryCount)!)}`] : []));
    if (listed.length) lines.push(`${codes ? 'Designations' : 'Most-designated countries'}: ${listed.join(', ')}.`);
  }
  return lines.length ? lines.join('\n') : null;
}

// ── Displacement ─────────────────────────────────────────────────────────────

const ISO3_CODES = new Set(Object.values(ISO2_TO_ISO3));

function displacementLine(c: Row): string {
  const part = (label: string, v: unknown) => ((num(v) ?? 0) > 0 ? [`${int(num(v)!)} ${label}`] : []);
  // The published total counts stateless people too: the label and the parts say so.
  const stateless = part('stateless', c.stateless);
  const from = [...part('internally displaced', c.idps), ...part('refugees abroad', c.refugees), ...part('asylum seekers abroad', c.asylumSeekers), ...stateless];
  const hosted = num(c.hostTotal) ?? 0;
  return `- ${clean(c.name, 50)}: ${int(num(c.totalDisplaced) ?? 0)} displaced${stateless.length ? ' or stateless' : ''} from the country${from.length ? ` (${from.join(', ')})` : ''}`
    + `${hosted > 0 ? `; it hosts ${int(hosted)} refugees and asylum seekers from elsewhere` : ''}`;
}

export function buildDisplacement(data: unknown, input: DatasetBuildInput): string | null {
  const summary = isRow(data) && isRow(data.summary) ? data.summary : null;
  if (!summary || !Array.isArray(summary.countries)) return null;
  const countries = rows(summary.countries);
  const year = num(summary.year);
  const totals = isRow(summary.globalTotals) ? summary.globalTotals : {};

  const stateless = num(totals.stateless) ?? 0;
  const lines = [
    `UN refugee-agency figures${year ? ` for ${year}` : ''}, the latest published. Worldwide: ${int(num(totals.total) ?? 0)} displaced${stateless > 0 ? ' or stateless' : ''} `
    + `(${int(num(totals.idps) ?? 0)} internally displaced, ${int(num(totals.refugees) ?? 0)} refugees, ${int(num(totals.asylumSeekers) ?? 0)} asylum seekers`
    + `${stateless > 0 ? `, ${int(stateless)} stateless` : ''}).`,
  ];
  const asked = input.scope?.countries ?? [];
  if (asked.length) {
    for (const country of asked) {
      const iso3 = ISO2_TO_ISO3[country.code];
      const row = countries.find((c) => c.code === iso3);
      if (!row) {
        lines.push(`- ${country.label}: no row in the dataset.`);
        continue;
      }
      lines.push(displacementLine(row));
      const flows = rows(summary.topFlows).filter((f) => f.originCode === iso3)
        .sort((a, b) => (num(b.refugees) ?? 0) - (num(a.refugees) ?? 0)).slice(0, 4)
        .map((f) => `${clean(f.asylumName, 40)} ${int(num(f.refugees) ?? 0)}`);
      if (flows.length) lines.push(`  Largest refugee flows from ${country.label}: ${flows.join(', ')}.`);
    }
  } else {
    const codes = input.scope ? new Set([...scopeCodes(input.scope)].map((c) => ISO2_TO_ISO3[c])) : null;
    // The dataset files stateless people under a "Stateless" origin, which is not a country.
    const top = countries.filter((c) => (codes ? codes.has(String(c.code)) : ISO3_CODES.has(String(c.code))))
      .sort((a, b) => (num(b.totalDisplaced) ?? 0) - (num(a.totalDisplaced) ?? 0)).slice(0, 6);
    lines.push(`Largest displaced populations by country of origin${input.scope ? ` in ${scopeLabel(input.scope)}` : ''}:`, ...top.map(displacementLine));
  }
  return lines.join('\n');
}

// ── Airport delays ───────────────────────────────────────────────────────────

const DELAY_SEVERITY_RANK: Record<string, number> = { severe: 4, major: 3, moderate: 2, minor: 1 };

export function buildAviationDelays(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.alerts)) return null;
  const all = rows(data.alerts);
  const severity = (a: Row) => enumWord(a.severity, 'FLIGHT_DELAY_SEVERITY_');
  // "unknown" means no source covers the airport: not a disruption.
  const disrupted = all.filter((a) => (DELAY_SEVERITY_RANK[severity(a)] ?? 0) > 0);
  const inScope = (a: Row) => !input.scope || textInScope(input.scope, `${clean(a.country, 40)} ${clean(a.city, 40)}`);
  const monitored = all.filter(inScope);
  const uncovered = monitored.filter((a) => severity(a) === 'unknown');
  const listed = disrupted.filter(inScope).sort((a, b) => DELAY_SEVERITY_RANK[severity(b)]! - DELAY_SEVERITY_RANK[severity(a)]!
    || (num(b.delayedFlightsPct) ?? 0) - (num(a.delayedFlightsPct) ?? 0)
    || (num(b.avgDelayMinutes) ?? 0) - (num(a.avgDelayMinutes) ?? 0));
  const updatedAt = Math.max(0, ...all.map((a) => num(a.updatedAt) ?? 0)) || input.fetchedAt;

  const lines = [
    `Airports monitored: ${all.length}; disrupted now: ${disrupted.length}`
    + `${disrupted.length ? ` (${countBy(disrupted, severity).sort((a, b) => DELAY_SEVERITY_RANK[b[0]]! - DELAY_SEVERITY_RANK[a[0]]!).map(([k, n]) => `${n} ${k}`).join(', ')})` : ''}`
    + `${!input.scope && uncovered.length ? `; delay coverage unavailable for ${uncovered.length}` : ''}. Updated ${utcMinute(updatedAt)}.`,
  ];
  if (input.scope) {
    const where = scopeLabel(input.scope);
    const codes = uncovered.map((a) => clean(a.iata, 4)).filter(Boolean).slice(0, 8).join(', ');
    // An airport no source covers is unknown: "not disrupted" would be a claim nobody measured.
    if (listed.length) lines.push(`Disrupted in ${where}: ${listed.length}.${uncovered.length ? ` Delay coverage is unavailable for ${uncovered.length} more (${codes}).` : ''}`);
    else if (monitored.length === 0) lines.push(`No airport in ${where} is monitored.`);
    else if (uncovered.length === monitored.length) lines.push(`Delay coverage is unavailable for the ${plural(monitored.length, 'monitored airport')} in ${where} (${codes}): ${monitored.length === 1 ? 'its' : 'their'} status is unknown, not normal.`);
    else if (uncovered.length) lines.push(`No covered airport in ${where} is disrupted. Delay coverage is unavailable for ${uncovered.length} of the ${monitored.length} monitored there (${codes}).`);
    else lines.push(`No monitored airport in ${where} is disrupted.`);
  } else if (listed.length) {
    lines.push('Worst first:');
  }
  for (const a of listed.slice(0, 10)) {
    const pct = num(a.delayedFlightsPct) ?? 0;
    const minutes = num(a.avgDelayMinutes) ?? 0;
    const cancelled = num(a.cancelledFlights) ?? 0;
    const detail = [
      pct > 0 ? `${Math.round(pct)}% of flights delayed` : '',
      minutes > 0 ? `average delay ${Math.round(minutes)} min` : '',
      cancelled > 0 ? `${int(cancelled)} cancelled` : '',
    ].filter(Boolean);
    const type = enumWord(a.delayType, 'FLIGHT_DELAY_TYPE_');
    lines.push(`- ${clean(a.iata, 4)} ${clean(a.name, 50)} (${clean(a.country, 30)}): ${severity(a)}${type && type !== 'general' ? `, ${type}` : ''}`
      + `${detail.length ? `, ${detail.join(', ')}` : clean(a.reason, 80) ? `, ${clean(a.reason, 80)}` : ''}`);
  }
  return lines.join('\n');
}

// ── Focal points and converging signals ──────────────────────────────────────

const m49 = (id: string): string[] => unM49RegionCountries(id) ?? [];

/**
 * Member countries of the sub-region theaters `seed-cross-source-signals.mjs`
 * files signals under. The place parser reads these names as their parent
 * ("Eastern Europe" as all of Europe, "North Africa" as all of Africa) or not
 * at all ("Levant"), so they are listed. Eastern Europe is the UN sub-region
 * plus the Baltic states, whose military theater the seeder files there.
 * Sudan is filed under Sub-Saharan Africa.
 */
const THEATER_MEMBERS: Record<string, readonly string[]> = {
  'eastern europe': [...m49('eastern-europe'), 'EE', 'LT', 'LV'],
  'north africa': m49('northern-africa').filter((code) => code !== 'SD'),
  'southeast asia': m49('south-eastern-asia'),
  'north america': ['BM', 'CA', 'MX', 'US'],
  levant: ['IL', 'JO', 'LB', 'PS', 'SY'],
  'persian gulf': ['AE', 'BH', 'IQ', 'IR', 'KW', 'OM', 'QA', 'SA'],
  'red sea': ['DJ', 'EG', 'ER', 'SA', 'SD', 'SO', 'YE'],
};

/**
 * ISO2 codes a signal's theater covers. Outside the listed sub-regions a
 * theater is a region name or free text from the source ("Middle East",
 * "Mexico", an earthquake's place line): a country it names counts, a region
 * counts only when the whole name is that region.
 */
function theaterCodes(theater: string): Set<string> {
  const key = theater.toLowerCase();
  const listed = THEATER_MEMBERS[key];
  if (listed) return new Set(listed);
  // "Western Europe" is the seeder's name for its whole Europe region: weather
  // and displacement signals from any European country are filed there,
  // Ukraine's and Russia's included, so it overlaps Eastern Europe.
  const scope = resolveGeoScope(key === 'western europe' ? 'Europe' : theater);
  const wholeName = scope.residualQuery.trim() === '';
  return scopeCodes({ ...scope, regions: wholeName ? scope.regions : [] });
}

/** `insights` is the news story ranking; `signals` the cross-source escalation signals. Either may be missing. */
export function buildFocalPoints(insights: unknown, signals: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(insights) && !isRow(signals)) return null;
  const index = getEntityIndex();
  const mapping = crossSourceSignalsToSignalSummary(signals, index);
  let points = new FocalPointCore(index).analyze(insightsToFocalClusters(insights), mapping.summary).focalPoints;
  // Narrowed before the list is cut, so a point below the global top six
  // still reaches the answer. A named country keeps the entities the registry
  // relates to it, as the MCP tool does; a named region keeps its member
  // countries only, because relations across 20 to 50 members reach most of
  // the world (Russia and Ukraine under "the Middle East").
  const codes = input.scope ? scopeCodes(input.scope) : null;
  if (input.scope) {
    const members = new Set(input.scope.regions.flatMap((r) => r.members.map((m) => m.code)));
    const concerned = new Set([
      ...input.scope.countries.flatMap((c) => filterFocalPointsByCountry(points, c.code, index)),
      ...points.filter((p) => members.has(p.entityId.toUpperCase())),
    ]);
    points = points.filter((p) => concerned.has(p));
  }

  const lines = [
    `Focal points are the entities where news coverage and live map signals converge, scored 0 to 100. ${snapshotLine(isRow(signals) ? num(signals.evaluatedAt) : input.fetchedAt)}`.trim(),
  ];
  if (points.length === 0) lines.push(input.scope ? `No focal point concerns ${scopeLabel(input.scope)} right now.` : 'No focal point is active right now.');
  for (const p of points.slice(0, 6)) {
    const headline = clean(p.topHeadlines[0]?.title, 110);
    const signalText = p.signalDescriptions.map((s) => clean(s, 40)).filter(Boolean).slice(0, 4).join(', ');
    lines.push(`- ${clean(p.displayName, 40)} (${clean(p.entityType, 12)}): score ${Math.round(p.focalScore)}, ${p.urgency}; ${plural(p.newsMentions, 'news story', 'news stories')}`
      + `${p.signalCount ? `; ${plural(p.signalCount, 'map signal')}${signalText ? ` (${signalText})` : ''}` : '; no map signal'}`
      + `${headline ? `; lead story: ${headline}` : ''}`);
  }
  const covers = (theater: unknown) => !codes || [...theaterCodes(clean(theater, 40))].some((code) => codes.has(code));
  const composites = rows(isRow(signals) ? signals.signals : null)
    .filter((s) => s.type === 'CROSS_SOURCE_SIGNAL_TYPE_COMPOSITE_ESCALATION' && covers(s.theater))
    .sort((a, b) => (num(b.severityScore) ?? 0) - (num(a.severityScore) ?? 0));
  if (composites.length) {
    lines.push('Regions where several signal types fire together:');
    for (const s of composites.slice(0, 4)) {
      const types = Array.isArray(s.contributingTypes) ? [...new Set(s.contributingTypes.map((t) => clean(t, 30)).filter(Boolean))].slice(0, 6).join(', ') : '';
      lines.push(`- ${clean(s.theater, 40)}: ${enumWord(s.severity, 'CROSS_SOURCE_SIGNAL_SEVERITY_')}, ${plural(num(s.signalCount) ?? 0, 'signal')}${types ? ` (${types})` : ''}`);
    }
  }
  return lines.join('\n');
}

// ── US macro series ──────────────────────────────────────────────────────────

interface MacroSeries { id: string; name: string; unit: 'percent' | 'index' | 'points' | 'usd-bn' }

export const MACRO_SERIES: readonly MacroSeries[] = [
  { id: 'FEDFUNDS', name: 'Federal funds effective rate', unit: 'percent' },
  { id: 'CPIAUCSL', name: 'Consumer price index, all urban consumers', unit: 'index' },
  { id: 'UNRATE', name: 'Unemployment rate', unit: 'percent' },
  { id: 'DGS10', name: '10-year Treasury yield', unit: 'percent' },
  { id: 'T10Y2Y', name: '10-year minus 2-year Treasury spread', unit: 'points' },
  { id: 'GDP', name: 'Gross domestic product, annualized', unit: 'usd-bn' },
];

export function macroSeriesKey(id: string): string {
  return `economic:fred:v1:${id}:0`;
}

function macroValue(series: MacroSeries, value: number): string {
  if (series.unit === 'percent') return `${value.toFixed(2)}%`;
  if (series.unit === 'points') return `${value.toFixed(2)} percentage points`;
  if (series.unit === 'usd-bn') return `$${int(value)} billion`;
  return value.toFixed(3);
}

function macroLine(series: MacroSeries, payload: unknown): string | null {
  const data = isRow(payload) && isRow(payload.series) ? payload.series : null;
  const observations = rows(data?.observations)
    .flatMap((o) => (num(o.value) !== null && /^\d{4}-\d{2}-\d{2}$/.test(String(o.date)) ? [{ date: String(o.date), value: num(o.value)! }] : []));
  const latest = observations[observations.length - 1];
  if (!latest) return null;
  const monthly = clean(data?.frequency, 12).toLowerCase() === 'monthly';
  const period = (date: string) => (monthly ? date.slice(0, 7) : date);
  const prior = observations[observations.length - 2];
  const parts = [`${macroValue(series, latest.value)} (${period(latest.date)})`];
  if (prior) parts.push(`previous ${macroValue(series, prior.value)} (${period(prior.date)})`);
  if (series.unit === 'index') {
    // The annual rate needs the same month a year earlier. A month the
    // publisher skipped (October 2025) leaves the latest reading without one,
    // so the rate comes from the newest month that has its pair.
    const yearEarlier = (date: string) => `${Number(date.slice(0, 4)) - 1}${date.slice(4)}`;
    const annual = (o: { date: string; value: number }) => {
      const base = observations.find((b) => b.date === yearEarlier(o.date));
      return base && base.value > 0 ? `${(((o.value / base.value) - 1) * 100).toFixed(1)}%` : null;
    };
    const paired = [...observations].reverse().find((o) => annual(o) !== null);
    if (paired === latest) {
      parts.push(`${annual(latest)} above a year earlier, which is the annual inflation rate`);
    } else if (paired) {
      parts.push(`no observation was published for ${period(yearEarlier(latest.date))}, so the newest annual inflation rate is for ${period(paired.date)}: ${annual(paired)} above a year earlier`);
    } else {
      parts.push('no observation a year earlier is in the series, so no annual rate can be given');
    }
  }
  return `- ${series.name}: ${parts.join('; ')}`;
}

/** `payloads` holds one series payload per MACRO_SERIES entry, in order. */
export function buildMacroSeries(payloads: readonly unknown[], _input: DatasetBuildInput): string | null {
  const lines = MACRO_SERIES.flatMap((series, i) => macroLine(series, payloads[i]) ?? []);
  if (lines.length === 0) return null;
  return ['United States series, latest published observation of each:', ...lines].join('\n');
}

// ── Disease outbreaks ────────────────────────────────────────────────────────

const OUTBREAK_RANK: Record<string, number> = { alert: 3, warning: 2, watch: 1 };

export function buildDiseaseOutbreaks(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.outbreaks)) return null;
  const all = rows(data.outbreaks);
  const codes = input.scope ? scopeCodes(input.scope) : null;
  const level = (o: Row) => clean(o.alertLevel, 12).toLowerCase();
  const listed = (codes ? all.filter((o) => codes.has(clean(o.countryCode, 2).toUpperCase())) : all)
    .sort((a, b) => (OUTBREAK_RANK[level(b)] ?? 0) - (OUTBREAK_RANK[level(a)] ?? 0) || (num(b.publishedAt) ?? 0) - (num(a.publishedAt) ?? 0));

  const lines = [
    `Disease outbreak reports tracked: ${all.length}${all.length ? ` (${countBy(all, level).map(([k, n]) => `${n} ${k}`).join(', ')})` : ''}. ${snapshotLine(num(data.fetchedAt) ?? input.fetchedAt)}`.trim(),
  ];
  if (codes && listed.length === 0) lines.push(`None is in ${scopeLabel(input.scope!)}.`);
  for (const o of listed.slice(0, 8)) {
    const cases = num(o.cases) ?? 0;
    lines.push(`- ${clean(o.disease, 50) || 'Unnamed disease'}, ${clean(o.location, 50) || countryName(o.countryCode)}: ${level(o) || 'unrated'}`
      + `${cases > 0 ? `, ${int(cases)} cases` : ''}, reported ${utcDay(num(o.publishedAt))}`
      + `${clean(o.summary, 130) ? `. ${clean(o.summary, 130)}` : ''}`);
  }
  return lines.join('\n');
}

// ── Armed conflict events (UCDP) ─────────────────────────────────────────────

interface CountryMonthEntry {
  month: string;
  events: number;
  deaths: number;
}

function ucdpCountryIso2(name: string): string | null {
  const direct = normalizeCountryToIso2(name);
  if (direct) return direct;
  const stripped = name.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  return stripped && stripped !== name ? normalizeCountryToIso2(stripped) : null;
}

function parseCountryMonths(raw: unknown): Map<string, { name: string; iso2: string | null; months: CountryMonthEntry[] }> {
  const out = new Map<string, { name: string; iso2: string | null; months: CountryMonthEntry[] }>();
  if (!isRow(raw)) return out;
  for (const [country, rawRows] of Object.entries(raw)) {
    if (!Array.isArray(rawRows)) continue;
    const months: CountryMonthEntry[] = [];
    for (const tuple of rawRows) {
      if (!Array.isArray(tuple) || tuple.length < 3) continue;
      const month = typeof tuple[0] === 'string' && /^\d{4}-\d{2}$/.test(tuple[0]) ? tuple[0] : '';
      const events = num(tuple[1]);
      const deaths = num(tuple[2]);
      if (!month || events === null || deaths === null) continue;
      months.push({ month, events, deaths });
    }
    if (months.length) {
      months.sort((a, b) => b.month.localeCompare(a.month));
      out.set(country, { name: country, iso2: ucdpCountryIso2(country), months });
    }
  }
  return out;
}

const UCDP_PALESTINE_LOCATION_RE = /\b(?:gaza|west bank|rafah|khan you?nis|jabalia|deir al[- ]balah|nuseirat|beit lahia|beit hanoun|jenin|nablus|ramallah|hebron|tulkarm|qalqilya|bethlehem|jericho)\b/i;

function ucdpSampleEventIso2(e: Row): string | null {
  const adm1 = clean(e.adm_1, 60).toLowerCase();
  if (adm1 === 'gaza strip' || adm1 === 'west bank') return 'PS';
  const country = clean(e.country, 60);
  const iso = country ? ucdpCountryIso2(country) : null;
  if (iso === 'IL' && UCDP_PALESTINE_LOCATION_RE.test(clean(e.locationName, 120))) return 'PS';
  return iso;
}

function ucdpEventLine(e: Row): string {
  const deaths = num(e.deathsBest) ?? 0;
  const place = clean(e.locationName, 50) || clean(e.country, 40) || 'location unknown';
  const sides = [clean(e.sideA, 35), clean(e.sideB, 35)].filter(Boolean).join(' vs ');
  return `- ${utcDay(num(e.dateStart))}, ${place}: ${plural(deaths, 'death')}${sides ? ` (${sides})` : ''}`;
}

const MONTH_NAME_TO_NUM: Record<string, string> = {
  jan: '01', january: '01', feb: '02', february: '02', mar: '03', march: '03',
  apr: '04', april: '04', may: '05', jun: '06', june: '06', jul: '07', july: '07',
  aug: '08', august: '08', sep: '09', sept: '09', september: '09',
  oct: '10', october: '10', nov: '11', november: '11', dec: '12', december: '12',
};

function extractRequestedMonths(text: string): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  const remaining = text.replace(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(20\d{2})\b/gi,
    (_, monthName: string, year: string) => {
      const mm = MONTH_NAME_TO_NUM[monthName.toLowerCase()];
      if (mm) out.add(`${year}-${mm}`);
      return ' ';
    },
  );
  for (const m of remaining.matchAll(/\b(20\d{2})[-\s](0[1-9]|1[0-2])\b/g)) {
    out.add(`${m[1]}-${m[2]}`);
  }
  return out;
}

function selectConflictMonths(months: CountryMonthEntry[], maxMonths: number, requested: Set<string>): CountryMonthEntry[] {
  if (months.length <= maxMonths || requested.size === 0) return months.slice(0, maxMonths);
  const picked = new Map<string, CountryMonthEntry>();
  for (const m of months) {
    if (picked.size >= maxMonths) break;
    if (requested.has(m.month)) picked.set(m.month, m);
  }
  for (const m of months) {
    if (picked.size >= maxMonths) break;
    if (!picked.has(m.month)) picked.set(m.month, m);
  }
  return [...picked.values()].sort((a, b) => b.month.localeCompare(a.month));
}

function appendHighestFatalityCountries(
  lines: string[],
  entries: Array<{ name: string; months: CountryMonthEntry[] }>,
  newestMonth: string,
  label: string,
): void {
  const ranked = entries.map((entry) => {
    const newest = newestMonth ? entry.months.find((m) => m.month === newestMonth) : undefined;
    const winDeaths = entry.months.reduce((s, m) => s + m.deaths, 0);
    const winEvents = entry.months.reduce((s, m) => s + m.events, 0);
    return {
      name: clean(entry.name, 50),
      newestDeaths: newest?.deaths ?? 0,
      newestEvents: newest?.events ?? 0,
      winDeaths,
      winEvents,
    };
  }).sort((a, b) => (b.newestDeaths - a.newestDeaths) || (b.winDeaths - a.winDeaths)).slice(0, 6);

  if (!ranked.length) return;
  lines.push(`Highest-fatality countries${newestMonth ? ` in ${newestMonth}` : ''}${label ? ` (${label})` : ''}:`);
  for (const r of ranked) {
    lines.push(
      `- ${r.name}: ${newestMonth ? `${plural(r.newestDeaths, 'death')} (${plural(r.newestEvents, 'event')}) in ${newestMonth}; ` : ''}`
      + `${int(r.winDeaths)} deaths (${int(r.winEvents)} events) in window`,
    );
  }
}

function ucdpWindowCoverageNote(win: Row | null, startDay: string): string {
  const notes: string[] = [];
  if (startDay && !startDay.endsWith('-01')) {
    notes.push(`${startDay.slice(0, 7)} is partial (window starts ${startDay})`);
  }
  const gapMonths = Array.isArray(win?.gapMonths)
    ? win.gapMonths.filter((m): m is string => typeof m === 'string' && /^\d{4}-\d{2}$/.test(m))
    : [];
  const upstreamGaps = Array.isArray(win?.upstreamGapMonths)
    ? win.upstreamGapMonths.filter((m): m is string => typeof m === 'string' && /^\d{4}-\d{2}$/.test(m))
    : [];
  if (win?.complete === false) {
    notes.push(gapMonths.length ? `window incomplete (missing months: ${gapMonths.join(', ')})` : 'window incomplete');
  } else if (gapMonths.length) {
    notes.push(`missing months: ${gapMonths.join(', ')}`);
  }
  if (upstreamGaps.length) {
    notes.push(`upstream gap months: ${upstreamGaps.join(', ')}`);
  }
  return notes.length ? ` Coverage notes: ${notes.join('; ')}.` : '';
}

export function buildConflictEvents(monthlyData: unknown, bootstrapData: unknown, input: DatasetBuildInput): string | null {
  const monthly = isRow(monthlyData) && isRow(monthlyData.countryMonths) ? monthlyData : null;
  const bootstrap = isRow(bootstrapData) && Array.isArray(bootstrapData.events) ? bootstrapData : null;
  if (!monthly && !bootstrap) return null;

  const countries = monthly ? parseCountryMonths(monthly.countryMonths) : new Map<string, { name: string; iso2: string | null; months: CountryMonthEntry[] }>();
  const win = isRow(monthly?.window) ? monthly.window : (isRow(bootstrap?.window) ? bootstrap.window : null);
  const startMs = num(win?.startMs);
  const startDay = startMs && startMs > 0 ? utcDay(startMs) : '';
  const endMs = num(win?.endMs);
  const endDay = endMs && endMs > 0 ? utcDay(endMs) : '';

  let newestMonth = typeof monthly?.newestMonth === 'string' && /^\d{4}-\d{2}$/.test(monthly.newestMonth)
    ? monthly.newestMonth
    : (endDay ? endDay.slice(0, 7) : '');
  if (!newestMonth) {
    for (const entry of countries.values()) {
      const top = entry.months[0]?.month ?? '';
      if (top > newestMonth) newestMonth = top;
    }
  }

  const sampleEvents = bootstrap ? rows(bootstrap.events) : [];
  const lines: string[] = [];

  if (monthly && countries.size > 0) {
    const span = startDay && endDay
      ? ` (${startDay} to ${endDay})`
      : (endDay ? ` (latest event ${endDay})` : '');
    const coverageNote = ucdpWindowCoverageNote(win, startDay);
    const incompleteWindow = win?.complete === false;
    lines.push(
      `UCDP armed conflict totals${newestMonth ? ` through ${newestMonth}` : ''}${span}. `
      + `${newestMonth ? `Newest month UCDP has published: ${newestMonth} ` : ''}(UCDP GED candidate releases lag roughly one month behind real time; deaths are UCDP best estimates).${coverageNote}`,
    );

    const asked = input.scope?.countries ?? [];
    const askedRegions = input.scope?.regions ?? [];
    const fromQuestion = extractRequestedMonths(input.question);
    const requestedMonths = fromQuestion.size > 0
      ? fromQuestion
      : extractRequestedMonths(input.scope?.residualQuery ?? '');
    const startMonth = startDay ? startDay.slice(0, 7) : '';
    const gapMonthSet = new Set<string>([
      ...(Array.isArray(win?.gapMonths) ? win.gapMonths.filter((m): m is string => typeof m === 'string' && /^\d{4}-\d{2}$/.test(m)) : []),
      ...(Array.isArray(win?.upstreamGapMonths) ? win.upstreamGapMonths.filter((m): m is string => typeof m === 'string' && /^\d{4}-\d{2}$/.test(m)) : []),
    ]);
    const inWindowRequested = [...requestedMonths]
      .filter((m) => (!newestMonth || m <= newestMonth) && (!startMonth || m >= startMonth))
      .sort((a, b) => b.localeCompare(a));
    const requestedGapMonth = inWindowRequested.length > 0 && inWindowRequested.every((m) => gapMonthSet.has(m))
      ? inWindowRequested[0]!
      : '';
    const rankMonth = inWindowRequested.find((m) => !gapMonthSet.has(m)) ?? newestMonth;
    if (asked.length || askedRegions.length) {
      const placeCount = asked.length + askedRegions.length;
      const maxMonths = placeCount <= 1 ? 13 : placeCount === 2 ? 10 : placeCount === 3 ? 6 : 4;
      const sampleBlocks: string[] = [];
      for (const country of asked) {
        const merged = new Map<string, { events: number; deaths: number }>();
        const singleScope: GeoScope = { countries: [country], regions: [], residualQuery: '' };
        for (const entry of countries.values()) {
          const matches = entry.iso2 !== null
            ? entry.iso2 === country.code
            : textInScope(singleScope, entry.name);
          if (!matches) continue;
          for (const m of entry.months) {
            const cur = merged.get(m.month) ?? { events: 0, deaths: 0 };
            cur.events += m.events;
            cur.deaths += m.deaths;
            merged.set(m.month, cur);
          }
        }
        const months = [...merged.entries()]
          .map(([month, v]) => ({ month, ...v }))
          .sort((a, b) => b.month.localeCompare(a.month));
        if (!months.length) {
          lines.push(
            `- ${country.label}: no UCDP conflict events recorded in the window${newestMonth ? ` through ${newestMonth}` : ''}`
            + `${incompleteWindow ? ' (window incomplete — absence may reflect missing coverage)' : ''}.`,
          );
          continue;
        }
        const totalDeaths = months.reduce((s, m) => s + m.deaths, 0);
        const totalEvents = months.reduce((s, m) => s + m.events, 0);
        const series = selectConflictMonths(months, maxMonths, requestedMonths)
          .map((m) => `${m.month}: ${int(m.deaths)} deaths (${int(m.events)} events)`)
          .join('; ');
        lines.push(`- ${country.label} (${plural(totalDeaths, 'death')}, ${plural(totalEvents, 'event')} in window): ${series}.`);

        if (sampleEvents.length) {
          const matching = sampleEvents.filter((e) => {
            const iso = ucdpSampleEventIso2(e);
            if (iso !== null) return iso === country.code;
            return textInScope(singleScope, clean(e.country, 60));
          }).slice(0, 2);
          if (matching.length) {
            sampleBlocks.push(
              `  Recent sample events in ${country.label} (sample only, not a complete total):`,
              ...matching.map((e) => `  ${ucdpEventLine(e)}`),
            );
          }
        }
      }
      for (const region of askedRegions) {
        const regionCodes = new Set(region.members.map((m) => m.code));
        const regionScope: GeoScope = { countries: [], regions: [region], residualQuery: '' };
        const merged = new Map<string, { events: number; deaths: number }>();
        const regionEntries: Array<{ name: string; months: CountryMonthEntry[] }> = [];
        for (const entry of countries.values()) {
          const matches = entry.iso2 !== null
            ? regionCodes.has(entry.iso2)
            : textInScope(regionScope, entry.name);
          if (!matches) continue;
          regionEntries.push(entry);
          for (const m of entry.months) {
            const cur = merged.get(m.month) ?? { events: 0, deaths: 0 };
            cur.events += m.events;
            cur.deaths += m.deaths;
            merged.set(m.month, cur);
          }
        }
        const months = [...merged.entries()]
          .map(([month, v]) => ({ month, ...v }))
          .sort((a, b) => b.month.localeCompare(a.month));
        if (!months.length) {
          lines.push(
            `- ${region.label}: no UCDP conflict events recorded in the window${newestMonth ? ` through ${newestMonth}` : ''}`
            + `${incompleteWindow ? ' (window incomplete — absence may reflect missing coverage)' : ''}.`,
          );
          continue;
        }
        const totalDeaths = months.reduce((s, m) => s + m.deaths, 0);
        const totalEvents = months.reduce((s, m) => s + m.events, 0);
        const series = selectConflictMonths(months, maxMonths, requestedMonths)
          .map((m) => `${m.month}: ${int(m.deaths)} deaths (${int(m.events)} events)`)
          .join('; ');
        lines.push(`- ${region.label} (${plural(totalDeaths, 'death')}, ${plural(totalEvents, 'event')} in window): ${series}.`);
        if (asked.length === 0 && askedRegions.length === 1) {
          if (requestedGapMonth) {
            lines.push(`Highest-fatality countries in ${requestedGapMonth} (${region.label}): unavailable (missing from UCDP window coverage).`);
          } else {
            appendHighestFatalityCountries(lines, regionEntries, rankMonth, region.label);
          }
        }
      }
      lines.push(...sampleBlocks);
    } else {
      const codes = input.scope ? scopeCodes(input.scope) : null;
      const inScope = [...countries.values()].filter((entry) => {
        if (!codes) return true;
        return entry.iso2 !== null
          ? codes.has(entry.iso2)
          : textInScope(input.scope!, entry.name);
      });

      const byMonth = new Map<string, { events: number; deaths: number }>();
      for (const entry of inScope) {
        for (const m of entry.months) {
          const cur = byMonth.get(m.month) ?? { events: 0, deaths: 0 };
          cur.events += m.events;
          cur.deaths += m.deaths;
          byMonth.set(m.month, cur);
        }
      }
      const allGlobalMonths: CountryMonthEntry[] = [...byMonth.entries()]
        .map(([month, v]) => ({ month, ...v }))
        .sort((a, b) => b.month.localeCompare(a.month));
      const globalMonths = selectConflictMonths(allGlobalMonths, 6, requestedMonths);
      if (globalMonths.length) {
        const series = globalMonths.map((m) => `${m.month}: ${int(m.deaths)} deaths (${int(m.events)} events)`).join('; ');
        lines.push(`Monthly totals${input.scope ? ` in ${scopeLabel(input.scope)}` : ' worldwide'}: ${series}.`);
      }

      if (requestedGapMonth) {
        lines.push(`Highest-fatality countries in ${requestedGapMonth}${input.scope ? ` (${scopeLabel(input.scope)})` : ''}: unavailable (missing from UCDP window coverage).`);
      } else {
        appendHighestFatalityCountries(lines, inScope, rankMonth, input.scope ? scopeLabel(input.scope) : '');
      }
    }
    return lines.join('\n');
  }

  // Fallback when only the compact bootstrap key loaded (country-months key
  // absent or failed). Never sum the 150-row sample into a country total.
  if (!bootstrap) return null;
  lines.push(
    `UCDP conflict event sample${endDay ? ` through ${endDay}` : ''}${newestMonth ? ` (newest published month ${newestMonth})` : ''}. `
    + 'Sample rows only — do not sum these into a country total.',
  );
  if (isRow(win?.months)) {
    const worldwide = Object.entries(win.months)
      .filter(([m, n]) => /^\d{4}-\d{2}$/.test(m) && num(n) !== null)
      .sort((a, b) => b[0].localeCompare(a[0]))
      .slice(0, 6)
      .map(([m, n]) => `${m}: ${int(num(n)!)} events`);
    if (worldwide.length) lines.push(`Worldwide events per month: ${worldwide.join('; ')}.`);
  }
  const filteredSamples = input.scope
    ? sampleEvents.filter((e) => {
        const iso = ucdpSampleEventIso2(e);
        if (iso !== null) return scopeCodes(input.scope!).has(iso);
        return textInScope(input.scope!, clean(e.country, 60));
      })
    : sampleEvents;
  if (filteredSamples.length) {
    lines.push('Sample events:', ...filteredSamples.slice(0, 4).map(ucdpEventLine));
  }
  return lines.join('\n');
}

// ── Catalog: routing phrases, keys, pointers ─────────────────────────────────

export interface DatasetRead {
  status: 'hit' | 'miss' | 'error';
  data: unknown;
  /** The seed envelope's publish time, when the payload carries one. */
  fetchedAt: number | null;
}

export type DatasetReader = (key: string) => Promise<DatasetRead>;

export type DatasetFailureInput = Pick<DatasetBuildInput, 'scope' | 'question'>;

/** One block: the payloads it reads and the section it renders from them. */
export interface DatasetBlockDefinition {
  id: string;
  label: string;
  title: string;
  /** Dashboard panels and map layers that show the dataset. */
  panels: readonly string[];
  layers: readonly string[];
  /**
   * One entry per payload `build` receives. An entry that is a list is read
   * in order and stops at the first key that exists, so a fallback costs a
   * second read only when the first key is missing.
   */
  keys: (nowMs: number) => ReadonlyArray<string | readonly string[]>;
  /**
   * What each payload carries, one name per `keys` entry, for a dataset read
   * from several keys: when one fails and the rest load, the section names it.
   */
  parts?: readonly string[];
  /**
   * Optional dataset-specific notice used when the block fails to load,
   * overriding `DEFAULT_DATASET_FAILURE_LINE`.
   */
  failureLine?: string | ((input: DatasetFailureInput) => string);
  build: (payloads: readonly unknown[], input: DatasetBuildInput) => string | null;
  /** Skip the block when the question's places make it beside the point. */
  applies?: (scope: GeoScope | null) => boolean;
}

export interface DatasetDefinition extends DatasetBlockDefinition {
  id: AnalystDatasetId;
  /**
   * Normalized whole phrases that route a question here. Closed lists: a bare
   * word with a common other sense ("fire", "strike", "delay") is left out.
   */
  phrases: readonly string[];
}

export const ANALYST_DATASETS: readonly DatasetDefinition[] = [
  {
    id: 'earthquakes',
    label: 'Quakes',
    title: 'Earthquakes',
    panels: [],
    layers: ['natural'],
    // "seismic", "tremors" and "aftershocks" stay out on their own: they are
    // as often a figure of speech ("a seismic shift for NATO") as a hazard.
    phrases: ['earthquake', 'earthquakes', 'quake', 'quakes', 'seismic activity', 'seismic event', 'seismic events', 'natural disaster', 'natural disasters'],
    keys: () => ['seismology:earthquakes:v1'],
    build: ([data], input) => buildEarthquakes(data, input),
  },
  {
    id: 'wildfires',
    label: 'Fires',
    title: 'Fire Detections',
    panels: ['satellite-fires'],
    layers: ['fires'],
    phrases: [
      'wildfire', 'wildfires', 'wild fire', 'wild fires', 'bushfire', 'bushfires', 'forest fire', 'forest fires',
      'brush fire', 'brush fires', 'fires burning', 'fire burning', 'active fires', 'biggest fires', 'largest fires',
      'fire detections', 'fire season', 'blaze', 'blazes', 'thermal anomalies', 'thermal hotspots',
    ],
    // The compact key the dashboard's fire layer reads. The canonical
    // wildfire:fires:v1 reaches 2-5 MB in fire season and has timed out the
    // 1.5 s read before; it is the fallback only while the compact key is absent.
    keys: () => [['wildfire:fires-bootstrap:v1', 'wildfire:fires:v1']],
    build: ([data], input) => buildWildfires(data, input),
  },
  {
    id: 'naturalEvents',
    label: 'Hazards',
    title: 'Natural Events',
    panels: [],
    layers: ['natural'],
    phrases: [
      'natural disaster', 'natural disasters', 'natural hazard', 'natural hazards', 'extreme weather', 'severe weather',
      'severe storm', 'severe storms', 'hurricane', 'hurricanes',
      'cyclone', 'cyclones', 'typhoon', 'typhoons', 'tropical storm', 'tropical storms', 'volcano', 'volcanoes',
      'volcanic', 'eruption', 'eruptions', 'flooding', 'floods in', 'flash flood', 'flash floods', 'flood warning',
      'flood warnings', 'drought', 'droughts', 'landslide', 'landslides',
    ],
    keys: () => ['natural:events:v1'],
    build: ([data], input) => buildNaturalEvents(data, input),
  },
  {
    id: 'militaryPosture',
    label: 'Military',
    title: 'Military Posture',
    panels: ['strategic-posture'],
    layers: ['military'],
    phrases: [
      'military aircraft', 'military flight', 'military flights', 'military activity', 'military development',
      'military developments', 'military posture', 'force posture', 'military buildup', 'military build up',
      'military movements', 'military presence', 'military deployments', 'military surge', 'military vessels',
      'warplane', 'warplanes', 'fighter jet', 'fighter jets', 'sorties', 'naval activity', 'naval presence',
      'warship', 'warships',
    ],
    keys: () => ['theater_posture:sebuf:stale:v1', 'military:forecast-inputs:stale:v1'],
    parts: ['theater posture levels', 'worldwide flight totals, surges and aircraft types'],
    build: ([posture, activity], input) => buildMilitaryPosture(posture, activity, input),
  },
  {
    id: 'chokepoints',
    label: 'Chokepoints',
    title: 'Shipping Chokepoints',
    panels: ['supply-chain'],
    layers: ['waterways'],
    phrases: [
      'chokepoint', 'chokepoints', 'choke point', 'choke points', 'shipping', 'shipping lane', 'shipping lanes',
      'ship traffic', 'vessel traffic', 'tanker traffic', 'maritime traffic', 'transits',
      ...new Set(CHOKEPOINTS.flatMap((c) => [normalizePhrase(c.name), ...c.aliases])),
    ],
    keys: () => ['supply_chain:transit-summaries:v1', 'energy:chokepoint-flows:v1'],
    parts: ['official transit counts', 'oil-flow estimates'],
    build: ([summaries, flows], input) => buildChokepoints(summaries, flows, input),
  },
  {
    id: 'cyberThreats',
    label: 'Cyber',
    title: 'Cyber Threats',
    panels: [],
    layers: ['cyberThreats'],
    phrases: [
      'cyber', 'cyberattack', 'cyberattacks', 'cyber attack', 'cyber attacks', 'cyber threat', 'cyber threats',
      'cybersecurity', 'cyber security', 'malware', 'ransomware', 'botnet', 'botnets', 'phishing',
      'indicators of compromise', 'hackers', 'hacking', 'ddos',
    ],
    keys: () => ['cyber:threats-bootstrap:v2'],
    build: ([data], input) => buildCyberThreats(data, input),
  },
  {
    id: 'internetOutages',
    label: 'Outages',
    title: 'Internet Outages',
    panels: [],
    layers: ['outages'],
    phrases: [
      // Not a bare "outage": a power outage is a different dataset.
      'internet outage', 'internet outages', 'internet shutdown', 'internet shutdowns', 'internet disruption',
      'internet disruptions', 'internet blackout', 'internet blackouts', 'internet down', 'internet cut',
      'internet cuts', 'network outage', 'network outages', 'ddos',
    ],
    keys: () => ['infra:outages:v1', 'cf:radar:traffic-anomalies:v1', 'cf:radar:ddos:v1'],
    parts: ['the outage list', 'traffic anomalies', 'DDoS attack shares'],
    build: ([outages, anomalies, ddos], input) => buildInternetOutages(outages, anomalies, ddos, input),
  },
  {
    id: 'sanctions',
    label: 'Sanctions',
    title: 'Sanctions',
    panels: ['sanctions-pressure'],
    layers: ['sanctions'],
    phrases: [
      'sanction', 'sanctions', 'sanctioned', 'sanctioning', 'ofac', 'sdn', 'designation', 'designations',
      'entity list', 'blacklist', 'blacklisted', 'embargo', 'embargoes',
    ],
    keys: () => ['sanctions:changes:v1', 'sanctions:pressure:v1'],
    parts: [`the list-change log for the past ${SANCTIONS_WINDOW_DAYS} days`, 'standing designation totals'],
    build: ([changes, pressure], input) => buildSanctions(changes, pressure, input),
  },
  {
    id: 'displacement',
    label: 'Displacement',
    title: 'Displacement',
    panels: ['displacement'],
    layers: ['displacement'],
    phrases: [
      'displaced', 'displacement', 'refugee', 'refugees', 'idp', 'idps', 'internally displaced',
      'asylum seeker', 'asylum seekers',
    ],
    // The current-year key can hold the prior year's figures until the new
    // year is published; before the first run of a year only last year's exists.
    keys: (nowMs) => {
      const year = new Date(nowMs).getUTCFullYear();
      return [[`displacement:summary:v1:${year}`, `displacement:summary:v1:${year - 1}`]];
    },
    build: ([data], input) => buildDisplacement(data, input),
  },
  {
    id: 'aviationDelays',
    label: 'Airports',
    title: 'Airport Delays',
    panels: ['airline-intel'],
    layers: ['flights'],
    phrases: [
      'airport', 'airports', 'flight delay', 'flight delays', 'flights delayed', 'delayed flights',
      'flight cancellations', 'cancelled flights', 'canceled flights', 'ground stop', 'ground stops',
      'airport closure', 'airport closures', 'air travel',
    ],
    keys: () => ['aviation:delays-bootstrap:v2'],
    build: ([data], input) => buildAviationDelays(data, input),
  },
  {
    id: 'focalPoints',
    label: 'FocalPoints',
    title: 'Focal Points',
    panels: ['insights'],
    layers: [],
    phrases: [
      'focal point', 'focal points', 'signals converge', 'signals converging', 'converging signals',
      'signal convergence', 'multiple signals',
    ],
    keys: () => ['intelligence:cross-source-signals:v1', 'news:insights:v1'],
    parts: ['live map signals', 'the news story ranking'],
    build: ([signals, insights], input) => buildFocalPoints(insights, signals, input),
  },
  {
    id: 'macroSeries',
    label: 'USMacro',
    title: 'US Macro Series',
    panels: ['macro-tiles'],
    layers: [],
    phrases: [
      'cpi', 'consumer price index', 'inflation', 'fed funds', 'federal funds', 'fed rate', 'interest rate',
      'interest rates', 'policy rate', 'unemployment', 'jobless rate', '10 year yield', '10 year treasury',
      'treasury yield', 'treasury yields', 'yield curve', 'us gdp',
    ],
    keys: () => MACRO_SERIES.map((s) => macroSeriesKey(s.id)),
    parts: MACRO_SERIES.map((s) => s.name),
    build: (payloads, input) => buildMacroSeries(payloads, input),
    // United States series: a question about another country's inflation gets
    // no block rather than the wrong country's figures.
    applies: (scope) => !scope || scope.countries.some((c) => c.code === 'US'),
  },
  {
    id: 'diseaseOutbreaks',
    label: 'Outbreaks',
    title: 'Disease Outbreaks',
    panels: ['disease-outbreaks'],
    layers: [],
    phrases: [
      'outbreak', 'outbreaks', 'disease', 'diseases', 'epidemic', 'epidemics', 'pandemic', 'cholera', 'measles',
      'ebola', 'mpox', 'dengue', 'polio', 'marburg', 'bird flu', 'avian flu', 'h5n1',
    ],
    keys: () => ['health:disease-outbreaks:v1'],
    build: ([data], input) => buildDiseaseOutbreaks(data, input),
  },
  {
    id: 'conflictEvents',
    label: 'Conflict',
    title: 'Armed Conflict Events',
    panels: ['ucdp-events'],
    layers: ['ucdpEvents'],
    phrases: [
      'armed conflict', 'conflict events', 'conflict deaths', 'conflict fatalities', 'conflict casualties',
      'battle deaths', 'battle fatalities', 'war deaths', 'war fatalities', 'war casualties',
      'killed in conflict', 'killed in armed conflict', 'people killed in', 'ucdp',
    ],
    keys: () => ['conflict:ucdp-country-months:v1', 'conflict:ucdp-events-bootstrap:v1'],
    parts: ['monthly conflict totals by country', 'recent conflict event samples'],
    build: ([monthly, bootstrap], input) => buildConflictEvents(monthly, bootstrap, input),
  },
];

export const DATASET_BY_ID: ReadonlyMap<AnalystDatasetId, DatasetBlockDefinition> = new Map(ANALYST_DATASETS.map((d) => [d.id, d]));

/** Datasets a focus loads whatever the question says. */
const FOCUS_DATASETS: Readonly<Record<string, readonly AnalystDatasetId[]>> = { military: ['militaryPosture'] };

/** "the Fires panel and the Fires map layer", from the dashboard's own catalog names. */
export function datasetLocation(def: Pick<DatasetBlockDefinition, 'panels' | 'layers'>): string {
  // A catalog lists a name's variants; the first that starts with a letter is the plain one.
  const plain = (names: readonly string[] | undefined) => names?.find((name) => /^\p{L}/u.test(name));
  const panels = def.panels.flatMap((id) => (plain(DASHBOARD_PANEL_NAMES[id]) ? [`the ${plain(DASHBOARD_PANEL_NAMES[id])} panel`] : []));
  const layers = def.layers.flatMap((id) => (plain(DASHBOARD_LAYER_LABELS[id]) ? [`the ${plain(DASHBOARD_LAYER_LABELS[id])} map layer`] : []));
  return [...panels, ...layers].join(' and ');
}

function intentsIn(text: string): AnalystDatasetId[] {
  const padded = ` ${normalizePhrase(text)} `;
  const found: Array<[number, AnalystDatasetId]> = [];
  for (const def of ANALYST_DATASETS) {
    const positions = def.phrases.map((p) => padded.indexOf(` ${p} `)).filter((at) => at >= 0);
    if (positions.length) found.push([Math.min(...positions), def.id]);
  }
  return found.sort((a, b) => a[0] - b[0]).map(([, id]) => id);
}

// Words a follow-up can carry besides its place without naming a new subject:
// "What about Japan?", "And in Indonesia over the last week?".
const FOLLOW_UP_WORDS = new Set([
  'what', 'about', 'how', 'and', 'or', 'but', 'in', 'for', 'of', 'the', 'there', 'any', 'is', 'are', 'was', 'were',
  'then', 'also', 'same', 'now', 'to', 'with', 'on', 'at', 'near', 'around', 'over', 's', 'it', 'that', 'this',
  'those', 'these', 'them', 'one', 'ones', 'compare', 'compared', 'vs', 'versus', 'as', 'well', 'too', 'instead',
  'do', 'does', 'did', 'a', 'an', 'right', 'today', 'yesterday', 'currently', 'recently', 'recent', 'latest', 'last',
  'past', 'week', 'month', 'year', 'day', 'days', 'hour', 'hours', 'more',
]);

/** A turn that names a place and nothing else: it continues the prior turn's subject. */
export function isPlaceOnlyFollowUp(turn: string): boolean {
  const scope = resolveGeoScope(turn);
  if (!hasGeoScope(scope)) return false;
  return normalizePhrase(scope.residualQuery).split(' ').every((word) => !word || FOLLOW_UP_WORDS.has(word) || /^\d+$/.test(word));
}

/**
 * The datasets a turn asks for, in the order it names them, capped at
 * MAX_DATASET_BLOCKS. The current turn decides. A turn that names only a
 * place ("What about Japan?") keeps the prior turn's datasets, the way
 * `resolveQuestionScope` lets a turn without a place keep the prior place. A
 * turn that names a place and another subject ("How is Japan's economy?")
 * does not.
 *
 * `priorUserTurns` is the conversation's earlier user turns, oldest first.
 * With it a run of place-only turns ("What about Chile?", "What about
 * Peru?") reaches back to the turn that named the dataset; without it only
 * the one prior turn inside `query` is seen.
 */
export function resolveDatasetIntents(
  query: string | undefined,
  currentTurn?: string,
  domainFocus?: string,
  priorUserTurns?: readonly string[],
): AnalystDatasetId[] {
  const current = currentTurn ?? query ?? '';
  let ids = intentsIn(current);
  if (ids.length === 0 && currentTurn && isPlaceOnlyFollowUp(currentTurn)) {
    if (priorUserTurns) {
      for (let i = priorUserTurns.length - 1; i >= 0 && ids.length === 0; i -= 1) {
        ids = intentsIn(priorUserTurns[i]!);
        if (ids.length === 0 && !isPlaceOnlyFollowUp(priorUserTurns[i]!)) break;
      }
    } else if (query && query !== currentTurn) {
      ids = intentsIn(query);
    }
  }
  // The focus dataset keeps its slot: a question naming four datasets under
  // Military focus drops its fourth, not the posture the focus promises.
  const focus = (domainFocus && FOCUS_DATASETS[domainFocus]) || [];
  const named = [...new Set(ids)];
  const kept = new Set([...named.filter((id) => !focus.includes(id)).slice(0, MAX_DATASET_BLOCKS - focus.length), ...focus]);
  return [...named.filter((id) => kept.has(id)), ...focus.filter((id) => !named.includes(id))];
}

/**
 * Short refer-back follow-ups without a place ("Why?", "Why is it so high?",
 * "Explain that", "Tell me more", "What about there?") that continue the
 * previous turn's dataset/topic subject rather than asking a fresh question.
 */
const REFER_BACK_FOLLOW_UP_RE = /^(?:why(?:\s+(?:is|are|was|were|did|does|do)\s+(?:it|that|this|they|them|there)\b.*)?|how\s+come\b.*|what(?:'s|\s+is|\s+was|\s+are|\s+were)?\s+(?:causing|driving|behind|explaining)\s+(?:it|that|this|them)\b.*|what\s+(?:caused|drove|explains)\s+(?:it|that|this|them)\b.*|(?:can\s+you\s+|please\s+)?(?:explain|elaborate(?:\s+on)?|break\s+(?:it|that|this)\s+down|tell\s+me\s+more|go\s+deeper)(?:\s+(?:it|that|this|on\s+(?:it|that|this)))?|any\s+(?:more\s+details|updates?\s+there)|(?:what|how)\s+(?:about|is\s+it|bad\s+is\s+it)\s+there|and\s+there)$/i;

export function isReferBackFollowUp(turn: string): boolean {
  const trimmed = turn.trim();
  if (!trimmed || trimmed.length > 100) return false;
  const scope = resolveGeoScope(trimmed);
  if (hasGeoScope(scope)) return false;
  if (intentsIn(trimmed).length > 0) return false;
  const normalized = normalizePhrase(trimmed);
  return REFER_BACK_FOLLOW_UP_RE.test(normalized);
}

function isFollowUpWithoutSubject(turn: string): boolean {
  return isPlaceOnlyFollowUp(turn) || isReferBackFollowUp(turn);
}

/** Which earlier turn a follow-up continues: the last one with a subject of its own, or -1. */
export function followUpSubjectIndex(priorUserTurns: readonly string[] | undefined): number {
  for (let i = (priorUserTurns?.length ?? 0) - 1; i >= 0; i -= 1) {
    if (!isFollowUpWithoutSubject(priorUserTurns![i]!)) return i;
  }
  return -1;
}

/** The most the data router reads of one turn. */
export const ROUTING_QUESTION_MAX_CHARS = 600;

/**
 * The text the data router reads for a turn: the turn itself, or for a follow-up
 * that names only a place ("What about Japan?") or refers back to the prior turn
 * ("Why?", "Explain that"), the turn that set the subject followed by it.
 */
export function routingQuestion(
  query: string | undefined,
  currentTurn?: string,
  priorUserTurns?: readonly string[],
): string {
  const current = (currentTurn ?? query ?? '').trim();
  if (!currentTurn || !isFollowUpWithoutSubject(currentTurn)) return current;
  let subject = '';
  if (priorUserTurns) {
    subject = priorUserTurns[followUpSubjectIndex(priorUserTurns)]?.trim() ?? '';
  } else if (query && query.startsWith(currentTurn)) {
    subject = query.slice(currentTurn.length).trim();
  }
  if (!subject) return current;
  // The subject gives up its end, never the current turn: two follow-ups on one long question must not route as the same text.
  const room = ROUTING_QUESTION_MAX_CHARS - current.length - 1;
  return room > 0 ? `${subject.replace(/\s+/g, ' ').slice(0, room).trim()} ${current}` : current;
}

// ── Loading ──────────────────────────────────────────────────────────────────

async function readDataset(key: string): Promise<DatasetRead> {
  // Seeder-written keys are read raw; a key a Vercel route writes rides the deployment prefix.
  const read = await readCachedEnvelopeJson(key, !isAppOwnedRedisKey(key));
  // A timed-out read of a large payload must show up in the logs: the user
  // sees a "did not load" notice, and the timeout is the reason.
  if (read.status === 'error') logCacheReadError(key, read.error);
  if (read.status !== 'hit') return { status: read.status, data: null, fetchedAt: null };
  const { _seed, data } = unwrapEnvelope(read.value);
  return { status: 'hit', data, fetchedAt: num(_seed?.fetchedAt) };
}

/** The first key of the chain that exists. A failed read ends the chain: it is not a missing key. */
async function readFirst(read: DatasetReader, chain: readonly string[]): Promise<DatasetRead> {
  let last: DatasetRead = { status: 'miss', data: null, fetchedAt: null };
  for (const key of chain) {
    last = await read(key).catch((): DatasetRead => ({ status: 'error', data: null, fetchedAt: null }));
    if (last.status !== 'miss') break;
  }
  return last;
}

function section(def: Pick<DatasetBlockDefinition, 'title' | 'panels' | 'layers'>, body: string): string {
  const where = datasetLocation(def);
  return `${DATASET_SECTION_PREFIX}${def.title}\n${body}${where ? `\nIn World Monitor: ${where}.` : ''}`;
}

export function datasetFailureSection(
  def: Pick<DatasetDefinition, 'title' | 'panels' | 'layers' | 'failureLine'>,
  input: DatasetFailureInput = { scope: null, question: '' },
): string {
  let custom: string | undefined;
  if (typeof def.failureLine === 'function') {
    try {
      custom = def.failureLine(input);
    } catch (err) {
      console.warn(`[chat-analyst] dataset failureLine for "${def.title}" failed:`, err instanceof Error ? err.message : String(err));
    }
  } else {
    custom = def.failureLine;
  }
  const line = custom?.trim() || DEFAULT_DATASET_FAILURE_LINE;
  return section(def, line);
}

export interface LoadDatasetBlocksInput {
  /** Phrase-routed datasets, by id. */
  ids?: readonly AnalystDatasetId[];
  /** Blocks the data router picked. One that `ids` already names loads once. */
  defs?: readonly DatasetBlockDefinition[];
  /** The places the question names. */
  scope: GeoScope | null;
  /** The question whose named chokepoints lead their block. */
  question: string;
  nowMs?: number;
  /** Test hook; production reads the seeded Redis keys. */
  read?: DatasetReader;
}

/** False for a dataset the question's places rule out: the United States series under a question about Canada. */
export function datasetApplies(def: { applies?: (scope: GeoScope | null) => boolean }, scope: GeoScope | null | undefined): boolean {
  return !def.applies || def.applies(scope && hasGeoScope(scope) ? scope : null);
}

/**
 * One block per requested dataset. A payload that cannot be read yields a
 * block that says the data did not load: silence would let the model report
 * "none", which is how a missing feed used to read as a quiet day.
 */
export async function loadAnalystDatasetBlocks(input: LoadDatasetBlocksInput): Promise<AnalystDatasetBlock[]> {
  const nowMs = input.nowMs ?? Date.now();
  const read = input.read ?? readDataset;
  const scope = input.scope && hasGeoScope(input.scope) ? input.scope : null;
  const question = ` ${normalizePhrase(input.question)} `;

  const requested = [...(input.ids ?? []).flatMap((id) => DATASET_BY_ID.get(id) ?? []), ...(input.defs ?? [])];
  const defs = [...new Map(requested.map((def) => [def.id, def])).values()].filter((def) => datasetApplies(def, scope));
  return Promise.all(defs.map(async (def): Promise<AnalystDatasetBlock> => {
    let body: string | null = null;
    try {
      const reads = await Promise.all(def.keys(nowMs).map((entry) => readFirst(read, typeof entry === 'string' ? [entry] : entry)));
      const fetchedAt = reads.find((r) => r.status === 'hit' && r.fetchedAt)?.fetchedAt ?? null;
      body = def.build(reads.map((r) => (r.status === 'hit' ? r.data : null)), { scope, question, nowMs, fetchedAt });
      // One payload of several failed and the rest built a section: without
      // this line the missing part reads as "nothing to report".
      const failed = reads.flatMap((r, i) => (r.status !== 'hit' && def.parts?.[i] ? [def.parts[i]!] : []));
      if (body !== null && failed.length) {
        body = `Not loaded for this answer: ${failed.join('; ')}. That is a loading failure, not a reading of zero: do not report it as "none" or "no new", and do not rebuild it from the other sections. Open the answer by saying that it could not be loaded. The lines below cover the rest of this dataset only.\n${body}`;
      }
    } catch (err) {
      // A builder that throws is a payload shape this module does not handle:
      // the user gets the "did not load" notice and the defect gets reported.
      console.warn(`[chat-analyst] dataset block ${def.id} failed:`, err instanceof Error ? err.message : String(err));
      void captureSilentError(err, { tags: { route: 'intelligence/chat-analyst-datasets', step: 'dataset-block-build', dataset: def.id } });
    }
    if (body === null) {
      return {
        id: def.id,
        label: def.label,
        loaded: false,
        text: datasetFailureSection(def, { scope, question }),
      };
    }
    return { id: def.id, label: def.label, loaded: true, text: section(def, capLines(body, MAX_DATASET_BLOCK_CHARS)) };
  }));
}
