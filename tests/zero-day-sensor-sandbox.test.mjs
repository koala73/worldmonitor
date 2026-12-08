import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  MAX_EXTRACTED_METRIC_NAME_CHARS,
  MAX_EXTRACTED_UNIT_CHARS,
  MAX_SENSOR_BYTES,
  SENSOR_FETCH_TIMEOUT_MS,
  pollDeclarativeSensor,
  validateSensorSpec,
} from '../scripts/lib/zero-day-sensor-sandbox.mjs';

function makeValidSpec(overrides = {}) {
  return {
    sensorId: 'ukmto-test-sensor',
    sourceUrl: 'https://feeds.example.org/data.json',
    format: 'json',
    pollIntervalMin: 30,
    timeoutMs: 4000,
    maxBytes: 65536,
    attribution: {
      countryIso2Field: 'country',
      regionFallback: 'YE',
    },
    extractor: {
      rowsPath: 'data.items',
      fields: {
        observedAt: 'ts',
        metricName: 'metric',
        metricValue: 'value',
        unit: 'unit',
        recordUrl: 'url',
      },
    },
    freshness: {
      maxContentAgeMin: 180,
    },
    ...overrides,
  };
}

function createMockHttpsRequest(routes) {
  const calls = [];
  const requestImpl = (options, onResponse) => {
    calls.push(options);
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = (err) => {
      req.destroyed = true;
      if (err) {
        queueMicrotask(() => req.emit('error', err));
      }
    };
    req.setTimeout = (_ms, _cb) => {};
    req.end = () => {
      const targetKey = `https://${options.hostname}${options.path || '/'}`;
      const scripted = routes[targetKey] ?? routes[options.hostname];
      if (!scripted) {
        req.destroy(new Error(`Unexpected target: ${targetKey}`));
        return;
      }
      if (typeof options.lookup === 'function') {
        const lookupIp = scripted.resolvedIp ?? '93.184.216.34';
        options.lookup(options.hostname, { all: false }, (lookupErr) => {
          if (lookupErr) {
            req.destroy(lookupErr);
            return;
          }
          emitResponse(scripted, req, onResponse);
        });
        return;
      }
      emitResponse(scripted, req, onResponse);
    };
    return req;
  };
  return { requestImpl, calls };
}

function emitResponse(scripted, req, onResponse) {
  const res = new EventEmitter();
  res.statusCode = scripted.statusCode ?? 200;
  res.headers = scripted.headers ?? {};
  queueMicrotask(() => {
    onResponse(res);
    if (req.destroyed) return;
    if (Array.isArray(scripted.chunks)) {
      for (const chunk of scripted.chunks) {
        if (req.destroyed) break;
        res.emit('data', Buffer.from(chunk));
      }
    } else if (scripted.body !== undefined) {
      res.emit('data', Buffer.from(scripted.body));
    }
    if (!req.destroyed) {
      res.emit('end');
    }
  });
}

describe('Zero-Day Declarative Sensor Sandbox', () => {
  it('rejects non-HTTPS, non-443 ports, and embedded credentials before any network call', () => {
    assert.equal(validateSensorSpec(makeValidSpec({ sourceUrl: 'http://feeds.example.org/a.json' })).ok, false);
    assert.equal(validateSensorSpec(makeValidSpec({ sourceUrl: 'https://feeds.example.org:8443/a.json' })).ok, false);
    assert.equal(validateSensorSpec(makeValidSpec({ sourceUrl: 'https://user:pass@feeds.example.org/a.json' })).ok, false);
    assert.equal(validateSensorSpec(makeValidSpec({ sourceUrl: 'https://169.254.169.254/latest/meta-data/' })).ok, false);
    assert.equal(validateSensorSpec(makeValidSpec({ sourceUrl: 'https://127.0.0.1/internal' })).ok, false);
  });

  it('blocks DNS resolving to private/link-local IPs via guarded lookup', async () => {
    const { requestImpl } = createMockHttpsRequest({
      'https://rebind.example.org/data.json': {
        resolvedIp: '169.254.169.254',
        statusCode: 200,
        body: '{}',
      },
    });
    const lookupDns = async (host) => (
      host === 'rebind.example.org'
        ? [{ address: '169.254.169.254', family: 4 }]
        : [{ address: '93.184.216.34', family: 4 }]
    );

    const res = await pollDeclarativeSensor(
      makeValidSpec({ sourceUrl: 'https://rebind.example.org/data.json' }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs: 1_796_010_000_000 },
    );
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'ssrf_blocked');
    assert.equal(res.quarantineImmediate, true);
  });

  it('blocks 302 redirects hopping to loopback or metadata IPs', async () => {
    const { requestImpl, calls } = createMockHttpsRequest({
      'https://feeds.example.org/data.json': {
        statusCode: 302,
        headers: { location: 'https://127.0.0.1/secret' },
      },
    });
    const lookupDns = async () => [{ address: '93.184.216.34', family: 4 }];

    const res = await pollDeclarativeSensor(makeValidSpec(), {
      requestImpl,
      resolveHostnameRecords: lookupDns,
      nowMs: 1_796_010_000_000,
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'ssrf_blocked');
    assert.equal(calls.length, 1);
  });

  it('aborts streaming responses exceeding 1 MiB cutoff', async () => {
    const oversizedChunk = 'A'.repeat(MAX_SENSOR_BYTES + 128);
    const { requestImpl } = createMockHttpsRequest({
      'https://feeds.example.org/data.json': {
        statusCode: 200,
        chunks: [oversizedChunk],
      },
    });
    const lookupDns = async () => [{ address: '93.184.216.34', family: 4 }];

    const res = await pollDeclarativeSensor(
      makeValidSpec({ maxBytes: MAX_SENSOR_BYTES }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs: 1_796_010_000_000 },
    );
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'payload_too_large');
  });

  it('quarantines on CAPTCHA/WAF challenge and strips unsafe non-HTTPS recordUrl values', async () => {
    const nowMs = 1_796_010_000_000;
    const { requestImpl } = createMockHttpsRequest({
      'https://feeds.example.org/data.json': {
        statusCode: 403,
        body: '<html><title>Just a moment... Cloudflare Turnstile</title></html>',
      },
      'https://feeds.example.org/mixed.json': {
        statusCode: 200,
        body: JSON.stringify({
          data: {
            items: [
              {
                country: 'YE',
                ts: new Date(nowMs - 60_000).toISOString(),
                metric: 'ais_gap_pct',
                value: 48,
                unit: '%',
                url: 'javascript:alert(1)',
              },
              {
                country: 'YE',
                ts: new Date(nowMs - 120_000).toISOString(),
                metric: 'ais_gap_pct',
                value: 20,
                unit: '%',
                url: 'https://reports.example.org/r2',
              },
            ],
          },
        }),
      },
    });
    const lookupDns = async () => [{ address: '93.184.216.34', family: 4 }];

    const wafRes = await pollDeclarativeSensor(makeValidSpec(), {
      requestImpl,
      resolveHostnameRecords: lookupDns,
      nowMs,
    });
    assert.equal(wafRes.ok, false);
    assert.equal(wafRes.errorCode, 'captcha_or_waf');
    assert.equal(wafRes.quarantineImmediate, true);

    const parsedRes = await pollDeclarativeSensor(
      makeValidSpec({ sourceUrl: 'https://feeds.example.org/mixed.json' }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs, minDeltaRatio: 0.2 },
    );
    assert.equal(parsedRes.ok, true);
    assert.equal(parsedRes.signalTriggered, true);
    assert.equal(parsedRes.observations[0]?.recordUrl, null);
    assert.equal(parsedRes.observations[1]?.recordUrl, 'https://reports.example.org/r2');
  });

  it('supports CSV and RSS declarative extraction and suppresses low-delta noise', async () => {
    const nowMs = 1_796_010_000_000;
    const recentIso = new Date(nowMs - 30_000).toISOString();
    const earlierIso = new Date(nowMs - 60_000).toISOString();
    const { requestImpl } = createMockHttpsRequest({
      'https://feeds.example.org/data.csv': {
        statusCode: 200,
        body: `country,ts,metric,value,unit,url\nDE,${recentIso},congestion,102,idx,https://feeds.example.org/1\nDE,${earlierIso},congestion,100,idx,https://feeds.example.org/2\n`,
      },
      'https://feeds.example.org/feed.xml': {
        statusCode: 200,
        body: `<?xml version="1.0"?><rss><channel><item><pubDate>${new Date(nowMs - 40_000).toUTCString()}</pubDate><title>Port slowdown</title><value>75</value><link>https://feeds.example.org/rss-1</link></item></channel></rss>`,
      },
    });
    const lookupDns = async () => [{ address: '93.184.216.34', family: 4 }];

    const csvRes = await pollDeclarativeSensor(
      makeValidSpec({
        sensorId: 'csv-port-sensor',
        sourceUrl: 'https://feeds.example.org/data.csv',
        format: 'csv',
        extractor: {
          rowsPath: '$',
          fields: {
            observedAt: 'ts',
            metricName: 'metric',
            metricValue: 'value',
            unit: 'unit',
            recordUrl: 'url',
          },
        },
      }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs, minDeltaRatio: 0.15 },
    );
    assert.equal(csvRes.ok, true);
    assert.equal(csvRes.signalTriggered, false);
    assert.equal(csvRes.reason, 'low_delta');

    const rssRes = await pollDeclarativeSensor(
      makeValidSpec({
        sensorId: 'rss-port-sensor',
        sourceUrl: 'https://feeds.example.org/feed.xml',
        format: 'rss',
        extractor: {
          rowsPath: 'rss.channel.item',
          fields: {
            observedAt: 'pubDate',
            metricName: 'title',
            metricValue: 'value',
            unit: 'score',
            recordUrl: 'link',
          },
        },
      }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs },
    );
    assert.equal(rssRes.ok, true);
    assert.equal(rssRes.observations.length, 1);
    assert.equal(rssRes.observations[0]?.signalTriggered ?? false, false);
    assert.equal(rssRes.signalTriggered, false);
    assert.equal(rssRes.reason, 'insufficient_baseline');
    assert.equal(rssRes.observations[0]?.countryIso2, 'YE');
    assert.ok(SENSOR_FETCH_TIMEOUT_MS <= 8000);
  });

  it('sorts unsorted observations by observedAt and isolates comparable baselines', async () => {
    const nowMs = 1_796_010_000_000;
    const { requestImpl } = createMockHttpsRequest({
      'https://feeds.example.org/unsorted.json': {
        statusCode: 200,
        body: JSON.stringify({
          data: {
            items: [
              // Older row listed first with higher value; newer row is flat at 20 matching same-metric older baseline
              { country: 'YE', ts: new Date(nowMs - 120_000).toISOString(), metric: 'ais_gap_pct', value: 20, unit: '%' },
              { country: 'EG', ts: new Date(nowMs - 90_000).toISOString(), metric: 'ais_gap_pct', value: 500, unit: '%' },
              { country: 'YE', ts: new Date(nowMs - 30_000).toISOString(), metric: 'ais_gap_pct', value: 20, unit: '%' },
            ],
          },
        }),
      },
    });
    const lookupDns = async () => [{ address: '93.184.216.34', family: 4 }];
    const res = await pollDeclarativeSensor(
      makeValidSpec({ sourceUrl: 'https://feeds.example.org/unsorted.json' }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs, minDeltaRatio: 0.2 },
    );
    assert.equal(res.ok, true);
    assert.equal(res.signalTriggered, false);
    assert.equal(res.reason, 'low_delta');
    assert.equal(res.observations[0]?.observedAt, nowMs - 30_000);
    assert.equal(res.observations[0]?.value ?? res.observations[0]?.metricValue, 20);
  });

  it('resolves fixed HTTPS recordUrl literals and excludes same-timestamp peers from baseline', async () => {
    const nowMs = 1_796_010_000_000;
    const sameTsIso = new Date(nowMs - 30_000).toISOString();
    const prevTsIso = new Date(nowMs - 90_000).toISOString();
    const rowA = { country: 'YE', ts: sameTsIso, metric: 'ais_gap_pct', value: 100, unit: '%' };
    const rowB = { country: 'YE', ts: sameTsIso, metric: 'ais_gap_pct', value: 40, unit: '%' };
    const { requestImpl } = createMockHttpsRequest({
      'https://feeds.example.org/tie-only.json': {
        statusCode: 200,
        body: JSON.stringify({ items: [rowA, rowB] }),
      },
      'https://feeds.example.org/tie-order-a.json': {
        statusCode: 200,
        body: JSON.stringify({ items: [rowA, rowB, { country: 'YE', ts: prevTsIso, metric: 'ais_gap_pct', value: 50, unit: '%' }] }),
      },
      'https://feeds.example.org/tie-order-b.json': {
        statusCode: 200,
        body: JSON.stringify({ items: [rowB, rowA, { country: 'YE', ts: prevTsIso, metric: 'ais_gap_pct', value: 50, unit: '%' }] }),
      },
    });
    const lookupDns = async () => [{ address: '93.184.216.34', family: 4 }];
    const fixedUrlSpec = {
      sourceUrl: 'https://feeds.example.org/tie-only.json',
      extractor: {
        rowsPath: 'items',
        fields: {
          observedAt: 'ts',
          metricName: 'metric',
          metricValue: 'value',
          unit: 'unit',
          recordUrl: 'https://feeds.example.org/fixed-evidence',
        },
      },
    };
    const tieOnly = await pollDeclarativeSensor(
      makeValidSpec(fixedUrlSpec),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs, minDeltaRatio: 0.2 },
    );
    assert.equal(tieOnly.ok, true);
    assert.equal(tieOnly.signalTriggered, false);
    assert.equal(tieOnly.reason, 'insufficient_baseline');
    assert.equal(tieOnly.observations[0]?.recordUrl, 'https://feeds.example.org/fixed-evidence');

    const orderA = await pollDeclarativeSensor(
      makeValidSpec({ ...fixedUrlSpec, sourceUrl: 'https://feeds.example.org/tie-order-a.json' }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs, minDeltaRatio: 0.2 },
    );
    const orderB = await pollDeclarativeSensor(
      makeValidSpec({ ...fixedUrlSpec, sourceUrl: 'https://feeds.example.org/tie-order-b.json' }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs, minDeltaRatio: 0.2 },
    );
    // Average of same-timestamp rows (100, 40) = 70 vs prior baseline 50 -> delta = 0.4 independent of input order
    assert.ok(Math.abs(orderA.deltaRatio - 0.4) < 1e-9);
    assert.equal(orderA.deltaRatio, orderB.deltaRatio);
    assert.equal(orderA.signalTriggered, true);
    assert.equal(orderB.signalTriggered, true);
  });

  it('applies row cap after filtering expired rows, skips non-primitive fields safely, and matches NFC/NFD order deterministically', async () => {
    const nowMs = 1_796_010_000_000;
    const expiredIso = new Date(nowMs - 400 * 60_000).toISOString();
    const freshNewIso = new Date(nowMs - 10_000).toISOString();
    const freshOldIso = new Date(nowMs - 60_000).toISOString();
    const expiredRows = Array.from({ length: 105 }, (_, i) => ({
      country: 'YE',
      ts: expiredIso,
      metric: 'ais_gap_pct',
      value: 10 + i,
      unit: '%',
    }));
    const nfc = 'caf\u00e9';
    const nfd = 'cafe\u0301';

    const { requestImpl } = createMockHttpsRequest({
      'https://feeds.example.org/expired-prefix.json': {
        statusCode: 200,
        body: JSON.stringify({
          items: [
            ...expiredRows,
            { country: 'YE', ts: { nested: true }, metric: 'ais_gap_pct', value: 99, unit: '%' },
            { country: 'YE', ts: freshOldIso, metric: 'ais_gap_pct', value: 20, unit: '%' },
            { country: 'YE', ts: freshNewIso, metric: 'ais_gap_pct', value: 60, unit: '%' },
          ],
        }),
      },
      'https://feeds.example.org/unicode-a.json': {
        statusCode: 200,
        body: JSON.stringify({
          items: [
            { country: 'YE', ts: freshNewIso, metric: nfc, value: 50, unit: '%' },
            { country: 'YE', ts: freshNewIso, metric: nfd, value: 50, unit: '%' },
            { country: 'YE', ts: freshOldIso, metric: nfc, value: 25, unit: '%' },
            { country: 'YE', ts: freshOldIso, metric: nfd, value: 50, unit: '%' },
          ],
        }),
      },
      'https://feeds.example.org/unicode-b.json': {
        statusCode: 200,
        body: JSON.stringify({
          items: [
            { country: 'YE', ts: freshNewIso, metric: nfd, value: 50, unit: '%' },
            { country: 'YE', ts: freshNewIso, metric: nfc, value: 50, unit: '%' },
            { country: 'YE', ts: freshOldIso, metric: nfd, value: 50, unit: '%' },
            { country: 'YE', ts: freshOldIso, metric: nfc, value: 25, unit: '%' },
          ],
        }),
      },
    });
    const lookupDns = async () => [{ address: '93.184.216.34', family: 4 }];

    const capRes = await pollDeclarativeSensor(
      makeValidSpec({
        sourceUrl: 'https://feeds.example.org/expired-prefix.json',
        extractor: {
          rowsPath: 'items',
          fields: { observedAt: 'ts', metricName: 'metric', metricValue: 'value', unit: 'unit', recordUrl: null },
        },
      }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs, minDeltaRatio: 0.2 },
    );
    assert.equal(capRes.ok, true);
    assert.equal(capRes.observations.length, 2);
    assert.equal(capRes.signalTriggered, true);

    const uniA = await pollDeclarativeSensor(
      makeValidSpec({
        sourceUrl: 'https://feeds.example.org/unicode-a.json',
        extractor: {
          rowsPath: 'items',
          fields: { observedAt: 'ts', metricName: 'metric', metricValue: 'value', unit: 'unit', recordUrl: null },
        },
      }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs, minDeltaRatio: 0.2 },
    );
    const uniB = await pollDeclarativeSensor(
      makeValidSpec({
        sourceUrl: 'https://feeds.example.org/unicode-b.json',
        extractor: {
          rowsPath: 'items',
          fields: { observedAt: 'ts', metricName: 'metric', metricValue: 'value', unit: 'unit', recordUrl: null },
        },
      }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs, minDeltaRatio: 0.2 },
    );
    assert.equal(uniA.deltaRatio, uniB.deltaRatio);
    assert.equal(uniA.signalTriggered, uniB.signalTriggered);
  });

  it('drops observations whose extracted metricName or unit exceeds bounded field limits', async () => {
    const nowMs = Date.UTC(2026, 10, 30, 12, 0, 0);
    const freshIso = new Date(nowMs - 5 * 60_000).toISOString();
    const freshOldIso = new Date(nowMs - 30 * 60_000).toISOString();
    const oversizedMetric = 'Sentence one. '.repeat(25);
    assert.ok(oversizedMetric.length > MAX_EXTRACTED_METRIC_NAME_CHARS);
    const oversizedUnit = 'u'.repeat(MAX_EXTRACTED_UNIT_CHARS + 1);

    const { requestImpl } = createMockHttpsRequest({
      'https://feeds.example.org/bounded-fields.json': {
        statusCode: 200,
        body: JSON.stringify({
          items: [
            { country: 'YE', ts: freshIso, metric: oversizedMetric, value: 99, unit: '%' },
            { country: 'YE', ts: freshIso, metric: 'valid_metric', value: 75, unit: oversizedUnit },
            { country: 'YE', ts: freshIso, metric: 'valid_metric', value: 50, unit: '%' },
            { country: 'YE', ts: freshOldIso, metric: 'valid_metric', value: 25, unit: '%' },
          ],
        }),
      },
      'https://feeds.example.org/only-oversized.json': {
        statusCode: 200,
        body: JSON.stringify({
          items: [
            { country: 'YE', ts: freshIso, metric: oversizedMetric, value: 99, unit: '%' },
          ],
        }),
      },
    });
    const lookupDns = async () => [{ address: '93.184.216.34', family: 4 }];

    const filteredRes = await pollDeclarativeSensor(
      makeValidSpec({
        sourceUrl: 'https://feeds.example.org/bounded-fields.json',
        extractor: {
          rowsPath: 'items',
          fields: { observedAt: 'ts', metricName: 'metric', metricValue: 'value', unit: 'unit', recordUrl: null },
        },
      }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs, minDeltaRatio: 0.2 },
    );
    assert.equal(filteredRes.ok, true);
    assert.equal(filteredRes.observations.length, 2);
    assert.equal(filteredRes.observations[0].metricName, 'valid_metric');

    const emptyRes = await pollDeclarativeSensor(
      makeValidSpec({
        sourceUrl: 'https://feeds.example.org/only-oversized.json',
        extractor: {
          rowsPath: 'items',
          fields: { observedAt: 'ts', metricName: 'metric', metricValue: 'value', unit: 'unit', recordUrl: null },
        },
      }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs, minDeltaRatio: 0.2 },
    );
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.errorCode, 'schema_drift');
  });

  it('supports literal: metric/unit selectors, Unix epoch seconds, compact GDELT timestamps, and $. JSONPath prefixes', async () => {
    const nowMs = Date.UTC(2026, 11, 8, 8, 0, 0);
    const recentSec = Math.floor((nowMs - 60_000) / 1000);
    const oldSec = Math.floor((nowMs - 3600_000) / 1000);
    const { requestImpl } = createMockHttpsRequest({
      'https://feeds.example.org/series.json': {
        statusCode: 200,
        body: JSON.stringify({
          payload: {
            rows: [
              { ts: recentSec, price: 150 },
              { ts: '20261208T070000Z', price: 100 },
            ],
          },
        }),
      },
      'https://feeds.example.org/dollar-key.json': {
        statusCode: 200,
        body: JSON.stringify({
          $values: [{ ts: recentSec, price: 210 }],
        }),
      },
      'https://feeds.example.org/bad-compact-ts.json': {
        statusCode: 200,
        body: JSON.stringify({
          items: [{ ts: '20261131T000000Z', price: 99 }],
        }),
      },
      'https://feeds.example.org/proto-poison.json': {
        statusCode: 200,
        body: JSON.stringify({
          items: [{ ts: oldSec, v: 42 }],
        }),
      },
    });
    const lookupDns = async () => [{ address: '93.184.216.34', family: 4 }];

    const res = await pollDeclarativeSensor(
      makeValidSpec({
        sourceUrl: 'https://feeds.example.org/series.json',
        extractor: {
          rowsPath: '$.payload.rows[*]',
          fields: {
            observedAt: 'ts',
            metricName: 'literal:btc_usd_spot',
            metricValue: 'price',
            unit: 'literal:usd',
            recordUrl: null,
          },
        },
      }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs, minDeltaRatio: 0.25 },
    );
    assert.equal(res.ok, true);
    assert.equal(res.observations.length, 2);
    assert.equal(res.observations[0]?.metricName, 'btc_usd_spot');
    assert.equal(res.observations[0]?.unit, 'usd');
    assert.equal(res.observations[0]?.observedAt, recentSec * 1000);
    assert.equal(res.signalTriggered, true);
    assert.equal(res.reason, 'anomaly_detected');

    const unsafePathRes = await pollDeclarativeSensor(
      makeValidSpec({
        sourceUrl: 'https://feeds.example.org/proto-poison.json',
        extractor: {
          rowsPath: '$.__proto__',
          fields: {
            observedAt: 'ts',
            metricName: 'literal:test',
            metricValue: 'v',
            unit: 'literal:u',
            recordUrl: null,
          },
        },
      }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs },
    );
    assert.equal(unsafePathRes.ok, false);
    assert.equal(unsafePathRes.errorCode, 'schema_drift');

    const dollarKeyRes = await pollDeclarativeSensor(
      makeValidSpec({
        sourceUrl: 'https://feeds.example.org/dollar-key.json',
        extractor: {
          rowsPath: '$values',
          fields: {
            observedAt: 'ts',
            metricName: 'literal:dollar_metric',
            metricValue: 'price',
            unit: 'literal:usd',
            recordUrl: null,
          },
        },
      }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs },
    );
    assert.equal(dollarKeyRes.ok, true);
    assert.equal(dollarKeyRes.observations[0]?.metricValue, 210);

    const badCompactTsRes = await pollDeclarativeSensor(
      makeValidSpec({
        sourceUrl: 'https://feeds.example.org/bad-compact-ts.json',
        extractor: {
          rowsPath: 'items',
          fields: {
            observedAt: 'ts',
            metricName: 'literal:bad_ts',
            metricValue: 'price',
            unit: 'literal:usd',
            recordUrl: null,
          },
        },
      }),
      { requestImpl, resolveHostnameRecords: lookupDns, nowMs },
    );
    assert.equal(badCompactTsRes.ok, false);
    assert.equal(badCompactTsRes.errorCode, 'schema_drift');
  });
});
