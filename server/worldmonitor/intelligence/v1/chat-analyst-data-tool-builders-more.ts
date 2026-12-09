/**
 * Additional domain payload builders for WM Analyst's data-routed blocks (#12102).
 *
 * Kept separate from `chat-analyst-data-tool-builders.ts` and
 * `chat-analyst-data-tools.ts` so each module stays compact and focused.
 * Every string that reaches a block goes through `clean`
 * (`sanitizeForPromptLine`): each payload carries third-party text.
 */
import {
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
  type DatasetBuildInput,
  type Row,
} from './chat-analyst-datasets';
import { normalizePhrase } from './chat-analyst-vocabulary';
import { fitRows, iso2, namedFirst, signed, tally } from './chat-analyst-data-tool-builders';
import ISO2_TO_ISO3 from '../../../../shared/iso2-to-iso3.js';
import { countryMentionTerms } from '../../../../shared/country-mention.js';

// ── Government debt ──────────────────────────────────────────────────────────

const ISO3_TO_ISO2 = new Map(Object.entries(ISO2_TO_ISO3 as Record<string, string>).map(([two, three]) => [three, two]));
const MAX_DEBT_ROWS = 12;

function usdAmount(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e12) return `$${(n / 1e12).toFixed(2)} trillion`;
  if (abs >= 1e9) return `$${(n / 1e9).toFixed(1)} billion`;
  return `$${int(n / 1e6)} million`;
}

export function buildGovernmentDebt(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.entries)) return null;
  const all = rows(data.entries)
    .map((e) => ({ e, code: ISO3_TO_ISO2.get(clean(e.iso3, 3).toUpperCase()) ?? '', ratio: num(e.debtToGdp) }))
    .filter((r): r is { e: Row; code: string; ratio: number } => r.code !== '' && r.ratio !== null)
    .sort((a, b) => b.ratio - a.ratio)
    .map((r, idx) => ({ ...r, rank: idx + 1 }));
  if (all.length === 0) return null;
  const codes = input.scope ? scopeCodes(input.scope) : null;
  const listed = codes ? all.filter((r) => codes.has(r.code)) : all;
  const line = (r: (typeof all)[number]) => {
    const debt = num(r.e.debtUsd);
    // `annualGrowth` is the percent change in the ratio itself; zero also stands for "no prior year".
    const growth = num(r.e.annualGrowth);
    const prior = growth && growth > -100 ? r.ratio / (1 + growth / 100) : null;
    return `- ${countryName(r.code)}: ${r.ratio.toFixed(1)}% of GDP${prior !== null ? `, ${growth! > 0 ? 'up' : 'down'} from ${prior.toFixed(1)}% a year earlier` : ''}`
      + `${debt !== null ? `, about ${usdAmount(debt)}` : ''}`
      + ` (rank ${r.rank} of ${all.length}; ${clean(r.e.source, 50) || 'source not given'})`;
  };
  // The seeder anchors the United States figure to the Treasury's own total and says so in the row's source.
  const treasury = all.some((r) => r.code === 'US' && /treasury/i.test(clean(r.e.source, 50)));
  const lines = [
    `General government gross debt for ${all.length} countries, as a share of GDP, from the IMF World Economic Outlook. The dollar figure is a running estimate from that ratio, not a reported number${treasury ? ', except for the United States, where it runs from the Treasury\'s reported total' : ''}. ${snapshotLine(input.fetchedAt)}`.trim(),
  ];
  if (codes && listed.length === 0) {
    lines.push(`No government debt figure is covered here for ${scopeLabel(input.scope!)}.`);
    return lines.join('\n');
  }
  const topRows = listed.slice(0, MAX_DEBT_ROWS).map(line);
  return fitRows(
    lines,
    topRows,
    codes ? `countries in ${scopeLabel(input.scope!)}, highest debt ratio first` : 'countries, highest debt ratio first',
    MAX_DEBT_ROWS,
    listed.length,
  ).join('\n');
}

// ── Country macro indicators ─────────────────────────────────────────────────

interface MacroIndicator { key: string; part: 0 | 1 | 2; label: string; words: readonly string[]; format: (n: number) => string }

const pct = (n: number) => `${n.toFixed(1)}%`;
const COUNTRY_MACRO_INDICATORS: readonly MacroIndicator[] = [
  { key: 'inflationPct', part: 0, label: 'inflation, annual average', words: ['inflation', 'prices', 'cpi'], format: pct },
  { key: 'realGdpGrowthPct', part: 1, label: 'real GDP growth', words: ['growth', 'gdp', 'growing', 'recession', 'economy'], format: pct },
  { key: 'unemploymentPct', part: 2, label: 'unemployment', words: ['unemployment', 'jobless', 'jobs'], format: pct },
  { key: 'currentAccountPct', part: 0, label: 'current account, share of GDP', words: ['current account'], format: pct },
  { key: 'gdpPerCapitaUsd', part: 1, label: 'GDP per person', words: ['per capita', 'per person'], format: (n) => `$${int(n)}` },
];
const MAX_COUNTRY_MACRO_ROWS = 10;

/** The year one indicator's figure is for: its own period when the payload gives one, else the row's. */
function macroYear(entry: Row, key: string): number | null {
  return (isRow(entry.periods) ? num(entry.periods[key]) : null) ?? num(entry.year);
}

function countryMacroLine(code: string, parts: readonly Row[]): string | null {
  const read = COUNTRY_MACRO_INDICATORS.flatMap((ind) => {
    const entry = isRow(parts[ind.part]![code]) ? parts[ind.part]![code] as Row : {};
    const value = num(entry[ind.key]);
    return value === null ? [] : [{ text: `${ind.label} ${ind.format(value)}`, year: macroYear(entry, ind.key) }];
  });
  const macroEntry = isRow(parts[0]![code]) ? parts[0]![code] as Row : null;
  const endOfPeriod = macroEntry ? num(macroEntry.cpiEopPct) : null;
  if (endOfPeriod !== null) read.push({ text: `inflation at year end ${pct(endOfPeriod)}`, year: macroYear(macroEntry!, 'cpiEopPct') });
  if (read.length === 0) return null;
  const years = new Set(read.map((v) => v.year));
  // One year for the whole row goes beside the country; mixed years go beside each figure.
  const shared = years.size === 1 ? read[0]!.year : null;
  const values = read.map((v) => (years.size === 1 ? v.text : `${v.text} (${v.year ?? 'year not given'})`));
  return `- ${countryName(code)}${years.size === 1 ? ` (${shared ?? 'year not given'})` : ''}: ${values.join('; ')}`;
}

/** `macro`, `growth` and `labor` are the three IMF payloads; any may be missing. */
export function buildCountryMacro(macro: unknown, growth: unknown, labor: unknown, input: DatasetBuildInput): string | null {
  const parts = [macro, growth, labor].map((p) => (isRow(p) && isRow(p.countries) ? p.countries : {}));
  const known = new Set(parts.flatMap((p) => Object.keys(p)));
  if (known.size === 0) return null;
  const codes = input.scope ? scopeCodes(input.scope) : null;
  const lines = [
    `Annual macro indicators for ${known.size} countries from the IMF World Economic Outlook. Each figure is for the year shown; the current year is an IMF estimate, not a monthly reading. ${snapshotLine(input.fetchedAt)}`.trim(),
  ];
  const inScope = codes ? [...codes].filter((code) => known.has(code)) : [];
  if (codes && inScope.length === 0) {
    lines.push(`No macro indicator is covered here for ${scopeLabel(input.scope!)}.`);
    return lines.join('\n');
  }
  if (codes && inScope.length <= 6) {
    const scopedLines = inScope.flatMap((code) => countryMacroLine(code, parts) ?? []);
    if (scopedLines.length === 0) {
      lines.push(`No macro indicator is covered here for ${scopeLabel(input.scope!)}.`);
      return lines.join('\n');
    }
    return fitRows(lines, scopedLines, 'countries', scopedLines.length).join('\n');
  }
  // No country, or a whole region: rank by the indicator the question names.
  // The longest phrase the question holds wins: "GDP per capita" is not a question about GDP growth.
  const indicator = COUNTRY_MACRO_INDICATORS
    .flatMap((ind) => ind.words.filter((w) => input.question.includes(` ${w} `)).map((word) => ({ ind, word })))
    .sort((a, b) => b.word.length - a.word.length)[0]?.ind ?? COUNTRY_MACRO_INDICATORS[0]!;
  const ranked = (codes ? inScope : [...known])
    .flatMap((code) => {
      const entry = parts[indicator.part]![code];
      const value = isRow(entry) ? num(entry[indicator.key]) : null;
      return value === null ? [] : [{ code, value, year: isRow(entry) ? macroYear(entry, indicator.key) : null }];
    })
    .sort((a, b) => b.value - a.value);
  // A year-end figure is not an annual average, so a country with only that one is named beside the ranking, not in it.
  const yearEndOnly = indicator.key === 'inflationPct'
    ? (codes ? inScope : [...known]).flatMap((code) => {
      const entry = parts[0]![code];
      if (!isRow(entry) || num(entry.inflationPct) !== null) return [];
      const value = num(entry.cpiEopPct);
      return value === null ? [] : [{ code, value, year: macroYear(entry, 'cpiEopPct') }];
    }).sort((a, b) => b.value - a.value)
    : [];
  if (ranked.length === 0 && yearEndOnly.length === 0) {
    lines.push(`No ${indicator.label} figure is covered here${codes ? ` for ${scopeLabel(input.scope!)}` : ''}.`);
    return lines.join('\n');
  }
  lines.push(`Ranked by ${indicator.label}${codes ? ` in ${scopeLabel(input.scope!)}` : ''}, highest first:`);
  const lowestLine = ranked.length > 13
    ? `Lowest: ${ranked.slice(-3).reverse().map((r) => `${countryName(r.code)} ${indicator.format(r.value)}`).join(', ')}.`
    : '';
  const yearEndLine = yearEndOnly.length > 0
    ? `Year-end inflation only, no annual average: ${yearEndOnly.slice(0, MAX_COUNTRY_MACRO_ROWS).map((r) => `${countryName(r.code)} ${pct(r.value)} (${r.year ?? 'year not given'})`).join(', ')}${yearEndOnly.length > MAX_COUNTRY_MACRO_ROWS ? `, and ${yearEndOnly.length - MAX_COUNTRY_MACRO_ROWS} more` : ''}.`
    : '';
  const footer = [lowestLine, yearEndLine].filter(Boolean);
  const topRows = ranked.slice(0, MAX_COUNTRY_MACRO_ROWS).map((r) => `- ${countryName(r.code)}: ${indicator.format(r.value)} (${r.year ?? 'year not given'})`);
  const shown = fitRows(
    lines,
    topRows,
    'countries, highest first',
    MAX_COUNTRY_MACRO_ROWS,
    ranked.length,
    footer.reduce((sum, line) => sum + line.length + 1, 0),
  );
  return [...shown, ...footer].join('\n');
}

// ── Reddit ───────────────────────────────────────────────────────────────────

const MAX_REDDIT_ROWS = 10;

export function buildRedditPosts(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.posts)) return null;
  const posts = rows(data.posts).filter((p) => clean(p.title, 200));
  if (posts.length === 0) return null;
  const subreddits = [...new Set(posts.map((p) => clean(p.subreddit, 30)).filter(Boolean))];
  const byVelocity = [...posts].sort((a, b) => (num(b.velocityScore) ?? 0) - (num(a.velocityScore) ?? 0));
  const { ordered, named } = namedFirst(byVelocity, input.question, (p) => clean(p.title, 200));
  const lines = [
    `The ${posts.length} fastest-rising Reddit posts World Monitor holds, all from ${subreddits.map((s) => `r/${s}`).join(' and ')}. It follows a short list of news subreddits, not all of Reddit. Ranked by a velocity score that favours recent, well-upvoted posts. It is what Reddit users are upvoting, not a measure of what is happening. ${snapshotLine(num(data.fetchedAt) ?? input.fetchedAt)}`.trim(),
  ];
  if (named) lines.push(`${named} of the ${posts.length} share a word with the question and lead.`);
  const topRows = ordered.slice(0, MAX_REDDIT_ROWS).map((p) => `- r/${clean(p.subreddit, 30)}: ${clean(p.title, 150)} (${int(num(p.score) ?? 0)} points, ${int(num(p.numComments) ?? 0)} comments, posted ${utcMinute(num(p.createdAt))})`);
  return fitRows(lines, topRows, 'posts, fastest-rising first', MAX_REDDIT_ROWS, ordered.length).join('\n');
}

// ── Tech events ──────────────────────────────────────────────────────────────

/** Words nearly every event title or question about events carries, so they single nothing out. */
const TECH_EVENT_GENERIC_WORDS = [
  'tech', 'technology', 'event', 'events', 'conference', 'conferences', 'summit', 'summits', 'meetup', 'meetups', 'coming', 'upcoming',
  'next', 'month', 'week', 'year', 'major', 'big', 'biggest', 'industry', 'calendar', 'happening', 'scheduled', 'free', 'online', 'dev', 'developer',
];
const MAX_TECH_EVENT_ROWS = 14;

export function buildTechEvents(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.events)) return null;
  const today = utcDay(input.nowMs);
  const events = rows(data.events).filter((e) => typeof e.startDate === 'string' && clean(e.title, 120));
  const upcoming = events
    .filter((e) => (clean(e.endDate, 10) || clean(e.startDate, 10)) >= today)
    .sort((a, b) => (String(a.startDate) < String(b.startDate) ? -1 : String(a.startDate) > String(b.startDate) ? 1 : 0));
  if (events.length === 0) return null;
  // Techmeme lists the industry's major conferences and earnings; dev.events adds local meetups.
  const major = upcoming.filter((e) => clean(e.source, 20) === 'techmeme');
  const majorSet = new Set(major);
  const { ordered, named } = namedFirst(
    [...major, ...upcoming.filter((e) => !majorSet.has(e))],
    input.question,
    (e) => `${clean(e.title, 120)} ${clean(e.location, 60)}`,
    TECH_EVENT_GENERIC_WORDS,
  );
  const lines = [
    `Technology conferences and earnings dates: ${upcoming.length} upcoming or under way as of ${today}, ${major.length} of them from Techmeme's calendar of major events and the rest developer meetups. ${snapshotLine(input.fetchedAt)}`.trim(),
  ];
  if (upcoming.length === 0) {
    lines.push(`No upcoming event is scheduled after ${today}.`);
    return lines.join('\n');
  }
  const topRows = ordered.slice(0, MAX_TECH_EVENT_ROWS).map((e) => {
    const start = clean(e.startDate, 10);
    const end = clean(e.endDate, 10);
    return `- ${clean(e.title, 90)} (${clean(e.type, 20) || 'event'}): ${start}${end && end !== start ? ` to ${end}` : ''}${clean(e.location, 50) ? `, ${clean(e.location, 50)}` : ''}`;
  });
  return fitRows(
    lines,
    topRows,
    named ? 'events, those the question names first' : 'events, major ones first, then by date',
    MAX_TECH_EVENT_ROWS,
    ordered.length,
  ).join('\n');
}

// ── Cross-border arrivals ────────────────────────────────────────────────────

const FLOW_KIND: ReadonlyMap<string, string> = new Map([
  ['outflow', 'people who have left'],
  ['return', 'people who have returned'],
  ['arrival', 'arrivals'],
  ['death', 'dead or missing'],
]);
const MAX_ARRIVAL_SITUATIONS = 3;

const DEMONYM_PHRASES_CACHE = new Map<string, readonly string[]>();

function demonymPhrases(code: string): readonly string[] {
  let phrases = DEMONYM_PHRASES_CACHE.get(code);
  if (phrases === undefined) {
    phrases = countryMentionTerms(code).demonyms.map((name) => ` ${normalizePhrase(name)} `);
    DEMONYM_PHRASES_CACHE.set(code, phrases);
  }
  return phrases;
}

/** How a flow's total was counted. The seeder sums a "monthly" flow from 1 January and keeps each month beside it. */
function flowSpan(flow: Row, currentMonth: string): string {
  const measure = clean(flow.measure, 12);
  const asOf = clean(flow.asOf, 10) || 'date not given';
  if (measure === 'stock') return `in total, a count of people now registered, not a daily or monthly flow, as of ${asOf}`;
  if (measure !== 'monthly') return `(${measure || 'period not given'} count), as of ${asOf}`;
  // Select the latest completed month (< current UTC month) instead of blindly indexing [1].
  const monthRows = rows(flow.months);
  const lastFull = monthRows.find((m) => {
    const ym = clean(m.month, 7);
    return /^\d{4}-\d{2}$/.test(ym) && ym < currentMonth;
  }) ?? monthRows[1];
  const year = /^\d{4}/.exec(asOf)?.[0];
  return `since 1 January${year ? ` ${year}` : ''}, a year-to-date count, not one month's`
    + `${lastFull && num(lastFull.individuals) !== null ? `; ${int(num(lastFull.individuals)!)} in ${clean(lastFull.month, 7)}, the latest full month` : ''}; as of ${asOf}`;
}

/** `named` hosts lead, so a country the question asks about is not cut with the smaller ones. */
function flowLines(flow: Row, hosts: number, named: ReadonlySet<string>, currentMonth: string): string[] {
  const total = num(flow.total);
  const countries = rows(flow.countries).sort((a, b) =>
    Number(named.has(iso2(b.iso2))) - Number(named.has(iso2(a.iso2))) || (num(b.individuals) ?? 0) - (num(a.individuals) ?? 0));
  const head = `  ${clean(flow.label, 70) || FLOW_KIND.get(clean(flow.kind, 12)) || 'Flow'}: ${total !== null ? int(total) : 'total not given'} ${flowSpan(flow, currentMonth)}.`;
  const hostText = countries.slice(0, hosts).map((c) => {
    const change = isRow(c.change) ? c.change : null;
    const delta = change ? num(change.delta) : null;
    return `${clean(c.country, 30)} ${int(num(c.individuals) ?? 0)} (${clean(c.date, 10)}${delta !== null ? `, ${delta >= 0 ? '+' : ''}${int(delta)} since ${clean(change!.since, 10)}` : ''})`;
  }).join('; ');
  const by = clean(flow.measure, 12) === 'monthly' ? 'By country, year to date' : 'By country';
  return hostText ? [head, `  ${by}: ${hostText}${countries.length > hosts ? `; and ${countries.length - hosts} more` : ''}.`] : [head];
}

export function buildCrossBorderArrivals(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.situations)) return null;
  const all = rows(data.situations);
  if (all.length === 0) return null;
  // A question often names the people and not the place ("How many Iranians have
  // crossed?"), and the place resolver leaves a demonym alone. An origin whose
  // people the question names counts as named. The longest name is read first,
  // so "South Sudanese" is not also read as "Sudanese".
  const origins = [...new Set(all.flatMap((s) => [iso2(s.origin), ...rows(s.flows).map((f) => iso2(f.origin))]).filter(Boolean))];
  const peoples = origins.flatMap((code) => demonymPhrases(code).map((phrase) => ({ code, phrase })))
    .sort((a, b) => b.phrase.length - a.phrase.length);
  const people = new Set<string>();
  let unread = input.question;
  for (const { code, phrase } of peoples) {
    if (!unread.includes(phrase)) continue;
    people.add(code);
    unread = unread.split(phrase).join('  ');
  }
  const placeCodes = input.scope ? scopeCodes(input.scope) : null;
  const codes = placeCodes || people.size ? new Set([...(placeCodes ?? []), ...people]) : null;
  const named = [input.scope ? scopeLabel(input.scope) : '', ...[...people].filter((code) => !placeCodes?.has(code)).map(countryName)].filter(Boolean).join(', ');
  // A regional situation has no origin of its own: each of its flows names where people left.
  const leaves = (f: Row) => codes !== null && codes.has(iso2(f.origin));
  const startsIn = (s: Row) => codes !== null && (codes.has(iso2(s.origin)) || rows(s.flows).some(leaves));
  const peopleLeave = (s: Row) => people.has(iso2(s.origin)) || rows(s.flows).some((f) => people.has(iso2(f.origin)));
  const touches = (s: Row) => codes !== null
    && (startsIn(s) || rows(s.flows).some((f) => rows(f.countries).some((c) => codes.has(iso2(c.iso2)))));
  const matched = codes ? all.filter(touches) : [];
  const lines = [
    `Cross-border displacement in ${all.length} situations the UN refugee agency (UNHCR) reports on its Operational Data Portal: people who have crossed a border, by the country now hosting them. ${snapshotLine(input.fetchedAt)}`.trim(),
  ];
  const summary = (s: Row) => {
    const flow = rows(s.flows)[0];
    return `${clean(s.name, 60)}${flow && num(flow.total) !== null ? ` ${int(num(flow.total)!)}` : ''}${s.accelerating === true ? ' (accelerating)' : ''}`;
  };
  if (codes && matched.length === 0) {
    lines.push(`No tracked situation involves ${named}. Tracked: ${all.map((s) => clean(s.name, 60)).join('; ')}.`);
    return lines.join('\n');
  }
  if (!codes) {
    lines.push(`Situations, with the people counted in each one's main flow: ${all.map(summary).join('; ')}.`);
    return lines.join('\n');
  }
  // The situation the named people leave leads, then one that starts in a named country; one that only hosts it follows.
  const rank = (s: Row) => (peopleLeave(s) ? 2 : startsIn(s) ? 1 : 0);
  const ordered = [...matched].sort((a, b) => rank(b) - rank(a));
  const currentMonth = utcDay(input.nowMs).slice(0, 7);
  const hosts = (flow: Row) => rows(flow.countries).some((c) => codes.has(iso2(c.iso2)));
  const topBlocks = ordered.slice(0, MAX_ARRIVAL_SITUATIONS).map((s) => [
    `- ${clean(s.name, 60)}${s.accelerating === true ? ' (accelerating)' : ''}:`,
    ...rows(s.flows)
      .sort((a, b) => (Number(leaves(b)) - Number(leaves(a))) || (Number(hosts(b)) - Number(hosts(a))))
      .slice(0, 2)
      .flatMap((flow) => flowLines(flow, 4, codes, currentMonth)),
  ].join('\n'));
  return fitRows(lines, topBlocks, `situations involving ${named}`, MAX_ARRIVAL_SITUATIONS, ordered.length).join('\n');
}

// ── Radiation ────────────────────────────────────────────────────────────────

const MAX_RADIATION_ROWS = 12;

export function buildRadiation(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.observations)) return null;
  const all = rows(data.observations).filter((o) => num(o.value) !== null);
  if (all.length === 0) return null;
  const severity = (o: Row) => enumWord(o.severity, 'RADIATION_SEVERITY_');
  const flagged = all.filter((o) => {
    const s = severity(o);
    return s !== '' && s !== 'normal' && s !== 'unspecified';
  });
  const flaggedSet = new Set(flagged);
  const scopeNames = input.scope ? new Set([...scopeCodes(input.scope)].map((code) => countryName(code))) : null;
  const inScope = scopeNames ? all.filter((o) => scopeNames.has(clean(o.country, 40))) : [];
  const lines = [
    `Ambient radiation dose rate at ${all.length} monitoring sites (US EPA RadNet and Safecast), each against that site's own baseline. This is a short list of sites, not coverage of every country or of any nuclear plant. ${snapshotLine(num(data.fetchedAt) ?? input.fetchedAt)}`.trim(),
    flagged.length
      ? `${flagged.length} of ${all.length} sites read above their baseline: ${flagged.map((o) => `${clean(o.locationName, 40)} (${severity(o)})`).join(', ')}. The rest are normal.`
      : `All ${all.length} sites read normal against their baseline.`,
    `Sites by country: ${tally(countBy(all, (o) => clean(o.country, 40) || 'country not given'), 8)}.`,
  ];
  if (scopeNames && inScope.length === 0) {
    lines.push(`No monitored site is in ${scopeLabel(input.scope!)}, so there is no radiation reading for ${scopeLabel(input.scope!)}. Sites: ${[...new Set(all.map((o) => `${clean(o.locationName, 40)}, ${clean(o.country, 40)}`))].join('; ')}.`);
    return lines.join('\n');
  }
  const ordered = scopeNames
    ? [...inScope.filter((o) => flaggedSet.has(o)), ...inScope.filter((o) => !flaggedSet.has(o))]
    : [...flagged, ...all.filter((o) => !flaggedSet.has(o))];
  const topRows = ordered.slice(0, MAX_RADIATION_ROWS).map((o) => {
    const baseline = num(o.baselineValue);
    const z = o.zScoreAvailable === true ? num(o.zScore) : null;
    return `- ${clean(o.locationName, 40)}, ${clean(o.country, 40)}: ${num(o.value)} ${clean(o.unit, 10)}${baseline !== null ? `, baseline ${baseline}` : ''}`
      + `, ${severity(o) || 'unrated'}${z !== null ? ` (z ${signed(z, 2)})` : ''}, ${enumWord(o.freshness, 'RADIATION_FRESHNESS_') || 'age unknown'} reading of ${utcMinute(num(o.observedAt))}, ${enumWord(o.confidence, 'RADIATION_CONFIDENCE_') || 'unrated'} confidence`;
  });
  return fitRows(lines, topRows, 'sites', MAX_RADIATION_ROWS, ordered.length).join('\n');
}

// ── Temporal anomalies ───────────────────────────────────────────────────────

const TEMPORAL_TYPE_NAMES: ReadonlyMap<string, string> = new Map([
  ['news', 'news volume'],
  ['satellite_fires', 'satellite fire detections'],
  ['military_flights', 'military flights'],
  ['vessels', 'vessel counts'],
  ['ais_gaps', 'vessel tracking gaps'],
]);
const MAX_TEMPORAL_ANOMALY_ROWS = 10;

export function buildTemporalAnomalies(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !Array.isArray(data.anomalies)) return null;
  const anomalies = rows(data.anomalies).sort((a, b) => Math.abs(num(b.zScore) ?? 0) - Math.abs(num(a.zScore) ?? 0));
  const tracked = (Array.isArray(data.trackedTypes) ? data.trackedTypes : [])
    .map((t) => TEMPORAL_TYPE_NAMES.get(String(t)) ?? clean(t, 30).replace(/_/g, ' '))
    .filter(Boolean);
  const computed = clean(data.computedAt, 16).replace('T', ' ');
  const lines = [
    `Worldwide activity counts compared with the usual level for the same weekday and month, for: ${tracked.join(', ') || 'the tracked activity types'}. One count per type for the whole world, not per country. Computed ${computed ? `${computed} UTC` : utcMinute(input.fetchedAt)}.`,
  ];
  if (anomalies.length === 0) {
    lines.push('No count is flagged right now. A type is checked only once it has enough history for the same weekday and month, and it is not known which types have enough history, so no flagged count does not show that activity is normal. This covers only those activity types, not everything in World Monitor.');
    return lines.join('\n');
  }
  lines.push(`${anomalies.length} flagged:`);
  const topRows = anomalies.slice(0, MAX_TEMPORAL_ANOMALY_ROWS).map((a) => {
    const type = clean(a.type, 30);
    const region = clean(a.region, 40);
    const usual = num(a.expectedCount) ?? 0;
    const multiplier = num(a.multiplier);
    // The producer stores the distance from usual without its sign; the two counts carry the direction.
    const distance = num(a.zScore);
    return `- ${TEMPORAL_TYPE_NAMES.get(type) ?? type.replace(/_/g, ' ')}${region && region !== 'global' ? `, ${region}` : ''}: ${int(num(a.currentCount) ?? 0)} against a usual ${int(usual)}`
      + `${multiplier !== null && usual > 0 ? `, ${Number(multiplier.toFixed(2))} times usual` : ''}${distance !== null ? `, ${Math.abs(distance).toFixed(1)} standard deviations from usual` : ''}, ${clean(a.severity, 20) || 'unrated'} severity`;
  });
  return fitRows(lines, topRows, 'flagged counts, furthest from usual first', MAX_TEMPORAL_ANOMALY_ROWS, anomalies.length).join('\n');
}
