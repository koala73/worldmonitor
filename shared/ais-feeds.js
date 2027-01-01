// The AIS feed adapters. Each provider below owns its connection details, its
// wire format and its redistribution policy. The relay owns sockets, retries and
// vessel state, and sees only normalized records (shared/ais-record.js).
//
// Pure: no sockets, no timers, and env is passed in, so tests/ais-feeds.test.mjs
// covers it offline.
//
// To add a provider, add one entry to PROVIDERS. A connection returns:
//   url, headers              what the relay dials
//   subscription              sent when the socket opens; omit it when the
//                             provider speaks first
//   decode(frame)             one event, or null for a frame to ignore:
//                               { kind: 'position' | 'static', record }
//                               { kind: 'subscribe', messages }
//                               { kind: 'error', message, statusCode? }
//                               { kind: 'log', level, message }
//   closeDetail(code)         optional { statusCode, reconnectAfterMs }

import { buildAisRecord } from './ais-record.js';
import {
  PELYR_STREAM_URL,
  buildPelyrSubscriptions,
  createPelyrTranslator,
  pelyrCloseDetail,
  pelyrErrorDetail,
} from './pelyr-feed.js';

const DEFAULT_PROVIDER = 'aisstream';

const MAX_LOG_FIELD_LEN = 200;

/** Safely stringify an upstream field for server logs: strip ANSI/control bytes and cap length. */
export function sanitizeLogField(value, maxLen = MAX_LOG_FIELD_LEN) {
  let raw = '';
  if (typeof value === 'string') raw = value;
  else if (typeof value === 'number' || typeof value === 'boolean') raw = String(value);
  if (!raw) return '';
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}...` : cleaned;
}

/** Go's time.String(): `2026-12-24 10:00:00.123456789 +0000 UTC`. Always UTC here. */
function parseGoTime(value) {
  const match = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(\.\d{1,3})?/.exec(typeof value === 'string' ? value : '');
  return match ? Date.parse(`${match[1]}T${match[2]}${match[3] ?? ''}Z`) : null;
}

/** AIS encodes "not available" as month 0, day 0, hour 24 and minute 60. */
function formatAisEta(eta) {
  const pad = (n) => String(n).padStart(2, '0');
  if (!Number.isInteger(eta?.Month) || eta.Month < 1 || eta.Month > 12) return null;
  if (!Number.isInteger(eta?.Day) || eta.Day < 1 || eta.Day > 31) return null;
  const date = `${pad(eta.Month)}-${pad(eta.Day)}`;
  const validTime = Number.isInteger(eta.Hour) && eta.Hour >= 0 && eta.Hour < 24
    && Number.isInteger(eta.Minute) && eta.Minute >= 0 && eta.Minute < 60;
  return validTime ? `${date}T${pad(eta.Hour)}:${pad(eta.Minute)}` : date;
}

/** Decode the aisstream.io wire format, which Open Waters /v0 also speaks. */
export function decodeAisstreamFrame(frame) {
  if (typeof frame?.error === 'string' && frame.error.trim()) {
    const message = sanitizeLogField(frame.error);
    if (message) return { kind: 'error', message };
  }
  const meta = frame?.MetaData;
  if (!meta) return null;

  if (frame.MessageType === 'PositionReport') {
    const pos = frame.Message?.PositionReport;
    if (!pos) return null;
    const record = buildAisRecord({
      mmsi: meta.MMSI,
      name: meta.ShipName,
      lat: Number.isFinite(pos.Latitude) ? pos.Latitude : meta.latitude,
      lon: Number.isFinite(pos.Longitude) ? pos.Longitude : meta.longitude,
      speed: pos.Sog,
      course: pos.Cog,
      heading: pos.TrueHeading,
      shipType: meta.ShipType,
      ts: parseGoTime(meta.time_utc),
    });
    return record && { kind: 'position', record };
  }

  if (frame.MessageType === 'ShipStaticData') {
    const body = frame.Message?.ShipStaticData;
    if (!body) return null;
    // The body mirrors the MMSI as UserID, so a wrapper without one still counts.
    const record = buildAisRecord({
      mmsi: meta.MMSI || body.UserID,
      imo: body.ImoNumber,
      name: body.Name || meta.ShipName,
      shipType: body.Type,
      draught: body.MaximumStaticDraught,
      destination: body.Destination,
      eta: formatAisEta(body.Eta),
      ts: parseGoTime(meta.time_utc),
    });
    return record && { kind: 'static', record };
  }
  return null;
}

// ShipStaticData (AIS type 5) carries the ship type, which PositionReport does
// not. Without it no vessel can be classified as a tanker.
const aisstreamSubscription = (apiKey) => ({
  APIKey: apiKey,
  BoundingBoxes: [[[-90, -180], [90, 180]]],
  FilterMessageTypes: ['PositionReport', 'ShipStaticData'],
});

// Plan and account refusals the shared classifier has no wording for. A 403 moves
// the reconnect policy to its slow probe.
const OPENWATERS_REFUSALS = /not allowed for this key|too many mmsi filters/i;

function decodeOpenWatersFrame(frame) {
  const event = decodeAisstreamFrame(frame);
  return event?.kind === 'error' && OPENWATERS_REFUSALS.test(event.message)
    ? { ...event, statusCode: 403 }
    : event;
}

/**
 * Build the stateful Pelyr wire-frame decoder. Shared between connectPelyr
 * (tests and direct mode) and scripts/lib/pelyr-worker.mjs (worker thread).
 */
export function createPelyrDecoder({ testBbox } = {}) {
  const translate = createPelyrTranslator();
  let droppedFrames = 0;
  return function decode(frame) {
    switch (frame?.type) {
      case 'position':
        return translate(frame);
      // Pelyr speaks first and closes a socket that has not subscribed within 5 s.
      case 'welcome':
        droppedFrames = 0;
        return { kind: 'subscribe', messages: buildPelyrSubscriptions(testBbox) };
      case 'subscribed': {
        const notes = Array.isArray(frame.notes)
          ? frame.notes.map((n) => sanitizeLogField(n)).filter(Boolean).slice(0, 10)
          : [];
        return { kind: 'log', level: 'log', message: `subscription active${notes.length ? `: ${notes.join('; ')}` : ''}` };
      }
      case 'heartbeat': {
        if (typeof frame.dropped !== 'number' || !Number.isFinite(frame.dropped) || frame.dropped < 0) return null;
        // Cumulative per connection, so only the increase is news.
        const increase = frame.dropped - droppedFrames;
        if (!(increase > 0)) return null;
        droppedFrames = frame.dropped;
        return { kind: 'log', level: 'warn', message: `dropped ${increase} frames: this relay is reading too slowly` };
      }
      case 'notice': {
        const code = sanitizeLogField(frame.code, 64) || 'unknown';
        const message = sanitizeLogField(frame.message);
        return { kind: 'log', level: 'warn', message: `notice ${code}: ${message}` };
      }
      case 'error':
        return { kind: 'error', ...pelyrErrorDetail(frame) };
      default:
        return null;
    }
  };
}

function connectPelyr({ apiKey, url, testBbox }) {
  return {
    url,
    headers: { Authorization: `Bearer ${apiKey}`, 'User-Agent': 'WorldMonitor-Relay/1.0 (+https://www.worldmonitor.app)' },
    testBbox,
    useWorker: true,
    closeDetail: (code) => pelyrCloseDetail(code),
    decode: createPelyrDecoder({ testBbox }),
  };
}

const PROVIDERS = {
  aisstream: {
    label: 'aisstream.io',
    url: 'wss://stream.aisstream.io/v0/stream',
    testUrlEnv: 'AISSTREAM_URL',
    keyEnvs: ['AISSTREAM_API_KEY', 'VITE_AISSTREAM_API_KEY'],
    allowRawForward: true,
    connect: ({ apiKey, url }) => ({ url, subscription: aisstreamSubscription(apiKey), decode: decodeAisstreamFrame }),
  },
  // /v0/stream is frozen to the aisstream.io wire format, so it names no station,
  // source or licence per message. Only /v1/stream does, over another protocol.
  // The aggregate is ODbL 1.0 and includes AISHub, which prohibits passing on raw
  // messages. That is why allowRawForward stays unset.
  openwaters: {
    label: 'Open Waters',
    url: 'wss://ais.openwaters.io/v0/stream',
    testUrlEnv: 'OPENWATERS_STREAM_URL',
    keyEnvs: ['OPENWATERS_API_KEY'],
    connect: ({ apiKey, url }) => ({
      url,
      headers: { 'User-Agent': 'WorldMonitor-Relay/1.0 (+https://www.worldmonitor.app)' },
      subscription: aisstreamSubscription(apiKey),
      decode: decodeOpenWatersFrame,
    }),
  },
  pelyr: {
    label: 'Pelyr',
    url: PELYR_STREAM_URL,
    testUrlEnv: 'PELYR_STREAM_URL',
    keyEnvs: ['PELYR_API_KEY'],
    connect: connectPelyr,
  },
};

const PROVIDER_NAMES = Object.keys(PROVIDERS).map((id) => `"${id}"`).join(', ');

/** One configured slot. `enabled` is false when the slot must never connect. */
function resolveSlot(slot, requested, env, testMode) {
  const provider = Object.hasOwn(PROVIDERS, requested) ? PROVIDERS[requested] : null;
  if (!provider) return { slot, id: null, label: null, enabled: false, allowRawForward: false };
  // Trimmed: `ws` throws on a header value that ends in a pasted newline.
  const apiKey = provider.keyEnvs.map((name) => env[name]?.trim()).find(Boolean) || '';
  return {
    slot,
    id: requested,
    label: provider.label,
    enabled: Boolean(apiKey),
    // Off unless the provider's licence is known to permit it.
    allowRawForward: provider.allowRawForward === true,
    ...(apiKey && provider.connect({
      apiKey,
      url: (testMode && env[provider.testUrlEnv]) || provider.url,
      // Lets the relay run against an area-limited Pelyr plan.
      testBbox: testMode && env.PELYR_TEST_BBOX ? JSON.parse(env.PELYR_TEST_BBOX) : undefined,
    })),
  };
}

/**
 * Resolve the feeds the relay runs: the primary, then the optional secondary.
 *
 * A provider is chosen by name, never by which key is present, so storing a key
 * does not switch production. An unknown name disables its slot instead of
 * falling back to another vendor.
 *
 * @param {Record<string, string|undefined>} env
 * @param {{testMode?: boolean}} [options]
 * @returns {{feeds: object[], problems: Array<{level: 'error'|'warn', message: string}>}}
 */
export function resolveAisFeeds(env, { testMode = false } = {}) {
  const read = (name) => (env[name] || '').trim().toLowerCase();
  const primary = read('AIS_FEED_PROVIDER') || DEFAULT_PROVIDER;
  const secondary = read('AIS_SECONDARY_FEED_PROVIDER');
  const problems = [];

  const resolve = (slot, requested, envName) => {
    const feed = resolveSlot(slot, requested, env, testMode);
    const subject = slot === 'primary' ? 'AIS disabled' : 'Secondary AIS feed disabled';
    if (!feed.id) {
      problems.push({ level: 'error', message: `${subject}: ${envName} must be one of ${PROVIDER_NAMES}` });
    } else if (!feed.enabled) {
      problems.push({ level: 'warn', message: `${subject}: ${PROVIDERS[feed.id].keyEnvs[0]} is not set (other relay and seed services remain available)` });
    }
    return feed;
  };

  const feeds = [resolve('primary', primary, 'AIS_FEED_PROVIDER')];
  if (secondary && secondary === primary) {
    // Providers allow one stream per key, so a second connection would evict the first.
    problems.push({ level: 'error', message: 'Secondary AIS feed disabled: AIS_SECONDARY_FEED_PROVIDER must differ from AIS_FEED_PROVIDER' });
  } else if (secondary) {
    feeds.push(resolve('secondary', secondary, 'AIS_SECONDARY_FEED_PROVIDER'));
  }
  return { feeds, problems };
}
