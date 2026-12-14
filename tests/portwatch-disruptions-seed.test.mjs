import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { findNearestHazard, haversineKm } from '../scripts/seed-chokepoint-flows.mjs';
import { adaptDisruptionFeature, disruptionsFromCsv, fetchAll } from '../scripts/seed-portwatch-disruptions.mjs';

// A slice of the real Hub CSV export of portwatch_disruptions_database,
// downloaded 2026-12-14 while the query service answered every feature query
// with {"error":{"code":429}}: the header, IDAI-19 (ended 2019, quoted commas),
// the two open-ended events, and the three most recent ones, which ended in
// August 2026. The whole layer was last edited 2026-08-15 10:18:26Z.
const CSV = readFileSync(new URL('./fixtures/portwatch-disruptions-export.csv', import.meta.url), 'utf8');
const CSV_EDIT_MS = 1786789106191;
const QUOTA_429 = {
  error: {
    code: 429,
    message: 'Unable to perform query. Too many requests.',
    details: ['API calls quota exceeded (7799 request units)! maximum allowed request units (6000) per Minute. Retry after 60 sec.'],
  },
};

const isHub = (url) => String(url).startsWith('https://hub.arcgis.com/');
const isQuery = (url) => String(url).includes('/FeatureServer/0/query?');
const isLayerInfo = (url) => String(url).endsWith('/FeatureServer/0?f=json');

function routeFetch(t, { hub, layer, query }) {
  const calls = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
    const kind = isHub(url) ? 'hub' : isLayerInfo(url) ? 'layer' : isQuery(url) ? 'query' : 'other';
    calls.push(kind);
    const handler = { hub, layer, query }[kind];
    if (!handler) throw new Error(`unexpected fetch ${url}`);
    return handler();
  });
  return { fetch, calls };
}

const hubCsv = (lastEditMs = CSV_EDIT_MS) => () => new Response(CSV, {
  status: 200,
  headers: { 'content-type': 'text/csv', 'x-ms-meta-lastEditDate': String(lastEditMs) },
});
const layerInfo = (dataLastEditDate = CSV_EDIT_MS) => () => Response.json({ editingInfo: { lastEditDate: dataLastEditDate, dataLastEditDate } });
const quota429 = () => Response.json(QUOTA_429);
const queryOk = (features) => () => Response.json({ features });

describe('disruptionsFromCsv', () => {
  const NOW = Date.parse('2026-08-20T00:00:00Z');

  it('keeps the rows the query would return, newest first', () => {
    // todate > NOW - 30 days OR todate IS NULL, ORDER BY fromdate DESC.
    assert.deepEqual(disruptionsFromCsv(CSV, NOW).map(e => e.eventId), [1558059, 1557236, 1029628, 10000004, 1000000]);
  });

  it('reads a quoted field with commas as one cell and keeps the columns after it aligned', () => {
    const quake = disruptionsFromCsv(CSV, NOW)[0];
    assert.equal(quake.severityText, 'Magnitude 7.7M, Depth:10km');
    assert.equal(quake.lat, -8.3101);
    assert.equal(quake.lon, 121.3517);
    assert.deepEqual(quake.affectedPorts, ['port325']);
    assert.equal(quake.affectedPortCount, 1);
  });

  it('reads export times as UTC, so a late-evening event keeps its date', () => {
    // 8/14/2026 9:58:21 PM; GDACS gives the same quake as 14 Aug 2026 21:58:21.
    const quake = disruptionsFromCsv(CSV, NOW)[0];
    assert.equal(quake.fromDate, '2026-08-14');
    assert.equal(quake.toDate, '2026-08-14');
    assert.equal(quake.active, false);
  });

  it('treats an empty todate as an open-ended, active event', () => {
    const hormuz = disruptionsFromCsv(CSV, NOW).find(e => e.eventId === 10000004);
    assert.equal(hormuz.toDate, null);
    assert.equal(hormuz.active, true);
    assert.equal(hormuz.fromDate, '2026-03-01');
  });

  it('rejects an export without the expected header', () => {
    assert.throws(() => disruptionsFromCsv('{"status":"Pending"}', NOW), /missing column/);
  });

  it('rejects a cut-off row instead of publishing shifted columns', () => {
    const truncated = CSV.trimEnd().split('\n').slice(0, -1).join('\n') + '\n1558059,EQ,Earthquake in Indonesia\n';
    assert.throws(() => disruptionsFromCsv(truncated, NOW), /malformed row/);
  });

  it('rejects an export that ends inside a quoted field', () => {
    // The open quote swallows the rest of the file, so the row still has every column.
    const lastRow = CSV.trimEnd().split('\n').at(-1);
    const cut = `${CSV.trimEnd()}\n${lastRow.slice(0, lastRow.lastIndexOf(',') + 1)}"636841.13`;
    assert.throws(() => disruptionsFromCsv(cut, NOW), /unterminated quoted field/);
  });
});

describe('disruptions source selection', () => {
  it('publishes the Hub export without a query when the layer has not been edited since it was generated', async (t) => {
    t.mock.method(console, 'log', () => {});
    const { calls } = routeFetch(t, { hub: hubCsv(), layer: layerInfo(), query: quota429 });

    const data = await fetchAll();

    assert.deepEqual(data.events.map(e => e.eventId), [10000004, 1000000]);
    assert.deepEqual(calls, ['hub', 'layer']);
  });

  it('queries when the layer was edited after the export, and publishes the query result', async (t) => {
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'warn', () => {});
    const { calls } = routeFetch(t, {
      hub: hubCsv(),
      layer: layerInfo(CSV_EDIT_MS + 60_000),
      query: queryOk([{ attributes: { eventid: 42, eventname: 'NEW-EVENT', fromdate: Date.now() - 3_600_000, todate: null } }]),
    });

    const data = await fetchAll();

    assert.deepEqual(data.events.map(e => e.eventId), [42]);
    assert.deepEqual(calls, ['hub', 'layer', 'query']);
  });

  it('does not publish an export known to trail the layer when the query is over quota', async (t) => {
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'warn', () => {});
    routeFetch(t, { hub: hubCsv(), layer: layerInfo(CSV_EDIT_MS + 60_000), query: quota429 });

    await assert.rejects(fetchAll(), /Too many requests/);
  });

  it('publishes the export when the layer edit date is unavailable and the query is over quota', async (t) => {
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'warn', () => {});
    const { calls } = routeFetch(t, { hub: hubCsv(), layer: () => new Response('bad gateway', { status: 502 }), query: quota429 });

    const data = await fetchAll();

    assert.deepEqual(data.events.map(e => e.eventId), [10000004, 1000000]);
    assert.deepEqual(calls, ['hub', 'layer', 'query']);
  });

  it('falls back to the query when the Hub is still generating the export', async (t) => {
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'warn', () => {});
    const { calls } = routeFetch(t, {
      hub: () => Response.json({ status: 'Pending' }, { status: 202 }),
      query: queryOk([{ attributes: { eventid: 42, eventname: 'NEW-EVENT', fromdate: Date.now() - 3_600_000, todate: null } }]),
    });

    const data = await fetchAll();

    assert.deepEqual(data.events.map(e => e.eventId), [42]);
    assert.deepEqual(calls, ['hub', 'query']);
  });
});

const failureRecord = (warnings) => warnings.map((line) => {
  try { return JSON.parse(line); } catch { return null; }
}).find((record) => record?.event === 'portwatch_request_failure');

describe('disruptions request failures', () => {
  it('records the query, response headers and ArcGIS details while preserving rejection', async (t) => {
    const warnings = [];
    t.mock.method(console, 'warn', (line) => warnings.push(line));
    const { calls } = routeFetch(t, {
      hub: () => new Response('not found', { status: 404 }),
      query: () => Response.json({
        error: { code: 400, message: 'Invalid URL', details: ['Invalid query parameters.'] },
      }, { headers: { 'retry-after': '60', 'set-cookie': 'private=value' } }),
    });

    await assert.rejects(fetchAll(), { message: 'ArcGIS disruptions error: Invalid URL' });

    const record = failureRecord(warnings);
    assert.equal(record.event, 'portwatch_request_failure');
    assert.equal(record.phase, 'arcgis');
    assert.match(record.query.where, /^todate > timestamp '/);
    assert.equal(record.status, 200);
    assert.equal(record.headers['retry-after'], '60');
    assert.equal(record.headers['set-cookie'], undefined);
    assert.deepEqual(record.arcgisError.details, ['Invalid query parameters.']);
    assert.deepEqual(calls, ['hub', 'query']);
  });

  it('records nested transport causes and throws the original error', async (t) => {
    const warnings = [];
    t.mock.method(console, 'warn', (line) => warnings.push(line));
    const error = new TypeError('fetch failed', { cause: Object.assign(new Error('connect timed out'), { code: 'ETIMEDOUT' }) });
    const { calls } = routeFetch(t, { hub: () => { throw error; }, query: () => { throw error; } });

    await assert.rejects(fetchAll(), (actual) => actual === error);

    const record = failureRecord(warnings);
    assert.equal(record.route, 'direct');
    assert.equal(record.phase, 'fetch');
    assert.equal(record.causes[1].code, 'ETIMEDOUT');
    assert.deepEqual(calls, ['hub', 'query']);
  });
});

// The seeder-source and hazard-integration assertions that used to open this
// file restated export declarations, Redis keys, and the ArcGIS query string.
// parseAffectedPorts, isActive, haversineKm and findNearestHazard were all
// re-implemented in this file and tested as copies; every one of them is now
// imported from the code that actually runs in the seeder.

describe('adaptDisruptionFeature', () => {
  const base = { eventid: 1, alertlevel: 'red', lat: 1, long: 2 };

  it('splits affectedports on commas and trims each entry', () => {
    const event = adaptDisruptionFeature({ ...base, affectedports: 'port137,port138, port139' });
    assert.deepEqual(event.affectedPorts, ['port137', 'port138', 'port139']);
  });

  it('drops empty segments rather than emitting blank port ids', () => {
    const event = adaptDisruptionFeature({ ...base, affectedports: 'port137,,  ,port138,' });
    assert.deepEqual(event.affectedPorts, ['port137', 'port138']);
  });

  it('reports no affected ports when the field is absent or empty', () => {
    assert.deepEqual(adaptDisruptionFeature(base).affectedPorts, []);
    assert.deepEqual(adaptDisruptionFeature({ ...base, affectedports: '' }).affectedPorts, []);
  });

  it('treats an event with a future end date as active', () => {
    const now = Date.now();
    assert.equal(adaptDisruptionFeature({ ...base, todate: now + 86_400_000 }, now).active, true);
  });

  it('treats an event whose end date has passed as inactive', () => {
    const now = Date.now();
    assert.equal(adaptDisruptionFeature({ ...base, todate: now - 86_400_000 }, now).active, false);
  });

  it('treats an open-ended event with no end date as active', () => {
    assert.equal(adaptDisruptionFeature(base).active, true);
  });

  it('upper-cases the alert level so hazard matching can compare it', () => {
    // findNearestHazard filters on 'RED' / 'ORANGE'; a lower-case feed value
    // would silently never match.
    assert.equal(adaptDisruptionFeature({ ...base, alertlevel: 'orange' }).alertLevel, 'ORANGE');
  });

  it('coerces missing coordinates and counts to numbers, not undefined', () => {
    const event = adaptDisruptionFeature({ eventid: 7 });
    assert.equal(event.lat, 0);
    assert.equal(event.lon, 0);
    assert.equal(event.affectedPortCount, 0);
    assert.equal(event.toDate, null);
  });
});


describe('hazard matching', () => {
  const hormuzLat = 26.56;
  const hormuzLon = 56.25;

  it('matches RED event within 500km of chokepoint', () => {
    const events = [{ alertLevel: 'RED', active: true, lat: 25.0, lon: 57.0, eventName: 'CYCLONE-X' }];
    const dist = haversineKm(hormuzLat, hormuzLon, 25.0, 57.0);
    assert.ok(dist < 500, `event should be within 500km (${dist.toFixed(1)}km)`);
    assert.ok(findNearestHazard(events, hormuzLat, hormuzLon) !== null);
  });

  it('does NOT match event beyond 500km', () => {
    // Mumbai: ~1600km from Hormuz
    const events = [{ alertLevel: 'RED', active: true, lat: 19.0, lon: 72.8, eventName: 'FAR-FLOOD' }];
    const dist = haversineKm(hormuzLat, hormuzLon, 19.0, 72.8);
    assert.ok(dist > 500, `event should be beyond 500km (${dist.toFixed(1)}km)`);
    assert.equal(findNearestHazard(events, hormuzLat, hormuzLon), null);
  });

  it('does NOT match YELLOW or GREEN alerts', () => {
    const events = [{ alertLevel: 'YELLOW', active: true, lat: 25.0, lon: 57.0, eventName: 'YELLOW-EV' }];
    assert.equal(findNearestHazard(events, hormuzLat, hormuzLon), null);
  });

  it('does NOT match inactive (ended) events', () => {
    const events = [{ alertLevel: 'RED', active: false, lat: 25.0, lon: 57.0, eventName: 'OLD-EV' }];
    assert.equal(findNearestHazard(events, hormuzLat, hormuzLon), null);
  });

  it('returns closest RED/ORANGE event when multiple qualify', () => {
    const events = [
      { alertLevel: 'ORANGE', active: true, lat: 26.0, lon: 56.5, eventName: 'CLOSE-FLOOD' },
      { alertLevel: 'RED',    active: true, lat: 24.0, lon: 58.0, eventName: 'FAR-STORM' },
    ];
    const result = findNearestHazard(events, hormuzLat, hormuzLon);
    assert.equal(result?.eventName, 'CLOSE-FLOOD', 'should return closest qualifying event');
  });

  it('returns null when events array is empty or absent', () => {
    assert.equal(findNearestHazard([], hormuzLat, hormuzLon), null);
    assert.equal(findNearestHazard(null, hormuzLat, hormuzLon), null);
  });
});
