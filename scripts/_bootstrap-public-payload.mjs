import { compactWildfireDashboardPayload } from './_wildfire-dashboard.mjs';
import { compactNaturalEventsDashboardPayload } from './_natural-events-dashboard.mjs';
import { normalizeSocialVelocity } from './_social-velocity.mjs';
import { capCommoditySparklines } from './_commodity-sparkline-dashboard.mjs';
import { applyGmxFreshness } from '../shared/gmx-open-interest.js';

export function stripXFeedRestrictedFields(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return value;
  const { pollState: _pollState, ...rest } = value;
  if (!Array.isArray(rest.items)) return rest;
  return {
    ...rest,
    items: rest.items.map((item) => {
      if (item == null || typeof item !== 'object' || Array.isArray(item)) return item;
      const { text: _text, ...itemRest } = item;
      return itemRest;
    }),
  };
}

export function restoreWildfireBootstrapMetadata(value, seed) {
  if (seed == null) return value;
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return value;
  return {
    ...value,
    fetchedAt: value.fetchedAt ?? seed?.fetchedAt ?? 0,
    dataAvailable: value.dataAvailable ?? Array.isArray(value.fireDetections),
  };
}

/** Same order as KIND_PRECEDENCE in scripts/seed-cyber-incidents.mjs. */
export const CYBER_KIND_PRECEDENCE = ['ransomware', 'breach', 'ddos', 'intrusion', 'other'];

/**
 * Cyber Incidents carries news-digest links, so an operator revocation
 * (SADD news:digest:revoked-urls:v1) must reach it at serve time like every
 * other digest reader. Drops revoked sources, any incident left without one,
 * and any named incident whose remaining reports no longer name its victim.
 */
export function withoutRevokedCyberSources(value, revoked) {
  if (revoked.size === 0 || value == null || !Array.isArray(value.incidents)) return value;
  const incidents = [];
  for (const incident of value.incidents) {
    const sources = Array.isArray(incident?.sources)
      ? incident.sources.filter(entry => typeof entry?.link !== 'string' || !revoked.has(entry.link))
      : [];
    if (sources.length === 0) continue;
    if (sources.length === incident.sources.length) {
      incidents.push(incident);
      continue;
    }
    // A named marker stays only while a report left names that victim; the
    // next seed run rebuilds the identity from the reports left.
    if (incident.victim && !sources.some(entry => entry?.victim === incident.victim)) continue;
    // A revoked report must not keep its attack type or report time: rebuild
    // both from the reports left, as the seeder does.
    const times = sources.map(entry => entry?.publishedAt).filter(Number.isFinite);
    const rank = kind => {
      const index = CYBER_KIND_PRECEDENCE.indexOf(kind);
      return index === -1 ? CYBER_KIND_PRECEDENCE.length - 1 : index;
    };
    const kind = CYBER_KIND_PRECEDENCE[Math.min(...sources.map(entry => rank(entry?.kind)))];
    incidents.push({
      ...incident,
      sources,
      kind,
      ...(times.length > 0 ? { firstReportedAt: Math.min(...times), lastReportedAt: Math.max(...times) } : {}),
    });
  }
  return { ...value, incidents };
}

// All bootstrap transports expose the same public payload shape.

export function sanitizeBootstrapValue(name, value) {
  if (name === 'socialVelocity' && value != null) return normalizeSocialVelocity(value);
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return value;
  if (name === 'forecasts') {
    const { enrichmentMeta: _internal, ...rest } = value;
    return rest;
  }
  if (name === 'xFeed') return stripXFeedRestrictedFields(value);
  if (name === 'wildfires') return compactWildfireDashboardPayload(value);
  if (name === 'naturalEvents') return compactNaturalEventsDashboardPayload(value);
  if (name === 'commodityQuotes') return capCommoditySparklines(value);
  // Re-check freshness at serve time: a retained Redis snapshot can outlive
  // the 15-minute share window, and its published `stale` flag would be frozen.
  if (name === 'gmxOpenInterest') return applyGmxFreshness(value);
  if (name === 'chokepoints' && Array.isArray(value.chokepoints)) {
    return { ...value, chokepoints: value.chokepoints.map(cp => cp?.transitSummary ? {
      ...cp,
      transitSummary: { ...cp.transitSummary, riskSummary: '', riskReportAction: '' },
    } : cp) };
  }
  return value;
}
