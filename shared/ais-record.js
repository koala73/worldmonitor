// The one vessel-report shape every AIS feed adapter produces and the relay
// consumes. Pure: no sockets, no timers, no env.

/**
 * @typedef {object} AisRecord
 * @property {number} mmsi
 * @property {number|null} imo
 * @property {string} name          '' when the frame carries none.
 * @property {number|null} lat      null on a static report.
 * @property {number|null} lon
 * @property {number} speed         Knots. 102.3 is AIS "not available".
 * @property {number} course        Degrees. 360 is AIS "not available".
 * @property {number} heading       Degrees. 511 is AIS "not available".
 * @property {number|null} shipType AIS ship type, null when the frame carries none.
 * @property {number|null} draught  Metres.
 * @property {string|null} destination
 * @property {string|null} eta      `MM-DDTHH:MM`, or `MM-DD` without a time. AIS carries no year.
 * @property {number|null} ts       When the provider received the report, epoch ms.
 */

// A missing motion value stays the AIS "not available" value. A null would later
// coerce to 0, which is a real heading (north) and a real speed (stopped).
const HEADING_UNAVAILABLE = 511;
const COURSE_UNAVAILABLE = 360;
const SPEED_UNAVAILABLE = 102.3;

const finiteOr = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
const positiveOrNull = (value) => (Number(value) > 0 ? Number(value) : null);

/** @returns {AisRecord|null} null when the MMSI is unusable. */
export function buildAisRecord(fields) {
  const mmsi = Number(fields.mmsi);
  if (!Number.isInteger(mmsi) || mmsi <= 0) return null;
  const shipType = fields.shipType == null ? Number.NaN : Number(fields.shipType);
  return {
    mmsi,
    imo: positiveOrNull(fields.imo),
    name: typeof fields.name === 'string' ? fields.name : '',
    lat: finiteOr(fields.lat, null),
    lon: finiteOr(fields.lon, null),
    speed: finiteOr(fields.speed, SPEED_UNAVAILABLE),
    course: finiteOr(fields.course, COURSE_UNAVAILABLE),
    heading: finiteOr(fields.heading, HEADING_UNAVAILABLE),
    // 0 is AIS "not available"; null lets the static-data cache supply the type.
    shipType: Number.isFinite(shipType) && shipType > 0 ? shipType : null,
    draught: positiveOrNull(fields.draught),
    destination: (typeof fields.destination === 'string' && fields.destination.trim()) || null,
    eta: fields.eta || null,
    ts: finiteOr(fields.ts, null),
  };
}
