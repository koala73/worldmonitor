#!/usr/bin/env node
// One-off, read-only snapshot of the year-end figures the World Wrapped 2026
// country page needs beyond the event archive: port calls, oil output, fuel
// demand, currency moves, IMF estimates, staple-crop and energy self-supply,
// and the instability history.
//
// Run by hand when the figures should be refreshed:
//   node scripts/snapshot-wrapped-2026-lenses.mjs
//   node scripts/snapshot-wrapped-2026-lenses.mjs --only-fx   (currency moves only; no Redis read)
// It only reads (GET / HGET / HMGET / ZRANGE plus two public services)
// and writes scripts/data/wrapped-2026-lenses-snapshot.json, which
// scripts/build-wrapped-2026-data.py then reads. The Python build itself
// never touches the network.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME_UA, getRedisCredentials, loadEnvFile, loadSharedConfig } from './_seed-utils.mjs';
import { upstashCommand } from './_upstash-rest.mjs';
import { fetchCurrencyApiSnapshot } from './_currency-api.mjs';

loadEnvFile(import.meta.url);

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'data', 'wrapped-2026-lenses-snapshot.json');
const PORTS_URL = 'https://services9.arcgis.com/weJ1QsnbMYJlCHdG/arcgis/rest/services/Daily_Ports_Data/FeatureServer/0/query';
// Port data for 2026 ends on 27 December, so every year is cut at the same day.
const PORT_LAST_DECEMBER_DAY = 27;
const YEAR_END = '2026-12-31';
// Every currency is measured between the same two days, so the moves can be ranked against each other.
const FX_FROM = '2025-12-31';
const FX_TO = YEAR_END;
const ONLY_FX = process.argv.includes('--only-fx');

const ISO3_TO_ISO2 = loadSharedConfig('iso3-to-iso2.json');

const creds = ONLY_FX ? null : getRedisCredentials();
async function redis(command) {
  const res = await upstashCommand({ restUrl: creds.url, token: creds.token }, command);
  return res && Object.hasOwn(res, 'result') ? res.result : res;
}
function parse(value) {
  if (value == null) return null;
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  return parsed?.data ?? parsed;
}
const getJson = async (key) => parse(await redis(['GET', key]));
const round = (n, d = 1) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);

async function portCallsForMonth(year, month) {
  const where = month === 12
    ? `year=${year} AND month=12 AND day<=${PORT_LAST_DECEMBER_DAY}`
    : `year=${year} AND month=${month}`;
  const params = new URLSearchParams({
    where,
    groupByFieldsForStatistics: 'ISO3',
    outStatistics: JSON.stringify([{ statisticType: 'sum', onStatisticField: 'portcalls', outStatisticFieldName: 'calls' }]),
    f: 'json',
  });
  const resp = await fetch(`${PORTS_URL}?${params}`, {
    headers: { 'User-Agent': CHROME_UA },
    signal: AbortSignal.timeout(60_000),
  });
  if (!resp.ok) throw new Error(`port calls ${year}-${month}: HTTP ${resp.status}`);
  const body = await resp.json();
  if (body.error || !Array.isArray(body.features)) throw new Error(`port calls ${year}-${month}: ${JSON.stringify(body.error ?? body).slice(0, 200)}`);
  if (body.exceededTransferLimit) throw new Error(`port calls ${year}-${month}: result was cut short`);
  const out = {};
  for (const f of body.features) {
    const iso2 = ISO3_TO_ISO2[f.attributes.ISO3];
    if (iso2) out[iso2] = (out[iso2] ?? 0) + (f.attributes.calls ?? 0);
  }
  return out;
}

async function snapshotPorts() {
  const ports = {};
  for (const year of [2024, 2025, 2026]) {
    for (let month = 1; month <= 12; month++) {
      const byCountry = await portCallsForMonth(year, month);
      for (const [iso2, calls] of Object.entries(byCountry)) {
        ports[iso2] ??= { 2024: Array(12).fill(0), 2025: Array(12).fill(0), 2026: Array(12).fill(0) };
        ports[iso2][year][month - 1] = calls;
      }
    }
    console.log(`  ports ${year}: done`);
  }
  return ports;
}

async function snapshotOil() {
  const series = await getJson('energy:oil-trade-series:v1');
  const out = {};
  const startMonths = new Set();
  const provisionalDates = new Set();
  for (const [iso2, c] of Object.entries(series?.countries ?? {})) {
    const kbd = c?.production?.kbd;
    if (!Array.isArray(kbd)) continue;
    if (typeof c?.from === 'string' && /^\d{4}-\d{2}$/.test(c.from)) {
      startMonths.add(c.from);
    }
    const prov = c?.production?.provisionalFrom;
    if (typeof prov === 'string' && /^\d{4}-\d{2}$/.test(prov)) {
      provisionalDates.add(prov);
    }
    out[iso2] = kbd;
  }
  if (startMonths.size > 1) {
    throw new Error(`Mixed oil series start months: ${[...startMonths].sort().join(', ')}`);
  }
  const startMonth = [...startMonths][0] ?? series?.startMonth ?? '2025-01';
  const provisionalFrom = [...provisionalDates].sort()[0] ?? series?.provisionalFrom ?? null;
  return { startMonth, provisionalFrom, countries: out };
}

async function snapshotFuel() {
  const list = parse(await redis(['GET', 'energy:jodi-oil:v1:_countries'])) ?? [];
  const out = {};
  for (const iso2 of list) {
    const rec = await getJson(`energy:jodi-oil:v1:${iso2}`);
    const dc = rec?.demandChange;
    if (dc && Number.isFinite(dc.percentChange) && dc.priorDemandKbd > 0) {
      out[iso2] = { pct: round(dc.percentChange), month: dc.observationPeriod, priorMonth: dc.priorObservationPeriod, kbd: dc.currentDemandKbd, priorKbd: dc.priorDemandKbd };
    }
  }
  return out;
}

// The currency seeder's year-on-year figure compares monthly bars, and on 2 Jan 2027 some
// currencies had a January bar and others did not: 14 of 45 were measured over eleven months
// and the rest over the calendar year. Each currency is priced here from the two dated daily
// tables instead. `currencies` maps country code to currency code.
async function snapshotFx(currencies) {
  const [from, to] = await Promise.all([fetchCurrencyApiSnapshot(FX_FROM), fetchCurrencyApiSnapshot(FX_TO)]);
  if (from.date !== FX_FROM || to.date !== FX_TO) throw new Error(`Currency tables are dated ${from.date} and ${to.date}, expected ${FX_FROM} and ${FX_TO}`);
  const out = {};
  for (const [countryCode, currency] of Object.entries(currencies)) {
    const code = currency.toLowerCase();
    // The tables quote units of the currency per US dollar; the page shows US dollars per unit.
    const yearAgoRate = 1 / from.usd[code];
    const rate = 1 / to.usd[code];
    if (!Number.isFinite(yearAgoRate) || !Number.isFinite(rate) || yearAgoRate <= 0) continue;
    out[countryCode] = { currency, pct: round((rate / yearAgoRate - 1) * 100), from: FX_FROM, to: FX_TO, rate, yearAgoRate };
  }
  return out;
}

async function fxCurrencies() {
  const fx = await getJson('economic:fx:yoy:v1');
  const map = Object.fromEntries((fx?.rates ?? []).filter((r) => r?.countryCode && r?.currency).map((r) => [r.countryCode, r.currency]));
  if (Object.keys(map).length === 0) {
    throw new Error('Redis key economic:fx:yoy:v1 is missing or empty; refusing to overwrite FX snapshot');
  }
  return map;
}

if (ONLY_FX) {
  const existing = JSON.parse(readFileSync(OUT, 'utf8'));
  const currencies = Object.fromEntries(Object.entries(existing.fx).map(([iso2, row]) => [iso2, row.currency]));
  existing.fx = await snapshotFx(currencies);
  writeFileSync(OUT, `${JSON.stringify(existing)}\n`);
  console.log(`wrote ${OUT} (currency moves only: ${Object.keys(existing.fx).length} currencies, ${FX_FROM} to ${FX_TO})`);
  process.exit(0);
}

async function snapshotImf() {
  const growth = await getJson('economic:imf:growth:v1');
  const macro = await getJson('economic:imf:macro:v2');
  const out = {};
  for (const [iso2, c] of Object.entries(growth?.countries ?? {})) {
    if (Number.isFinite(c?.realGdpGrowthPct)) out[iso2] = { growthPct: round(c.realGdpGrowthPct), growthYear: c.year };
  }
  for (const [iso2, c] of Object.entries(macro?.countries ?? {})) {
    if (Number.isFinite(c?.inflationPct)) out[iso2] = { ...(out[iso2] ?? {}), inflationPct: round(c.inflationPct), inflationYear: c.year };
  }
  return out;
}

async function snapshotSelfSupply() {
  const key = 'scorecard:five-factor:v1:read-model';
  const list = parse(await redis(['HGET', key, 'list']));
  const rows = Array.isArray(list) ? list : (list?.countries ?? list?.items ?? []);
  const codes = rows.map((r) => r.countryCode ?? r.code).filter(Boolean);
  const out = {};
  for (let i = 0; i < codes.length; i += 40) {
    const chunk = codes.slice(i, i + 40);
    const values = await redis(['HMGET', key, ...chunk.map((c) => `country:${c}`)]);
    chunk.forEach((iso2, idx) => {
      const inputs = parse(values?.[idx])?.evidence?.inputs;
      if (!inputs) return;
      const pick = (id) => {
        const e = inputs[id];
        return e?.availability === 'available' && Number.isFinite(e.value) ? { ratio: round(e.value, 3), year: e.year } : null;
      };
      const food = pick('food.productionBalance');
      const energy = pick('energy.productionBalance');
      if (food || energy) out[iso2] = { ...(food ? { food } : {}), ...(energy ? { energy } : {}) };
    });
  }
  return out;
}

async function snapshotInstability(codes) {
  const out = {};
  for (const iso2 of codes) {
    const members = await redis(['ZRANGE', `risk:scores:history:${iso2}`, '0', '-1']);
    const points = [];
    for (const m of members ?? []) {
      const p = typeof m === 'string' ? JSON.parse(m) : m;
      if (p?.d && p.d <= YEAR_END && Number.isFinite(p.s)) points.push([p.d, p.v ?? null, round(p.s)]);
    }
    if (points.length) out[iso2] = points;
  }
  return out;
}

const INSTABILITY_COUNTRIES = ['US', 'RU', 'CN', 'UA', 'IR', 'IL', 'TW', 'KP', 'SA', 'TR', 'PL', 'DE', 'FR', 'GB', 'IN', 'PK', 'SY', 'YE', 'MM', 'VE', 'CU', 'MX', 'BR', 'AE', 'KR', 'IQ', 'AF', 'LB', 'EG', 'JP', 'QA'];

const snapshot = {
  takenAt: new Date().toISOString(),
  ports: { lastDecemberDay: PORT_LAST_DECEMBER_DAY, countries: await snapshotPorts() },
  oil: await snapshotOil(),
  fuel: await snapshotFuel(),
  fx: await snapshotFx(await fxCurrencies()),
  imf: await snapshotImf(),
  selfSupply: await snapshotSelfSupply(),
  instability: await snapshotInstability(INSTABILITY_COUNTRIES),
};

writeFileSync(OUT, `${JSON.stringify(snapshot)}\n`);
const count = (o) => Object.keys(o).length;
console.log(`wrote ${OUT}`);
console.log(`ports ${count(snapshot.ports.countries)} · oil ${count(snapshot.oil.countries)} · fuel ${count(snapshot.fuel)} · fx ${count(snapshot.fx)} · imf ${count(snapshot.imf)} · selfSupply ${count(snapshot.selfSupply)} · instability ${count(snapshot.instability)}`);
