import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const RELAY_SOURCE = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');

function extractFunction(name) {
  const start = RELAY_SOURCE.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `could not find ${name} in ais-relay.cjs`);
  const bodyStart = RELAY_SOURCE.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < RELAY_SOURCE.length; i += 1) {
    if (RELAY_SOURCE[i] === '{') depth += 1;
    if (RELAY_SOURCE[i] === '}') depth -= 1;
    if (depth === 0) return RELAY_SOURCE.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name} in ais-relay.cjs`);
}

const { parseGscpiCsv, gscpiMonthsBehind } = Function(
  `${extractFunction('parseGscpiCsv')}\n${extractFunction('gscpiMonthsBehind')}\nreturn { parseGscpiCsv, gscpiMonthsBehind };`,
)();

const NYFED_CSV = [
  'Date,1/1/2022,11/1/2026,12/1/2026',
  '30-Sep-97,-0.491378815,-0.567556727,-0.570421708',
  '31-Dec-99,-0.25,-0.26,-0.250083007',
  '31-Jan-00,-0.61,-0.62,-0.610187135',
  '31-Oct-26,#N/A,1.261911181,1.242328129',
  '30-Nov-26,#N/A,#N/A,1.078670907',
  ',,,',
].join('\n');

describe('ais-relay parseGscpiCsv', () => {
  it('expands the NY Fed two-digit years and puts the newest month last', () => {
    const observations = parseGscpiCsv(NYFED_CSV);
    assert.deepEqual(observations.map((o) => o.date), [
      '1997-09-01',
      '1999-12-01',
      '2000-01-01',
      '2026-10-01',
      '2026-11-01',
    ]);
    assert.deepEqual(observations.at(-1), { date: '2026-11-01', value: 1.078670907 });
  });

  it('keeps four-digit years as published', () => {
    const observations = parseGscpiCsv('Date,v\n31-Jan-2026,0.42\n31-Dec-1999,-0.25');
    assert.deepEqual(observations, [
      { date: '1999-12-01', value: -0.25 },
      { date: '2026-01-01', value: 0.42 },
    ]);
  });

  it('skips rows whose year is neither two nor four digits', () => {
    const observations = parseGscpiCsv('Date,v\n31-Jan-026,0.1\n31-Jan-2026x,0.2\n31-Jan-,0.3\n28-Feb-26,0.4');
    assert.deepEqual(observations, [{ date: '2026-02-01', value: 0.4 }]);
  });
});

describe('ais-relay gscpiMonthsBehind', () => {
  const now = Date.UTC(2026, 11, 8);

  it('counts whole months between the newest observation and now', () => {
    assert.equal(gscpiMonthsBehind('2026-11-01', now), 1);
    assert.equal(gscpiMonthsBehind('2026-12-01', now), 0);
    assert.equal(gscpiMonthsBehind('1999-12-01', now), 324);
  });
});

const NOW = Date.UTC(2026, 11, 8);

function relaySeeder(csvText, { accepted = true } = {}) {
  const writes = [];
  const metadataWrites = [];
  const expires = [];
  const retries = [];
  const seedGscpi = Function(
    'deps',
    `const { fetch, envelopeWrite, upstashSet, upstashExpire, setTimeout, clearTimeout, console, Date } = deps;
    const CHROME_UA = 'test', PROXY_URL = '', GSCPI_CSV_URL = 'https://example.test/gscpi.csv';
    const GSCPI_REDIS_KEY = 'economic:fred:v1:GSCPI:0', GSCPI_SEED_TTL = 1, GSCPI_RETRY_MS = 1;
    ${RELAY_SOURCE.match(/const GSCPI_MAX_MONTHS_BEHIND = \d+;/)[0]}
    let gscpiSeedInFlight = false, gscpiRetryTimer = null;
    ${extractFunction('parseGscpiCsv')}
    ${extractFunction('gscpiMonthsBehind')}
    async ${extractFunction('seedGscpi')}
    return seedGscpi;`,
  )({
    fetch: async () => ({ ok: true, text: async () => csvText }),
    envelopeWrite: async (key, payload, _ttl, meta) => {
      writes.push({ key, payload, meta });
      return accepted;
    },
    upstashSet: async (...args) => { metadataWrites.push(args); },
    upstashExpire: async (key) => { expires.push(key); },
    setTimeout: (fn) => { retries.push(fn); return 1; },
    clearTimeout: () => {},
    console: { log() {}, warn() {} },
    Date: class extends Date { static now() { return NOW; } },
  });
  return { seedGscpi, writes, metadataWrites, expires, retries };
}

const GSCPI_MAX_MONTHS_BEHIND = Number(RELAY_SOURCE.match(/const GSCPI_MAX_MONTHS_BEHIND = (\d+);/)[1]);

function nyFedDate(monthsAgo) {
  const d = new Date(NOW);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - monthsAgo);
  const mon = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  return `28-${mon}-${String(d.getUTCFullYear() % 100).padStart(2, '0')}`;
}

describe('ais-relay seedGscpi freshness gate', () => {
  it('writes a series whose newest month is recent', async () => {
    const { seedGscpi, writes } = relaySeeder(`Date,v\n30-Sep-97,-0.5\n${nyFedDate(0)},1.1`);
    await seedGscpi();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].payload.series.observations.at(-1).value, 1.1);
  });

  it('writes at the staleness limit and refuses one month past it', async () => {
    const atLimit = relaySeeder(`Date,v\n30-Sep-97,-0.5\n${nyFedDate(GSCPI_MAX_MONTHS_BEHIND)},0.9`);
    await atLimit.seedGscpi();
    assert.equal(atLimit.writes.length, 1);

    const pastLimit = relaySeeder(`Date,v\n30-Sep-97,-0.5\n${nyFedDate(GSCPI_MAX_MONTHS_BEHIND + 1)},0.9`);
    await pastLimit.seedGscpi();
    assert.equal(pastLimit.writes.length, 0);
    assert.equal(pastLimit.retries.length, 1);
  });

  it('refuses to write a series whose newest month is years old', async () => {
    const { seedGscpi, writes, expires, retries } = relaySeeder('Date,v\n30-Sep-97,-0.5\n31-Dec-99,-0.25');
    await seedGscpi();
    assert.equal(writes.length, 0);
    assert.deepEqual(expires, ['economic:fred:v1:GSCPI:0']);
    assert.equal(retries.length, 1);
  });

  it('publishes only complete finite values and uses the last valid vintage', async () => {
    const { seedGscpi, writes, metadataWrites } = relaySeeder(`Date,prior,latest\n${nyFedDate(1)},,1e999\n${nyFedDate(0)},-2.5e-1,0.9junk`);
    await seedGscpi();
    assert.deepEqual(writes[0]?.payload.series.observations, [{ date: '2026-12-01', value: -0.25 }]);
    assert.equal(writes[0].meta.fetchedAt, NOW);
    assert.deepEqual(metadataWrites, [['seed-meta:economic:gscpi', { fetchedAt: NOW, recordCount: 1 }, 604800]]);
  });

  it('preserves last-good data and its freshness when the newest parsed month is in the future', async () => {
    const { seedGscpi, writes, metadataWrites, expires, retries } = relaySeeder(`Date,v\n${nyFedDate(0)},0.5\n${nyFedDate(-1)},0.9`);
    await seedGscpi();
    assert.deepEqual(writes, []);
    assert.deepEqual(metadataWrites, []);
    assert.deepEqual(expires, ['economic:fred:v1:GSCPI:0']);
    assert.equal(retries.length, 1);
  });

  it('preserves last-good data and its freshness when Redis rejects the series write', async () => {
    const { seedGscpi, writes, metadataWrites, expires, retries } = relaySeeder(`Date,v\n${nyFedDate(0)},0.5`, { accepted: false });
    await seedGscpi();
    assert.equal(writes.length, 1);
    assert.deepEqual(metadataWrites, []);
    assert.deepEqual(expires, ['economic:fred:v1:GSCPI:0']);
    assert.equal(retries.length, 1);
  });
});
