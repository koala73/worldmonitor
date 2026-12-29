// Peru Osinergmin SCOP daily retail-distributor fuel prices (#11559). The
// fixture is an excerpt of CL-Registro-precios-DMIN.csv as read on 2026-11-30
// (every row in the 30-day window plus older and station rows, with fixed-width
// cell padding shortened to two spaces). Expected medians were computed from
// it independently (see tests/fixtures/regional-energy/README.md).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fetchRegionalEnergyFeed } from '../scripts/_regional-energy-source.mjs';
import feeds from '../scripts/shared/regional-energy-feeds.json' with { type: 'json' };
import { OSINERGMIN_CSV_URL, parseOsinergminPrices } from '../scripts/lib/regional-fuel-feeds.mjs';
import { regionalFuelEntries, regionalFuelHasUsableFx } from '../scripts/seed-fuel-prices.mjs';

const csv = readFileSync(new URL('./fixtures/regional-energy/osinergmin-dmin-2026-11-29.csv', import.meta.url), 'utf8');
const NOW = Date.parse('2026-11-30T12:00:00Z');
const value = (points, area) => {
  const hits = points.filter(p => p.metric === 'fuel.distributor_price' && p.area === area);
  assert.equal(hits.length, 1, area);
  return hits[0];
};
const [header, ...lines] = csv.replace(/^\ufeff/, '').split(/\r?\n/).filter(Boolean);
const withRows = rows => [header, ...rows].join('\n');

describe('Peru Osinergmin distributor fuel prices', () => {
  it('publishes distributor midpoint medians over declarations within 30 days of the newest registration', () => {
    const points = parseOsinergminPrices(csv, NOW);
    assert.equal(points.length, 4);
    assert.ok(points.every(p => p.unit === 'PEN/gal'));
    assert.deepEqual(
      { value: value(points, 'Diesel B5 S-50; median of distributors').value, period: value(points, 'Diesel B5 S-50; median of distributors').period },
      { value: 23.55, period: '2026-11-29' },
    );
    assert.deepEqual(
      { value: value(points, 'DIESEL B5; median of distributors').value, period: value(points, 'DIESEL B5; median of distributors').period },
      { value: 22.98, period: '2026-11-26' },
    );
    assert.deepEqual(
      { value: value(points, 'PETRÓLEO INDUSTRIAL Nº 6; median of distributors').value, period: value(points, 'PETRÓLEO INDUSTRIAL Nº 6; median of distributors').period },
      { value: 15.63, period: '2026-11-26' },
    );
    assert.deepEqual(
      { value: value(points, 'PETRÓLEO INDUSTRIAL Nº 500; median of distributors').value, period: value(points, 'PETRÓLEO INDUSTRIAL Nº 500; median of distributors').period },
      { value: 15.36, period: '2026-11-26' },
    );
  });

  it('ignores non-distributor rows, future-dated rows, and older declarations outside the 30-day window', () => {
    const sample = lines.find(l => l.includes(';Diesel B5 S-50;') && l.includes('DISTRIBUIDORES MINORISTAS'));
    const grifo = sample.replace('DISTRIBUIDORES MINORISTAS DE COMBUSTIBLE LIQUIDOS', 'ESTACIÓN DE SERVICIOS / GRIFOS').replace(/;[\d,]+;[\d,]+;Galones$/, ';99,0;99,0;Galones');
    const future = sample.replace(/;2026\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}\.\d{3};/, ';2026/12/15 10:00:00.000;').replace(/;[\d,]+;[\d,]+;Galones$/, ';99,0;99,0;Galones');
    const base = parseOsinergminPrices(csv, NOW);
    const noisy = parseOsinergminPrices(withRows([...lines, grifo, future]), NOW);
    assert.deepEqual(noisy, base);
  });

  it('dates the window by the newest declaration, not by the run clock', () => {
    const later = parseOsinergminPrices(csv, Date.parse('2027-02-01T00:00:00Z'));
    assert.deepEqual(later, parseOsinergminPrices(csv, NOW));
  });

  it('fails closed on missing columns, changed units, unreadable rows, or a thin headline sample', () => {
    assert.throws(() => parseOsinergminPrices(csv.replace('FECHA_DE_REGISTRO', 'FECHA'), NOW), /Changed Osinergmin price columns/);
    assert.throws(() => parseOsinergminPrices(csv.replace(';Galones', ';Litros'), NOW), /Changed Osinergmin unit/);
    assert.throws(() => parseOsinergminPrices(withRows(lines.map(l => l.replace(/;[\d,]+;[\d,]+;Galones$/, ';n/a;n/a;Galones'))), NOW), /Unreadable Osinergmin rows/);
    assert.throws(() => parseOsinergminPrices(csv, NOW, { minDistributors: 50 }), /Osinergmin distributor sample is incomplete/);
  });

  const synthHeader = 'ACTIVIDAD;REGISTRO_DE_HIDROCARBUROS;FECHA_DE_REGISTRO;PRODUCTO;PRECIO_MIN_SOLES;PRECIO_MAX_SOLES;UNIDAD';
  const row = (reg, prod, min, max, when, act = 'DISTRIBUIDORES MINORISTAS DE COMBUSTIBLE LIQUIDOS', unit = 'Galones') =>
    [act, reg, when, prod, min, max, unit].join(';');
  const synthetic = rows => [synthHeader, ...rows].join('\n');
  const ONE = { minDistributors: 1 };
  const dieselMedian = points => value(points, 'Diesel B5 S-50; median of distributors');

  it('keeps each distributor once at its newest registration and averages min/max prices', () => {
    const rows = [
      row('REG-1', 'Diesel B5 S-50', '50,0', '60,0', '2026/11/10 08:00:00.000'), // superseded
      row('REG-1', 'Diesel B5 S-50', '18,0', '20,0', '2026/11/25 10:00:00.000'), // mid 19
      row('REG-2', 'Diesel B5 S-50', '22,0', '24,0', '2026/11/25 10:00:00.000'), // mid 23
      row('REG-3', 'Diesel B5 S-50', '26,0', '28,0', '2026/11/25 10:00:00.000'), // mid 27
      row('REG-4', 'Diesel B5 S-50', '30,0', '32,0', '2026/11/25 10:00:00.000'), // mid 31
    ];
    for (const ordered of [rows, [...rows].reverse()]) {
      const median = dieselMedian(parseOsinergminPrices(synthetic(ordered), NOW, ONE));
      assert.equal(median.value, 25, 'even count: mean of 23 and 27');
      assert.equal(median.period, '2026-11-25');
    }
  });

  it('is independent of row order when a distributor reports multiple prices at the same timestamp', () => {
    const rows = [
      row('REG-1', 'Diesel B5 S-50', '20,0', '22,0', '2026/11/28 10:00:00.000'), // mid 21
      row('REG-1', 'Diesel B5 S-50', '24,0', '26,0', '2026/11/28 10:00:00.000'), // mid 25
    ];
    const forward = dieselMedian(parseOsinergminPrices(synthetic(rows), NOW, ONE));
    const reversed = dieselMedian(parseOsinergminPrices(synthetic([...rows].reverse()), NOW, ONE));
    assert.equal(forward.value, 23);
    assert.deepEqual(reversed, forward);
  });

  it('orders same-second declarations by fractional seconds', () => {
    const rows = [
      row('REG-1', 'Diesel B5 S-50', '29,0', '31,0', '2026/11/28 12:00:00.900'), // newer (mid 30)
      row('REG-1', 'Diesel B5 S-50', '10,0', '10,0', '2026/11/28 12:00:00.100'), // older (mid 10)
    ];
    assert.equal(dieselMedian(parseOsinergminPrices(synthetic(rows), NOW, ONE)).value, 30);
  });

  it('counts a registration exactly 30 days before the newest one, not a second earlier', () => {
    const rows = [
      row('REG-1', 'Diesel B5 S-50', '20,0', '20,0', '2026/11/29 12:00:00.000'),
      row('REG-2', 'Diesel B5 S-50', '30,0', '30,0', '2026/10/30 12:00:00.000'),
      row('REG-3', 'Diesel B5 S-50', '90,0', '90,0', '2026/10/30 11:59:59.000'),
    ];
    assert.equal(dieselMedian(parseOsinergminPrices(synthetic(rows), NOW, ONE)).value, 25);
  });

  it('rejects rows where PRECIO_MIN_SOLES exceeds PRECIO_MAX_SOLES as unreadable', () => {
    const rows = [
      row('REG-1', 'Diesel B5 S-50', '25,0', '20,0', '2026/11/29 12:00:00.000'),
      row('REG-2', 'Diesel B5 S-50', '20,0', '22,0', '2026/11/29 12:00:00.000'),
    ];
    assert.throws(() => parseOsinergminPrices(synthetic(rows), NOW, ONE), /Unreadable Osinergmin rows/);
  });

  it('reads the CSV through the regional feed including payloads above the default 25 MB budget', async () => {
    const calls = [];
    const padded = csv + '\n' + ' '.repeat(26_000_000);
    const fetchFn = async (url, options) => {
      calls.push(url);
      assert.match(options.headers['User-Agent'], /^WorldMonitor\/1\.0/);
      if (url !== OSINERGMIN_CSV_URL) throw new Error(`unexpected request ${url}`);
      return new Response(padded, { headers: { 'Content-Length': String(Buffer.byteLength(padded)) } });
    };
    const feed = feeds.find(f => f.id === 'osinergmin');
    assert.equal(feed.countryCode, 'PE');
    assert.equal(feed.licence, 'Unconfirmed');
    const data = await fetchRegionalEnergyFeed('osinergmin', { fetchFn, nowMs: NOW });
    assert.deepEqual(calls, [OSINERGMIN_CSV_URL]);
    assert.equal(data.sourceId, 'osinergmin');
    assert.equal(data.observations.length, 4);
    assert.equal(value(data.observations, 'Diesel B5 S-50; median of distributors').value, 23.55);
  });
});

describe('Peru distributor fuel-price panel row', () => {
  const snapshot = { sourceId: 'osinergmin', observations: parseOsinergminPrices(csv, NOW) };

  it('maps Diesel B5 S-50 from PEN/gal to PEN/l as a distributor-labelled diesel-only row', () => {
    const [entry] = regionalFuelEntries({ osinergmin: snapshot }, NOW);
    assert.equal(entry.code, 'PE');
    assert.equal(entry.name, 'Peru (distributor)');
    assert.equal(entry.currency, 'PEN');
    assert.equal(entry.gasoline, null);
    assert.deepEqual(entry.diesel, {
      localPrice: 6.2213,
      grade: 'Diesel B5 S-50 (distributor midpoint)',
      source: 'osinergmin.gob.pe',
      observedAt: '2026-11-29',
    });
    assert.deepEqual(regionalFuelEntries({ osinergmin: snapshot }, Date.parse('2026-12-14T00:00:00Z')), [], 'expires after 14 days');
  });

  it('accepts live or shared fallback PEN FX rates', () => {
    const [entry] = regionalFuelEntries({ osinergmin: snapshot }, NOW);
    assert.equal(regionalFuelHasUsableFx(entry, { PEN: 0.267 }), true);
    assert.equal(regionalFuelHasUsableFx(entry, {}), true);
  });
});
