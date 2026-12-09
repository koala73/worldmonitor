/**
 * Blocks for seeded datasets the MCP tools already listed in the data router
 * serve, beside the dataset the router loaded for them first (#12162):
 * greenhouse gases and ocean and sea ice under `get_climate_data`, supply
 * chain pressure and the Hormuz ship monitor under `get_supply_chain_data`,
 * and retail fuel prices under `get_economic_data`.
 *
 * Each block reads the seeded key its MCP tool reads. Every string that
 * reaches a block goes through `clean` (`sanitizeForPromptLine`).
 */
import {
  clean,
  countryName,
  int,
  isRow,
  num,
  rows,
  scopeCodes,
  scopeLabel,
  snapshotLine,
  utcDay,
  utcMinute,
  type DatasetBlockDefinition,
  type DatasetBuildInput,
  type Row,
} from './chat-analyst-datasets';
import { fitRows, iso2, signed } from './chat-analyst-data-tool-builders';
import { CLIMATE_CO2_MONITORING_KEY, CLIMATE_OCEAN_ICE_KEY } from '../../../_shared/cache-keys';

const MONTH = /^\d{4}-\d{2}$/;
const HOUR_MS = 3_600_000;

/** `up 0.12 from 1.24` / `unchanged from 1.24`: the model misjudged a direction given as a bare sign (#12104). */
function movedFrom(value: number, earlier: number, digits: number, unit = ''): string {
  const delta = Number((value - earlier).toFixed(digits));
  const from = `from ${earlier.toFixed(digits)}${unit}`;
  return delta === 0 ? `unchanged ${from}` : `${delta > 0 ? 'up' : 'down'} ${Math.abs(delta).toFixed(digits)}${unit} ${from}`;
}

// ── Greenhouse gases ─────────────────────────────────────────────────────────

export function buildCo2Monitoring(data: unknown, input: DatasetBuildInput): string | null {
  const m = isRow(data) && isRow(data.monitoring) ? data.monitoring : null;
  const ppm = m ? num(m.currentPpm) : null;
  if (!m || ppm === null) return null;
  const yearAgoRead = num(m.yearAgoPpm);
  const yearAgo = yearAgoRead !== null && yearAgoRead > 0 ? yearAgoRead : null;
  const growth = num(m.annualGrowthRate);
  const preIndustrial = num(m.preIndustrialBaseline);
  const methane = num(m.methanePpb);
  const nitrous = num(m.nitrousOxidePpb);
  const station = clean(m.station, 40) || 'Mauna Loa, Hawaii';
  const lines = [`Greenhouse gas concentrations from NOAA's Global Monitoring Laboratory. ${snapshotLine(input.fetchedAt)}`.trim()];
  lines.push(
    `Carbon dioxide at ${station}, daily mean for ${utcDay(num(m.measuredAt))}: ${ppm.toFixed(2)} ppm`
      + `${yearAgo !== null ? `, ${movedFrom(ppm, yearAgo, 2, ' ppm')} about a year earlier` : ''}`
      + `${preIndustrial !== null ? `, against about ${int(preIndustrial)} ppm before industrialisation` : ''}.`,
  );
  if (growth !== null) lines.push(`The global annual mean of carbon dioxide rose ${growth.toFixed(2)} ppm from the year before to the latest full year.`);
  const trend = rows(m.trend12m).filter((r) => MONTH.test(clean(r.month, 7)) && num(r.ppm) !== null);
  if (trend.length) {
    const points = trend.map((r) => {
      const change = num(r.anomaly);
      // The seeder writes 0 when the same month a year earlier is missing.
      return `${clean(r.month, 7)} ${num(r.ppm)!.toFixed(2)}${change ? ` (${signed(change, 2)})` : ''}`;
    });
    lines.push(`Monthly means at ${station}, ppm, with the change on the same month a year earlier: ${points.join(', ')}.`);
  }
  if (methane !== null || nitrous !== null) {
    const parts = [methane !== null ? `methane ${methane.toFixed(1)} ppb` : '', nitrous !== null ? `nitrous oxide ${nitrous.toFixed(1)} ppb` : ''].filter(Boolean);
    lines.push(`Global monthly means, latest month: ${parts.join(', ')}. No earlier methane or nitrous oxide figure is held here, so how they have changed cannot be given from this data.`);
  }
  return lines.join('\n');
}

// ── Ocean and sea ice ────────────────────────────────────────────────────────

const ARCTIC_TREND: Readonly<Record<string, string>> = {
  record_low: 'the lowest extent on record for this day of the year',
  below_average: 'more than 0.5 million km² below the 1981-2010 median for the day',
  above_average: 'more than 0.5 million km² above the 1981-2010 median for the day',
  average: 'within 0.5 million km² of the 1981-2010 median for the day',
};

export function buildOceanIce(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data)) return null;
  const extent = num(data.arctic_extent_mkm2);
  const anomaly = num(data.arctic_extent_anomaly_mkm2);
  const seaLevel = num(data.sea_level_mm_above_1993);
  const seaRise = num(data.sea_level_annual_rise_mm);
  const heat = num(data.ohc_0_700m_zj);
  const sst = num(data.sst_anomaly_c);
  if ([extent, seaLevel, seaRise, heat, sst].every((v) => v === null)) return null;
  const lines = [`Ocean and sea ice indicators: NSIDC sea ice, NASA sea level, NOAA ocean heat and sea surface temperature. ${snapshotLine(input.fetchedAt)}`.trim()];
  if (extent !== null) {
    const trend = ARCTIC_TREND[clean(data.arctic_trend, 20)];
    lines.push(
      `Arctic sea ice extent, latest daily reading (its date is not given here): ${extent.toFixed(2)} million km²`
        + `${anomaly !== null ? `, ${Math.abs(anomaly).toFixed(2)} million km² ${anomaly < 0 ? 'below' : 'above'} the 1981-2010 median for the day` : ''}`
        + `${trend ? `; ${trend}` : ''}.`,
    );
  }
  const months = rows(data.ice_trend_12m).filter((r) => MONTH.test(clean(r.month, 7)) && num(r.extent_mkm2) !== null);
  if (months.length) {
    const points = months.map((r) => {
      const a = num(r.anomaly_mkm2);
      return `${clean(r.month, 7)} ${num(r.extent_mkm2)!.toFixed(2)}${a !== null ? ` (${signed(a, 2)})` : ''}`;
    });
    lines.push(`Arctic extent, one reading per month, million km², with the difference from the 1981-2010 median: ${points.join(', ')}.`);
  }
  lines.push('No Antarctic sea ice figure is held here.');
  if (seaLevel !== null || seaRise !== null) {
    lines.push(
      `Global mean sea level from NASA's satellite record: ${seaLevel !== null ? `${seaLevel.toFixed(1)} mm above 1993` : 'level not given'}`
        + `${seaRise !== null ? `, rising about ${seaRise.toFixed(1)} mm a year` : ''}.`,
    );
  }
  if (heat !== null) lines.push(`Heat content of the top 700 m of the world ocean, NOAA's latest yearly figure: ${heat.toFixed(2)} zettajoules. It is an anomaly against NOAA's long-term climatology, not the total heat the ocean holds.`);
  if (sst !== null) lines.push(`Global sea surface temperature, latest month: ${Math.abs(sst).toFixed(2)} °C ${sst < 0 ? 'below' : 'above'} the 1971-2000 average.`);
  return lines.join('\n');
}

// ── Supply chain pressure ────────────────────────────────────────────────────

export function buildSupplyChainPressure(data: unknown, input: DatasetBuildInput): string | null {
  const series = isRow(data) && isRow(data.series) ? data.series : null;
  const points = rows(series?.observations)
    .map((o) => ({ month: clean(o.date, 10).slice(0, 7), value: num(o.value) }))
    .filter((p): p is { month: string; value: number } => MONTH.test(p.month) && p.value !== null)
    .sort((a, b) => a.month.localeCompare(b.month));
  if (points.length === 0) return null;
  const latest = points[points.length - 1]!;
  const prior = points.length > 1 ? points[points.length - 2]! : null;
  const [y, mo] = latest.month.split('-').map(Number) as [number, number];
  const yearAgoMonth = `${y - 1}-${String(mo).padStart(2, '0')}`;
  const yearAgo = points.find((p) => p.month === yearAgoMonth) ?? null;
  const peak = points.reduce((best, p) => (p.value > best.value ? p : best));
  const lines = [
    `Global Supply Chain Pressure Index of the Federal Reserve Bank of New York, monthly, in standard deviations from its average since ${points[0]!.month.slice(0, 4)}: 0 is normal pressure, above 0 more pressure than usual, below 0 less. ${snapshotLine(input.fetchedAt)}`.trim(),
    `${latest.month}: ${latest.value.toFixed(2)}`
      + `${prior ? `, ${movedFrom(latest.value, prior.value, 2)} in ${prior.month}` : ''}`
      + `${yearAgo ? ` and ${movedFrom(latest.value, yearAgo.value, 2)} a year earlier, in ${yearAgo.month}` : ''}.`,
    `Last 12 months: ${points.slice(-12).map((p) => `${p.month} ${p.value.toFixed(2)}`).join(', ')}.`,
    `Highest reading in the series: ${peak.value.toFixed(2)} in ${peak.month}.`,
  ];
  return lines.join('\n');
}

// ── Strait of Hormuz ship monitor ────────────────────────────────────────────

/** The panel marks the monitor stale after six hours without a poll. */
const HORMUZ_STALE_MS = 6 * HOUR_MS;
const MAX_NAMED_SHIPS = 6;

function mbd(v: unknown): string | null {
  const n = num(v);
  return n === null ? null : n.toFixed(2);
}

function flowLine(label: string, day: unknown, week: unknown, prewar?: unknown): string | null {
  const d = mbd(day);
  const w = mbd(week);
  if (d === null && w === null) return null;
  const pre = num(prewar);
  const avg = num(week);
  const against = pre !== null && pre > 0 && avg !== null ? ` (${Math.round((avg / pre) * 100)}% of the pre-war ${pre.toFixed(1)})` : '';
  return `- ${label}: ${d ?? 'not given'} last 24 hours, ${w ?? 'not given'} 7-day average${against}`;
}

/** A count the payload left out reads "not given", never a confident 0. */
function count(v: unknown): string {
  const n = num(v);
  return n === null ? 'not given' : int(n);
}

function shipName(c: Row): string {
  const name = clean(c.name, 40) || 'unnamed';
  const kind = clean(c.category, 30);
  const flag = iso2(c.flag);
  return `${name}${kind ? ` (${kind}${flag ? `, ${flag} flag` : ''})` : ''}`;
}

export function buildHormuzMonitor(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data)) return null;
  const h = isRow(data.hormuz) ? data.hormuz : null;
  const s = h && isRow(h.summary) ? h.summary : null;
  if (!h || !s) return null;
  const f = isRow(h.flows) ? h.flows : {};
  const lastPoll = Date.parse(clean(data.lastPoll, 40));
  const lines = [
    `Strait of Hormuz ship monitor (hormuz.data-tracking.net, AIS positions), last poll ${Number.isFinite(lastPoll) ? utcMinute(lastPoll) : 'time unknown'}.`
      + `${!Number.isFinite(lastPoll) ? ' How old the figures are is not known, so they may be out of date.' : input.nowMs - lastPoll > HORMUZ_STALE_MS ? ' That is more than 6 hours old: the figures may be out of date.' : ''}`
      + ' AIS can be switched off or jammed, so every count is a lower bound: a ship that crosses dark is counted on the day it reappears.',
  ];
  const period = num(s.periodHours) ?? 24;
  const total = num(s.totalCrossings);
  if (total !== null) {
    const dark = num(s.outboundUnidentified);
    lines.push(
      `Crossings in the last ${int(period)} hours: ${int(total)}, ${count(s.inbound)} into the Gulf and ${count(s.outbound)} out.`
        + ` Outbound by lane: Iranian ${count(s.outboundIran)}, Omani ${count(s.outboundOman)}${dark !== null ? `, no lane identified ${int(dark)}` : ''}.`
        + ` Ships in the strait now: ${count(s.inStrait)}.`,
    );
  }
  const crossings = rows(h.recentCrossings);
  const darkGap = crossings.filter((c) => clean(c.transitPath, 20) === 'unidentified');
  if (crossings.length === 0) {
    // The seeder writes an empty list and a null sanctions count when the crossings feed failed.
    lines.push(num(h.sanctionedCrossings24h) === null
      ? 'The list of individual crossings did not load for this snapshot, so how many ships crossed dark is not known.'
      : 'No individual crossings are listed for this snapshot, so how many ships crossed dark cannot be given.');
  } else {
    const gaps = darkGap.map((c) => num(c.gapHours)).filter((g): g is number => g !== null);
    lines.push(
      `Crossed dark, seen on one side and then the other with no track through the strait: ${int(darkGap.length)} of the ${int(crossings.length)} listed crossings, both directions`
        + `${gaps.length ? `, unseen for ${Math.min(...gaps).toFixed(1)} to ${Math.max(...gaps).toFixed(1)} hours` : ''}.`,
    );
  }
  const flows = [
    flowLine('Through the strait', f.strait24hMbd, f.strait7dAvgMbd, f.prewarStraitMbd),
    flowLine('Fujairah pipeline bypass loadings', f.fujairah24hMbd, f.fujairah7dAvgMbd, f.prewarFujairahMbd),
    flowLine('Ship-to-ship exports in the Gulf of Oman', f.stsExports24hMbd, f.stsExports7dAvgMbd),
    flowLine('Total measured', f.totalMeasured24hMbd, f.totalMeasured7dAvgMbd, f.prewarTotalMbd),
  ].filter((l): l is string => l !== null);
  if (flows.length) lines.push('Oil leaving the Gulf, mb/d, estimated from tanker size, not cargo records. Most large tankers have crossed with AIS off since mid-2026, so the strait row shows only a small part of it:', ...flows);
  const crude = num(s.oilExportCrudeBarrels24h);
  const petrochem = num(s.oilExportPetrochemBarrels24h);
  if (crude !== null && petrochem !== null) lines.push(`Through the strait, last 24 hours: crude ${int(crude)} barrels, refined and petrochemical products ${int(petrochem)} barrels.`);
  const gas = num(f.gas7dAvgKt);
  const dry = num(f.dryCargo24hKt);
  if (gas !== null || dry !== null) lines.push(`${gas !== null ? `LNG and LPG out of the strait: ${gas.toFixed(1)} thousand tonnes a day over 7 days. ` : ''}${dry !== null ? `Dry cargo both ways in the last 24 hours: ${dry.toFixed(1)} thousand tonnes.` : ''}`.trim());
  const sanctioned = num(h.sanctionedCrossings24h);
  // The seeder writes a count of 0 and no source when the sanctions list did not load.
  const sanctionsSource = clean(h.sanctionsSource, 60);
  const named = crossings.filter((c) => c.sanctioned === true).slice(0, MAX_NAMED_SHIPS).map(shipName);
  if (sanctioned !== null && sanctionsSource) {
    lines.push(`Crossings by ships on a sanctions list (${sanctionsSource}; by ship name, not IMO): ${int(sanctioned)} in the last 24 hours.`);
  } else {
    lines.push('The sanctions check did not run for this snapshot: sanctioned crossings are not known.');
  }
  const bab = isRow(data.bab) && isRow(data.bab.summary) ? data.bab.summary : null;
  if (bab) {
    lines.push(
      `Bab el-Mandeb, last ${int(num(bab.periodHours) ?? 24)} hours: ${count(bab.totalCrossings)} crossings, ${count(bab.northbound)} northbound and ${count(bab.southbound)} southbound`
        + `${num(bab.oil7dAvgMbd) !== null ? `; oil ${num(bab.oil7dAvgMbd)!.toFixed(2)} mb/d 7-day average` : ''}.`,
    );
  }
  // Last, so a block cut to the size cap loses ship names before the count.
  if (sanctioned !== null && sanctionsSource && named.length) lines.push(`Name matches that crossed: ${named.join(', ')}.`);
  return lines.join('\n');
}

// ── Retail fuel prices ───────────────────────────────────────────────────────

const MAX_FUEL_ROWS = 10;
const FUEL_RANK = 5;

interface FuelPrice {
  local: number;
  usd: number | null;
  grade: string;
  week: number | null;
  observed: string;
  source: string;
}

function fuelPrice(v: unknown): FuelPrice | null {
  if (!isRow(v)) return null;
  const local = num(v.localPrice);
  if (local === null) return null;
  return {
    local,
    usd: num(v.usdPrice),
    grade: clean(v.grade, 50),
    week: num(v.wowPct),
    observed: clean(v.observedAt, 10),
    source: clean(v.source, 50),
  };
}

interface FuelCountry {
  code: string;
  label: string;
  currency: string;
  petrol: FuelPrice | null;
  diesel: FuelPrice | null;
}

// The seeder names a partial source in brackets, such as "Australia (Western Australia)" or "Peru (distributor)".
function fuelCountryLabel(code: string, name: unknown): string {
  const coverage = /\(([^()]{1,40})\)\s*$/.exec(clean(name, 80))?.[1];
  return coverage ? `${countryName(code)} (${coverage})` : countryName(code);
}

function fuelSource(p: FuelPrice): string {
  return `(${p.source || 'source not given'}, ${p.observed ? `observed ${p.observed}` : 'observation date not given'})`;
}

function fuelPart(label: string, p: FuelPrice | null, currency: string, ownSource: boolean): string | null {
  if (!p) return null;
  return `${label}${p.grade ? ` ${p.grade}` : ''} ${currency} ${p.local.toFixed(2)}${p.usd !== null && currency !== 'USD' ? ` ($${p.usd.toFixed(2)})` : ''}`
    + `${p.week !== null ? `, ${p.week === 0 ? 'unchanged' : `${p.week > 0 ? 'up' : 'down'} ${Math.abs(p.week).toFixed(1)}%`} in US dollars since the previous snapshot` : ''}`
    + `${ownSource ? ` ${fuelSource(p)}` : ''}`;
}

export function buildFuelPrices(data: unknown, input: DatasetBuildInput): string | null {
  if (!isRow(data)) return null;
  const countries: FuelCountry[] = rows(data.countries)
    .map((c) => ({ code: iso2(c.code), label: fuelCountryLabel(iso2(c.code), c.name), currency: clean(c.currency, 3).toUpperCase(), petrol: fuelPrice(c.gasoline), diesel: fuelPrice(c.diesel) }))
    .filter((c) => c.code !== '' && (c.petrol || c.diesel));
  if (countries.length === 0) return null;
  const previous = Date.parse(clean(data.prevFetchedAt, 40));
  const lines = [
    `Fuel prices per litre in ${countries.length} countries, from national and EU sources: retail pump prices unless a country's name says otherwise. In local currency with the US dollar figure. Each country has its own observation date; some sources publish weekly or monthly.`
      + `${Number.isFinite(previous)
        ? ` Weekly changes compare with the snapshot of ${utcDay(previous)}.`
        : countries.some((c) => c.petrol?.week != null || c.diesel?.week != null)
          ? ' Weekly changes compare with an earlier snapshot whose date is not given.'
          : ' No earlier snapshot is held, so no weekly change is given.'}`
      + `${input.fetchedAt ? ` ${snapshotLine(input.fetchedAt)}` : ''}`,
  ];
  const rankLine = (label: string, pick: (c: FuelCountry) => FuelPrice | null) => {
    const list = countries.filter((c) => pick(c)?.usd != null).sort((a, b) => pick(a)!.usd! - pick(b)!.usd!);
    if (list.length === 0) return null;
    const fmt = (c: FuelCountry) => `${c.label} $${pick(c)!.usd!.toFixed(2)}`;
    return `${label}, in US dollars per litre, of ${list.length} countries: cheapest ${list.slice(0, FUEL_RANK).map(fmt).join(', ')}; most expensive ${list.slice(-FUEL_RANK).reverse().map(fmt).join(', ')}.`;
  };
  for (const line of [rankLine('Petrol', (c) => c.petrol), rankLine('Diesel', (c) => c.diesel)]) if (line) lines.push(line);
  const codes = input.scope ? scopeCodes(input.scope) : null;
  if (!codes) return fitRows(lines, [], 'countries').join('\n');
  const listed = countries.filter((c) => codes.has(c.code));
  if (listed.length === 0) {
    lines.push(`No fuel price is held here for ${scopeLabel(input.scope!)}.`);
    return lines.join('\n');
  }
  const rowLines = listed.map((c) => {
    const shared = !c.petrol || !c.diesel || (c.petrol.source === c.diesel.source && c.petrol.observed === c.diesel.observed);
    const parts = [fuelPart('petrol', c.petrol, c.currency, !shared), fuelPart('diesel', c.diesel, c.currency, !shared)].filter(Boolean);
    return `- ${c.label}: ${parts.join('; ')}${shared ? ` ${fuelSource(c.petrol ?? c.diesel!)}` : ''}`;
  });
  return fitRows(lines, rowLines, `countries in ${scopeLabel(input.scope!)}`, MAX_FUEL_ROWS, listed.length).join('\n');
}

// ── Block definitions ────────────────────────────────────────────────────────

export const CO2_MONITORING: DatasetBlockDefinition = {
  id: 'co2Monitoring',
  label: 'GreenhouseGases',
  title: 'Greenhouse Gases',
  panels: [],
  layers: [],
  keys: () => [CLIMATE_CO2_MONITORING_KEY],
  build: ([data], input) => buildCo2Monitoring(data, input),
};

export const OCEAN_ICE: DatasetBlockDefinition = {
  id: 'oceanIce',
  label: 'OceanIce',
  title: 'Ocean and Sea Ice',
  panels: [],
  layers: [],
  keys: () => [CLIMATE_OCEAN_ICE_KEY],
  build: ([data], input) => buildOceanIce(data, input),
};

export const SUPPLY_CHAIN_PRESSURE: DatasetBlockDefinition = {
  id: 'supplyChainPressure',
  label: 'SupplyPressure',
  title: 'Supply Chain Pressure',
  panels: [],
  layers: [],
  keys: () => ['economic:fred:v1:GSCPI:0'],
  build: ([data], input) => buildSupplyChainPressure(data, input),
};

export const HORMUZ_MONITOR: DatasetBlockDefinition = {
  id: 'hormuzMonitor',
  label: 'Hormuz',
  title: 'Strait of Hormuz Ship Monitor',
  panels: ['hormuz-tracker'],
  layers: [],
  keys: () => ['supply_chain:hormuz_monitor:v1'],
  build: ([data], input) => buildHormuzMonitor(data, input),
};

export const FUEL_PRICES: DatasetBlockDefinition = {
  id: 'fuelPrices',
  label: 'FuelPrices',
  title: 'Retail Fuel Prices',
  panels: ['fuel-prices'],
  layers: [],
  keys: () => ['economic:fuel-prices:v1'],
  build: ([data], input) => buildFuelPrices(data, input),
};
