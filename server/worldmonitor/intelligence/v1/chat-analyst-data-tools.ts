/**
 * The World Monitor data tools WM Analyst's data router can pick (#12102).
 *
 * The phrase lists in chat-analyst-datasets.ts reached 35 of 75 questions the
 * dashboard can answer. A model that reads one line per tool reached 67. This
 * module is that list: one entry per tool, under the name the MCP server gives
 * it, with the line the router reads and the blocks a pick loads.
 *
 * A pick names a tool and, where the tool holds several datasets, which of
 * them. It carries nothing else. The MCP tools' own filter arguments (country,
 * symbols, limit) emptied whole answers when a model chose them, so each
 * renderer reads the full payload and picks its rows from the question: the
 * places it names first, then its other words.
 *
 * The blocks read the same seeded Redis keys the MCP tools read, through the
 * dataset loader, so a failed read gets the loader's "did not load" notice.
 * `api/mcp/dispatch.ts` is not imported: with it the chat-analyst edge bundle
 * passes the 1 MiB ceiling. tests/chat-analyst-data-tools.test.mts checks each
 * key against the MCP registry and the health registry instead.
 *
 * Every string that reaches a block goes through `clean`
 * (`sanitizeForPromptLine`): each payload carries third-party text.
 */
import {
  DATASET_BY_ID,
  MAX_DATASET_BLOCK_CHARS,
  clean,
  countBy,
  countryName,
  enumWord,
  int,
  isRow,
  num,
  rows,
  scopeCodes,
  scopeLabel,
  snapshotLine,
  utcDay,
  utcMinute,
  type AnalystDatasetId,
  type DatasetBlockDefinition,
  type DatasetBuildInput,
  type Row,
} from './chat-analyst-datasets';
import { normalizePhrase } from './chat-analyst-vocabulary';

// ── Shared row helpers ───────────────────────────────────────────────────────

/** `+2.1`, `-0.4`, `0.0`. */
function signed(n: number, digits = 1): string {
  return `${n > 0 ? '+' : ''}${n.toFixed(digits)}`;
}

function iso2(v: unknown): string {
  return clean(v, 2).toUpperCase();
}

/** `a 12, b 3`, largest first, capped. */
function tally(pairs: ReadonlyArray<[string, number]>, cap: number): string {
  return pairs.slice(0, cap).map(([k, n]) => `${k} ${int(n)}`).join(', ');
}

/** The line that keeps a capped list from reading as the whole set. */
function shownOf(shown: number, total: number, what: string): string[] {
  return shown < total ? [`Shows ${int(shown)} of ${int(total)} ${what}.`] : [];
}

/**
 * `head`, then as many of `rowLines` as the block's size cap and `max` allow,
 * then the line that says how many were left out. The loader cuts a block at
 * the cap, and a list cut there loses that line: this one never reaches it.
 */
export function fitRows(head: readonly string[], rowLines: readonly string[], what: string, max = rowLines.length): string[] {
  const out = [...head];
  // Room is kept for the closing line at its longest, so it is never the part that gets cut.
  const closing = shownOf(0, rowLines.length, what)[0]?.length ?? 0;
  let used = head.reduce((sum, line) => sum + line.length + 1, 0) + closing + int(rowLines.length).length;
  let shown = 0;
  for (const line of rowLines.slice(0, max)) {
    if (used + line.length + 1 > MAX_DATASET_BLOCK_CHARS) break;
    out.push(line);
    used += line.length + 1;
    shown += 1;
  }
  return [...out, ...shownOf(shown, rowLines.length, what)];
}

/** The question's own words, minus the ones every question carries. */
const QUESTION_STOP_WORDS = new Set([
  'the', 'and', 'for', 'are', 'was', 'were', 'what', 'which', 'where', 'when', 'how', 'who', 'why', 'does', 'did',
  'has', 'have', 'had', 'any', 'there', 'this', 'that', 'with', 'from', 'into', 'about', 'right', 'now', 'today',
  'much', 'many', 'most', 'more', 'than', 'doing', 'going', 'been', 'being', 'its', 'their', 'our', 'index', 'rate',
  'rates', 'level', 'levels', 'data', 'world', 'global', 'current', 'currently', 'latest', 'say', 'says', 'tell',
]);

function questionWords(question: string): string[] {
  return question.split(' ').filter((w) => w.length >= 3 && !QUESTION_STOP_WORDS.has(w));
}

/** Rows that share the most words with the question come first; order is otherwise kept. */
function namedFirst<T>(items: readonly T[], question: string, text: (item: T) => string): { ordered: T[]; named: number } {
  const words = questionWords(question);
  const matchCount = (item: T) => {
    const haystack = ` ${normalizePhrase(text(item))} `;
    // `normalizePhrase` folds a possessive into its word: "England's" arrives as "englands".
    return words.filter((w) => haystack.includes(` ${w} `) || (w.endsWith('s') && haystack.includes(` ${w.slice(0, -1)} `))).length;
  };
  const hits = new Map(items.map((item) => [item, matchCount(item)] as const));
  const ordered = [...items].sort((a, b) => hits.get(b)! - hits.get(a)!);
  return { ordered, named: items.filter((item) => hits.get(item)! > 0).length };
}

// ── Weather alerts ───────────────────────────────────────────────────────────

const ALERT_SEVERITY_RANK: Record<string, number> = { extreme: 3, severe: 2, moderate: 1 };
const ALERT_SOURCES: Record<string, string> = { nws: 'the US National Weather Service', eccc: 'Environment Canada', swic: 'the WMO severe-weather hub' };
const ALERT_AGENCIES = [
  { phrases: ['national weather service', 'nws'], code: 'US', label: 'the United States' },
  { phrases: ['environment canada'], code: 'CA', label: 'Canada' },
];

export function buildWeatherAlerts(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.alerts)) return null;
  // The snapshot can be most of an hour old, and the seeder carries a failed source's alerts over from the one before.
  // An alert whose own expiry has passed is no longer in force. One with no usable expiry stays.
  const snapshot = rows(data.alerts);
  const all = snapshot.filter((a) => !(Date.parse(String(a.expires ?? '')) < input.nowMs));
  const expired = snapshot.length - all.length;
  const failed = (Array.isArray(data.failedSources) ? data.failedSources : []).flatMap((source) => ALERT_SOURCES[String(source)] ?? []);
  const severity = (a: Row) => clean(a.severity, 12).toLowerCase();
  // A question that names an issuing agency and no place is about that agency's country.
  const agency = input.scope ? undefined : ALERT_AGENCIES.find((a) => a.phrases.some((phrase) => input.question.includes(` ${phrase} `)));
  const codes = input.scope ? scopeCodes(input.scope) : agency ? new Set([agency.code]) : null;
  const where = input.scope ? scopeLabel(input.scope) : agency?.label ?? '';
  const listed = (codes ? all.filter((a) => codes.has(iso2(a.countryCode))) : all)
    .sort((a, b) => (ALERT_SEVERITY_RANK[severity(b)] ?? 0) - (ALERT_SEVERITY_RANK[severity(a)] ?? 0));

  const lines = [
    `Weather alerts in force from the US National Weather Service, Environment Canada and the WMO severe-weather hub: ${all.length} in this snapshot${all.length ? ` (${tally(countBy(all, severity), 4)})` : ''}.${expired ? ` ${expired} more had expired by the time of this answer and ${expired === 1 ? 'is' : 'are'} left out.` : ''} The feed keeps the strongest alerts up to a cap of 50 across all countries, so it is not every alert in force. ${snapshotLine(input.fetchedAt)}`.trim(),
  ];
  if (failed.length) {
    const names = failed.length > 1 ? `${failed.slice(0, -1).join(', ')} and ${failed[failed.length - 1]}` : failed[0]!;
    lines.push(`${names.charAt(0).toUpperCase()}${names.slice(1)} could not be reached for this snapshot. ${failed.length > 1 ? 'Their' : 'Its'} alerts are carried over from the snapshot before, and newer ones are missing.`);
  }
  if (all.length) lines.push(`By country: ${tally(countBy(all, (a) => countryName(a.countryCode)), 8)}.`);
  if (codes && listed.length === 0) {
    lines.push(`None of the alerts listed is in ${where}. The list is capped, so that does not show no alert is in force there.`);
    return lines.join('\n');
  }
  if (codes) {
    const split = tally(countBy(listed, severity), 4);
    lines.push(`In ${where}: ${listed.length}${split ? ` (${split})` : ''}. By type: ${tally(countBy(listed, (a) => clean(a.event, 40)), 6)}.`);
  }
  const alertLines = listed.map((a) => {
    const event = clean(a.event, 40) || 'Alert';
    // An NWS headline opens by repeating the event name; what follows is the timing.
    const headline = clean(a.headline, 140);
    const detail = headline.toLowerCase().startsWith(event.toLowerCase()) ? headline.slice(event.length).trim() : headline;
    return `- ${event} (${severity(a) || 'severity not given'}), ${clean(a.areaDesc, 70) || 'area not given'}${codes ? '' : `, ${countryName(a.countryCode)}`}`
      + `${detail ? `: ${detail.slice(0, 100)}` : ''}`;
  });
  return fitRows(lines, alertLines, codes ? `alerts listed for ${where}, strongest first` : 'alerts, strongest first', 9).join('\n');
}

// ── Temperature and precipitation anomalies ──────────────────────────────────

const ANOMALY_RANK: Record<string, number> = { extreme: 2, moderate: 1 };

export function buildClimateAnomalies(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.anomalies)) return null;
  const all = rows(data.anomalies).filter((a) => num(a.tempDelta) !== null);
  const severity = (a: Row) => enumWord(a.severity, 'ANOMALY_SEVERITY_');
  const sorted = [...all].sort((a, b) => (ANOMALY_RANK[severity(b)] ?? 0) - (ANOMALY_RANK[severity(a)] ?? 0)
    || Math.abs(num(b.tempDelta)!) - Math.abs(num(a.tempDelta)!));
  const { ordered } = namedFirst(sorted, input.question, (a) => clean(a.zone, 40));
  const flagged = all.filter((a) => (ANOMALY_RANK[severity(a)] ?? 0) > 0);

  const lines = [
    `Mean temperature and mean daily precipitation over 7 days (${clean(all[0]?.period, 30) || 'period not given'}) against the 1991-2020 normal for the month, at one reference point in each of ${all.length} monitored zones. The zones are regions and climate-sensitive areas, not every country. ${snapshotLine(input.fetchedAt)}`.trim(),
    flagged.length
      ? `${flagged.length} of ${all.length} zones are flagged moderate or extreme; the rest are within the normal range.`
      : `No zone is flagged moderate or extreme: all ${all.length} are within the normal range.`,
  ];
  for (const a of ordered) {
    const precip = num(a.precipDelta);
    const flag = (ANOMALY_RANK[severity(a)] ?? 0) > 0 ? `${severity(a)}, ${enumWord(a.type, 'ANOMALY_TYPE_')}` : 'within the normal range';
    lines.push(`- ${clean(a.zone, 40) || 'Unnamed zone'}: ${signed(num(a.tempDelta)!)} °C${precip !== null ? `, precipitation ${signed(precip)} mm a day` : ''} (${flag})`);
  }
  return lines.join('\n');
}

// ── Air quality ──────────────────────────────────────────────────────────────

export function buildAirQuality(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.stations)) return null;
  const all = rows(data.stations).filter((s) => num(s.aqi) !== null);
  const codes = input.scope ? scopeCodes(input.scope) : null;
  const byAqi = (a: Row, b: Row) => num(b.aqi)! - num(a.aqi)!;
  const byReading = (codes ? all.filter((s) => codes.has(iso2(s.country_code))) : all).sort(byAqi);
  // A station matches when the question holds a part of its name whole: "San Francisco" in
  // "San Francisco-Oakland-Fremont". Its country is the scope's job, and a short part is too common a word.
  const matching = byReading.filter((s) => clean(s.city, 60).split(/[-,/()|]/).map(normalizePhrase)
    .some((part) => part.length >= 5 && part !== normalizePhrase(countryName(s.country_code)) && input.question.includes(` ${part} `)));
  const listed = matching.length ? [...matching, ...byReading.filter((s) => !matching.includes(s))] : byReading;
  const highest = matching.length ? 'Stations matching the question first, then the highest readings' : 'Highest readings';
  const risk = (s: Row) => clean(s.risk_level, 30).toLowerCase();
  // Some operators name a sensor after its country. Bare, that row reads as the national figure.
  const stationName = (s: Row) => {
    const name = clean(s.city, 60);
    return name && name.toLowerCase() === countryName(s.country_code).toLowerCase() ? `One station labelled "${name}", not a national figure` : name || 'Unnamed station';
  };
  const stationLine = (s: Row) => `- ${stationName(s)}${(codes && codes.size === 1) || !countryName(s.country_code) ? '' : `, ${countryName(s.country_code)}`}: `
    + `AQI ${int(num(s.aqi)!)}${num(s.pm25) !== null ? `, PM2.5 ${num(s.pm25)} µg/m³` : ''}, ${risk(s) || 'unrated'}`;

  const lines = [
    `PM2.5 readings from ${int(all.length)} monitoring stations in ${new Set(all.map((s) => iso2(s.country_code))).size} countries, as US AQI (capped at 500). Each row is one station, named as its operator names it, not a city average. ${snapshotLine(num(data.fetchedAt) ?? input.fetchedAt)}`.trim(),
  ];
  if (all.length) lines.push(`By level: ${tally(countBy(all, risk), 5)}.`);
  if (codes && listed.length === 0) {
    lines.push(`No station in the feed is in ${scopeLabel(input.scope!)}.`);
    return lines.join('\n');
  }
  if (codes) {
    lines.push(`In ${scopeLabel(input.scope!)}: ${int(listed.length)} stations (${tally(countBy(listed, risk), 5)}). ${highest}:`);
  } else {
    const hazardous = all.filter((s) => risk(s) === 'hazardous');
    const worst = all.filter((s) => risk(s) === 'hazardous' || risk(s) === 'unhealthy');
    if (worst.length) lines.push(`${int(worst.length)} stations read unhealthy or hazardous. By country: ${tally(countBy(worst, (s) => countryName(s.country_code)), 8)}.`);
    if (hazardous.length) lines.push(`The ${int(hazardous.length)} hazardous stations, by country: ${tally(countBy(hazardous, (s) => countryName(s.country_code)), 8)}.`);
    lines.push(`${highest} worldwide:`);
  }
  return fitRows(lines, listed.map(stationLine), matching.length ? 'stations, the ones matching the question first' : 'stations, highest first', 10).join('\n');
}

// ── Reservoir levels ─────────────────────────────────────────────────────────

/** Statuses worth a row before a reservoir at its normal level. */
const RESERVOIR_STATUS_RANK: Record<string, number> = {
  record_low: 6, falling_fast: 5, low: 4, record_high: 3, rising_fast: 3, high: 2, normal: 1,
};

export function buildReservoirLevels(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.reservoirs)) return null;
  const all = rows(data.reservoirs);
  const status = (r: Row) => clean(r.status, 24);
  const codes = input.scope ? scopeCodes(input.scope) : null;
  const touches = (r: Row) => codes !== null
    && (codes.has(iso2(r.country)) || (Array.isArray(r.riparians) && r.riparians.some((c) => codes.has(iso2(c)))));
  const inScope = codes ? all.filter(touches) : [];
  const byStatus = (a: Row, b: Row) => (RESERVOIR_STATUS_RANK[status(b)] ?? 0) - (RESERVOIR_STATUS_RANK[status(a)] ?? 0);
  const { ordered, named } = namedFirst([...(codes ? inScope : all)].sort(byStatus), input.question, (r) => `${clean(r.name, 80)} ${clean(r.river, 40)}`);

  const lines = [
    `Water-surface height of ${all.length} strategic reservoirs and lakes, from NASA ICESat-2 satellite altimetry. It is a level in metres, not a stored volume or a percent full, and a reading reaches NASA 50 to 70 days after the satellite pass. ${snapshotLine(num(data.fetchedAt) ?? input.fetchedAt)}`.trim(),
    `By status: ${tally(countBy(all, (r) => status(r).replace(/_/g, ' ')), 8)}.`,
  ];
  if (codes && inScope.length === 0) {
    lines.push(`None of the ${all.length} is in ${scopeLabel(input.scope!)} or on a river it shares. Countries with a tracked reservoir: ${[...new Set(all.map((r) => countryName(r.country)))].filter(Boolean).sort().join(', ')}.`);
    return lines.join('\n');
  }
  if (codes) lines.push(`In or shared with ${scopeLabel(input.scope!)}: ${inScope.length}.`);
  const reservoirLines = ordered.map((r) => {
    const latest = isRow(r.latest) ? r.latest : {};
    const level = num(latest.levelM);
    const year = num(r.change365dM);
    const range = num(r.percentOfRange);
    return `- ${clean(r.name, 70) || 'Unnamed reservoir'} (${countryName(r.country)}${clean(r.river, 30) ? `, ${clean(r.river, 30)}` : ''}): ${status(r).replace(/_/g, ' ') || 'status not given'}`
      + `${level !== null ? `; ${level.toFixed(1)} m on ${clean(latest.date, 10) || 'date not given'}` : '; no recent reading'}`
      + `${year !== null ? `; ${signed(year)} m over 12 months` : ''}`
      + `${range !== null ? `; at ${Math.round(range)}% of its recorded range` : ''}`;
  });
  const what = codes ? 'reservoirs there' : named ? 'reservoirs, the ones the question names first' : 'reservoirs, the ones off their normal level first';
  return fitRows(lines, reservoirLines, what, 8).join('\n');
}

// ── India Meteorological Department marine bulletins ─────────────────────────

/** IMD writes "NIL", "NIL." or "NIL AT ALL PORTS" for an empty field. */
function imdText(v: unknown, max: number): string {
  const text = clean(v, max);
  return /^nil\b/i.test(text) ? '' : text;
}

function seaName(page: unknown): string {
  return clean(page, 40).split('-').map((w) => (w === 'of' ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
}

const IMD_PORT_DISTANCE = /\d[\d,]* km [a-z-]+ of [^()]+ \([^)]*\)/g;

/**
 * IMD's first sentence ends in the distances to six ports. The nearest one and
 * the nearest one in India stay: without them a system far out at sea reads as
 * one off the coast.
 */
function nearestLand(sentence: string): string {
  const at = sentence.search(/, about \d[\d,]* km /);
  if (at < 0) return sentence;
  const km = (place: string) => Number(place.slice(0, place.indexOf(' km')).replace(/,/g, ''));
  const places = [...(sentence.slice(at).match(IMD_PORT_DISTANCE) ?? [])].sort((x, y) => km(x) - km(y));
  const kept = [...new Set([places[0], places.find((place) => /India\)$/.test(place))])].filter(Boolean);
  return `${sentence.slice(0, at)}${kept.length ? `, about ${kept.join(' and ')}` : ''}.`;
}

/** A bulletin's outlook, whole sentences only. */
function imdOutlook(v: unknown, max: number): string {
  const sentences = imdText(v, 1200).split(/(?<=[a-z)]\.)\s+(?=[A-Z])/);
  let out = '';
  for (const [i, sentence] of sentences.entries()) {
    const next = i === 0 ? nearestLand(sentence) : sentence;
    if (out.length + next.length + 1 > max) break;
    out += `${out ? ' ' : ''}${next}`;
  }
  return out;
}

const IMD_PRODUCT_NAMES: Record<string, string> = { seaBulletin: 'sea-area bulletins', coastalBulletin: 'coastal bulletins' };

/** Which sea each coastal bulletin page faces. The pages are the seeder's closed list. */
const IMD_COAST_SIDES = [
  { sea: 'bay-of-bengal', label: 'Bay of Bengal side', pages: ['west-bengal-andaman-nicobar', 'odisha', 'tamil-nadu', 'andhra-pradesh'] },
  { sea: 'arabian-sea', label: 'Arabian Sea side', pages: ['kerala-karnataka-lakshadweep', 'gujarat', 'maharashtra-goa'] },
];

function portSignalLine(coastal: readonly Row[], signals: readonly Row[], seaOrder: readonly string[]): string {
  if (signals.length === 0) return `No port warning signal is hoisted on the ${coastal.length} Indian coastal stretches.`;
  const names = (list: readonly Row[]) => list.map((b) => clean(b.area, 30)).join(', ');
  const groups = [...IMD_COAST_SIDES]
    .sort((x, y) => seaOrder.indexOf(x.sea) - seaOrder.indexOf(y.sea))
    .map((side) => ({ label: side.label, list: signals.filter((b) => side.pages.includes(clean(b.page, 40))) }));
  const placed = new Set(groups.flatMap((group) => group.list));
  groups.push({ label: 'Other', list: signals.filter((b) => !placed.has(b)) });
  return `Port warning signals are hoisted on ${signals.length} of ${coastal.length} Indian coastal stretches. `
    + groups.filter((group) => group.list.length > 0).map((group) => `${group.label}: ${names(group.list)}.`).join(' ');
}

export function buildCycloneBulletins(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.seaBulletins)) return null;
  const sea = rows(data.seaBulletins);
  const coastal = rows(data.coastalBulletins);
  const cyclones = rows(data.cyclones);
  const pages = [...new Set(sea.map((b) => clean(b.page, 40)))];
  const asked = pages.filter((page) => input.question.includes(` ${normalizePhrase(page)} `));
  const orderedPages = [...asked, ...pages.filter((page) => !asked.includes(page))];
  const incomplete = isRow(data.products)
    ? Object.entries(data.products).filter(([, p]) => isRow(p) && (p.status === 'partial' || p.status === 'failed')).map(([name]) => IMD_PRODUCT_NAMES[name] ?? clean(name, 30))
    : [];

  const head = [
    `India Meteorological Department sea and coastal bulletins. A depression or storm shows here as a sea-area warning. Named cyclone tracks are in the Natural Events dataset, not this one. ${snapshotLine(num(data.generatedAt) ?? input.fetchedAt)}`.trim(),
  ];
  if (incomplete.length) head.push(`Not fully refreshed in this snapshot: ${incomplete.join(', ')}. An area with no warning below may be missing its newest bulletin.`);
  if (cyclones.length) head.push(`Cyclones tracked by the bulletin: ${cyclones.map((c) => clean(c.name ?? c.id, 40)).filter(Boolean).join(', ')}.`);

  const seas = orderedPages.map((page) => {
    const areas = sea.filter((b) => clean(b.page, 40) === page);
    const warned = areas.filter((b) => b.hasTttWarning === true && imdText(b.tttWarning, 200));
    const first = areas[0]!;
    const warning = warned.length ? imdText(warned[0]!.tttWarning, 200) : '';
    const status = `${seaName(page)}, ${areas.length} sea areas, issued ${utcMinute(num(first.issuedAt))} by ${clean(first.issuedBy, 30) || 'IMD'}: `
      + (warned.length ? `${warned.length === areas.length ? `all ${areas.length}` : `${warned.length} of ${areas.length}`} under warning.` : 'no warning in force.');
    return {
      areas,
      warned,
      warning,
      status,
      header: warning ? `${status} Warning text: ${warning}` : status,
      // A question that names one sea gets that sea's detail; the other keeps its header.
      detailed: asked.length === 0 || asked.includes(page),
      named: asked.includes(page),
      summary: [] as string[],
      rows: [] as string[],
    };
  });
  const signals = coastal.filter((b) => b.hasPortSignal === true && imdText(b.portSignal, 120));
  const ports = coastal.length ? [portSignalLine(coastal, signals, orderedPages)] : [];

  // The lines above always go in. Detail is added while the block has room, so
  // the size cap never cuts a line: each sea's summary first, then area rows.
  let room = MAX_DATASET_BLOCK_CHARS - [...head, ...seas.map((s) => s.header), ...ports].join('\n').length;
  const fits = (line: string, reserve = 0) => {
    if (line.length + 1 + reserve > room) return false;
    room -= line.length + 1;
    return true;
  };
  const seaState = (b: Row) => imdText(b.seaCondition, 50).replace(/\.$/, '');
  const takeRows = (list: readonly Row[], max: number, line: (b: Row) => string, closing: (shown: number) => string): string[] => {
    const reserve = closing(0).length + 1;
    const shown = list.slice(0, max).map(line).filter((row) => fits(row, reserve));
    return shown.length > 0 && shown.length < list.length && fits(closing(shown.length)) ? [...shown, closing(shown.length)] : shown;
  };
  /** One line of sea states: as many areas as fit, and how many of them that is when some are left out. */
  const seaStateLine = (label: string, list: readonly Row[], group: string): string[] => {
    const states = list.map((b) => `${clean(b.area, 40)} ${seaState(b) || 'not given'}`);
    for (let shown = states.length; shown > 0; shown -= 1) {
      const line = `${label}: ${states.slice(0, shown).join('; ')}.`
        + (shown < states.length ? ` Sea state is listed for ${shown} of the ${states.length} ${group}.` : '');
      if (fits(line)) return [line];
    }
    return [];
  };

  for (const s of seas.filter((part) => part.detailed)) {
    if (s.warned.length) {
      const outlook = imdOutlook(s.warned[0]!.synopticSituation, Math.min(700, room - 10));
      if (!outlook || !fits(`Outlook: ${outlook}`)) continue;
      s.summary.push(`Outlook: ${outlook}`);
      // IMD's outlook opens by repeating the warning text: one copy is enough.
      if (outlook.toLowerCase().includes(s.warning.toLowerCase().replace(/\.$/, ''))) {
        room += s.header.length - s.status.length;
        s.header = s.status;
      }
    } else if (s.named) {
      s.summary.push(...seaStateLine('Sea state by area', s.areas, 'areas'));
    } else {
      const spread = countBy(s.areas, seaState);
      const line = `Sea state across its ${s.areas.length} areas: ${tally(spread, 4)}.`;
      if (spread.length && fits(line)) s.summary.push(line);
    }
  }
  for (const s of seas.filter((part) => part.detailed)) {
    if (s.warned.length) {
      s.rows = takeRows(
        s.warned,
        2,
        (b) => `- ${clean(b.area, 40)}: wind ${imdText(b.wind, 60) || 'not given'}; sea ${seaState(b) || 'not given'}`,
        (shown) => `Wind and sea state are listed for ${shown} of the ${s.warned.length} areas under warning.`,
      );
      // The asked sea's other areas: no warning there, and still a sea state a ship reads.
      const unwarned = s.areas.filter((b) => !s.warned.includes(b));
      if (s.named && unwarned.length) s.rows.push(...seaStateLine('Sea state in the areas not under warning', unwarned, 'areas not under warning'));
    } else if (s.named) {
      s.rows = takeRows(
        s.areas.filter((b) => imdText(b.wind, 200)),
        s.areas.length,
        (b) => `- ${clean(b.area, 40)}: wind ${imdText(b.wind, 200)}`,
        (shown) => `Wind is listed for ${shown} of the ${s.areas.length} areas.`,
      );
    }
  }

  const lines = [...head, ...seas.flatMap((s) => [s.header, ...s.summary, ...s.rows]), ...ports];
  // Every stretch is named above; a signal's own wording is added while it fits.
  for (const b of signals.slice(0, 3)) {
    const line = `- ${clean(b.area, 40)}: ${imdText(b.portSignal, 100)}`;
    if (!fits(line)) break;
    lines.push(line);
  }
  return lines.join('\n');
}

// ── Freight rates ────────────────────────────────────────────────────────────

const FREIGHT_MONTH_MS = 30 * 86_400_000;

interface FreightReading { name: string; line: string; monthPct: number | null }

function freightReading(idx: Row): FreightReading {
  const name = clean(idx.name, 60);
  const history = rows(idx.history).filter((p) => typeof p.date === 'string' && num(p.value) !== null);
  const latest = history[history.length - 1];
  const prior = history[history.length - 2];
  const value = num(idx.currentValue) ?? (latest ? num(latest.value) : null);
  if (value === null) return { name, line: `- ${name}: no current reading`, monthPct: null };
  const parts = [`${int(value)}${latest ? ` on ${clean(latest.date, 10)}` : ''}`];
  // A Shanghai exchange row carries the exchange's own comparison: `periodChangePct`, with `priorPeriodValue` and its date
  // when the exchange published the level too. That period is the comparison, ahead of the stored point before the latest,
  // which can be more than one period back. All three are null unless the exchange published a dated change.
  // Other rows compare against the stored point before the latest. On a first seed there is none, and `previousValue`
  // stands in: a display field the seeder fills with the current level when the source gave no prior, so an equal value
  // is not a reading.
  const exchange = 'priorPeriodValue' in idx || 'periodChangePct' in idx;
  const published = exchange ? { pct: num(idx.periodChangePct), level: num(idx.priorPeriodValue), date: clean(idx.priorPeriodDate, 10) } : null;
  const shown = num(idx.previousValue);
  const before = published?.level ? { value: published.level, date: published.date }
    : published?.pct !== null && published?.pct !== undefined ? null
    : prior && num(prior.value) ? { value: num(prior.value)!, date: clean(prior.date, 10) }
    : !exchange && shown && shown !== value ? { value: shown, date: '' } : null;
  if (before) {
    // Beside a level the exchange published, the percentage is the exchange's own too.
    parts.push(`${signed(published?.level && published.pct !== null ? published.pct : (value - before.value) / Math.abs(before.value) * 100)}% from ${int(before.value)}${before.date ? ` on ${before.date}` : ', the reading before it'}`);
  } else if (published && published.pct !== null) {
    parts.push(`${signed(published.pct)}% from the reading ${published.date ? `on ${published.date}` : 'before it'}, as the exchange published it`);
  }
  // A weekly or daily series also gets the reading closest to a month back.
  let monthPct: number | null = null;
  const latestMs = latest ? Date.parse(String(latest.date)) : Number.NaN;
  const priorMs = prior ? Date.parse(String(prior.date)) : Number.NaN;
  if (Number.isFinite(latestMs) && Number.isFinite(priorMs) && latestMs - priorMs < FREIGHT_MONTH_MS / 2) {
    const target = latestMs - FREIGHT_MONTH_MS;
    const monthAgo = history
      .filter((p) => Math.abs(Date.parse(String(p.date)) - target) <= 10 * 86_400_000)
      .sort((a, b) => Math.abs(Date.parse(String(a.date)) - target) - Math.abs(Date.parse(String(b.date)) - target))[0];
    if (monthAgo && monthAgo !== prior && num(monthAgo.value)) {
      monthPct = (value - num(monthAgo.value)!) / Math.abs(num(monthAgo.value)!) * 100;
      parts.push(`${signed(monthPct)}% from ${int(num(monthAgo.value)!)} on ${clean(monthAgo.date, 10)}`);
    }
  }
  return { name, line: `- ${name}: ${parts.join('; ')}`, monthPct };
}

/** `rates` is the freight-index payload; `stress` the listed-carrier payload. Either may be missing. */
export function buildFreightRates(rates: unknown, stress: unknown, input: DatasetBuildInput): string | null {
  const indices = isRow(rates) ? rows(rates.indices) : [];
  const carriers = isRow(stress) ? rows(stress.carriers) : [];
  if (indices.length === 0 && carriers.length === 0) return null;
  // "Container rates" names the two container indices; "dry bulk" the Baltic family.
  const aliases = (idx: Row) => `${clean(idx.name, 60)} ${clean(idx.indexId, 20)}`
    + `${/SCFI|CCFI/.test(clean(idx.indexId, 20)) ? ' container containers' : ''}${/^B[A-Z]{2,3}$/.test(clean(idx.indexId, 20)) ? ' dry bulk baltic' : ''}`;
  const { ordered } = namedFirst(indices, input.question, aliases);

  // The index payload can fail to load on its own. Its heading over no rows would read as "no index moved".
  const lines = indices.length === 0 ? [] : [
    `Freight-rate indices: the Baltic dry-bulk family (daily), the Shanghai container indices (SCFI and CCFI, weekly) and two US freight series (monthly). Each line gives the latest reading, the change from the reading before it and, for a daily or weekly index, from about a month earlier. ${snapshotLine(input.fetchedAt)}`.trim(),
  ];
  const readings = ordered.map(freightReading);
  lines.push(...readings.map((r) => r.line));
  // The rows lead with the index the question names, so the largest move is stated, not left to be read off.
  const moved = readings.filter((r): r is FreightReading & { monthPct: number } => r.monthPct !== null).sort((a, b) => b.monthPct - a.monthPct);
  if (moved.length >= 2) {
    const [top, bottom] = [moved[0]!, moved[moved.length - 1]!];
    lines.push(`Over about a month the largest rise is ${top.monthPct > 0 ? `${top.name} (${signed(top.monthPct)}%)` : 'none'}`
      + ` and the largest fall is ${bottom.monthPct < 0 ? `${bottom.name} (${signed(bottom.monthPct)}%)` : 'none'}.`);
  }
  if (carriers.length && isRow(stress)) {
    const score = num(stress.stressScore);
    const equities = `Listed shipping equities${score !== null ? `, shipping stress score ${Math.round(score)} of 100 (${clean(stress.stressLevel, 20) || 'unrated'})` : ''}: `
      + carriers.slice(0, 5).map((c) => `${clean(c.symbol, 8)} ${num(c.price) ?? '?'} (${signed(num(c.changePct) ?? 0, 2)}% today)`).join(', ')
      + '. BDRY is a dry-bulk freight futures fund, not the Baltic Dry Index itself.';
    // The indices are the block; the equities line joins only while it fits whole.
    if (indices.length === 0) lines.push(equities, snapshotLine(input.fetchedAt));
    else if (lines.join('\n').length + equities.length + 1 <= MAX_DATASET_BLOCK_CHARS) lines.push(equities);
  }
  return lines.filter(Boolean).join('\n');
}

// ── Capital flows ────────────────────────────────────────────────────────────

interface FlowRow {
  code: string;
  yearly: boolean;
  period: string;
  inflowState: string;
  outflowState: string;
  inflowZ: number | null;
  outflowZ: number | null;
  inflows: number | null;
  outflows: number | null;
  net: number | null;
  inflowsPctGdp: number | null;
  entry: Row;
}

function flowRow(code: string, entry: Row): FlowRow | null {
  const bop = isRow(entry.bop) ? entry.bop : null;
  if (!bop) return null;
  const state = isRow(bop.state) ? bop.state : {};
  const totals = isRow(bop.trailing4q) ? bop.trailing4q : isRow(bop.latestYear) ? bop.latestYear : {};
  return {
    code,
    // The seeder writes one year's totals, and no episode state, for a country that reports once a year.
    yearly: !isRow(bop.trailing4q) && isRow(bop.latestYear),
    period: clean(bop.latestPeriod, 10),
    inflowState: clean(state.inflow, 16),
    outflowState: clean(state.outflow, 16),
    inflowZ: num(state.inflowZ),
    outflowZ: num(state.outflowZ),
    inflows: num(totals.inflowsUsdBn),
    outflows: num(totals.outflowsUsdBn),
    net: num(totals.netUsdBn),
    inflowsPctGdp: num(totals.inflowsPctGdp),
    entry,
  };
}

function usdBn(n: number | null): string {
  return n === null ? 'not reported' : `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(Math.abs(n) >= 100 ? 0 : 1)} bn`;
}

function flowLine(r: FlowRow): string {
  // Both sides are named once either is flagged: beside "inflow stop" alone, an unflagged outflow z-score was read as an episode.
  const episodes = r.inflowState || r.outflowState ? `inflow ${r.inflowState || 'none'}, outflow ${r.outflowState || 'none'}` : '';
  const span = r.yearly ? `the year ${r.period || 'not given'}, yearly data` : `four quarters to ${r.period || 'a period not given'}`;
  return `- ${countryName(r.code)} (${span}): foreign inflows ${usdBn(r.inflows)}`
    + `${r.inflowsPctGdp !== null ? ` (${r.inflowsPctGdp.toFixed(1)}% of GDP)` : ''}, residents' outflows ${usdBn(r.outflows)}, net ${usdBn(r.net)}`
    + `${r.inflowZ !== null ? `; inflow z ${signed(r.inflowZ, 2)}` : ''}${r.outflowZ !== null ? `, outflow z ${signed(r.outflowZ, 2)}` : ''}`
    + `; episode: ${r.yearly ? 'not assessed for a country that reports yearly' : episodes || 'none'}`;
}

/** "Foreign holdings of its securities: +5.4% in 2025", or nothing when the entry has no holdings reading. */
function holdingsLine(entry: Row): string {
  const portfolio = isRow(entry.portfolio) ? entry.portfolio : {};
  const change = num(portfolio.changePct);
  return change === null ? '' : `Foreign holdings of its securities: ${signed(change)}% in ${num(portfolio.year) ?? 'the latest year'}`;
}

/** The lines under a country's totals: its latest period's inflows by type, and foreign holdings of its securities. */
function flowDetail(r: FlowRow): string[] {
  const bop = isRow(r.entry.bop) ? r.entry.bop : {};
  const series = rows(bop.series);
  const quarter = series[series.length - 1];
  const inflows = quarter && isRow(quarter.inflows) ? quarter.inflows : null;
  const byType = quarter && inflows
    ? `${r.yearly ? 'The year' : 'Latest quarter'} ${clean(quarter.period, 10)}, foreign inflows by type: direct investment ${usdBn(num(inflows.fdi))}, portfolio (stocks and bonds) ${usdBn(num(inflows.portfolio))}, loans and deposits ${usdBn(num(inflows.other))}`
    : '';
  return [byType, holdingsLine(r.entry)].filter(Boolean).map((line) => `  ${line}`);
}

/**
 * The block for a question that names up to four countries: every country's
 * totals, then each one's detail lines while they fit. The loader cuts a block
 * at the cap, and a country cut there would be lost without a word.
 */
function scopedFlowLines(head: readonly string[], pool: readonly FlowRow[], holdingsOnly: readonly string[]): string[] {
  const totals = pool.map(flowLine);
  const details = pool.map(flowDetail);
  const withDetail = details.filter((d) => d.length > 0).length;
  const left = (shown: number) => `The inflows by type and the foreign holdings are given for ${shown} of the ${withDetail} countries.`;
  const fixed = [...head, ...totals, ...holdingsOnly].join('\n').length;
  const fit = (reserve: number) => {
    let room = MAX_DATASET_BLOCK_CHARS - fixed - reserve;
    return details.map((d) => {
      const cost = d.reduce((sum, line) => sum + line.length + 1, 0);
      if (d.length === 0 || cost > room) return false;
      room -= cost;
      return true;
    });
  };
  // Room for the closing line is taken only when some detail has to go.
  let shown = fit(0);
  if (shown.filter(Boolean).length < withDetail) shown = fit(left(0).length + 1);
  const count = shown.filter(Boolean).length;
  return [
    ...head,
    ...pool.flatMap((_, i) => [totals[i]!, ...(shown[i] ? details[i]! : [])]),
    ...holdingsOnly,
    ...(count < withDetail ? [left(count)] : []),
  ];
}

export function buildCapitalFlows(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !isRow(data.countries)) return null;
  const all = Object.entries(data.countries).flatMap(([code, entry]) => (isRow(entry) ? flowRow(iso2(code), entry) ?? [] : []));
  if (all.length === 0) return null;
  const latest = isRow(data.latest) ? data.latest : {};
  const codes = input.scope ? scopeCodes(input.scope) : null;
  const pool = codes ? all.filter((r) => codes.has(r.code)) : all;
  const where = codes ? ` in ${scopeLabel(input.scope!)}` : '';
  // A country in scope the dataset holds only foreign holdings for: it has no flows, and it is not absent.
  const holdingsRows = codes ? Object.entries(data.countries).flatMap(([code, entry]) => {
    const holdings = isRow(entry) && !isRow(entry.bop) && codes.has(iso2(code)) ? holdingsLine(entry) : '';
    return holdings ? [{ code: iso2(code), line: `- ${countryName(iso2(code))}: no balance-of-payments flows in this dataset. ${holdings}` }] : [];
  }) : [];
  // The countries the question names come before a named region's members, and only they sit beside a region's flows.
  const namedCodes = new Set(input.scope?.countries.map((c) => c.code));
  const namedHoldings = holdingsRows.filter((row) => namedCodes.has(row.code)).slice(0, 4).map((row) => row.line);
  const holdingsOnly = [...namedHoldings, ...holdingsRows.filter((row) => !namedCodes.has(row.code)).map((row) => row.line)].slice(0, 4);

  const lines = [
    `Gross cross-border capital flows, excluding central-bank reserves, from IMF balance-of-payments data for ${all.length} countries. Latest quarter with wide coverage: ${clean(latest.bopQuarter, 10) || 'not given'}. Inflows are foreign money entering; a negative figure means foreigners took money out. Outflows are residents sending money abroad. ${snapshotLine(input.fetchedAt)}`.trim(),
    'An episode flags a year-on-year change in the four-quarter sum that is large against the country\'s own past five years (z is that change in standard deviations): inflows falling = "stop", inflows rising = "surge", outflows rising = "flight", outflows falling = "retrenchment". The data does not group countries as emerging or developed.',
  ];
  if (pool.length === 0) {
    lines.push(...(holdingsOnly.length ? holdingsOnly : [`No country${where} is in the dataset.`]));
    return lines.join('\n');
  }
  if (pool.length <= 4) return scopedFlowLines(lines, pool, holdingsOnly).join('\n');

  const named = (list: FlowRow[], z: (r: FlowRow) => number | null, cap: number) =>
    `${list.slice(0, cap).map((r) => `${countryName(r.code)} (z ${signed(z(r) ?? 0, 2)})`).join(', ') || 'none'}${list.length > cap ? `, and ${list.length - cap} more` : ''}`;
  const stops = pool.filter((r) => r.inflowState === 'stop').sort((a, b) => (a.inflowZ ?? 0) - (b.inflowZ ?? 0));
  const flights = pool.filter((r) => r.outflowState === 'flight').sort((a, b) => (b.outflowZ ?? 0) - (a.outflowZ ?? 0));
  const surges = pool.filter((r) => r.inflowState === 'surge').sort((a, b) => (b.inflowZ ?? 0) - (a.inflowZ ?? 0));
  const retrenchments = pool.filter((r) => r.outflowState === 'retrenchment').sort((a, b) => (a.outflowZ ?? 0) - (b.outflowZ ?? 0));
  const yearly = pool.filter((r) => r.yearly);
  const negative = (list: FlowRow[], cap: number) => list.filter((r) => (r.inflows ?? 0) <= -0.05).sort((a, b) => a.inflows! - b.inflows!)
    .slice(0, cap).map((r) => `${countryName(r.code)} ${usdBn(r.inflows)}`).join(', ');
  // A named country with no flows row has its own line and is not one of the countries counted, so the count's label leaves it out.
  const countedPlaces = codes ? scopeLabel({ ...input.scope!, countries: input.scope!.countries.filter((c) => pool.some((r) => r.code === c.code)) }) : '';
  const counted = countedPlaces ? ` in ${countedPlaces}` : '';
  const lists = (cap: number) => [
    yearly.length
      // Up to three yearly reporters are named: counted only, "1 reports yearly" was taken for the country the question asked about.
      ? `Of ${pool.length} countries${counted}, ${pool.length - yearly.length} report quarterly and are checked for an episode. ${yearly.length <= 3 ? yearly.map((r) => countryName(r.code)).join(', ') : yearly.length} ${yearly.length === 1 ? 'reports yearly and is' : 'report yearly and are'} not.`
      : `Of ${pool.length} countries${counted}:`,
    `Inflow stop (foreign capital pulling back): ${named(stops, (r) => r.inflowZ, cap)}.`,
    `Outflow flight (residents moving money out): ${named(flights, (r) => r.outflowZ, cap)}.`,
    `Inflow surge: ${named(surges, (r) => r.inflowZ, cap)}.`,
    `Outflow retrenchment (residents sending less money abroad): ${named(retrenchments, (r) => r.outflowZ, cap)}.`,
    `Foreign inflows negative over the four quarters: ${negative(pool.filter((r) => !r.yearly), Math.min(6, cap)) || 'none'}.`,
    ...(negative(yearly, 4) ? [`Foreign inflows negative over the latest year, yearly reporters: ${negative(yearly, Math.min(4, cap))}.`] : []),
    ...namedHoldings,
  ];
  const closing = `countries${counted} in detail. The lists above, not these rows, count every country in an episode`;
  // Each list names eight countries and counts the rest. With every list full they name fewer, so the closing line stays inside the cap.
  let cap = 8;
  const overCap = () => [...lines, ...lists(cap), ...shownOf(0, pool.length, closing)].join('\n').length > MAX_DATASET_BLOCK_CHARS;
  while (cap > 1 && overCap()) cap -= 1;
  lines.push(...lists(cap));
  // The rows behind the lists: the countries in a stop or a flight, then the largest by inflows.
  const flagged = [...stops, ...flights.filter((r) => !stops.includes(r))];
  const rest = pool.filter((r) => !flagged.includes(r)).sort((a, b) => Math.abs(b.inflows ?? 0) - Math.abs(a.inflows ?? 0));
  return fitRows(lines, [...flagged, ...rest].map(flowLine), closing, 5).join('\n');
}

// ── Central-bank policy rates ────────────────────────────────────────────────

export function buildPolicyRates(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.rates)) return null;
  const all = rows(data.rates).filter((r) => num(r.rate) !== null);
  if (all.length === 0) return null;
  const codes = input.scope ? scopeCodes(input.scope) : null;
  // The euro area has no ISO country code: "ECB" and "euro" name it.
  const { ordered } = namedFirst(
    [...all.filter((r) => codes?.has(iso2(r.countryCode))), ...all.filter((r) => !codes?.has(iso2(r.countryCode)))],
    input.question,
    (r) => `${clean(r.centralBank, 50)} ${clean(r.countryName, 40)}${iso2(r.countryCode) === 'XM' ? ' ecb euro eurozone european' : ''}`,
  );
  const lines = [
    `Central-bank policy rates for ${all.length} economies, as the Bank for International Settlements publishes them: one headline rate per central bank, by month. The dataset does not carry a bank's other rates (deposit, lending or refinancing) separately. ${snapshotLine(input.fetchedAt)}`.trim(),
  ];
  for (const r of ordered) {
    const rate = num(r.rate)!;
    // The seeder repeats the rate as `previousRate` when it read one month, and `previousDate` is empty then. Saying
    // nothing was not enough: answers then called the rate unchanged, so the line says no change can be read.
    const single = 'previousDate' in r && !clean(r.previousDate, 10);
    const previous = single ? null : num(r.previousRate);
    lines.push(`- ${clean(r.centralBank, 50) || 'Central bank'} (${clean(r.countryName, 40)}): ${rate}% as of ${clean(r.date, 10) || 'date not given'}`
      + (single ? '. BIS has published no later month for it, and no earlier month was read, so whether the rate changed is not known.'
        : previous === null ? '' : previous === rate ? ', unchanged from the month before' : `, ${rate > previous ? 'up' : 'down'} from ${previous}% the month before`));
  }
  if (codes && !all.some((r) => codes.has(iso2(r.countryCode)))) lines.push(`No central bank of ${scopeLabel(input.scope!)} is in the dataset.`);
  return lines.join('\n');
}

// ── Fear & Greed ─────────────────────────────────────────────────────────────

export function buildFearGreed(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !isRow(data.composite) || num(data.composite.score) === null) return null;
  const composite = data.composite;
  const previous = num(composite.previous);
  const header = isRow(data.headerMetrics) ? data.headerMetrics : {};
  const metric = (key: string) => (isRow(header[key]) ? header[key] as Row : {});
  const lines = [
    `World Monitor's Fear & Greed composite for US markets: ${Math.round(num(composite.score)!)} of 100, "${clean(composite.label, 20) || 'unlabelled'}"${/neutral/i.test(clean(composite.label, 20)) ? ', neither fear nor greed' : ''}${previous !== null ? ` (previous reading ${Math.round(previous)})` : ''}. 0 is extreme fear, 100 extreme greed. It blends ten categories and is not the CNN index. Computed ${clean(data.timestamp, 16).replace('T', ' ') || utcDay(input.fetchedAt)} UTC.`,
  ];
  const cnn = metric('cnnFearGreed');
  if (num(cnn.value) !== null) lines.push(`CNN Fear & Greed, a separate index that is one of its inputs: ${Math.round(num(cnn.value)!)}${clean(cnn.label, 20) ? `, "${clean(cnn.label, 20)}"` : ''}.`);
  const categories = isRow(data.categories) ? Object.entries(data.categories).filter((e): e is [string, Row] => isRow(e[1]) && num(e[1].score) !== null) : [];
  if (categories.length) {
    lines.push(`Category scores that make up the composite (0 fear to 100 greed): ${categories
      .sort((a, b) => num(a[1].score)! - num(b[1].score)!)
      .map(([name, c]) => `${clean(name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase(), 20)} ${Math.round(num(c.score)!)}`).join(', ')}.`);
  }
  const readings = [
    num(metric('vix').value) !== null ? `VIX ${num(metric('vix').value)}` : '',
    num(metric('hySpread').value) !== null ? `high-yield credit spread ${num(metric('hySpread').value)} percentage points` : '',
    num(metric('pctAbove200d').value) !== null ? `${num(metric('pctAbove200d').value)}% of S&P 500 stocks above their 200-day average` : '',
    num(metric('aaiBull').value) !== null && num(metric('aaiBear').value) !== null ? `AAII survey ${num(metric('aaiBull').value)}% bullish, ${num(metric('aaiBear').value)}% bearish` : '',
  ].filter(Boolean);
  if (readings.length) lines.push(`Inputs: ${readings.join('; ')}.`);
  return lines.join('\n');
}

// ── Blocks only the router loads ─────────────────────────────────────────────

const WEATHER_ALERTS: DatasetBlockDefinition = {
  id: 'weatherAlerts',
  label: 'WeatherAlerts',
  title: 'Weather Alerts',
  panels: [],
  layers: ['weather'],
  keys: () => ['weather:alerts:v1'],
  build: ([data], input) => buildWeatherAlerts(data, input),
};

const CLIMATE_ANOMALIES: DatasetBlockDefinition = {
  id: 'climateAnomalies',
  label: 'Climate',
  title: 'Climate Anomalies',
  panels: ['climate'],
  layers: ['climate'],
  keys: () => ['climate:anomalies:v2'],
  build: ([data], input) => buildClimateAnomalies(data, input),
};

const AIR_QUALITY: DatasetBlockDefinition = {
  id: 'airQuality',
  label: 'AirQuality',
  title: 'Air Quality',
  panels: [],
  layers: [],
  keys: () => ['health:air-quality:v1'],
  build: ([data], input) => buildAirQuality(data, input),
};

const RESERVOIR_LEVELS: DatasetBlockDefinition = {
  id: 'reservoirLevels',
  label: 'Reservoirs',
  title: 'Reservoir Levels',
  panels: ['reservoir-levels'],
  layers: ['reservoirLevels'],
  keys: () => ['climate:reservoir-levels:v1'],
  build: ([data], input) => buildReservoirLevels(data, input),
};

const CYCLONE_BULLETINS: DatasetBlockDefinition = {
  id: 'cycloneBulletins',
  label: 'MarineBulletins',
  title: 'India Cyclone and Marine Bulletins',
  panels: [],
  layers: ['weather'],
  keys: () => ['weather:imd-cyclone-marine:v1'],
  build: ([data], input) => buildCycloneBulletins(data, input),
};

const FREIGHT_RATES: DatasetBlockDefinition = {
  id: 'freightRates',
  label: 'Freight',
  title: 'Freight Rates',
  panels: ['supply-chain'],
  layers: [],
  keys: () => ['supply_chain:shipping:v2', 'supply_chain:shipping_stress:v1'],
  parts: ['freight-rate indices', 'listed shipping equities'],
  build: ([rates, stress], input) => buildFreightRates(rates, stress, input),
};

const CAPITAL_FLOWS: DatasetBlockDefinition = {
  id: 'capitalFlows',
  label: 'CapitalFlows',
  title: 'Capital Flows',
  panels: [],
  layers: [],
  keys: () => ['economic:capital-flows:v1'],
  build: ([data], input) => buildCapitalFlows(data, input),
};

const POLICY_RATES: DatasetBlockDefinition = {
  id: 'policyRates',
  label: 'PolicyRates',
  title: 'Central Bank Policy Rates',
  panels: ['centralbanks'],
  layers: [],
  keys: () => ['economic:bis:policy:v1'],
  build: ([data], input) => buildPolicyRates(data, input),
};

const FEAR_GREED: DatasetBlockDefinition = {
  id: 'fearGreed',
  label: 'FearGreed',
  title: 'Fear & Greed',
  panels: ['fear-greed'],
  layers: [],
  keys: () => ['market:fear-greed:v1'],
  build: ([data], input) => buildFearGreed(data, input),
};

// ── The tool table ───────────────────────────────────────────────────────────

export interface AnalystDataTool {
  /** The MCP tool that serves this data: the name the router, the battery and the registry share. */
  tool: string;
  /** One line written for the router. The MCP description is written for a different reader. */
  catalog: string;
  /**
   * The blocks a pick can load, by the dataset name the router passes. A tool
   * with one entry has no choice to make; a pick that names none loads them all.
   */
  datasets: Readonly<Record<string, DatasetBlockDefinition>>;
}

/** A hand-built builder from chat-analyst-datasets.ts: the router reuses it as it is. */
function existing(id: AnalystDatasetId): DatasetBlockDefinition {
  return DATASET_BY_ID.get(id)!;
}

export const ANALYST_DATA_TOOLS: readonly AnalystDataTool[] = [
  {
    tool: 'get_natural_disasters',
    catalog: 'Earthquakes of magnitude 4.5+ in the past week, satellite fire detections and wildfires, and open natural events: tropical storms, cyclones, typhoons, volcanoes, floods, droughts',
    datasets: { earthquakes: existing('earthquakes'), wildfires: existing('wildfires'), events: existing('naturalEvents') },
  },
  {
    tool: 'get_climate_data',
    catalog: 'Weather alerts in force (US National Weather Service, Canada, other national services: storm, flood, wind, heat, snow warnings) and weekly temperature and rainfall anomalies by region',
    datasets: { weather_alerts: WEATHER_ALERTS, temperature_anomalies: CLIMATE_ANOMALIES },
  },
  {
    tool: 'get_imd_cyclone_marine',
    catalog: 'India Meteorological Department sea and coastal bulletins: depression and cyclone warnings, wind, sea state and port signals for the Bay of Bengal, the Arabian Sea and India\'s coasts',
    datasets: { bulletins: CYCLONE_BULLETINS },
  },
  {
    tool: 'get_reservoir_levels',
    catalog: 'Water levels of about 50 strategic reservoirs and dams (Nile, Tigris-Euphrates, Mekong, Colorado and others) from satellite altimetry: low, falling or record levels',
    datasets: { levels: RESERVOIR_LEVELS },
  },
  {
    tool: 'get_health_signals',
    catalog: 'Disease outbreak reports (cholera, Ebola, mpox, measles and others) and air quality: PM2.5 and AQI readings by monitoring station and country',
    datasets: { outbreaks: existing('diseaseOutbreaks'), air_quality: AIR_QUALITY },
  },
  {
    tool: 'get_military_posture',
    catalog: 'Military aircraft and naval vessels seen per watched theater (Iran, Taiwan Strait, Baltic, Black Sea, Korea, South China Sea, Eastern Mediterranean, Israel/Gaza, Red Sea), posture level, surges, and aircraft types such as tankers and AWACS',
    datasets: { posture: existing('militaryPosture') },
  },
  {
    tool: 'get_chokepoint_status',
    catalog: 'Daily vessel transit counts against baseline, oil flow and disruption status for shipping chokepoints: Suez, Red Sea/Bab el-Mandeb, Hormuz, Panama, Malacca, Bosphorus and others',
    datasets: { transits: existing('chokepoints') },
  },
  {
    tool: 'get_supply_chain_data',
    catalog: 'Shipping freight rates: Baltic Dry Index (BDI) and its ship-size indices, Shanghai container freight indices (SCFI, CCFI), US freight indices, and listed shipping equities',
    datasets: { freight_rates: FREIGHT_RATES },
  },
  {
    tool: 'get_cyber_threats',
    catalog: 'Cyber threat indicators: malware families, command-and-control servers, phishing and malicious hosts, by severity, type and hosting country',
    datasets: { threats: existing('cyberThreats') },
  },
  {
    tool: 'get_infrastructure_status',
    catalog: 'Internet outages and shutdowns by country, traffic anomalies, and DDoS attack activity',
    datasets: { outages: existing('internetOutages') },
  },
  {
    tool: 'get_sanctions_data',
    catalog: 'Sanctions: countries under the most designations, and new OFAC and other list additions and removals',
    datasets: { sanctions: existing('sanctions') },
  },
  {
    tool: 'get_displacement_data',
    catalog: 'Refugees, asylum seekers and internally displaced people by country of origin and host country',
    datasets: { displacement: existing('displacement') },
  },
  {
    tool: 'get_aviation_status',
    catalog: 'Airport delays, ground stops and closures at about 85 major airports worldwide, by airport code and severity',
    datasets: { delays: existing('aviationDelays') },
  },
  {
    tool: 'get_focal_points',
    catalog: 'Focal points and hotspots to watch: places where news, military, protest and other signals converge right now',
    datasets: { focal_points: existing('focalPoints') },
  },
  {
    tool: 'get_fred_series',
    catalog: 'United States macro series only: CPI inflation, unemployment rate, Fed funds rate, 10-year Treasury yield, yield curve, GDP',
    datasets: { us_macro: existing('macroSeries') },
  },
  {
    tool: 'get_economic_data',
    catalog: 'Central-bank policy interest rates and whether a bank changed its rate: Federal Reserve, ECB, Bank of England, Bank of Japan, People\'s Bank of China, Reserve Bank of India, Bank of Korea, Bank of Canada, Swiss National Bank, Australia, Singapore, Brazil',
    datasets: { policy_rates: POLICY_RATES },
  },
  {
    tool: 'get_capital_flows',
    catalog: 'Cross-border capital flows by country: foreign inflows, residents\' outflows, capital flight, sudden stops and surges, foreign holdings of a country\'s securities',
    datasets: { flows: CAPITAL_FLOWS },
  },
  {
    tool: 'get_market_data',
    catalog: 'The Fear & Greed index and the market sentiment readings behind it: VIX, market breadth, credit spreads, the AAII investor survey. No stock, index, commodity, currency or crypto prices',
    datasets: { fear_greed: FEAR_GREED },
  },
];

const TOOL_BY_NAME = new Map(ANALYST_DATA_TOOLS.map((t) => [t.tool, t]));

/** One router pick: a tool and the datasets of it the question needs. */
export interface DataToolPick {
  tool: string;
  datasets: readonly string[];
}

/** A router may pick this many tools. */
export const MAX_DATA_TOOL_PICKS = 3;

/**
 * The picks in a router reply, or null when the reply is not the JSON object
 * asked for. A tool or dataset that is not in the table is dropped: the reply
 * is model output, and only names from the table may choose a block.
 */
export function parseDataToolPicks(reply: unknown): DataToolPick[] | null {
  let parsed = reply;
  if (typeof reply === 'string') {
    const start = reply.indexOf('{');
    const end = reply.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(reply.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!isRow(parsed) || !Array.isArray(parsed.tools)) return null;
  // A tool maps to the datasets named for it, or to null for all of them.
  const picks = new Map<string, Set<string> | null>();
  for (const item of parsed.tools) {
    const tool = isRow(item) && typeof item.name === 'string' ? TOOL_BY_NAME.get(item.name.trim()) : undefined;
    if (!tool) continue;
    const named = isRow(item) && Array.isArray(item.datasets) ? item.datasets : [];
    const valid = named.flatMap((name) => (typeof name === 'string' && Object.prototype.hasOwnProperty.call(tool.datasets, name.trim()) ? [name.trim()] : []));
    // Names were given and none is this tool's: load nothing for it, not every dataset it has.
    if (named.length > 0 && valid.length === 0 && Object.keys(tool.datasets).length > 1) continue;
    const earlier = picks.get(tool.tool);
    // A pick of every dataset stays one when the reply names the tool again with a single dataset.
    if (valid.length === 0 || earlier === null) {
      picks.set(tool.tool, null);
      continue;
    }
    const datasets = earlier ?? new Set<string>();
    for (const name of valid) datasets.add(name);
    picks.set(tool.tool, datasets);
  }
  return [...picks.entries()].slice(0, MAX_DATA_TOOL_PICKS).map(([tool, datasets]) => ({ tool, datasets: datasets ? [...datasets] : [] }));
}

/** The blocks the picks load, in pick order, each once. */
export function pickedBlockDefinitions(picks: readonly DataToolPick[]): DatasetBlockDefinition[] {
  const defs = new Map<string, DatasetBlockDefinition>();
  for (const pick of picks) {
    const tool = TOOL_BY_NAME.get(pick.tool);
    if (!tool) continue;
    const names = pick.datasets.length ? pick.datasets : Object.keys(tool.datasets);
    for (const name of names) {
      const def = Object.prototype.hasOwnProperty.call(tool.datasets, name) ? tool.datasets[name] : undefined;
      if (def) defs.set(def.id, def);
    }
  }
  return [...defs.values()];
}

/** The tool list the router reads: one line per tool, with its dataset names when it has a choice. */
export function dataToolCatalog(): string {
  return ANALYST_DATA_TOOLS.map((t) => {
    const names = Object.keys(t.datasets);
    return `${t.tool}: ${t.catalog}${names.length > 1 ? ` | datasets: ${names.join(', ')}` : ''}`;
  }).join('\n');
}
