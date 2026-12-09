/**
 * The twelve WM Analyst data router blocks for data the MCP server serves
 * through RPC tools and cache keys a plain block could not read (#12114):
 * their builders, their block definitions, and the two payloads computed on
 * request (the energy shock scenario and keyword spikes).
 *
 * Every string that reaches a block goes through `clean`
 * (`sanitizeForPromptLine`): each payload carries third-party text.
 */
import {
  CHOKEPOINTS,
  MAX_DATASET_BLOCK_CHARS,
  capLines,
  clean,
  countryName,
  int,
  isRow,
  num,
  plural,
  rows,
  scopeCodes,
  scopeLabel,
  snapshotLine,
  utcDay,
  utcMinute,
  type ChokepointName,
  type DatasetBlockDefinition,
  type DatasetBuildInput,
  type DatasetSourceInput,
  type Row,
} from './chat-analyst-datasets';
import type { GeoScope } from './chat-analyst-geo-scope';
import { normalizePhrase } from './chat-analyst-vocabulary';
import { computeEnergyShockScenario } from './compute-energy-shock';
import type { ChokepointDependency } from '../../../../src/generated/server/worldmonitor/supply_chain/v1/service_server';
import type { ComputeEnergyShockScenarioResponse } from '../../../../src/generated/server/worldmonitor/intelligence/v1/service_server';
import { FOOD_STOCKS_WORLD_KEY } from '../../resilience/v1/_food-stocks-query';
import {
  CHOKEPOINT_DEPENDENCIES_KEY,
  chokepointDependencyShardKey,
  enforceDependencyRedistributionPolicy,
  isMatchingShard,
  mapChokepointDependency,
} from '../../supply-chain/v1/_vulnerability-projection';
import { M49_TO_WTO_CODE } from '../../trade/v1/_tradestats-tariff';
import { EU_MEMBER_REPORTERS } from '../../trade/v1/get-bilateral-tariff';
import { CII_RISK_SCORE_CACHE_KEYS } from '../../../_shared/cache-keys';
import { filterRevokedUrls, readRevokedUrlSet } from '../../../_shared/digest-revocations';
import { LASTGOOD_MAX_AGE_MS, lastGoodKey } from '../../news/v1/_lastgood';
import { loadKeywordSpikes, type KeywordSpikesResult } from '../../../_shared/keyword-spikes';
import UN_TO_ISO2 from '../../../../scripts/shared/un-to-iso2.json';
import ISO2_TO_ISO3 from '../../../../shared/iso2-to-iso3.js';
import { DEFAULT_MIN_SPIKE_COUNT } from '../../../../shared/keyword-spike-core.js';
import { scoreHotspotEscalation, type HotspotEscalationReading } from '../../../../shared/analysis-mcp-adapters';
import { INTEL_HOTSPOTS } from '../../../../shared/geo-data';
import { fitRows, iso2, namedFirst, signed } from './chat-analyst-data-tool-builders';

// ── World grain stocks ───────────────────────────────────────────────────────

const FOOD_COMMODITIES: ReadonlyArray<{ id: string; label: string; phrases: readonly string[] }> = [
  { id: 'wheat', label: 'Wheat', phrases: ['wheat'] },
  { id: 'corn', label: 'Corn', phrases: ['corn', 'maize'] },
  { id: 'rice', label: 'Rice', phrases: ['rice'] },
  { id: 'soybeans', label: 'Soybeans', phrases: ['soybeans', 'soybean', 'soy'] },
  { id: 'barley', label: 'Barley', phrases: ['barley'] },
  { id: 'palmOil', label: 'Palm oil', phrases: ['palm oil'] },
];

/** `1000 MT` figures as million tonnes. */
function millionTonnes(thousandTonnes: number): string {
  return `${(thousandTonnes / 1000).toFixed(1)} Mt`;
}

export function buildFoodStocks(data: unknown, input: DatasetBuildInput): string | null {
  // The seeder files USDA rows under USDA's own two-letter country codes, which are not ISO codes
  // (CH is China, RS is Russia), so a country row read by ISO code can be another country's (#12128).
  // The world row has no such key.
  const world = isRow(data) && isRow(data[FOOD_STOCKS_WORLD_KEY]) && isRow((data[FOOD_STOCKS_WORLD_KEY] as Row).commodities)
    ? (data[FOOD_STOCKS_WORLD_KEY] as Row).commodities as Row
    : null;
  if (!world) return null;
  const listed = FOOD_COMMODITIES.filter((c) => isRow(world[c.id]) && num((world[c.id] as Row).endingStocks) !== null);
  if (listed.length === 0) return null;
  const named = listed.filter((c) => c.phrases.some((p) => input.question.includes(` ${p} `)));
  const years = [...new Set(listed.map((c) => clean((world[c.id] as Row).marketingYear, 9)).filter(Boolean))];

  const lines = [
    `World balance of ${listed.length} crops from the USDA's Production, Supply and Distribution estimates, for marketing year ${years.join(' or ') || 'not given'}. A marketing year runs from one harvest to the next, not January to December, and the figures are forecasts the USDA revises each month. Mt is million tonnes. ${snapshotLine(input.fetchedAt)}`.trim(),
    'Stocks-to-use is the stock left at the end of the marketing year as a share of one year\'s consumption.',
  ];
  for (const c of [...named, ...listed.filter((c) => !named.includes(c))]) {
    const row = world[c.id] as Row;
    const ratio = num(row.stocksToUseRatio);
    const production = num(row.production);
    const use = num(row.consumption);
    const trade = num(row.exports);
    lines.push(`- ${c.label}: ending stocks ${millionTonnes(num(row.endingStocks)!)}`
      + `${ratio !== null ? `, stocks-to-use ${(ratio * 100).toFixed(1)}%` : ''}`
      + `${production !== null ? `; production ${millionTonnes(production)}` : ''}`
      + `${use !== null ? `, consumption ${millionTonnes(use)}` : ''}`
      + `${trade !== null ? `, traded across borders ${millionTonnes(trade)}` : ''}`);
  }
  lines.push(`These are world totals only${input.scope ? `: there is no figure here for ${scopeLabel(input.scope)}` : ', not any one country\'s stocks'}. They cover one marketing year, so they cannot show a change from the year before.`);
  return lines.join('\n');
}

// ── Mineral production ───────────────────────────────────────────────────────

const MINERAL_PHRASES: Readonly<Record<string, readonly string[]>> = {
  ree: ['rare earths', 'rare earth', 'rare earth elements'],
  aluminum: ['aluminum', 'aluminium'],
};
const MINERAL_STAGES: ReadonlyArray<[string, string]> = [['mine', 'mine output'], ['refinery', 'refinery output']];

function mineralUnit(unit: unknown): string {
  return clean(unit, 30) || 'units not given';
}

function producerRows(stage: Row): Row[] {
  return rows(stage.countries).sort((a, b) => (num(b.output) ?? -1) - (num(a.output) ?? -1));
}

function producerText(p: Row): string {
  const output = num(p.output);
  const share = num(p.share);
  const name = p.residual === true ? 'other countries together' : clean(p.country, 40) || countryName(p.iso2) || 'unnamed country';
  if (p.withheld === true || output === null) return `${name} (output withheld by the source)`;
  return `${name} ${int(output)}${share !== null ? ` (${share.toFixed(1)}%)` : ''}`;
}

export function buildMineralProduction(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data) || !isRow(data.commodities)) return null;
  const all = Object.values(data.commodities).filter(isRow).filter((c) => isRow(c.stages));
  if (all.length === 0) return null;
  const label = (c: Row) => clean(c.label, 30) || clean(c.id, 30);
  const named = all.filter((c) => [normalizePhrase(label(c)), ...(MINERAL_PHRASES[clean(c.id, 30)] ?? [])].some((p) => p && input.question.includes(` ${p} `)));
  const codes = input.scope ? scopeCodes(input.scope) : null;
  const stagesOf = (c: Row) => MINERAL_STAGES.flatMap(([id, what]) => (isRow((c.stages as Row)[id]) ? [{ what, stage: (c.stages as Row)[id] as Row }] : []));

  const lines = [
    `Output of ${all.length} minerals by country for ${num(data.dataYear) ?? 'the latest year'}, from the US Geological Survey's Mineral Commodity Summaries with British Geological Survey figures where the USGS has none. Mine output and refinery output are separate stages. Most figures are estimates, and a share is of the world total the source gives. ${snapshotLine(input.fetchedAt)}`.trim(),
    `Minerals covered: ${all.map(label).join(', ')}.`,
  ];
  const detailLines: string[] = [];
  const shownNamed = named.slice(0, 4);
  if (named.length > shownNamed.length) {
    lines.push(`Showing the first ${shownNamed.length} of ${named.length} named minerals (${shownNamed.map(label).join(', ')}).`);
  }
  for (const c of shownNamed) {
    const stages = stagesOf(c);
    for (const [id, what] of MINERAL_STAGES) {
      if (!isRow((c.stages as Row)[id])) lines.push(`${label(c)}, ${what}: not in this dataset.`);
    }
    for (const { what, stage } of stages) {
      const producers = producerRows(stage);
      const total = num(stage.worldTotal);
      lines.push(`${label(c)}, ${what}, in ${mineralUnit(stage.unit ?? c.unit)}${total !== null ? `: world total ${int(total)}` : ''}. Its producers are listed below.`);
      const inScope = codes ? producers.filter((p) => codes.has(iso2(p.iso2))) : [];
      detailLines.push(...[...inScope, ...producers.filter((p) => !inScope.includes(p))].slice(0, shownNamed.length > 1 ? 5 : 9).map((p) => `- ${label(c)}, ${what}: ${producerText(p)}`));
      if (codes && inScope.length === 0) detailLines.push(`- ${label(c)}, ${what}: no row for ${scopeLabel(input.scope!)}`);
    }
  }
  if (named.length) return fitRows(lines, detailLines, 'producer rows').join('\n');

  if (codes) {
    const holdings = all.flatMap((c) => stagesOf(c).flatMap(({ what, stage }) => producerRows(stage)
      .filter((p) => codes.has(iso2(p.iso2)))
      .map((p) => ({ share: num(p.share) ?? -1, line: `- ${label(c)}, ${what}: ${producerText(p)} ${p.withheld === true ? '' : mineralUnit(stage.unit ?? c.unit)}`.trim() }))));
    if (holdings.length === 0) {
      lines.push(`No row names ${scopeLabel(input.scope!)} as a producer of any of them. The source lists the main producers of each mineral and groups the rest as other countries.`);
      return lines.join('\n');
    }
    lines.push(`Rows for ${scopeLabel(input.scope!)}, largest share first:`);
    return fitRows(lines, holdings.sort((a, b) => b.share - a.share).map((h) => h.line), 'rows', 12).join('\n');
  }
  lines.push('Largest producer of each:');
  return fitRows(lines, all.flatMap((c) => stagesOf(c).flatMap(({ what, stage }) => {
    const top = producerRows(stage).find((p) => p.residual !== true);
    return top ? [`- ${label(c)}, ${what}: ${producerText(top)} ${mineralUnit(stage.unit ?? c.unit)}`] : [];
  })), 'rows').join('\n');
}

// ── Gold ─────────────────────────────────────────────────────────────────────

function usd(n: number, digits = 2): string {
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function goldPriceLine(extended: unknown): string | null {
  const gold = isRow(extended) && isRow(extended.gold) ? extended.gold : null;
  const price = gold ? num(gold.price) : null;
  if (!gold || price === null) return null;
  const returns = isRow(gold.returns) ? gold.returns : {};
  const range = isRow(gold.range52w) ? gold.range52w : {};
  const moves = ([['w1', '1 week'], ['m1', '1 month'], ['ytd', 'year to date'], ['y1', '1 year']] as const)
    .flatMap(([key, what]) => (num(returns[key]) !== null ? [`${what} ${signed(num(returns[key])!)}%`] : []));
  const hi = num(range.hi);
  const lo = num(range.lo);
  return `Gold futures: ${usd(price)} a troy ounce${moves.length ? `. Change: ${moves.join(', ')}` : ''}`
    + `${hi !== null && lo !== null ? `. 52-week range ${usd(lo)} to ${usd(hi)}` : ''}.`;
}

function goldReserveLines(reserves: unknown): string[] {
  if (!isRow(reserves)) return [];
  const month = clean(reserves.asOfMonth, 7) || 'month not given';
  const holders = rows(reserves.topHolders);
  const mover = (m: Row) => `${clean(m.name, 30) || clean(m.iso3, 3)} ${signed(num(m.deltaTonnes12m) ?? 0)} t`;
  // The IMF series is in dollars for some months. The seeder then writes tonnes as 0 and leaves the buyer lists empty.
  if (reserves.valueIsOunces !== true) {
    const byShare = [...holders].filter((h) => num(h.pctOfReserves) !== null).sort((a, b) => num(b.pctOfReserves)! - num(a.pctOfReserves)!);
    return [
      `Central-bank gold, IMF reserve data for ${month}: this snapshot has only the share of each bank's total reserves held in gold. It has no tonnes held and no purchases or sales, so it does not show how much gold central banks are buying.`,
      ...(byShare.length ? [`Highest gold share of reserves among ${holders.length} large holders: ${byShare.slice(0, 8).map((h) => `${clean(h.name, 30)} ${num(h.pctOfReserves)!.toFixed(1)}%`).join(', ')}.`] : []),
    ];
  }
  const total = num(reserves.totalTonnes);
  const buyers = rows(reserves.topBuyers12m);
  const sellers = rows(reserves.topSellers12m);
  return [
    `Central-bank gold, IMF reserve data for ${month}${total !== null ? `: ${int(total)} tonnes held by the reporting banks` : ''}. Changes are over 12 months and cover only banks that report to the IMF.`,
    ...(buyers.length ? [`Largest buyers over 12 months: ${buyers.slice(0, 8).map(mover).join(', ')}.`] : ['No bank shows a 12-month purchase in this snapshot.']),
    ...(sellers.length ? [`Largest sellers over 12 months: ${sellers.slice(0, 5).map(mover).join(', ')}.`] : []),
    ...(holders.length ? [`Largest holders: ${holders.slice(0, 8).map((h) => `${clean(h.name, 30)} ${int(num(h.tonnes) ?? 0)} t`).join(', ')}.`] : []),
  ];
}

function goldEtfLine(etf: unknown): string | null {
  const tonnes = isRow(etf) ? num(etf.tonnes) : null;
  if (!isRow(etf) || tonnes === null) return null;
  const aum = num(etf.aumUsd);
  const moves = ([['changeW1Tonnes', '1 week'], ['changeM1Tonnes', '1 month'], ['changeY1Tonnes', '1 year']] as const)
    .flatMap(([key, what]) => (num(etf[key]) !== null ? [`${what} ${signed(num(etf[key])!, 2)} t`] : []));
  return `SPDR Gold Shares (GLD), the largest gold ETF, held ${tonnes.toLocaleString('en-US')} tonnes on ${clean(etf.asOfDate, 10) || 'date not given'}`
    + `${aum !== null ? ` (${usd(aum / 1e9, 1)} billion)` : ''}${moves.length ? `. Change in holdings: ${moves.join(', ')}` : ''}.`;
}

function goldPositioningLine(cot: unknown): string | null {
  const gold = isRow(cot) ? rows(cot.instruments).find((i) => clean(i.code, 4) === 'GC') : undefined;
  const funds = gold && isRow(gold.managedMoney) ? gold.managedMoney : null;
  if (!gold || !funds || num(funds.longPositions) === null || num(funds.shortPositions) === null) return null;
  const weekly = num(funds.wowNetDelta);
  const interest = num(gold.openInterest);
  const long = num(funds.longPositions)!;
  const short = num(funds.shortPositions)!;
  // The net is worked out here. Given only the two sides, the short side was reported as a net short.
  const net = long === short ? 'hold equal long and short positions' : `are net ${long > short ? 'long' : 'short'} by ${int(Math.abs(long - short))} contracts`;
  return `CFTC report of ${clean(gold.reportDate, 10) || 'date not given'} on COMEX gold futures: managed-money funds ${net} (${int(long)} long, ${int(short)} short)`
    + `${weekly !== null ? `, a net change of ${weekly > 0 ? '+' : ''}${int(weekly)} contracts on the week` : ''}${interest !== null ? `; open interest ${int(interest)} contracts` : ''}.`;
}

export function buildGoldMarket(extended: unknown, reserves: unknown, etf: unknown, cot: unknown, input: DatasetBuildInput): string | null {
  const reserveLines = goldReserveLines(reserves);
  const lines = [goldPriceLine(extended), ...reserveLines, goldEtfLine(etf), goldPositioningLine(cot)].filter((line): line is string => line !== null);
  if (lines.length === 0) return null;
  // The reserve line says the snapshot holds no purchases. Without it, answers read central-bank selling into the fund and the price.
  if (reserveLines.length === 0) lines.push('The price, the fund\'s holdings and the futures positions are other investors\' moves. They do not show central-bank buying or selling.');
  return [`Gold: futures price, central-bank reserves, the largest gold fund's holdings and futures positioning. ${snapshotLine(input.fetchedAt)}`.trim(), ...lines].join('\n');
}

// ── Grocery prices ───────────────────────────────────────────────────────────

const CONSUMER_PRICE_MARKET = 'AE';

/** Months since year zero of a `YYYY-MM` label, so two labels can be told to be one month apart. */
function monthIndex(label: string): number {
  return Number(label.slice(0, 4)) * 12 + Number(label.slice(5, 7));
}

/** The FAO index is a world price of traded food commodities, not what shoppers pay in any country. */
function faoFoodPriceLines(fao: unknown): string[] {
  const points = isRow(fao) ? rows(fao.points).filter((p) => num(p.ffpi) !== null && /^\d{4}-\d{2}$/.test(clean(p.date, 7))) : [];
  const latest = points[points.length - 1];
  if (!latest) return [];
  const changes = ([['momPct', 'the month before'], ['yoyPct', 'a year earlier']] as const)
    .flatMap(([key, what]) => (isRow(fao) && num(fao[key]) !== null ? [`, ${signed(num(fao[key])!)}% on ${what}`] : []));
  // A group level with no change beside it was read as a fall: three of four answers said every group fell.
  const before = points[points.length - 2];
  const monthBefore = before && monthIndex(clean(before.date, 7)) === monthIndex(clean(latest.date, 7)) - 1 ? before : null;
  const groups = ([['cereals', 'cereals'], ['oils', 'vegetable oils'], ['meat', 'meat'], ['dairy', 'dairy'], ['sugar', 'sugar']] as const)
    .flatMap(([key, what]) => {
      const level = num(latest[key]);
      if (level === null) return [];
      const prior = monthBefore ? num(monthBefore[key]) : null;
      return [`${what} ${level.toFixed(1)}${prior !== null && prior > 0 ? ` (${signed(((level - prior) / prior) * 100)}%)` : ''}`];
    });
  const groupLabel = monthBefore ? 'By group, index level and its change on the month before' : 'By group, index level only, with no change given';
  return [
    `World food commodity prices, FAO Food Price Index for ${clean(latest.date, 7)}: ${num(latest.ffpi)!.toFixed(1)} (2014-2016 = 100)${changes.join('')}${groups.length ? `. ${groupLabel}: ${groups.join(', ')}` : ''}.`,
    'The FAO index tracks world export prices of food commodities. It is not the price shoppers pay in any one country.',
  ];
}

export function buildConsumerPrices(overview: unknown, movers: unknown, fao: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(overview) && !isRow(movers) && faoFoodPriceLines(fao).length === 0) return null;
  const market = countryName(CONSUMER_PRICE_MARKET);
  const elsewhere = input.scope && !scopeCodes(input.scope).has(CONSUMER_PRICE_MARKET) ? scopeLabel(input.scope) : '';
  const lines = [
    `World Monitor tracks shelf prices of groceries at online retailers in one country only: ${market}. It tracks no other country's shop prices. ${snapshotLine(input.fetchedAt)}`.trim(),
  ];
  if (elsewhere) lines.push(`There is no price data for ${elsewhere} in this dataset, so it cannot show whether prices there rose or fell. The ${market} figures below say nothing about ${elsewhere}.`);
  if (isRow(overview)) {
    const essentials = num(overview.essentialsIndex);
    const week = num(overview.wowPct);
    const month = num(overview.momPct);
    const coverage = num(overview.coveragePct);
    if (essentials !== null) {
      lines.push(`${market}, essentials basket index: ${essentials.toFixed(1)} (100 is the basket's cost when tracking began)`
        + `${week !== null ? `, ${signed(week)}% on the week` : ''}${month !== null ? `, ${signed(month)}% on the month` : ''}`
        + `${coverage !== null ? `. ${coverage.toFixed(0)}% of basket items had a current price` : ''}.`);
    }
    const categories = elsewhere ? [] : rows(overview.topCategories).filter((c) => num(c.currentIndex) !== null);
    if (categories.length) {
      lines.push('By category (index, change on the week, change on the month):');
      lines.push(...categories.slice(0, 8).map((c) => `- ${clean(c.name, 30) || 'Unnamed category'}: ${num(c.currentIndex)!.toFixed(1)}`
        + `${num(c.wowPct) !== null ? `, ${signed(num(c.wowPct)!)}%` : ''}${num(c.momPct) !== null ? `, ${signed(num(c.momPct)!)}%` : ''}`));
    }
  }
  if (isRow(movers) && !elsewhere) {
    const moverLine = (m: Row) => `${clean(m.title, 50) || 'Unnamed product'} ${signed(num(m.changePct) ?? 0)}% (now ${num(m.currentPrice) ?? 'price not given'} ${clean(m.currencyCode, 3)})`;
    const risers = rows(movers.risers);
    const fallers = rows(movers.fallers);
    if (risers.length) lines.push(`Largest single-product rises over 30 days: ${risers.slice(0, 3).map(moverLine).join('; ')}.`);
    if (fallers.length) lines.push(`Largest single-product falls over 30 days: ${fallers.slice(0, 3).map(moverLine).join('; ')}.`);
  }
  if (isRow(overview) || isRow(movers)) lines.push(`The ${market} figures are prices at a few retailers for a small basket, not an official inflation rate.`);
  lines.push(...faoFoodPriceLines(fao));
  return lines.join('\n');
}

// ── Tariff averages ──────────────────────────────────────────────────────────

const TARIFF_INDEX_KEY = 'trade:tariffs:v2:index';
const MAX_TARIFF_REPORTERS = 3;
const ISO2_TO_UN: ReadonlyMap<string, string> = new Map(Object.entries(UN_TO_ISO2 as Record<string, string>).map(([un, code]) => [code, un]));

const EU_TARIFF_CODE = '918';

interface TariffReporter {
  label: string;
  /** The codes its series may be stored under, the first that exists wins. */
  codes: string[];
  /** EU members the question named. They apply the EU's tariff and have no series of their own. */
  members: string[];
}

/** "EU", "EU's" (normalizePhrase drops the apostrophe) or "European Union", in the normalized question. */
const EU_NAMED = / (?:eu|eus|european union) /;

/**
 * The tariff series a question reads: the countries and the EU it names, or
 * the United States when it names no place. A region it names has no series,
 * and the US series is not read in its place. The seed is keyed by the code
 * WTO reports for each economy. For India, Norway and Switzerland that has
 * been the UN code and the UN Comtrade one at different times, so both are
 * tried (#12133).
 */
function tariffReporters(scope: GeoScope | null, question: string): TariffReporter[] {
  const euNamed = EU_NAMED.test(question);
  // "European Union" also resolves to the Europe region.
  const regions = (scope?.regions ?? []).filter((r) => !(euNamed && r.category === 'europe'));
  const named = scope?.countries.length || euNamed || regions.length ? scope?.countries ?? [] : [{ code: 'US', label: countryName('US') }];
  // The WTO reports the EU as one economy. A question about it read the US series, which is what a question naming no place reads.
  const reporters: TariffReporter[] = euNamed ? [{ label: 'European Union', codes: [EU_TARIFF_CODE], members: [] }] : [];
  for (const { code, label } of named) {
    const un = ISO2_TO_UN.get(code);
    if (!un) continue;
    if (EU_MEMBER_REPORTERS.has(un)) {
      const eu = reporters.find((r) => r.codes[0] === EU_TARIFF_CODE);
      if (eu) eu.members.push(label);
      else reporters.push({ label: 'European Union', codes: [EU_TARIFF_CODE], members: [label] });
    } else {
      reporters.push({ label, codes: [un, ...(M49_TO_WTO_CODE[un] ? [M49_TO_WTO_CODE[un]!] : [])], members: [] });
    }
  }
  for (const region of regions) reporters.push({ label: region.label, codes: [], members: [] });
  return reporters.slice(0, MAX_TARIFF_REPORTERS);
}

const tariffKey = (code: string) => `trade:tariffs:v2:${code}`;

export function buildTariffs(payloads: readonly unknown[], input: DatasetBuildInput): string | null {
  const [index, ...series] = payloads;
  const reporters = tariffReporters(input.scope, input.question);
  const covered = isRow(index) && Array.isArray(index.reporters) ? new Set(index.reporters.map(String)) : null;
  if (!covered && series.every((s) => !isRow(s))) return null;

  const lines = [
    `Average tariff each country applies to imports, by year: the WTO most-favoured-nation (MFN) simple average over all products${covered ? `, for ${covered.size} countries` : ''}. ${snapshotLine(input.fetchedAt)}`.trim(),
    'An MFN average is the standard rate a country applies to every WTO member alike. It is not a rate on one partner\'s goods. Extra duties aimed at one country, such as the US Section 301 and Section 232 duties on Chinese goods, are not in this dataset, and neither is any rate for one pair of countries.',
  ];
  // A region reads no key, so the series line up with the reporters that have codes.
  let read = 0;
  for (const reporter of reporters) {
    if (reporter.codes.length === 0) {
      lines.push(`- ${reporter.label}: a region, not one economy. The WTO publishes no average tariff for a region, so this dataset has no series for it.`);
      continue;
    }
    const payload = series[read++];
    const points = isRow(payload) ? rows(payload.datapoints).filter((p) => num(p.year) !== null && num(p.tariffRate) !== null).sort((a, b) => num(b.year)! - num(a.year)!) : [];
    if (points.length === 0) {
      lines.push(`- ${reporter.label}: ${covered && !reporter.codes.some((code) => covered.has(code)) ? 'not one of the countries this dataset covers' : 'its series did not load for this answer'}.`);
      continue;
    }
    // The WTO reports one tariff for the EU. Its members have no series, and a member read as "not covered" was answered as no data.
    if (reporter.members.length) lines.push(`- ${reporter.members.join(', ')}: ${reporter.members.length > 1 ? 'they are European Union members and apply' : 'it is a European Union member and applies'} the EU's common tariff, in the next row. No separate national rate exists.`);
    const at = (p: Row) => `${num(p.tariffRate)!.toFixed(1)}% in ${num(p.year)}`;
    const earlier = [points[1], points.find((p) => num(p.year)! <= num(points[0]!.year)! - 5), points[points.length - 1]]
      .filter((p, at_, list): p is Row => p !== undefined && list.indexOf(p) === at_ && p !== points[0]);
    lines.push(`- ${reporter.label}, MFN simple average on all imports: ${at(points[0]!)}${earlier.length ? ` (${earlier.map(at).join(', ')})` : ''}.`);
    const effective = isRow(payload) && isRow(payload.effectiveTariffRate) ? payload.effectiveTariffRate : null;
    if (effective && num(effective.tariffRate) !== null) {
      lines.push(`- ${reporter.label}, effective rate: ${num(effective.tariffRate)!.toFixed(2)}% for the period starting ${clean(effective.observationPeriod, 10) || 'date not given'}. This is customs duties collected divided by the value of goods imported, across every partner, from ${clean(effective.sourceName, 30) || 'FRED'}. It includes the extra duties the MFN average leaves out.`);
    }
  }
  if (reporters.length > 1) lines.push('Each row is what that country charges on its own imports from all partners. No row is the rate one of these countries charges the other.');
  return lines.join('\n');
}

// ── Oil supply and trade ─────────────────────────────────────────────────────

const OIL_TRADE_KEY = 'energy:oil-trade-series:v1';
const MAX_OIL_COUNTRIES = 2;

function oilCountries(scope: GeoScope | null): Array<{ code: string; label: string }> {
  return scope?.countries.slice(0, MAX_OIL_COUNTRIES) ?? [];
}

/** The newest reported value of a monthly series that ends in `to`, with its month. */
function latestMonthly(series: unknown, to: string): { value: number; month: string } | null {
  if (!Array.isArray(series) || !/^\d{4}-\d{2}$/.test(to)) return null;
  for (let i = series.length - 1; i >= 0; i -= 1) {
    const value = num(series[i]);
    if (value === null) continue;
    const end = new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5)) - 1 - (series.length - 1 - i), 1));
    return { value, month: end.toISOString().slice(0, 7) };
  }
  return null;
}

function kbd(reading: { value: number; month: string } | null): string {
  return reading ? `${int(reading.value)} kb/d (${reading.month})` : 'not reported';
}

function jodiBalanceLines(label: string, jodi: Row): string[] {
  const crude = isRow(jodi.crude) ? jodi.crude : {};
  const month = clean(jodi.dataMonth, 7) || 'month not given';
  const figure = (v: unknown) => (num(v) !== null ? `${int(num(v)!)} kb/d` : 'not reported');
  const products = ['gasoline', 'diesel', 'jet', 'fuelOil', 'lpg', 'naphtha'].map((id) => (isRow(jodi[id]) ? jodi[id] as Row : {}));
  // A product JODI did not report is null, not zero: a sum over fewer than six says how many it covers.
  const sum = (field: string) => {
    const reported = products.flatMap((p) => (num(p[field]) !== null ? [num(p[field])!] : []));
    if (reported.length === 0) return 'not reported';
    const total = `${int(reported.reduce((a, b) => a + b, 0))} kb/d`;
    return reported.length === products.length ? total : `${total} from the ${reported.length} of ${products.length} products that reported it`;
  };
  const imports = num(crude.importsKbd);
  const exports = num(crude.exportsKbd);
  // With both sides reported the difference is stated: imports above exports were read as a net exporter.
  const net = imports !== null && exports !== null && imports !== exports
    ? ` (a net crude ${imports > exports ? 'importer' : 'exporter'} by ${int(Math.abs(imports - exports))} kb/d)`
    : '';
  // Left to the model, the share was worked out against production plus imports and labelled as refinery intake.
  const intake = num(crude.refineryIntakeKbd);
  const share = imports !== null && intake !== null && intake > 0 ? ` Crude imports equal ${Math.round((imports / intake) * 100)}% of refinery intake.` : '';
  return [
    `${label}, its own report to JODI for ${month}: crude oil imports ${figure(crude.importsKbd)}, crude exports ${figure(crude.exportsKbd)}${net}, crude production ${figure(crude.productionKbd)}, refinery intake ${figure(crude.refineryIntakeKbd)}.${share}`,
    `${label}, six main refined products together for ${month}: demand ${sum('demandKbd')}, imports ${sum('importsKbd')}, exports ${sum('exportsKbd')}.`,
  ];
}

export function buildOilTrade(payloads: readonly unknown[], input: DatasetBuildInput): string | null {
  const [series, ...balances] = payloads;
  const named = oilCountries(input.scope);
  const exporters = isRow(series) && isRow(series.countries) ? Object.values(series.countries).filter(isRow) : [];
  if (exporters.length === 0 && balances.every((b) => !isRow(b))) return null;
  const through = isRow(series) ? clean(series.throughMonth, 7) : '';

  const lines = [
    `Oil supply and trade in thousand barrels a day (kb/d). Two sources: each country's own monthly report to the Joint Organisations Data Initiative (JODI), and a series for ${exporters.length || 24} exporting countries${through ? ` through ${through}` : ''}. Months differ by source and country, so each figure carries its month. ${snapshotLine(input.fetchedAt)}`.trim(),
  ];
  for (const [i, country] of named.entries()) {
    const jodi = balances[i];
    if (isRow(jodi)) lines.push(...jodiBalanceLines(country.label, jodi));
    // A missing key and a failed read both arrive as null, so the line claims neither.
    else lines.push(`${country.label}: no JODI oil report was read for this answer, so its own import, export and production figures are not here.`);
  }
  const exporterLine = (e: Row) => {
    const to = clean(e.to, 7);
    const jodi = isRow(e.jodi) ? e.jodi : {};
    const production = isRow(e.production) ? e.production : {};
    return `- ${clean(e.name, 30) || countryName(e.iso2)}: crude exports ${kbd(latestMonthly(jodi.crudeExportsKbd, to))} by its own JODI report; liquids production ${kbd(latestMonthly(production.kbd, to))}, an EIA estimate`;
  };
  const namedExporters = exporters.filter((e) => named.some((c) => c.code === iso2(e.iso2)));
  if (namedExporters.length) lines.push('From the exporter series:', ...namedExporters.map(exporterLine));

  // Each exporter's buyers are a sample of the countries that file imports with UN Comtrade.
  for (const country of named) {
    const iso3 = (ISO2_TO_ISO3 as Record<string, string>)[country.code];
    const suppliers = exporters.flatMap((e) => {
      const reporters = isRow(e.mirror) && isRow(e.mirror.reporters) ? e.mirror.reporters : {};
      const buyer = iso3 && isRow(reporters[iso3]) ? reporters[iso3] as Row : null;
      const reading = buyer ? latestMonthly(buyer.crudeKbd, clean(e.to, 7)) : null;
      return reading ? [{ name: clean(e.name, 30) || countryName(e.iso2), reading }] : [];
    }).sort((a, b) => b.reading.value - a.reading.value);
    if (suppliers.length === 0) {
      // Not every importer is in the series. Unsaid, the answer named suppliers from memory.
      // Said only when the series was read, and not of an exporter, whose own row answers for it.
      if (exporters.length > 0 && !namedExporters.some((e) => iso2(e.iso2) === country.code)) {
        lines.push(`${country.label}: no list of the countries that supply its crude is held here, so its suppliers cannot be named or ranked from these figures.`);
      }
      continue;
    }
    lines.push(`Crude that ${country.label} declared importing from the exporters in the series, by supplier, from UN Comtrade: ${suppliers.slice(0, 8).map((s) => `${s.name} ${kbd(s.reading)}`).join(', ')}.`
      + ` Do not add these into a total for ${country.label}: suppliers outside the series are missing and the months differ.`);
  }
  if (named.length === 0 && exporters.length) {
    const ranked = exporters
      .map((e) => ({ e, exports: latestMonthly(isRow(e.jodi) ? e.jodi.crudeExportsKbd : null, clean(e.to, 7)) }))
      .sort((a, b) => (b.exports?.value ?? -1) - (a.exports?.value ?? -1));
    return fitRows([...lines, 'Exporters in the series, largest reported crude exports first:'], ranked.map(({ e }) => exporterLine(e)), 'exporters', 10).join('\n');
  }
  return lines.join('\n');
}

// ── Chokepoint dependencies ──────────────────────────────────────────────────

/** Commodity words a question uses that the dataset's own names do not carry. */
const DEPENDENCY_COMMODITY_PHRASES: Readonly<Record<string, readonly string[]>> = {
  'crude oil': ['oil', 'crude'],
  'liquefied natural gas': ['lng', 'natural gas', 'gas'],
  'refined petroleum': ['fuel', 'petrol', 'gasoline', 'diesel', 'refined products'],
  'rare earths': ['rare earth'],
  aluminum: ['aluminium'],
  corn: ['maize'],
  soybeans: ['soy', 'soybean'],
};
const DEPENDENCY_ENERGY = ['crude oil', 'liquefied natural gas', 'refined petroleum'];

/** An alias two chokepoints share, such as "red sea" for Suez and Bab el-Mandeb, names neither of them. */
function isSharedAlias(alias: string): boolean {
  return CHOKEPOINTS.filter((c) => c.aliases.includes(alias)).length > 1;
}

/** The chokepoints a question names by their own name or an alias no other chokepoint has, in the table's order. */
function outrightChokepoints(question: string): ChokepointName[] {
  return CHOKEPOINTS.filter((c) => [normalizePhrase(c.name), ...c.aliases.filter((a) => !isSharedAlias(a))].some((p) => question.includes(` ${p} `)));
}

/** The chokepoints a question names outright, then those it reaches only through a shared alias. */
function questionChokepoints(question: string): ChokepointName[] {
  const outright = outrightChokepoints(question);
  const shared = CHOKEPOINTS.filter((c) => !outright.includes(c) && c.aliases.some((a) => isSharedAlias(a) && question.includes(` ${a} `)));
  return [...outright, ...shared];
}

function percent(share: number): string {
  return `${(share * 100).toFixed(share >= 0.1 ? 0 : 1)}%`;
}

export function buildChokepointDependencies(payloads: readonly unknown[], input: DatasetBuildInput): string | null {
  const [manifest, ...shards] = payloads;
  if (!isRow(manifest)) return null;
  const covered = Array.isArray(manifest.chokepointIds) ? manifest.chokepointIds.map(String) : [];
  const coveredNames = covered.map((id) => CHOKEPOINTS.find((c) => c.id === id)?.name ?? clean(id, 30)).join(', ');
  const named = questionChokepoints(input.question);
  const head = `How much of each country's imports of a commodity normally ships through a chokepoint, from World Monitor's supply-vulnerability model. ${snapshotLine(input.fetchedAt)}`.trim();
  if (named.length === 0) {
    return [head, `It covers ${covered.length} chokepoints: ${coveredNames}. The question names none of them, so no rows were read. Ask about one of them by name.`].join('\n');
  }
  const target = named.find((c) => covered.includes(c.id));
  if (!target) {
    return [head, `It has no rows for ${named.map((c) => c.name).join(' or ')}. It covers ${covered.length} chokepoints: ${coveredNames}.`].join('\n');
  }
  // Two slots hold the previous and the current run. The manifest names the one whose rows belong together.
  const shard = shards.find((s): s is Row => isRow(s) && isMatchingShard(manifest, s) && isRow(s.chokepoint) && s.chokepoint.id === target.id);
  if (!shard) return null;
  const all = rows((shard.chokepoint as Row).dependencies)
    // A row built from a provider whose licence bars republishing loses its score here, as it does on the public API.
    .map((raw) => mapChokepointDependency(enforceDependencyRedistributionPolicy(raw, true)));
  const scored = all.filter((d) => d.transitShare !== undefined && d.state !== 'insufficient_data');
  if (scored.length === 0) return null;
  const share = (d: ChokepointDependency) => d.transitShare ?? 0;
  const byShare = (list: readonly ChokepointDependency[]) => [...list].sort((a, b) => share(b) - share(a));
  const country = (d: ChokepointDependency) => clean(d.countryName, 40) || countryName(d.countryIso2);
  const commodity = (d: ChokepointDependency) => clean(d.commodity, 30);
  const pair = (d: ChokepointDependency) => `${percent(share(d))}${d.score !== undefined ? ` (score ${d.score.toFixed(0)}${d.band ? `, ${clean(d.band, 10)}` : ''})` : ''}`;
  const countries = new Set(scored.map((d) => d.countryIso2));
  const commodities = [...new Set(scored.map(commodity))];

  const lines = [
    head,
    `${target.name}: ${int(scored.length)} country-and-commodity rows, for ${countries.size} countries and ${commodities.length} commodities. The share is the part of that country's imports of that commodity routed through it. The score is a 0 to 100 supply-vulnerability score for the same row, which weighs more than the route. A row is one commodity: the dataset has no single figure for a country's whole trade.`,
  ];
  if (all.length > scored.length) lines.push(`${int(all.length - scored.length)} more rows have no figure to show.`);

  const codes = input.scope ? scopeCodes(input.scope) : null;
  const inScope = codes ? byShare(scored.filter((d) => codes.has(d.countryIso2))) : [];
  const asked = commodities.filter((name) => [normalizePhrase(name), ...(DEPENDENCY_COMMODITY_PHRASES[normalizePhrase(name)] ?? [])].some((p) => input.question.includes(` ${p} `)));
  if (codes) {
    if (inScope.length === 0) {
      // A row loses its figure when its inputs are missing or its provider bars republishing. That is not a share of zero.
      const hidden = all.filter((d) => codes.has(d.countryIso2)).length;
      lines.push(hidden > 0
        ? `${scopeLabel(input.scope!)}: ${int(hidden)} ${hidden === 1 ? 'row' : 'rows'} with no figure that can be shown, so how much of its imports goes through ${target.name} is not known here. That is not a share of zero.`
        : `No row for ${scopeLabel(input.scope!)}: the model routes none of its tracked imports through ${target.name}.`);
      return lines.join('\n');
    }
    const wanted = asked.length ? inScope.filter((d) => asked.includes(commodity(d))) : inScope;
    return fitRows([...lines, `Rows for ${scopeLabel(input.scope!)}, largest share first:`], (wanted.length ? wanted : inScope).map((d) => `- ${country(d)}, ${commodity(d)}: ${pair(d)}`), 'rows', 14).join('\n');
  }
  if (asked.length) {
    return fitRows([...lines, `${asked.join(', ')}, largest share first:`], byShare(scored.filter((d) => asked.includes(commodity(d)))).map((d) => `- ${commodity(d)}, ${country(d)}: ${pair(d)}`), 'rows', 14).join('\n');
  }
  const energy = DEPENDENCY_ENERGY.flatMap((id) => {
    const list = byShare(scored.filter((d) => normalizePhrase(commodity(d)) === id)).slice(0, 6);
    return list.length ? [`- ${commodity(list[0]!)}: ${list.map((d) => `${country(d)} ${percent(share(d))}`).join(', ')}`] : [];
  });
  if (energy.length) lines.push('Energy imports, largest shares:', ...energy);
  const perCountry = [...countries].map((code) => {
    const own = scored.filter((d) => d.countryIso2 === code);
    return { name: country(own[0]!), tracked: own.length, mostly: byShare(own.filter((d) => share(d) > 0.5)) };
  }).filter((c) => c.mostly.length > 0).sort((a, b) => b.mostly.length - a.mostly.length || b.tracked - a.tracked);
  return fitRows(
    [...lines, 'Countries with the most commodities that ship mostly (over half) through it:'],
    perCountry.map((c) => `- ${c.name}: ${c.mostly.length} of its ${c.tracked} tracked commodities (${c.mostly.slice(0, 4).map(commodity).join(', ')}${c.mostly.length > 4 ? ' and others' : ''})`),
    'countries',
    8,
  ).join('\n');
}

// ── Good news ────────────────────────────────────────────────────────────────

const GOOD_NEWS_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  positive: 'Good news',
  science: 'Science',
  nature: 'Nature',
  inspiring: 'Inspiring',
  community: 'Community',
};

export function buildGoodNews(source: unknown, geo: unknown, revoked: unknown, input: DatasetBuildInput): string | null {
  // A headline an operator took down must not come back through this section,
  // so without the takedown list no headline is shown at all.
  const takedowns = revoked instanceof Set ? revoked as ReadonlySet<string> : null;
  // The 15 minute digest cell, or the accepted snapshot that outlives it, which wraps the digest in `data`.
  const digest = isRow(source) && isRow(source.data) && isRow(source.data.categories) ? source.data : source;
  const collected = isRow(digest) && typeof digest.generatedAt === 'string' ? Date.parse(digest.generatedAt) : NaN;
  // The digest endpoint serves a snapshot for six hours and no longer. So does this section.
  const expired = Number.isFinite(collected) && input.nowMs - collected > LASTGOOD_MAX_AGE_MS;
  const categories = takedowns && !expired && isRow(digest) && isRow(digest.categories) ? digest.categories : null;
  const places = isRow(geo) ? rows(geo.events).filter((p) => num(p.count) !== null && clean(p.name, 40)) : [];
  if (!categories && places.length === 0) return null;

  const lines = [`Positive news World Monitor collects from good-news, science and nature publishers. Headlines are the publishers' own words.${categories && Number.isFinite(collected) ? ` Collected ${utcMinute(collected)}.` : ''}`];
  if (categories) {
    const perCategory = Object.entries(GOOD_NEWS_CATEGORY_LABELS).map(([id, label]) => {
      const bucket = isRow(categories[id]) ? rows((categories[id] as Row).items) : [];
      const kept = filterRevokedUrls(bucket, takedowns!).kept
        .filter((item) => clean(item.title, 140))
        .sort((a, b) => (num(b.publishedAt) ?? 0) - (num(a.publishedAt) ?? 0));
      return { label, kept };
    });
    const total = perCategory.reduce((sum, c) => sum + c.kept.length, 0);
    if (total > 0) {
      // One headline from each category in turn, so a busy category does not fill the list.
      const headlines: string[] = [];
      for (let round = 0; headlines.length < total; round += 1) {
        for (const c of perCategory) {
          const item = c.kept[round];
          if (item) headlines.push(`- ${c.label}: ${clean(item.title, 140)} (${clean(item.source, 30) || 'source not given'}, ${utcDay(num(item.publishedAt))})`);
        }
      }
      const { ordered } = namedFirst(headlines, input.question, (line) => line, ['good', 'news', 'positive', 'happy', 'stories', 'story']);
      const placeLine = places.length
        ? [`Places with the most positive stories on the map: ${[...places].sort((a, b) => num(b.count)! - num(a.count)!).slice(0, 5).map((p) => `${clean(p.name, 60)} ${int(num(p.count)!)}`).join(', ')}.`]
        : [];
      return fitRows([...lines, ...placeLine, `Newest headlines (${perCategory.filter((c) => c.kept.length).map((c) => `${c.label} ${c.kept.length}`).join(', ')}):`], ordered, 'headlines', 9).join('\n');
    }
  }
  if (places.length === 0) return null;
  lines.push(`Places with the most positive stories on the map: ${[...places].sort((a, b) => num(b.count)! - num(a.count)!).slice(0, 8).map((p) => `${clean(p.name, 60)} ${int(num(p.count)!)} (${clean(p.category, 30).replace(/-/g, ' ') || 'uncategorised'})`).join(', ')}.`);
  lines.push(expired
    ? 'Only story counts by place are here. The newest headline collection is more than six hours old, so no headline is shown and what the stories say cannot be read from this.'
    : 'Only story counts by place are here. There are no headlines, so what the stories say cannot be read from this.');
  return lines.join('\n');
}

// ── Hotspot escalation ───────────────────────────────────────────────────────

const HOTSPOT_BY_ID = new Map(INTEL_HOTSPOTS.map((h) => [h.id, h]));

export function buildHotspotEscalation(payloads: readonly unknown[], input: DatasetBuildInput): string | null {
  const [insights, riskScores, militaryFlights, unrest, earthquakes] = payloads.map((p) => (isRow(p) ? p : null));
  if (!insights && !riskScores && !militaryFlights && !unrest && !earthquakes) return null;
  const readings = scoreHotspotEscalation({ insights, riskScores, militaryFlights, unrest, earthquakes }, input.nowMs);
  if (readings.length === 0) return null;
  const line = (r: HotspotEscalationReading) => `- ${clean(r.name, 40)}: ${r.combinedScore.toFixed(1)} (news ${int(r.components.newsActivity)}, instability ${int(r.components.ciiContribution)}, nearby events ${int(r.components.geoConvergence)}, military flights ${int(r.components.militaryActivity)}; fixed baseline ${r.staticBaseline})`;
  const { ordered, named } = namedFirst(readings, input.question, (r) => `${r.name} ${HOTSPOT_BY_ID.get(r.hotspotId)?.location ?? ''}`, ['hotspot', 'hotspots']);
  const lines = [
    `Escalation level of ${readings.length} hotspots World Monitor watches, from 1 (calm) to 5 (most escalated), worked out for this answer. Each level is 70% four readings scored 0 to 100 (news matching the hotspot; the instability score of its countries; nearby events, which are protests, military flights and earthquakes within 300 km; and military flights near it) and 30% a fixed baseline for the hotspot on the same 1 to 5 scale. ${snapshotLine(input.fetchedAt)}`.trim(),
    'These are levels at this moment. No earlier levels are kept, so they cannot show which hotspot is rising or falling, or which is escalating fastest. Say so, then give the highest levels.',
    'Not counted in these levels: breaking-news flags, how fast news is arriving, and naval vessels.',
    named ? 'Hotspots the question names first, then the highest levels:' : 'Highest levels now:',
  ];
  return fitRows(lines, ordered.map(line), 'hotspots', 10).join('\n');
}

// ── Energy shock scenario ────────────────────────────────────────────────────

/** The chokepoints the scenario model covers. */
const SHOCK_CHOKEPOINT_IDS = new Set(['hormuz_strait', 'malacca_strait', 'suez', 'bab_el_mandeb']);
const MAX_SHOCK_COUNTRIES = 2;

interface ShockScenario {
  country: string;
  response: ComputeEnergyShockScenarioResponse;
}

/** What `computeEnergyShock` hands the builder: the scenarios it ran, or what the question left out. */
interface ShockResult {
  chokepoint: string | null;
  disruptionPct: number;
  /** The share as the question gave it, and that share in percent; null when it gave none. */
  asked: { text: string; pct: number } | null;
  scenarios: ShockScenario[];
}

const CLOSED = '(?:closure|closed|shut|blocked|blockage)';
const SHOCK_PERCENT = /(?<![\d.])(\d+(?:\.\d+)?)\s*(?:%|(?:percent|per cent|pct)\b)/i;
const SHOCK_FRACTION = new RegExp(`(?<![\\d.])(0?\\.\\d+)\\s+${CLOSED}\\b|\\b${CLOSED}\\s+(?:of\\s+|by\\s+|at\\s+)?(0?\\.\\d+)(?![\\d.]|\\s*(?:%|percent|per cent|pct))`, 'i');
// "Half closed", "cut in half", "half of Hormuz's traffic". Not "the first half of 2027".
const SHOCK_HALF = new RegExp(`\\bhalf[- ]?${CLOSED}\\b|\\b(?:${CLOSED}|cut)\\s+(?:by\\s+|in\\s+)?half\\b|\\bhalved\\b|\\bhalf\\s+of\\s+(?:\\S+\\s+){0,3}?(?:traffic|flows?|capacity|shipping|exports|oil|tankers?)\\b`, 'i');

/**
 * The share of the chokepoint closed, read from the question as asked:
 * normalizing turned "12.5%" into "12 5 percent", and only the 5 was read.
 * The model takes whole percentages from 10 to 100, as the RPC rounds and
 * clamps them, and a question that gives no share is a full closure.
 */
function shockDisruption(rawQuestion: string): { pct: number; asked: ShockResult['asked'] } {
  const percent = SHOCK_PERCENT.exec(rawQuestion);
  const fraction = percent ? null : SHOCK_FRACTION.exec(rawQuestion);
  const asked = percent ? { text: `${percent[1]}%`, pct: Number(percent[1]) }
    : fraction ? { text: (fraction[1] ?? fraction[2])!, pct: Number(fraction[1] ?? fraction[2]) * 100 }
      : SHOCK_HALF.test(rawQuestion) ? { text: 'half', pct: 50 } : null;
  return { pct: Math.min(100, Math.max(10, Math.round(asked?.pct ?? 100))), asked };
}

/**
 * Runs the scenario the public RPC runs, in process. It needs a country and
 * one of four chokepoints, and neither is guessed: a default would answer a
 * question the user did not ask.
 */
export async function computeEnergyShock(input: DatasetSourceInput): Promise<ShockResult> {
  // "The Red Sea" covers Suez and Bab el-Mandeb, so it alone runs neither: a scenario for the wrong route reads as an answer.
  const chokepoint = outrightChokepoints(input.question).find((c) => SHOCK_CHOKEPOINT_IDS.has(c.id)) ?? null;
  const countries = input.scope?.countries.slice(0, MAX_SHOCK_COUNTRIES) ?? [];
  const { pct: disruptionPct, asked } = shockDisruption(input.rawQuestion);
  if (!chokepoint || countries.length === 0) return { chokepoint: chokepoint?.name ?? null, disruptionPct, asked, scenarios: [] };
  // The handler reads its request only through `req`.
  const ctx = { request: new Request('https://www.worldmonitor.app/api/chat-analyst'), pathParams: {}, headers: {} };
  const scenarios = await Promise.all(countries.map(async (country) => ({
    country: country.label,
    response: await computeEnergyShockScenario(ctx, { countryCode: country.code, chokepointId: chokepoint.id, disruptionPct, fuelMode: 'both' }),
  })));
  return { chokepoint: chokepoint.name, disruptionPct, asked, scenarios };
}

function shockScenarioLines(chokepoint: string, { country, response: r }: ShockScenario): string[] {
  // The handler reads a missing input and an input that failed to read the same way, so the line claims neither.
  if (!r.dataAvailable) return [`${country}: no scenario could be run. The model did not get the oil import and demand figures it needs for this country. ${clean(r.assessment, 300)}`.trim()];
  const lines: string[] = [];
  const before = r.preCrisisBaseline;
  if (before && before.gulfCrudeShare > 0) {
    const rerouted = before.crudeLossAfterBypassKbd;
    lines.push(`${country}, crude oil: the model counts ${percent(before.gulfCrudeShare)} of its crude imports as exposed (the Gulf suppliers' share in ${clean(before.fromMonth, 7)} to ${clean(before.toMonth, 7)}, scaled for this route). Loss ${int(before.crudeLossKbd)} kb/d`
      + `${rerouted !== undefined && rerouted !== before.crudeLossKbd ? ` at first, ${int(rerouted)} kb/d once exporters reroute through pipelines that bypass ${chokepoint}` : ''}.`);
  }
  const now = r.currentFlows;
  if (now && now.gulfCrudeShare > 0) lines.push(`${country}, on its latest filings (${clean(now.fromMonth, 7)} to ${clean(now.toMonth, 7)}): ${percent(now.gulfCrudeShare)} of crude imports exposed, loss ${int(now.crudeLossKbd)} kb/d before any rerouting.`);
  const products = r.products.filter((p) => Number.isFinite(p.deficitPct));
  // The model works fuel shortfalls out at the loss after rerouting. Unlabelled, four of four answers gave them as the first month's.
  const afterRerouting = before?.crudeLossAfterBypassKbd !== undefined && before.crudeLossAfterBypassKbd !== before.crudeLossKbd;
  if (products.length) lines.push(`${country}, fuel shortfall as a share of demand${afterRerouting ? ', once exporters have rerouted' : ''}: ${products.map((p) => `${/^[A-Z]+$/.test(clean(p.product, 20)) ? clean(p.product, 20) : clean(p.product, 20).toLowerCase()} ${p.deficitPct.toFixed(0)}%`).join(', ')}.`);
  if (r.effectiveCoverDays === -1) lines.push(`${country} is a net oil exporter, so no days of import cover apply.`);
  if (clean(r.assessment, 300)) lines.push(`${country}, the model's summary: ${clean(r.assessment, 300)}`);
  // Under 90 days the summary names the worst fuel and the cover in one sentence, and the cover was read as that fuel's alone.
  if (r.effectiveCoverDays > 0 && r.effectiveCoverDays <= 90) {
    lines.push(`${country}, how long its oil stocks last: about ${int(r.effectiveCoverDays)} days against the crude it would lose. That counts all its oil stocks, not the stocks of one fuel.`);
  }
  const firstMonth = r.limitations.flatMap((note) => note.split(/(?<=\.)\s+/)).find((sentence) => /first month/i.test(sentence));
  if (firstMonth) lines.push(`${country}, first month: ${clean(firstMonth, 260)}`);
  if (r.gasSensitivity?.dataAvailable && clean(r.gasSensitivity.assessment, 420)) lines.push(`Gas: ${clean(r.gasSensitivity.assessment, 420)}`);
  return lines;
}

/** The share the model ran, where it is not the share the question gave: "12.5%" ran as 13%, and a "12.5%" read as 10% was labelled 10% closed. */
function shockShareNote(asked: ShockResult['asked'], ran: number): string {
  // "A quarter closed" gives a share this reader does not know, so the line does not say the question gave none.
  if (!asked) return ' No share of the strait closed could be read from the question, so the model ran a full closure.';
  if (Math.abs(asked.pct - ran) > 1e-6) return ` The question asked for ${clean(asked.text, 12)}; the model takes whole percentages from 10 to 100, so it ran ${ran}%.`;
  return asked.text === `${ran}%` ? '' : ` The question asked for ${clean(asked.text, 12)}; the model ran ${ran}%.`;
}

export function buildEnergyShock(result: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(result) || !Array.isArray(result.scenarios)) return null;
  const { chokepoint, disruptionPct, asked = null, scenarios } = result as unknown as ShockResult;
  if (scenarios.length === 0) {
    const missing = [input.scope?.countries.length ? '' : 'a single country', chokepoint ? '' : 'one of those chokepoints'].filter(Boolean).join(' or ');
    return `World Monitor can model what a closed chokepoint does to one country's oil and gas supply. It needs a country and one of four chokepoints: Strait of Hormuz, Strait of Malacca, Suez Canal, Bab el-Mandeb. The question does not name ${missing || 'a single country'}, so no scenario was run. Say that, and ask which ${[input.scope?.countries.length ? '' : 'country', chokepoint ? '' : 'chokepoint'].filter(Boolean).join(' and ') || 'country'} to model. Do not estimate the impact from other data.`;
  }
  const lines = [
    `Scenario run for this question by World Monitor's energy shock model: ${chokepoint} ${disruptionPct}% closed.${shockShareNote(asked, disruptionPct)} It is a model estimate from customs, JODI and IEA statistics, not a forecast, and it sets no length for the closure. kb/d is thousand barrels a day.`,
    ...scenarios.flatMap((s) => shockScenarioLines(chokepoint!, s)),
  ];
  return capLines(lines.join('\n'), MAX_DATASET_BLOCK_CHARS);
}

// ── Keyword spikes ───────────────────────────────────────────────────────────

const KEYWORD_SPIKE_WINDOW_HOURS = 2;
const KEYWORD_SPIKE_ROWS = 10;

/**
 * The spikes the MCP tool `get_keyword_spikes` returns for its default
 * arguments, so both share its 10-minute cache row, with the takedown list
 * every reader of news headlines applies (#7084).
 */
export async function computeKeywordSpikes(): Promise<{ result: KeywordSpikesResult; takedowns: ReadonlySet<string> | null } | null> {
  const [result, revoked] = await Promise.all([
    loadKeywordSpikes({ windowHours: KEYWORD_SPIKE_WINDOW_HOURS, minCount: DEFAULT_MIN_SPIKE_COUNT, limit: KEYWORD_SPIKE_ROWS }),
    readRevokedUrlSet(),
  ]);
  // No baseline or no stories at all is a feed that could not be read, not a quiet news day.
  if (result.spikes.length === 0 && result.note && result.baseline_hours === 0) return null;
  return { result, takedowns: revoked.readable ? revoked.urls : null };
}

export function buildKeywordSpikes(payload: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(payload) || !isRow(payload.result)) return null;
  const result = payload.result;
  const takedowns = payload.takedowns instanceof Set ? payload.takedowns as ReadonlySet<string> : null;
  const spikes = rows(result.spikes).filter((s) => clean(s.term, 40) && num(s.count) !== null);
  const made = typeof result.generatedAt === 'string' ? Date.parse(result.generatedAt) : NaN;
  const baseline = num(result.baseline_hours);
  const lines = [
    `Words and names in far more news headlines than usual: stories of the last ${num(result.window_hours) ?? KEYWORD_SPIKE_WINDOW_HOURS} hours against${baseline !== null && baseline > 0 ? ` the ${baseline.toFixed(0)} hours before` : ' the hours before'}, over ${int(num(result.story_count) ?? 0)} stories from World Monitor's English-language news feeds.${Number.isFinite(made) ? ` Worked out ${utcMinute(made)}.` : ''}`,
    `A term is listed when at least ${DEFAULT_MIN_SPIKE_COUNT} stories carry it and that is well above its usual rate, or it was in no story of the hours before. These count news stories, not searches or social posts, and a term rising is not a judgement that the story matters.`,
  ];
  if (clean(result.note, 80)) lines.push('Some stories could not be read, so terms may be missing from this list.');
  if (spikes.length === 0) {
    lines.push('No term passes that test right now.');
    return lines.join('\n');
  }
  const { ordered } = namedFirst(spikes, input.question, (s) => clean(s.term, 40), ['keywords', 'keyword', 'spiking', 'spike', 'spikes', 'news', 'terms', 'trending']);
  // Every term the reader returned is listed. Rows cut at the size cap were read as the whole list:
  // with "Shows 7 of 10", and then with the count stated first, four of four answers said seven terms were spiking.
  // A full list is the reader's limit, not a count of every term that passes.
  lines.push(spikes.length >= KEYWORD_SPIKE_ROWS
    ? `At least ${spikes.length} terms pass that test right now. No more than ${KEYWORD_SPIKE_ROWS} are read, so more may pass:`
    : `${plural(spikes.length, 'term')} ${spikes.length === 1 ? 'passes' : 'pass'} that test right now:`);
  const figures = (s: Row) => {
    const rate = num(s.multiplier);
    const publishers = num(s.uniqueSources);
    // The reader gives a rate of 0 for a term that no earlier story carried. "0.0 times its usual rate" was read as a term that is not up.
    const against = rate === null ? '' : rate > 0 ? `, ${rate.toFixed(1)} times its usual rate` : `, none in the ${baseline !== null && baseline > 0 ? `${baseline.toFixed(0)} ` : ''}hours before`;
    return `${plural(num(s.count)!, 'story', 'stories')}${against}${publishers !== null ? `, ${plural(publishers, 'publisher')}` : ''}`;
  };
  const withHeadline = (s: Row) => {
    // Without the takedown list no headline is shown: one an operator removed must not come back here.
    const sample = takedowns ? filterRevokedUrls(rows(s.sampleHeadlines), takedowns).kept.find((h) => clean(h.title, 110)) : undefined;
    return `- ${clean(s.term, 40)}: ${figures(s)}${sample ? `. One headline: "${clean(sample.title, 110)}" (${clean(String(sample.source ?? '').split(',')[0], 40) || 'source not given'})` : ''}`;
  };
  // As many terms as fit carry a headline. The rest keep their figures, so no term is left out.
  for (let headlined = ordered.length; headlined >= 0; headlined -= 1) {
    const body = [...lines, ...ordered.slice(0, headlined).map(withHeadline), ...ordered.slice(headlined).map((s) => `- ${clean(s.term, 40)}: ${figures(s)}`)].join('\n');
    if (body.length <= MAX_DATASET_BLOCK_CHARS || headlined === 0) return body;
  }
  return lines.join('\n');
}

// ── Blocks for the tools the router could not reach before #12114 ────────────

export const FOOD_STOCKS: DatasetBlockDefinition = {
  id: 'foodStocks',
  label: 'GrainStocks',
  title: 'World Grain Stocks',
  panels: [],
  layers: [],
  keys: () => ['resilience:food-stocks:v1'],
  build: ([data], input) => buildFoodStocks(data, input),
};

export const MINERAL_PRODUCTION: DatasetBlockDefinition = {
  id: 'mineralProduction',
  label: 'MineralProduction',
  title: 'Mineral Production',
  panels: ['critical-minerals'],
  layers: ['minerals'],
  keys: () => ['supply-chain:mineral-production:v1'],
  build: ([data], input) => buildMineralProduction(data, input),
};

export const GOLD_MARKET: DatasetBlockDefinition = {
  id: 'goldMarket',
  label: 'Gold',
  title: 'Gold',
  panels: ['gold-intelligence'],
  layers: [],
  keys: () => ['market:gold-extended:v1', 'market:gold-cb-reserves:v1', 'market:gold-etf-flows:v1', 'market:cot:v1'],
  parts: ['the gold price', 'central-bank gold reserves', 'gold fund holdings', 'futures positioning'],
  build: ([extended, reserves, etf, cot], input) => buildGoldMarket(extended, reserves, etf, cot, input),
};

export const CONSUMER_PRICES: DatasetBlockDefinition = {
  id: 'consumerPrices',
  label: 'FoodPrices',
  title: 'Food Prices',
  panels: ['consumer-prices', 'fao-food-price-index'],
  layers: [],
  keys: () => [`consumer-prices:overview:${CONSUMER_PRICE_MARKET.toLowerCase()}`, `consumer-prices:movers:${CONSUMER_PRICE_MARKET.toLowerCase()}:30d`, 'economic:fao-ffpi:v1'],
  parts: ['the United Arab Emirates basket index', 'United Arab Emirates product price moves', 'the FAO world food price index'],
  build: ([overview, movers, fao], input) => buildConsumerPrices(overview, movers, fao, input),
};

export const TARIFFS: DatasetBlockDefinition = {
  id: 'tariffs',
  label: 'Tariffs',
  title: 'Tariff Averages',
  panels: ['trade-policy'],
  layers: [],
  keys: (_nowMs, input) => [TARIFF_INDEX_KEY, ...tariffReporters(input.scope, input.question).filter((r) => r.codes.length).map((r) => (r.codes.length > 1 ? r.codes.map(tariffKey) : tariffKey(r.codes[0]!)))],
  parts: ['the list of countries covered'],
  build: (payloads, input) => buildTariffs(payloads, input),
};

export const OIL_TRADE: DatasetBlockDefinition = {
  id: 'oilTrade',
  label: 'OilTrade',
  title: 'Oil Supply and Trade',
  panels: [],
  layers: [],
  keys: (_nowMs, input) => [OIL_TRADE_KEY, ...oilCountries(input.scope).map((c) => `energy:jodi-oil:v1:${c.code}`)],
  parts: ['the series for the exporting countries'],
  build: (payloads, input) => buildOilTrade(payloads, input),
};

export const CHOKEPOINT_DEPENDENCIES: DatasetBlockDefinition = {
  id: 'chokepointDependencies',
  label: 'ChokepointDependencies',
  title: 'Chokepoint Import Dependence',
  panels: ['supply-chain'],
  layers: [],
  keys: (_nowMs, input) => {
    const targets = questionChokepoints(input.question).slice(0, 2);
    return [CHOKEPOINT_DEPENDENCIES_KEY, ...targets.flatMap((t) => [0, 1].map((slot) => chokepointDependencyShardKey(slot, t.id)))];
  },
  build: (payloads, input) => buildChokepointDependencies(payloads, input),
};

export const GOOD_NEWS: DatasetBlockDefinition = {
  id: 'goodNews',
  label: 'GoodNews',
  title: 'Good News',
  panels: ['positive-feed'],
  layers: ['positiveEvents'],
  // The digest cell lives 15 minutes and is rebuilt on request. The accepted snapshot behind it lives six hours.
  keys: () => [['news:digest:v1:happy:en', lastGoodKey('happy', 'en')], 'positive_events:geo-bootstrap:v1'],
  // The takedown list every reader of a news digest must apply (#7084).
  compute: async () => {
    const revoked = await readRevokedUrlSet();
    return revoked.readable ? revoked.urls : null;
  },
  parts: ['good-news headlines', 'story counts by place', 'good-news headlines'],
  build: ([digest, geo, revoked], input) => buildGoodNews(digest, geo, revoked, input),
};

export const HOTSPOT_ESCALATION: DatasetBlockDefinition = {
  id: 'hotspotEscalation',
  label: 'HotspotEscalation',
  title: 'Hotspot Escalation Levels',
  panels: ['escalation-correlation'],
  layers: ['hotspots'],
  // The live score row lives ten minutes. The stale row behind it is what the rest of the analyst context reads.
  keys: () => ['news:insights:v1', [CII_RISK_SCORE_CACHE_KEYS.live, CII_RISK_SCORE_CACHE_KEYS.stale], 'military:flights:v1', 'unrest:events:v1', 'seismology:earthquakes:v1'],
  parts: ['news matches', 'country instability scores', 'military flights', 'protests', 'earthquakes'],
  build: (payloads, input) => buildHotspotEscalation(payloads, input),
};

export const ENERGY_SHOCK: DatasetBlockDefinition = {
  id: 'energyShock',
  label: 'EnergyShock',
  title: 'Energy Shock Scenario',
  panels: [],
  layers: [],
  keys: () => [],
  compute: computeEnergyShock,
  build: ([result], input) => buildEnergyShock(result, input),
};

export const KEYWORD_SPIKES: DatasetBlockDefinition = {
  id: 'keywordSpikes',
  label: 'KeywordSpikes',
  title: 'Keyword Spikes',
  panels: [],
  layers: [],
  keys: () => [],
  compute: computeKeywordSpikes,
  build: ([payload], input) => buildKeywordSpikes(payload, input),
};

