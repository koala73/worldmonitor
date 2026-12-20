'use strict';

/**
 * Horizontal Intelligence Beat classifier for digest stories and realtime relay events.
 *
 * Canonical beat IDs mirror `shared/beats.ts`:
 *   energy | shipping | commodities | conflict | cyber | macro
 *
 * Pure, deterministic classification used by:
 *   - `scripts/lib/brief-compose.mjs` (digest story beat bias inside severity lanes)
 *   - `scripts/notification-relay.cjs` (realtime beat-scope matching)
 */

const BEAT_ID_SET = new Set([
  'energy',
  'shipping',
  'commodities',
  'conflict',
  'cyber',
  'macro',
]);

const CATEGORY_TO_BEATS = Object.assign(Object.create(null), {
  energy: ['energy'],
  oil: ['energy'],
  gas: ['energy'],
  power: ['energy'],
  maritime: ['shipping'],
  shipping: ['shipping'],
  chokepoint: ['shipping'],
  chokepoints: ['shipping'],
  ports: ['shipping'],
  commodities: ['commodities'],
  supply_chain: ['commodities'],
  'supply-chain': ['commodities'],
  trade: ['commodities'],
  agriculture: ['commodities'],
  mining: ['commodities'],
  metals: ['commodities'],
  conflict: ['conflict'],
  military: ['conflict'],
  war: ['conflict'],
  security: ['conflict'],
  defense: ['conflict'],
  defence: ['conflict'],
  airspace: ['conflict'],
  terrorism: ['conflict'],
  nuclear: ['conflict', 'energy'],
  sanctions: ['conflict'],
  cyber: ['cyber'],
  cybersecurity: ['cyber'],
  telecom: ['cyber'],
  economy: ['macro'],
  economic: ['macro'],
  markets: ['macro'],
  macro: ['macro'],
  finance: ['macro'],
  central_bank: ['macro'],
  fx: ['macro'],
  rates: ['macro'],
});

const BEAT_KEYWORD_PATTERNS = {
  energy: /\b(crude oil|oil price|oil supply|oil export|oil production|brent|wti|opec\+?|lng|natural gas|gas pipeline|oil pipeline|pipeline outage|refinery|power grid|grid outage|blackout|strategic petroleum reserve|uranium|nuclear plant|energy disruption)\b/i,
  shipping: /\b(strait of hormuz|bab el-mandeb|suez canal|panama canal|strait of malacca|red sea|oil tanker|lng tanker|tanker|container ship|cargo ship|maritime|chokepoint|port congestion|port disruption|ukmto|shipping lane|freight rate|merchant vessel|vessel attack)\b/i,
  commodities: /\b(copper|lithium|cobalt|rare earth|critical mineral|wheat export|grain corridor|fertilizer|supply chain|export ban|trade tariff|import tariff|tariffs on|iron ore|aluminum|aluminium|nickel|potash|food price|commodity price|physical premium|semiconductor shortage)\b/i,
  conflict: /\b(airstrike|air strike|ballistic missile|cruise missile|missile strike|missile attack|missile launch|drone strike|artillery|ceasefire|incursion|notam|airspace closed|airspace closure|military surge|troop deployment|sanctions package|new sanctions|sanctions imposed|warship|frontline|shelling|armed clash|escalat\w* conflict)\b/i,
  cyber: /\b(ransomware|cyberattack|cyber attack|zero-day|0-day|cve-\d{4}-\d+|subsea cable|undersea cable|bgp hijack|bgp outage|internet outage|ddos|data breach|critical infrastructure hack|cloud outage|state-sponsored hack|apt\d+)\b/i,
  macro: /\b(federal reserve|fed rate|european central bank|ecb rate|bank of japan|interest rate|rate hike|rate cut|inflation|cpi inflation|core cpi|sovereign debt|bond yield|treasury yield|currency crisis|devaluation|imf bailout|imf loan|recession|gdp contraction|gdp growth|central bank|capital flight|fx reserves)\b/i,
};

const EVENT_TYPE_TO_BEATS = Object.assign(Object.create(null), {
  shipping_stress: ['shipping'],
  chokepoint_disruption: ['shipping'],
  cyber_threat: ['cyber'],
  conflict_escalation: ['conflict'],
  oref_siren: ['conflict'],
  military_surge: ['conflict'],
  notam_closure: ['conflict'],
  aviation_closure: ['conflict'],
  aviation_traffic_collapse: ['conflict'],
});

const KEYWORD_CLASSIFIED_EVENT_TYPES = new Set([
  'rss_alert',
  'keyword_spike',
  'hotspot_escalation',
  'intelligence_finding',
  'market_alert',
]);

function normalizeBeatId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return BEAT_ID_SET.has(trimmed) ? trimmed : null;
}

/**
 * Classify a digest story (or news-like payload) into zero or more canonical beat IDs.
 *
 * @param {{ category?: unknown, primaryTitle?: unknown, title?: unknown, description?: unknown, summary?: unknown, body?: unknown }} story
 * @returns {string[]}
 */
function classifyStoryBeats(story) {
  if (!story || typeof story !== 'object') return [];
  const matched = new Set();

  if (typeof story.category === 'string') {
    const cat = story.category.trim().toLowerCase();
    const catBeats = CATEGORY_TO_BEATS[cat];
    if (catBeats) {
      for (const b of catBeats) matched.add(b);
    }
  }

  const textParts = [];
  for (const field of [story.primaryTitle, story.title, story.description, story.summary, story.body]) {
    if (typeof field === 'string' && field.trim().length > 0) {
      textParts.push(field.trim());
    }
  }
  if (textParts.length > 0) {
    const haystack = textParts.join(' ');
    for (const [beatId, re] of Object.entries(BEAT_KEYWORD_PATTERNS)) {
      if (re.test(haystack)) matched.add(beatId);
    }
  }

  return [...matched];
}

/**
 * Classify a realtime notification-relay event into zero or more canonical beat IDs.
 *
 * @param {{ eventType?: unknown, payload?: Record<string, unknown> }} event
 * @returns {string[]}
 */
function classifyEventBeats(event) {
  if (!event || typeof event !== 'object') return [];
  const matched = new Set();

  const eventType = typeof event.eventType === 'string' ? event.eventType.trim() : '';
  const mapped = EVENT_TYPE_TO_BEATS[eventType];
  if (mapped) {
    for (const b of mapped) matched.add(b);
  }

  const payload = event.payload && typeof event.payload === 'object' ? event.payload : null;
  if (payload) {
    // Allow publishers to explicitly tag payload.beat or payload.beats in future PRs.
    const explicit = Array.isArray(payload.beats)
      ? payload.beats
      : typeof payload.beat === 'string'
        ? [payload.beat]
        : [];
    for (const raw of explicit) {
      const id = normalizeBeatId(raw);
      if (id) matched.add(id);
    }

    // Only run keyword/category classification on explicit news, finding, and
    // market_alert event types (never fall through on unknown event types).
    if (KEYWORD_CLASSIFIED_EVENT_TYPES.has(eventType)) {
      const textBeats = classifyStoryBeats({
        category: payload.category,
        title: payload.title,
        description: payload.description,
        summary: payload.summary,
        body: payload.body,
      });
      for (const b of textBeats) matched.add(b);
    }
  }

  return [...matched];
}

/**
 * Whether a realtime event matches any of a user's followed beats.
 *
 * @param {{ eventType?: unknown, payload?: Record<string, unknown> }} event
 * @param {unknown} followedBeats
 * @returns {boolean}
 */
function eventMatchesBeatScope(event, followedBeats) {
  if (!Array.isArray(followedBeats) || followedBeats.length === 0) return false;
  const userBeats = new Set();
  for (const raw of followedBeats) {
    const id = normalizeBeatId(raw);
    if (id) userBeats.add(id);
  }
  if (userBeats.size === 0) return false;
  const eventBeats = classifyEventBeats(event);
  return eventBeats.some((b) => userBeats.has(b));
}

module.exports = {
  BEAT_ID_SET,
  normalizeBeatId,
  classifyStoryBeats,
  classifyEventBeats,
  eventMatchesBeatScope,
};
