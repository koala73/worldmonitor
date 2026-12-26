// Adapter for the Pelyr AIS stream (wss://stream.pelyr.com/v1/stream).
//
// The relay's ingest path reads aisstream.io's message shape. Pelyr sends the same
// facts in a different envelope, so this module translates one into the other and
// the relay keeps a single ingest path. Pure: no sockets, no timers, no env, so
// tests/pelyr-feed.test.mjs covers it offline.
//
// Protocol reference: https://dashboard.pelyr.com/en/docs/stream/protocol

export const PELYR_STREAM_URL = 'wss://stream.pelyr.com/v1/stream';

// Class A positions plus Class A static data: the same two message families the
// relay requests from aisstream.io, so vessel and density counts keep one meaning
// across a provider change. Class B (18, 19, 24) was never counted. Some Pelyr
// sources label every position type 1, so a few Class B ships can still arrive.
const POSITION_TYPES = new Set([1, 2, 3]);
const STATIC_TYPE = 5;

// AIS "not available" values. aisstream.io forwards them as received; Pelyr maps
// them to null. A null would later coerce to 0, a real heading (north) and a real
// speed (stopped), so the raw AIS value is restored.
const HEADING_UNAVAILABLE = 511;
const COURSE_UNAVAILABLE = 360;
const SPEED_UNAVAILABLE = 102.3;

// Position frames carry no name, and there is no per-vessel state on the server,
// so names are kept from static frames. Bounded: oldest-written names go first.
const MAX_NAMES = 100_000;

/**
 * One worldwide subscription. Static frames carry no coordinates and can never
 * match a bounding box, so names and ship types need the box-free form, which
 * requires a plan without an area limit (Horizon or above).
 *
 * @param {Array<{west: number, south: number, east: number, north: number}>} [bbox]
 *   Restrict to boxes (area-limited plans). No static data arrives in this form.
 */
export function buildPelyrSubscription(bbox) {
  const scoped = Array.isArray(bbox) && bbox.length > 0;
  return {
    type: 'subscribe',
    id: 'world',
    msg_types: [...POSITION_TYPES, STATIC_TYPE],
    fields: 'full',
    ...(scoped ? { bbox } : { include_positionless: true }),
  };
}

const orUnavailable = (value, unavailable) => (Number.isFinite(value) ? value : unavailable);

/** Build a stateful translator from Pelyr data frames to aisstream.io messages. */
export function createPelyrTranslator({ maxNames = MAX_NAMES } = {}) {
  const names = new Map();

  function rememberName(mmsi, name) {
    names.delete(mmsi);
    names.set(mmsi, name);
    if (names.size > maxNames) names.delete(names.keys().next().value);
  }

  /** @returns {object|null} An aisstream.io message, or null when not usable. */
  return function translate(frame) {
    const data = frame?.data;
    if (frame?.type !== 'position' || !data) return null;
    const mmsi = Number(data.mmsi);
    if (!Number.isInteger(mmsi) || mmsi <= 0) return null;

    if (data.msg_type === STATIC_TYPE) {
      const name = typeof data.shipname === 'string' ? data.shipname.trim() : '';
      if (name) rememberName(mmsi, name);
      return {
        MessageType: 'ShipStaticData',
        MetaData: { MMSI: mmsi, ShipName: name },
        Message: { ShipStaticData: { UserID: mmsi, Type: data.shiptype, Name: name } },
      };
    }

    if (!POSITION_TYPES.has(data.msg_type)) return null;
    if (!Number.isFinite(data.lat) || !Number.isFinite(data.lon)) return null;
    return {
      MessageType: 'PositionReport',
      MetaData: { MMSI: mmsi, ShipName: names.get(mmsi) || '', latitude: data.lat, longitude: data.lon },
      Message: {
        PositionReport: {
          Latitude: data.lat,
          Longitude: data.lon,
          TrueHeading: orUnavailable(data.heading, HEADING_UNAVAILABLE),
          Sog: orUnavailable(data.sog, SPEED_UNAVAILABLE),
          Cog: orUnavailable(data.cog, COURSE_UNAVAILABLE),
        },
      },
    };
  };
}

// Refusals that retrying cannot fix: the key, the account or the plan has to change.
// Reported with a 403 so the reconnect policy moves to its slow probe.
const REFUSED_CODES = new Set([
  'unauthorized', 'forbidden_scope', 'key_revoked', 'bbox_limit_reached', 'mmsi_limit_reached',
]);
const REFUSED_CLOSE_CODES = new Set([4001, 4002, 4011]);

/** Map an `error` frame to the detail the relay's failure recorder takes. */
export function pelyrErrorDetail(frame) {
  const code = String(frame?.code || 'error');
  return {
    message: `${code}: ${String(frame?.message || '')}`,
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
