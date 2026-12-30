// Adapter for the Pelyr AIS stream (wss://stream.pelyr.com/v1/stream).
//
// Pure: no sockets, no timers, no env, so tests/pelyr-feed.test.mjs covers it
// offline. shared/ais-feeds.js plugs it into the relay.
//
// Protocol reference: https://dashboard.pelyr.com/en/docs/stream/protocol

import { buildAisRecord } from './ais-record.js';

export const PELYR_STREAM_URL = 'wss://stream.pelyr.com/v1/stream';

// Class A positions plus Class A static data: the same two message families the
// relay requests from aisstream.io, so vessel and density counts keep one meaning
// across a provider change. Class B (18, 19, 24) was never counted. Some Pelyr
// sources label every position type 1, so a few Class B ships can still arrive.
const POSITION_TYPES = new Set([1, 2, 3]);
const STATIC_TYPE = 5;

// Position frames carry no name, and there is no per-vessel state on the server,
// so names are kept from static frames. Bounded: oldest-written names go first.
const MAX_NAMES = 100_000;

/**
 * Worldwide positions, plus the static data that names and types them.
 *
 * Pelyr delivers most of a minute's traffic in about one second and drops frames
 * from its send buffer when we cannot read that fast (close code 4008 past 1,000 a
 * minute). `fields: 'position'` is about a third of the bytes and omits only fields
 * that are always null on types 1 to 3, so `full` is kept for static frames alone.
 *
 * Static frames carry no coordinates and can never match a bounding box, so they
 * need the box-free form, which requires a plan without an area limit (Horizon or
 * above).
 *
 * @param {Array<{west: number, south: number, east: number, north: number}>} [bbox]
 *   Restrict to boxes (area-limited plans). No static data arrives in this form.
 */
export function buildPelyrSubscriptions(bbox) {
  const scoped = Array.isArray(bbox) && bbox.length > 0;
  const positions = { type: 'subscribe', id: 'positions', msg_types: [...POSITION_TYPES], fields: 'position' };
  if (scoped) return [{ ...positions, bbox }];
  return [
    positions,
    { type: 'subscribe', id: 'static', msg_types: [STATIC_TYPE], fields: 'full', include_positionless: true },
  ];
}

/** Build a stateful translator from Pelyr data frames to normalized AIS records. */
export function createPelyrTranslator({ maxNames = MAX_NAMES } = {}) {
  const names = new Map();

  function rememberName(mmsi, name) {
    names.delete(mmsi);
    names.set(mmsi, name);
    if (names.size > maxNames) names.delete(names.keys().next().value);
  }

  /** @returns {{kind: 'position'|'static', record: import('./ais-record.js').AisRecord}|null} */
  return function translate(frame) {
    const data = frame?.data;
    if (frame?.type !== 'position' || !data) return null;
    const isStatic = data.msg_type === STATIC_TYPE;
    if (!isStatic && !POSITION_TYPES.has(data.msg_type)) return null;

    const ownName = typeof data.shipname === 'string' ? data.shipname.trim() : '';
    const record = buildAisRecord({
      mmsi: data.mmsi,
      imo: data.imo,
      name: ownName || (isStatic ? '' : names.get(Number(data.mmsi))),
      lat: data.lat,
      lon: data.lon,
      speed: data.sog,
      course: data.cog,
      heading: data.heading,
      shipType: data.shiptype,
      draught: data.draught,
      destination: data.destination,
      eta: data.eta,
      ts: typeof data.rx_ts === 'number' && Number.isFinite(data.rx_ts) ? data.rx_ts : Date.parse(data.rx_ts),
    });
    if (!record) return null;
    if (isStatic) {
      if (ownName) rememberName(record.mmsi, ownName);
      return { kind: 'static', record };
    }
    return record.lat === null || record.lon === null ? null : { kind: 'position', record };
  };
}

// Refusals that retrying cannot fix: the key, the account or the plan has to change.
// Reported with a 403 so the reconnect policy moves to its slow probe.
const REFUSED_CODES = new Set([
  'unauthorized', 'forbidden_scope', 'key_revoked', 'bbox_limit_reached', 'mmsi_limit_reached',
]);
const REFUSED_CLOSE_CODES = new Set([4001, 4002, 4011]);

function sanitizeErrorText(value, maxLen = 200) {
  let raw = '';
  if (typeof value === 'string') raw = value;
  else if (typeof value === 'number' || typeof value === 'boolean') raw = String(value);
  if (!raw) return '';
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}...` : cleaned;
}

/** Map an `error` frame to the detail the relay's failure recorder takes. */
export function pelyrErrorDetail(frame) {
  const code = sanitizeErrorText(frame?.code, 64) || 'error';
  return {
    message: `${code}: ${sanitizeErrorText(frame?.message)}`,
    statusCode: REFUSED_CODES.has(code) ? 403 : 0,
  };
}

/**
 * Map a close code to the same detail. 4012 is a redeploy: Pelyr asks clients to
 * come back after 5 to 30 random seconds.
 */
export function pelyrCloseDetail(code, random = Math.random) {
  return {
    statusCode: REFUSED_CLOSE_CODES.has(code) ? 403 : 0,
    reconnectAfterMs: code === 4012 ? 5_000 + Math.floor(random() * 25_000) : null,
  };
}
