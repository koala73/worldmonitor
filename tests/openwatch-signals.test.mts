import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEFAULT_OPENWATCH_RULES,
  evaluateOpenWatchSignals,
  mergeOpenWatchSignalEvents,
  normalizeOpenWatchRules,
  normalizeOpenWatchSignalDetails,
  type OpenWatchSignalEvent,
  type OpenWatchSignalInput,
  type OpenWatchSignalRules,
} from '../src/services/openwatch-signals.ts';

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);
const DAY = '2026-11-27';

function rules(overrides: Record<string, unknown> = {}): OpenWatchSignalRules {
  return normalizeOpenWatchRules(overrides);
}

function emptyInput(): OpenWatchSignalInput {
  return { earthquakes: [], crypto: [], fx: [], services: [], news: [] };
}

describe('earthquake rule', () => {
  it('ignores magnitudes below the threshold', () => {
    const events = evaluateOpenWatchSignals(
      { earthquakes: [{ id: 'q1', magnitude: 5.9, time: NOW }] },
      rules(),
      NOW,
    );

    assert.deepEqual(events, []);
  });

  it('raises high at the threshold boundary', () => {
    const events = evaluateOpenWatchSignals(
      { earthquakes: [{ id: 'q1', magnitude: 6, time: NOW }] },
      rules(),
      NOW,
    );

    assert.equal(events.length, 1);
    assert.equal(events[0]?.severity, 'high');
    assert.equal(events[0]?.ruleId, 'earthquake');
    assert.equal(events[0]?.key, 'earthquake:q1');
    assert.equal(events[0]?.text, 'M6.0 earthquake');
    assert.equal(events[0]?.read, false);
  });

  it('raises critical at magnitude 7 when the threshold is lower', () => {
    const events = evaluateOpenWatchSignals(
      { earthquakes: [{ id: 'q1', magnitude: 7, time: NOW }] },
      rules({ earthquake: { minMagnitude: 5 } }),
      NOW,
    );

    assert.equal(events.length, 1);
    assert.equal(events[0]?.severity, 'critical');
  });

  it('does not signal below a raised threshold even at magnitude 7', () => {
    const events = evaluateOpenWatchSignals(
      { earthquakes: [{ id: 'q1', magnitude: 7, time: NOW }] },
      rules({ earthquake: { minMagnitude: 8 } }),
      NOW,
    );

    assert.deepEqual(events, []);
  });

  it('honours a custom magnitude threshold', () => {
    const input = { earthquakes: [{ id: 'q1', magnitude: 4.2, time: NOW }] };

    assert.deepEqual(evaluateOpenWatchSignals(input, rules({ earthquake: { minMagnitude: 4.5 } }), NOW), []);
    assert.equal(
      evaluateOpenWatchSignals(input, rules({ earthquake: { minMagnitude: 4 } }), NOW).length,
      1,
    );
  });

  it('skips disabled rules', () => {
    const events = evaluateOpenWatchSignals(
      { earthquakes: [{ id: 'q1', magnitude: 9, time: NOW }] },
      rules({ earthquake: { enabled: false } }),
      NOW,
    );

    assert.deepEqual(events, []);
  });

  it('includes place and url when available', () => {
    const events = evaluateOpenWatchSignals(
      {
        earthquakes: [
          { id: 'q1', magnitude: 6.4, place: 'Sea of Japan', url: 'https://example.test/q1', time: NOW },
        ],
      },
      rules(),
      NOW,
    );

    assert.equal(events[0]?.text, 'M6.4 earthquake near Sea of Japan');
    assert.equal(events[0]?.url, 'https://example.test/q1');
  });

  it('ignores malformed magnitudes and missing ids', () => {
    const events = evaluateOpenWatchSignals(
      {
        earthquakes: [
          { id: 'q1', magnitude: Number.NaN },
          { id: 'q2', magnitude: Number.POSITIVE_INFINITY },
          { id: 'q3', magnitude: '7' },
          { magnitude: 7 },
          null,
          'junk',
        ],
      } as unknown as OpenWatchSignalInput,
      rules(),
      NOW,
    );

    assert.deepEqual(events, []);
  });
});

describe('crypto rule', () => {
  it('uses the absolute 24h change', () => {
    const events = evaluateOpenWatchSignals(
      { crypto: [{ symbol: 'BTC', changePercent24h: -5, time: NOW }] },
      rules(),
      NOW,
    );

    assert.equal(events.length, 1);
    assert.equal(events[0]?.severity, 'high');
    assert.equal(events[0]?.text, 'BTC -5.00% in 24h');
    assert.equal(events[0]?.key, `crypto:BTC:${DAY}`);
  });

  it('raises critical at twice the threshold and high just below it', () => {
    const input = (change: number) => ({
      crypto: [{ symbol: 'ETH', changePercent24h: change, time: NOW }],
    });

    assert.equal(evaluateOpenWatchSignals(input(9.99), rules(), NOW)[0]?.severity, 'high');
    assert.equal(evaluateOpenWatchSignals(input(-10), rules(), NOW)[0]?.severity, 'critical');
    assert.equal(evaluateOpenWatchSignals(input(10.5), rules(), NOW)[0]?.severity, 'critical');
  });

  it('ignores moves below the threshold', () => {
    const events = evaluateOpenWatchSignals(
      { crypto: [{ symbol: 'BTC', changePercent24h: 4.99, time: NOW }] },
      rules(),
      NOW,
    );

    assert.deepEqual(events, []);
  });

  it('honours a custom percent threshold', () => {
    const events = evaluateOpenWatchSignals(
      { crypto: [{ symbol: 'BTC', changePercent24h: 2, time: NOW }] },
      rules({ crypto: { minPercent: 2 } }),
      NOW,
    );

    assert.equal(events.length, 1);
    assert.equal(events[0]?.severity, 'high');
  });

  it('skips disabled rules', () => {
    const events = evaluateOpenWatchSignals(
      { crypto: [{ symbol: 'BTC', changePercent24h: 50, time: NOW }] },
      rules({ crypto: { enabled: false } }),
      NOW,
    );

    assert.deepEqual(events, []);
  });

  it('ignores malformed changes and missing symbols', () => {
    const events = evaluateOpenWatchSignals(
      {
        crypto: [
          { symbol: 'BTC', changePercent24h: Number.NaN },
          { symbol: 'ETH', changePercent24h: Number.NEGATIVE_INFINITY },
          { symbol: '', changePercent24h: 50 },
          { changePercent24h: 50 },
        ],
      },
      rules(),
      NOW,
    );

    assert.deepEqual(events, []);
  });
});

describe('fx rule', () => {
  it('raises high at the absolute threshold boundary', () => {
    const events = evaluateOpenWatchSignals(
      { fx: [{ pair: 'EUR/USD', changePercent: -1, time: NOW }] },
      rules(),
      NOW,
    );

    assert.equal(events.length, 1);
    assert.equal(events[0]?.severity, 'high');
    assert.equal(events[0]?.ruleId, 'fx');
    assert.equal(events[0]?.text, 'EUR/USD -1.00% today');
    assert.equal(events[0]?.key, `fx:EUR/USD:${DAY}`);
  });

  it('ignores moves below the threshold', () => {
    const events = evaluateOpenWatchSignals(
      { fx: [{ pair: 'EUR/USD', changePercent: 0.99, time: NOW }] },
      rules(),
      NOW,
    );

    assert.deepEqual(events, []);
  });

  it('prefers a feed-supplied date in the key', () => {
    const events = evaluateOpenWatchSignals(
      { fx: [{ pair: 'USD/JPY', changePercent: 1.5, date: '2026-11-26', time: NOW }] },
      rules(),
      NOW,
    );

    assert.equal(events[0]?.key, 'fx:USD/JPY:2026-11-26');
  });

  it('skips disabled rules', () => {
    const events = evaluateOpenWatchSignals(
      { fx: [{ pair: 'EUR/USD', changePercent: 10, time: NOW }] },
      rules({ fx: { enabled: false } }),
      NOW,
    );

    assert.deepEqual(events, []);
  });
});

describe('service rule', () => {
  it('raises critical for outage and high for degraded', () => {
    const events = evaluateOpenWatchSignals(
      {
        services: [
          { id: 'api', name: 'API', status: 'outage', time: NOW },
          { id: 'db', status: 'degraded', time: NOW },
        ],
      },
      rules(),
      NOW,
    );

    assert.equal(events.length, 2);
    const byKey = new Map(events.map((event) => [event.key, event]));
    assert.equal(byKey.get(`service:api:outage:${DAY}`)?.severity, 'critical');
    assert.equal(byKey.get(`service:api:outage:${DAY}`)?.text, 'API is outage');
    assert.equal(byKey.get(`service:db:degraded:${DAY}`)?.severity, 'high');
    assert.equal(byKey.get(`service:db:degraded:${DAY}`)?.text, 'db is degraded');
  });

  it('ignores operational, unknown, and missing statuses', () => {
    const events = evaluateOpenWatchSignals(
      {
        services: [
          { id: 'api', status: 'operational', time: NOW },
          { id: 'db', status: 'unknown', time: NOW },
          { id: 'cache', status: '', time: NOW },
          { id: 'queue', time: NOW },
        ],
      },
      rules(),
      NOW,
    );

    assert.deepEqual(events, []);
  });

  it('skips disabled rules', () => {
    const events = evaluateOpenWatchSignals(
      { services: [{ id: 'api', status: 'outage', time: NOW }] },
      rules({ service: { enabled: false } }),
      NOW,
    );

    assert.deepEqual(events, []);
  });
});

describe('news rule', () => {
  it('matches keywords case-insensitively with info severity', () => {
    const events = evaluateOpenWatchSignals(
      {
        news: [
          { title: 'Major OUTAGE hits payment network', url: 'https://example.test/a', time: NOW },
        ],
      },
      rules({ news: { keywords: 'outage, sanctions' } }),
      NOW,
    );

    assert.equal(events.length, 1);
    assert.equal(events[0]?.severity, 'info');
    assert.equal(events[0]?.key, 'news:https://example.test/a');
    assert.equal(events[0]?.text, 'Major OUTAGE hits payment network');
    assert.equal(events[0]?.url, 'https://example.test/a');
    assert.equal(events[0]?.read, false);
  });

  it('ignores titles without a keyword hit', () => {
    const events = evaluateOpenWatchSignals(
      { news: [{ title: 'Local weather', url: 'https://example.test/b', time: NOW }] },
      rules({ news: { keywords: 'outage' } }),
      NOW,
    );

    assert.deepEqual(events, []);
  });

  it('requires a url so the dedupe key stays stable', () => {
    const events = evaluateOpenWatchSignals(
      {
        news: [
          { title: 'Outage', time: NOW },
          { title: 'Outage', url: '   ', time: NOW },
        ],
      },
      rules({ news: { keywords: 'outage' } }),
      NOW,
    );

    assert.deepEqual(events, []);
  });

  it('does nothing when no keywords are configured', () => {
    const events = evaluateOpenWatchSignals(
      { news: [{ title: 'Outage', url: 'https://example.test/c', time: NOW }] },
      rules(),
      NOW,
    );

    assert.deepEqual(events, []);
  });

  it('skips disabled rules', () => {
    const events = evaluateOpenWatchSignals(
      { news: [{ title: 'Outage', url: 'https://example.test/d', time: NOW }] },
      rules({ news: { enabled: false, keywords: 'outage' } }),
      NOW,
    );

    assert.deepEqual(events, []);
  });
});

describe('evaluation ordering and dedupe', () => {
  it('sorts descending by timestamp', () => {
    const events = evaluateOpenWatchSignals(
      {
        earthquakes: [{ id: 'q-old', magnitude: 6.5, time: NOW - 60_000 }],
        crypto: [{ symbol: 'BTC', changePercent24h: 8, time: NOW }],
        fx: [{ pair: 'EUR/USD', changePercent: 2, time: NOW - 30_000 }],
      },
      rules(),
      NOW,
    );

    assert.deepEqual(events.map((event) => event.key), [
      `crypto:BTC:${DAY}`,
      'fx:EUR/USD:2026-11-27',
      'earthquake:q-old',
    ]);
  });

  it('falls back to nowMs when an item has no timestamp', () => {
    const events = evaluateOpenWatchSignals(
      { earthquakes: [{ id: 'q1', magnitude: 6.5 }] },
      rules(),
      NOW,
    );

    assert.equal(events[0]?.timestamp, NOW);
  });

  it('dedupes repeated keys within one evaluation', () => {
    const events = evaluateOpenWatchSignals(
      {
        earthquakes: [
          { id: 'q1', magnitude: 6.5, time: NOW },
          { id: 'q1', magnitude: 6.9, time: NOW },
        ],
      },
      rules(),
      NOW,
    );

    assert.equal(events.length, 1);
    assert.equal(events[0]?.text, 'M6.5 earthquake');
  });

  it('returns an empty list for an empty or junk input', () => {
    assert.deepEqual(evaluateOpenWatchSignals(emptyInput(), rules(), NOW), []);
    assert.deepEqual(
      evaluateOpenWatchSignals({} as OpenWatchSignalInput, rules(), NOW),
      [],
    );
  });
});

describe('event details', () => {
  it('maps earthquake depth, coordinates and concern fields', () => {
    const events = evaluateOpenWatchSignals(
      {
        earthquakes: [{
          id: 'q1',
          magnitude: 6.6,
          depthKm: 12.34,
          latitude: 35.1234,
          longitude: 139.5678,
          concernLevel: 'elevated',
          concernScore: 72,
          time: NOW,
        }],
      },
      rules(),
      NOW,
    );

    assert.deepEqual(events[0]?.details, [
      { key: 'depth', value: '12.3 km' },
      { key: 'coordinates', value: '35.12, 139.57' },
      { key: 'concernLevel', value: 'elevated' },
      { key: 'concernScore', value: '72' },
    ]);
  });

  it('maps crypto name and price, including sub-cent prices', () => {
    const events = evaluateOpenWatchSignals(
      {
        crypto: [
          { symbol: 'BTC', name: 'Bitcoin', price: 91234.5, changePercent24h: 8, time: NOW },
          { symbol: 'PEPE', name: 'Pepe', price: 0.000012345, changePercent24h: -9, time: NOW },
        ],
      },
      rules(),
      NOW,
    );

    const byKey = new Map(events.map((event) => [event.key, event]));
    assert.deepEqual(byKey.get(`crypto:BTC:${DAY}`)?.details, [
      { key: 'name', value: 'Bitcoin' },
      { key: 'price', value: '91234.5' },
    ]);
    assert.deepEqual(byKey.get(`crypto:PEPE:${DAY}`)?.details, [
      { key: 'name', value: 'Pepe' },
      { key: 'price', value: '0.00001234' },
    ]);
  });

  it('maps FX rate and date', () => {
    const events = evaluateOpenWatchSignals(
      { fx: [{ pair: 'EUR/USD', changePercent: 1.4, rate: 1.0856, date: '2026-11-26', time: NOW }] },
      rules(),
      NOW,
    );

    assert.deepEqual(events[0]?.details, [
      { key: 'rate', value: '1.0856' },
      { key: 'date', value: '2026-11-26' },
    ]);
  });

  it('maps service category and description', () => {
    const events = evaluateOpenWatchSignals(
      {
        services: [{
          id: 'aws',
          name: 'AWS',
          status: 'degraded',
          category: 'cloud',
          description: 'Elevated error rates in us-east-1',
          time: NOW,
        }],
      },
      rules(),
      NOW,
    );

    assert.deepEqual(events[0]?.details, [
      { key: 'category', value: 'cloud' },
      { key: 'description', value: 'Elevated error rates in us-east-1' },
    ]);
  });

  it('maps news location, threat, corroboration and snippet', () => {
    const events = evaluateOpenWatchSignals(
      {
        news: [{
          title: 'Port outage reported',
          url: 'https://example.test/port',
          locationName: 'Kaohsiung',
          threatLevel: 'high',
          corroborationCount: 3,
          snippet: 'Terminal operations were suspended after a fire.',
          time: NOW,
        }],
      },
      rules({ news: { keywords: 'outage' } }),
      NOW,
    );

    assert.deepEqual(events[0]?.details, [
      { key: 'location', value: 'Kaohsiung' },
      { key: 'threat', value: 'high' },
      { key: 'corroboration', value: '3' },
      { key: 'snippet', value: 'Terminal operations were suspended after a fire.' },
    ]);
  });

  it('keeps a real zero corroboration count', () => {
    const events = evaluateOpenWatchSignals(
      {
        news: [{
          title: 'Outage reported',
          url: 'https://example.test/zero',
          corroborationCount: 0,
          time: NOW,
        }],
      },
      rules({ news: { keywords: 'outage' } }),
      NOW,
    );

    assert.deepEqual(events[0]?.details, [{ key: 'corroboration', value: '0' }]);
  });

  it('never invents details the feed did not supply', () => {
    const events = evaluateOpenWatchSignals(
      {
        earthquakes: [{ id: 'q1', magnitude: 6.5, time: NOW }],
        crypto: [{ symbol: 'BTC', changePercent24h: 8, time: NOW }],
        fx: [{ pair: 'EUR/USD', changePercent: 2, time: NOW }],
        services: [{ id: 'aws', status: 'outage', time: NOW }],
        news: [{ title: 'Outage', url: 'https://example.test/n', time: NOW }],
      },
      rules({ news: { keywords: 'outage' } }),
      NOW,
    );

    assert.equal(events.length, 5);
    for (const event of events) assert.equal(event.details, undefined);
  });

  it('drops blank and unusable detail values', () => {
    const events = evaluateOpenWatchSignals(
      {
        earthquakes: [{
          id: 'q1',
          magnitude: 6.5,
          depthKm: Number.NaN,
          latitude: 10,
          longitude: Number.POSITIVE_INFINITY,
          concernLevel: '   ',
          concernScore: Number.NaN,
          time: NOW,
        }],
      },
      rules(),
      NOW,
    );

    assert.equal(events[0]?.details, undefined);
  });
});

describe('normalizeOpenWatchSignalDetails', () => {
  it('keeps known keys with trimmed values', () => {
    assert.deepEqual(
      normalizeOpenWatchSignalDetails([
        { key: 'depth', value: '  12 km ' },
        { key: 'price', value: '91234.5' },
      ]),
      [{ key: 'depth', value: '12 km' }, { key: 'price', value: '91234.5' }],
    );
  });

  it('drops unknown keys, empty values, duplicates and junk entries', () => {
    const normalized = normalizeOpenWatchSignalDetails([
      { key: 'notAKey', value: 'x' },
      { key: 'price', value: '   ' },
      { key: 'price', value: '1' },
      { key: 'price', value: '2' },
      { key: 7, value: 'y' },
      { key: 'depth', value: 12 },
      null,
      'junk',
      ['depth', '1 km'],
    ]);

    assert.deepEqual(normalized, [{ key: 'price', value: '1' }]);
  });

  it('ignores non-array and missing input', () => {
    assert.deepEqual(normalizeOpenWatchSignalDetails(undefined), []);
    assert.deepEqual(normalizeOpenWatchSignalDetails(null), []);
    assert.deepEqual(normalizeOpenWatchSignalDetails({ key: 'depth', value: '1 km' }), []);
    assert.deepEqual(normalizeOpenWatchSignalDetails('depth'), []);
  });

  it('caps detail values instead of persisting an unbounded feed string', () => {
    const long = 'x'.repeat(600);
    const normalized = normalizeOpenWatchSignalDetails([{ key: 'description', value: long }]);

    assert.equal(normalized[0]?.value.length, 500);

    const events = evaluateOpenWatchSignals(
      {
        services: [{
          id: 'svc',
          status: 'degraded',
          description: long,
          time: NOW,
        }],
      },
      rules(),
      NOW,
    );
    assert.equal(events[0]?.details?.find((detail) => detail.key === 'description')?.value.length, 500);
  });

  it('caps the list so a hand-edited array cannot grow a row without bound', () => {
    const mixed = [
      { key: 'depth', value: '1' },
      { key: 'coordinates', value: '2' },
      { key: 'concernLevel', value: '3' },
      { key: 'concernScore', value: '4' },
      { key: 'name', value: '5' },
      { key: 'price', value: '6' },
      { key: 'rate', value: '7' },
      { key: 'date', value: '8' },
      { key: 'category', value: '9' },
      { key: 'description', value: '10' },
    ];

    const normalized = normalizeOpenWatchSignalDetails(mixed);
    assert.equal(normalized.length, 8);
    assert.equal(normalized[7]?.key, 'date');
  });
});

describe('mergeOpenWatchSignalEvents', () => {
  function event(key: string, read: boolean, timestamp: number): OpenWatchSignalEvent {
    return {
      key,
      ruleId: 'news',
      severity: 'info',
      source: 'news',
      text: key,
      timestamp,
      read,
    };
  }

  it('prepends only keys that are not already present', () => {
    const existing = [event('news:a', true, NOW - 1)];
    const evaluated = [event('news:b', false, NOW), event('news:a', false, NOW)];

    const merged = mergeOpenWatchSignalEvents(existing, evaluated);

    assert.deepEqual(merged.map((item) => item.key), ['news:b', 'news:a']);
  });

  it('preserves existing objects and read flags', () => {
    const kept = event('news:a', true, NOW - 1);
    const merged = mergeOpenWatchSignalEvents([kept], [event('news:b', false, NOW)]);

    assert.equal(merged[1], kept);
    assert.equal(merged[1]?.read, true);
  });

  it('fills missing details and url on an existing event without changing read state or timestamp', () => {
    const kept = event('news:a', true, NOW - 60_000);
    const incomingEvent = {
      ...event('news:a', false, NOW),
      url: 'https://example.test/a',
      details: [{ key: 'snippet' as const, value: 'Context from the feed' }],
    };

    const merged = mergeOpenWatchSignalEvents([kept], [incomingEvent]);

    assert.equal(merged.length, 1);
    assert.notEqual(merged[0], kept);
    assert.equal(merged[0]?.read, true);
    assert.equal(merged[0]?.timestamp, NOW - 60_000);
    assert.equal(merged[0]?.url, 'https://example.test/a');
    assert.deepEqual(merged[0]?.details, [{ key: 'snippet', value: 'Context from the feed' }]);
  });

  it('keeps an existing detail value while adding keys the first evaluation did not have', () => {
    const kept = {
      ...event('news:a', false, NOW - 60_000),
      details: [{ key: 'snippet' as const, value: 'first' }],
    };
    const incomingEvent = {
      ...event('news:a', false, NOW),
      details: [
        { key: 'snippet' as const, value: 'second' },
        { key: 'location' as const, value: 'Taipei' },
      ],
    };

    const merged = mergeOpenWatchSignalEvents([kept], [incomingEvent]);

    assert.deepEqual(merged[0]?.details, [
      { key: 'snippet', value: 'first' },
      { key: 'location', value: 'Taipei' },
    ]);
  });

  it('dedupes repeated keys inside the evaluated batch', () => {
    const merged = mergeOpenWatchSignalEvents(
      [],
      [event('news:a', false, NOW), event('news:a', false, NOW - 5)],
    );

    assert.equal(merged.length, 1);
  });

  it('caps the result at maxEvents from the front', () => {
    const existing = [event('news:a', false, NOW - 1), event('news:b', false, NOW - 2)];

    const merged = mergeOpenWatchSignalEvents(existing, [event('news:c', false, NOW)], 2);

    assert.deepEqual(merged.map((item) => item.key), ['news:c', 'news:a']);
  });

  it('defaults the cap to 300', () => {
    const existing = Array.from({ length: 300 }, (_, index) => event(`old:${index}`, false, NOW - index));
    const merged = mergeOpenWatchSignalEvents(existing, [event('news:new', false, NOW)]);

    assert.equal(merged.length, 300);
    assert.equal(merged[0]?.key, 'news:new');
    assert.equal(merged[299]?.key, 'old:298');
  });

  it('returns an empty list when maxEvents is zero', () => {
    const merged = mergeOpenWatchSignalEvents([event('news:a', false, NOW)], [], 0);

    assert.deepEqual(merged, []);
  });

  it('falls back to the default cap for invalid maxEvents', () => {
    const existing = [event('news:a', false, NOW)];
    const merged = mergeOpenWatchSignalEvents(existing, [], Number.NaN);

    assert.equal(merged.length, 1);
  });

  it('tolerates empty inputs', () => {
    assert.deepEqual(mergeOpenWatchSignalEvents([], []), []);
  });
});

describe('normalizeOpenWatchRules', () => {
  it('returns the defaults for missing input', () => {
    assert.deepEqual(normalizeOpenWatchRules(), DEFAULT_OPENWATCH_RULES);
    assert.deepEqual(normalizeOpenWatchRules(null), DEFAULT_OPENWATCH_RULES);
    assert.deepEqual(normalizeOpenWatchRules('junk'), DEFAULT_OPENWATCH_RULES);
    assert.deepEqual(normalizeOpenWatchRules(42), DEFAULT_OPENWATCH_RULES);
  });

  it('always returns every rule field', () => {
    const normalized = normalizeOpenWatchRules({ earthquake: { enabled: false } });

    assert.deepEqual(Object.keys(normalized).sort(), ['crypto', 'earthquake', 'fx', 'news', 'service']);
    assert.equal(typeof normalized.crypto.minPercent, 'number');
    assert.equal(typeof normalized.fx.minPercent, 'number');
    assert.equal(typeof normalized.earthquake.minMagnitude, 'number');
    assert.equal(typeof normalized.service.enabled, 'boolean');
    assert.ok(Array.isArray(normalized.news.keywords));
  });

  it('keeps valid partial overrides', () => {
    const normalized = normalizeOpenWatchRules({
      earthquake: { enabled: false, minMagnitude: 5.5 },
      crypto: { minPercent: 2 },
      fx: { enabled: false },
      service: { enabled: false },
      news: { keywords: 'crash, outage' },
    });

    assert.deepEqual(normalized.earthquake, { enabled: false, minMagnitude: 5.5 });
    assert.equal(normalized.crypto.minPercent, 2);
    assert.equal(normalized.fx.enabled, false);
    assert.equal(normalized.service.enabled, false);
    assert.deepEqual(normalized.news.keywords, ['crash', 'outage']);
  });

  it('clamps invalid numeric thresholds back to the defaults', () => {
    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5', null]) {
      const normalized = normalizeOpenWatchRules({
        earthquake: { minMagnitude: invalid },
        crypto: { minPercent: invalid },
        fx: { minPercent: invalid },
      });

      assert.equal(normalized.earthquake.minMagnitude, 6);
      assert.equal(normalized.crypto.minPercent, 5);
      assert.equal(normalized.fx.minPercent, 1);
    }
  });

  it('falls back for non-boolean enabled flags', () => {
    const normalized = normalizeOpenWatchRules({
      earthquake: { enabled: 'yes' },
      crypto: { enabled: 0 },
    });

    assert.equal(normalized.earthquake.enabled, true);
    assert.equal(normalized.crypto.enabled, true);
  });

  it('splits keyword strings on commas and whitespace, lowercasing and deduping', () => {
    const normalized = normalizeOpenWatchRules({
      news: { keywords: ' Market, CRASH   outage,market\nSANCTIONS ' },
    });

    assert.deepEqual(normalized.news.keywords, ['market', 'crash', 'outage', 'sanctions']);
  });

  it('accepts keyword arrays and drops non-string entries', () => {
    const normalized = normalizeOpenWatchRules({
      news: { keywords: ['Port Outage', 'port', 7, null, '  '] },
    });

    assert.deepEqual(normalized.news.keywords, ['port', 'outage']);
  });

  it('ignores unknown fields and non-record rule values', () => {
    const normalized = normalizeOpenWatchRules({
      earthquake: 'nope',
      crypto: null,
      fx: [],
      extra: { anything: true },
    });

    assert.deepEqual(normalized.earthquake, DEFAULT_OPENWATCH_RULES.earthquake);
    assert.deepEqual(normalized.crypto, DEFAULT_OPENWATCH_RULES.crypto);
    assert.deepEqual(normalized.fx, DEFAULT_OPENWATCH_RULES.fx);
    assert.equal('extra' in normalized, false);
  });
});
