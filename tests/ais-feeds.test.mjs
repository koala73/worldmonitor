import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { decodeAisstreamFrame, resolveAisFeeds } from '../shared/ais-feeds.js';

const KEYS = { AISSTREAM_API_KEY: 'as', OPENWATERS_API_KEY: 'ow', PELYR_API_KEY: 'pk' };
const only = (env, options) => {
  const { feeds, problems } = resolveAisFeeds(env, options);
  assert.deepEqual(problems, []);
  assert.equal(feeds.length, 1);
  return feeds[0];
};

describe('aisstream.io wire format', () => {
  const MetaData = { MMSI: 230123456, ShipName: 'EXAMPLE', latitude: 1, longitude: 2, time_utc: '2026-12-24 10:00:00.123456789 +0000 UTC' };
  const position = (body, meta = {}) => decodeAisstreamFrame({
    MessageType: 'PositionReport', MetaData: { ...MetaData, ...meta }, Message: { PositionReport: body },
  });
  const staticData = (body, meta = {}) => decodeAisstreamFrame({
    MessageType: 'ShipStaticData', MetaData: { ...MetaData, ...meta }, Message: { ShipStaticData: body },
  });

  test('a position report fills every motion field of the normalized record', () => {
    assert.deepEqual(position({ Latitude: 26.5, Longitude: 56.5, Sog: 12.3, Cog: 91.2, TrueHeading: 90 }), {
      kind: 'position',
      record: {
        mmsi: 230123456, imo: null, name: 'EXAMPLE', lat: 26.5, lon: 56.5, speed: 12.3, course: 91.2, heading: 90,
        shipType: null, draught: null, destination: null, eta: null, ts: Date.parse('2026-12-24T10:00:00.123Z'),
      },
    });
  });

  test('a position on the equator or the prime meridian is not replaced by the wrapper', () => {
    const { record } = position({ Latitude: 0, Longitude: 0 });
    assert.deepEqual([record.lat, record.lon], [0, 0]);
    const fallback = position({}).record;
    assert.deepEqual([fallback.lat, fallback.lon], [1, 2]);
  });

  test('static data keeps IMO, draught, destination and ETA', () => {
    const { kind, record } = staticData({
      ImoNumber: 9074729, Type: 80, Name: 'EXAMPLE TRADER', MaximumStaticDraught: 12.3, Destination: 'ROTTERDAM ',
      Eta: { Month: 12, Day: 31, Hour: 8, Minute: 30 },
    });
    assert.equal(kind, 'static');
    assert.deepEqual(
      [record.imo, record.shipType, record.name, record.draught, record.destination, record.eta],
      [9074729, 80, 'EXAMPLE TRADER', 12.3, 'ROTTERDAM', '12-31T08:30'],
    );
    assert.deepEqual([record.lat, record.lon], [null, null]);
  });

  test('AIS "not available" voyage values become null', () => {
    const { record } = staticData({
      ImoNumber: 0, Type: 80, MaximumStaticDraught: 0, Destination: '  ', Eta: { Month: 0, Day: 0, Hour: 24, Minute: 60 },
    });
    assert.deepEqual([record.imo, record.draught, record.destination, record.eta], [null, null, null, null]);
    assert.equal(staticData({ Type: 80, Eta: { Month: 3, Day: 7, Hour: 24, Minute: 60 } }).record.eta, '03-07');
    for (const badTime of [
      { Month: 5, Day: 12, Hour: null, Minute: null },
      { Month: 5, Day: 12, Hour: '', Minute: '' },
      { Month: 5, Day: 12, Hour: -1, Minute: -5 },
    ]) {
      assert.equal(staticData({ Type: 80, Eta: badTime }).record.eta, '05-12');
    }
    assert.equal(staticData({ Type: 80, Eta: { Month: 13, Day: 1, Hour: 10, Minute: 0 } }).record.eta, null);
  });

  test('errors are reported and other frames ignored', () => {
    assert.deepEqual(decodeAisstreamFrame({ error: 'Api Key Is Not Valid' }), { kind: 'error', message: 'Api Key Is Not Valid' });
    assert.deepEqual(decodeAisstreamFrame({ error: 'bad\r\n\x1b[31mforged\x1b[0m' }), { kind: 'error', message: 'bad forged' });
    for (const frame of [null, {}, { MessageType: 'PositionReport' }, { MessageType: 'BaseStationReport', MetaData }]) {
      assert.equal(decodeAisstreamFrame(frame), null);
    }
    assert.equal(position({ Latitude: 1, Longitude: 1 }, { MMSI: 0 }), null, 'no usable MMSI');
  });
});

describe('feed selection', () => {
  test('aisstream.io is the default, alone, whatever other keys are stored', () => {
    for (const env of [KEYS, { ...KEYS, AIS_FEED_PROVIDER: '', AIS_SECONDARY_FEED_PROVIDER: ' ' }]) {
      const feed = only(env);
      assert.deepEqual([feed.slot, feed.id, feed.enabled, feed.url], ['primary', 'aisstream', true, 'wss://stream.aisstream.io/v0/stream']);
      assert.equal(feed.subscription.APIKey, 'as');
    }
    assert.equal(only({ VITE_AISSTREAM_API_KEY: 'legacy' }).subscription.APIKey, 'legacy');
  });

  test('raw forwarding is allowed for aisstream.io only', () => {
    const allowed = ['aisstream', 'openwaters', 'pelyr'].filter((id) => only({ ...KEYS, AIS_FEED_PROVIDER: id }).allowRawForward);
    assert.deepEqual(allowed, ['aisstream']);
  });

  test('Open Waters uses the frozen /v0 stream with its own key in APIKey', () => {
    const feed = only({ ...KEYS, AIS_FEED_PROVIDER: ' OpenWaters ' });
    assert.equal(feed.url, 'wss://ais.openwaters.io/v0/stream');
    assert.deepEqual(feed.subscription, { ...only(KEYS).subscription, APIKey: 'ow' });
  });

  test('an Open Waters plan refusal is marked as one retrying cannot fix', () => {
    const { decode } = only({ ...KEYS, AIS_FEED_PROVIDER: 'openwaters' });
    assert.equal(decode({ error: 'bounding box not allowed for this key' }).statusCode, 403);
    assert.equal(decode({ error: 'server busy' }).statusCode, undefined);
  });

  test('Pelyr sends its key in a header and subscribes only after the welcome', () => {
    const feed = only({ ...KEYS, AIS_FEED_PROVIDER: 'pelyr' });
    assert.equal(feed.headers.Authorization, 'Bearer pk');
    assert.match(feed.headers['User-Agent'], /^WorldMonitor-Relay\//);
    assert.equal(feed.subscription, undefined);
    assert.equal(feed.decode({ type: 'welcome' }).kind, 'subscribe');
    assert.equal(feed.closeDetail(4001).statusCode, 403);
  });

  test('Pelyr drop counters are cumulative, so only an increase is logged', () => {
    const { decode } = only({ ...KEYS, AIS_FEED_PROVIDER: 'pelyr' });
    assert.equal(decode({ type: 'heartbeat', dropped: Number.POSITIVE_INFINITY }), null);
    assert.equal(decode({ type: 'heartbeat', dropped: -1 }), null);
    assert.match(decode({ type: 'heartbeat', dropped: 5 }).message, /dropped 5 frames/);
    assert.equal(decode({ type: 'heartbeat', dropped: 5 }), null);
    assert.match(decode({ type: 'heartbeat', dropped: 7 }).message, /dropped 2 frames/);
  });

  test('Pelyr log and error frames strip control bytes and survive non-string values', () => {
    const { decode } = only({ ...KEYS, AIS_FEED_PROVIDER: 'pelyr' });
    const hostile = { toString: null };
    const sub = decode({ type: 'subscribed', notes: ['ok\r\n[Relay] forged', '\x1b[31mred\x1b[0m', hostile] });
    assert.equal(sub.kind, 'log');
    assert.doesNotMatch(sub.message, /[\r\n\x1b]/);
    const notice = decode({ type: 'notice', code: hostile, message: 'line1\nline2' });
    assert.equal(notice.kind, 'log');
    assert.doesNotMatch(notice.message, /[\r\n]/);
    const err = decode({ type: 'error', code: hostile, message: hostile });
    assert.equal(err.kind, 'error');
    assert.equal(err.message, 'error: ');
  });

  test('test URLs are ignored outside test mode', () => {
    const env = { ...KEYS, AISSTREAM_URL: 'ws://127.0.0.1:1' };
    assert.equal(only(env).url, 'wss://stream.aisstream.io/v0/stream');
    assert.equal(only(env, { testMode: true }).url, 'ws://127.0.0.1:1');
  });
});

describe('fail closed', () => {
  test('an unknown provider never falls back to another vendor', () => {
    for (const name of ['aistream', 'constructor', '__proto__']) {
      const { feeds, problems } = resolveAisFeeds({ ...KEYS, AIS_FEED_PROVIDER: name });
      assert.deepEqual(feeds.map((feed) => [feed.id, feed.enabled, feed.url]), [[null, false, undefined]]);
      assert.match(problems[0].message, /^AIS disabled: AIS_FEED_PROVIDER must be one of "aisstream", "openwaters", "pelyr"$/);
    }
  });

  test('a key pasted with a trailing newline still makes a valid header', () => {
    const { feeds } = resolveAisFeeds({ AIS_FEED_PROVIDER: 'pelyr', PELYR_API_KEY: ' pk_test\n' });
    assert.equal(feeds[0].headers.Authorization, 'Bearer pk_test');
    assert.equal(resolveAisFeeds({ AIS_FEED_PROVIDER: 'pelyr', PELYR_API_KEY: '\n' }).feeds[0].enabled, false);
  });

  test('a missing key disables the slot and names the variable', () => {
    const { feeds, problems } = resolveAisFeeds({ AIS_FEED_PROVIDER: 'openwaters', AISSTREAM_API_KEY: 'as' });
    assert.equal(feeds[0].enabled, false);
    assert.match(problems[0].message, /^AIS disabled: OPENWATERS_API_KEY is not set/);
  });
});

describe('secondary slot', () => {
  test('runs beside the primary under its own key', () => {
    const { feeds, problems } = resolveAisFeeds({ ...KEYS, AIS_FEED_PROVIDER: 'openwaters', AIS_SECONDARY_FEED_PROVIDER: 'pelyr' });
    assert.deepEqual(problems, []);
    assert.deepEqual(feeds.map((feed) => [feed.slot, feed.id, feed.enabled]), [['primary', 'openwaters', true], ['secondary', 'pelyr', true]]);
  });

  test('a bad secondary never takes the primary down', () => {
    for (const [secondary, keys, message] of [
      ['shipfinder', KEYS, /AIS_SECONDARY_FEED_PROVIDER must be one of/],
      ['aisstream', KEYS, /must differ from AIS_FEED_PROVIDER/],
      ['pelyr', { AISSTREAM_API_KEY: 'as' }, /PELYR_API_KEY is not set/],
    ]) {
      const { feeds, problems } = resolveAisFeeds({ ...keys, AIS_SECONDARY_FEED_PROVIDER: secondary });
      assert.deepEqual(feeds.filter((feed) => feed.enabled).map((feed) => feed.id), ['aisstream']);
      assert.match(problems[0].message, /^Secondary AIS feed disabled/);
      assert.match(problems[0].message, message);
    }
  });
});
