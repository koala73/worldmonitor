/**
 * Chokepoints where an AIS feed receives no ships.
 *
 * Lives in `shared/` because the AIS relay needs it too: the relay drops its
 * congestion reading at these chokepoints, so every reader of its disruptions
 * (the vessel snapshot RPC, the military CII seeder) gets the same answer as
 * chokepoint status and the map notice. shared/ais-source-notices.ts re-exports
 * it for the app.
 *
 * Keyed by the chokepoint ids of
 * server/worldmonitor/supply-chain/v1/get-chokepoint-status.ts. A coverage test
 * of the Pelyr feed found no vessels in these three. Update this table when a
 * provider's coverage changes.
 */
export const AIS_COVERAGE_GAPS = Object.freeze({
  hormuz_strait: Object.freeze(['pelyr']),
  suez: Object.freeze(['pelyr']),
  bab_el_mandeb: Object.freeze(['pelyr']),
});

/**
 * The relay names its chokepoint boxes differently (scripts/ais-relay.cjs
 * CHOKEPOINTS). Its congestion disruptions carry these names.
 */
export const RELAY_CHOKEPOINT_IDS = Object.freeze({
  'Strait of Hormuz': 'hormuz_strait',
  'Suez Canal': 'suez',
  'Bab el-Mandeb Strait': 'bab_el_mandeb',
});

/**
 * True when every active feed is known to receive no ships at this chokepoint.
 * An empty source list proves nothing, so it reports coverage.
 */
export function lacksAisCoverage(chokepointId, sources) {
  if (!Object.prototype.hasOwnProperty.call(AIS_COVERAGE_GAPS, chokepointId)) return false;
  const gaps = AIS_COVERAGE_GAPS[chokepointId];
  const active = (sources ?? []).filter(Boolean);
  if (!gaps || active.length === 0) return false;
  return active.every((source) => gaps.includes(source));
}

/**
 * True when the relay chokepoint with this name lies where no active feed
 * receives ships. Its box can still catch ships near the strait, such as those
 * anchored off Dubai and Fujairah for Hormuz, so a count there is not a count
 * of the strait.
 */
export function relayChokepointLacksAisCoverage(name, sources) {
  if (!Object.prototype.hasOwnProperty.call(RELAY_CHOKEPOINT_IDS, name)) return false;
  const id = RELAY_CHOKEPOINT_IDS[name];
  return id ? lacksAisCoverage(id, sources) : false;
}
