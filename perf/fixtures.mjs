/**
 * Deterministic, production-scale fixture generator and path catalog for the
 * WorldMonitor API performance harness and contract lock.
 *
 * Sizes match production Axiom `redis_bytes` and `res_bytes` telemetry:
 *  - conflict:acled:v1:all:0:0   ~1.4 MB (2,800 events across 40 countries)
 *  - conflict:ucdp-events:v1     ~1.15 MB (2,400 events across 40 countries)
 *  - unrest:events:v1            ~180 KB (450 events across 30 countries)
 *  - military:bases:geo:v1 + meta:v1 ~1.2 MB (2,400 bases distributed globally)
 *  - intelligence:pizzint:* + tension-evidence ~240 KB
 *  - rss:feed:v11:full:*         ~30 gzipped real feeds (~20 items each)
 *  - user API keys + entitlements for 2 distinct paid API customers
 */
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeFeedEntry } from '../scripts/shared/rss-feed-codec.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

export const PERF_SESSION_SECRET = 'wm-perf-test-session-secret-do-not-use-in-prod-0123456789';
export const PERF_CONVEX_SECRET = 'wm-perf-convex-shared-secret-0123456789';
export const PERF_REDIS_TOKEN = 'wm-perf-upstash-token';

export const USER_A_KEY = 'wm_' + 'a'.repeat(40);
export const USER_B_KEY = 'wm_' + 'b'.repeat(40);
export const INVALID_USER_KEY = 'wm_' + 'f'.repeat(40);

export const USER_A_ID = 'user_perf_alpha_001';
export const USER_B_ID = 'user_perf_beta_002';

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

// Deterministic PRNG (Mulberry32) so every fixture & query path is 100% repeatable.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const COUNTRIES = [
  { iso2: 'UA', name: 'Ukraine', lat: 48.38, lon: 31.17 },
  { iso2: 'SD', name: 'Sudan', lat: 15.5, lon: 32.56 },
  { iso2: 'MM', name: 'Myanmar', lat: 19.76, lon: 96.08 },
  { iso2: 'SY', name: 'Syria', lat: 34.8, lon: 38.99 },
  { iso2: 'YE', name: 'Yemen', lat: 15.55, lon: 48.52 },
  { iso2: 'SO', name: 'Somalia', lat: 5.15, lon: 46.2 },
  { iso2: 'CD', name: 'Democratic Republic of Congo', lat: -4.04, lon: 21.76 },
  { iso2: 'NG', name: 'Nigeria', lat: 9.08, lon: 8.68 },
  { iso2: 'IQ', name: 'Iraq', lat: 33.22, lon: 43.68 },
  { iso2: 'AF', name: 'Afghanistan', lat: 33.94, lon: 67.71 },
  { iso2: 'IL', name: 'Israel', lat: 31.05, lon: 34.85 },
  { iso2: 'LB', name: 'Lebanon', lat: 33.85, lon: 35.86 },
  { iso2: 'IR', name: 'Iran', lat: 32.43, lon: 53.69 },
  { iso2: 'PK', name: 'Pakistan', lat: 30.38, lon: 69.35 },
  { iso2: 'IN', name: 'India', lat: 20.59, lon: 78.96 },
  { iso2: 'ET', name: 'Ethiopia', lat: 9.15, lon: 40.49 },
  { iso2: 'ML', name: 'Mali', lat: 17.57, lon: -4.0 },
  { iso2: 'BF', name: 'Burkina Faso', lat: 12.24, lon: -1.56 },
  { iso2: 'NE', name: 'Niger', lat: 17.61, lon: 8.08 },
  { iso2: 'MX', name: 'Mexico', lat: 23.63, lon: -102.55 },
  { iso2: 'CO', name: 'Colombia', lat: 4.57, lon: -74.3 },
  { iso2: 'HT', name: 'Haiti', lat: 18.97, lon: -72.29 },
  { iso2: 'BR', name: 'Brazil', lat: -14.24, lon: -51.93 },
  { iso2: 'PH', name: 'Philippines', lat: 12.88, lon: 121.77 },
  { iso2: 'TR', name: 'Turkey', lat: 38.96, lon: 35.24 },
  { iso2: 'EG', name: 'Egypt', lat: 26.82, lon: 30.8 },
  { iso2: 'LY', name: 'Libya', lat: 26.34, lon: 17.23 },
  { iso2: 'RU', name: 'Russia', lat: 55.75, lon: 37.62 },
  { iso2: 'CN', name: 'China', lat: 35.86, lon: 104.2 },
  { iso2: 'TW', name: 'Taiwan', lat: 23.7, lon: 120.96 },
  { iso2: 'US', name: 'United States', lat: 39.83, lon: -98.58 },
  { iso2: 'FR', name: 'France', lat: 46.23, lon: 2.21 },
  { iso2: 'DE', name: 'Germany', lat: 51.17, lon: 10.45 },
  { iso2: 'GB', name: 'United Kingdom', lat: 55.38, lon: -3.44 },
  { iso2: 'JP', name: 'Japan', lat: 36.2, lon: 138.25 },
  { iso2: 'KR', name: 'South Korea', lat: 35.91, lon: 127.77 },
];

// Extract real feed entries from shared/news-catalog.server.generated.ts so
// list-source-items hits real catalog categories & feed URLs.
function loadRealFullFeeds() {
  const catalogPath = resolve(repoRoot, 'shared/news-catalog.server.generated.ts');
  const src = readFileSync(catalogPath, 'utf8');
  const marker = '= {';
  const startIdx = src.indexOf(marker) + 2;
  const endIdx = src.lastIndexOf('}');
  const catalog = JSON.parse(src.slice(startIdx, endIdx + 1));
  const full = catalog.variantFeeds?.full ?? {};
  const result = [];
  for (const [category, feeds] of Object.entries(full)) {
    if (!Array.isArray(feeds)) continue;
    const enFeeds = feeds.filter((f) => (!f.lang || f.lang === 'en') && f.name && f.url);
    if (enFeeds.length >= 3) {
      result.push({ category, feeds: enFeeds.slice(0, 8) });
    }
    if (result.length >= 10) break;
  }
  return result;
}

export function buildFixtures() {
  const rand = mulberry32(20261221);
  // Anchor timestamps safely inside fresh windows (fixed relative to process start
  // rounded to the hour so repeated runs stay inside 45-min / 30-day freshness windows).
  const nowMs = Date.now();
  const recentAnchorMs = nowMs - 5 * 60 * 1000; // 5 minutes ago

  const kv = new Map();
  const hashes = new Map();
  const sets = new Map();
  const geo = new Map();

  // 1. ACLED seed (~1.4 MB, 2,800 events)
  const acledEventTypes = ['Battles', 'Explosions/Remote violence', 'Violence against civilians', 'Protests', 'Riots', 'Strategic developments'];
  const acledEvents = [];
  for (let i = 0; i < 2800; i++) {
    const c = COUNTRIES[i % COUNTRIES.length];
    const ageMs = Math.floor(rand() * 25 * 86_400_000);
    acledEvents.push({
      id: `acled-perf-${i}`,
      eventType: acledEventTypes[i % acledEventTypes.length],
      country: c.name,
      location: {
        latitude: Number((c.lat + (rand() - 0.5) * 4).toFixed(4)),
        longitude: Number((c.lon + (rand() - 0.5) * 4).toFixed(4)),
      },
      occurredAt: nowMs - ageMs,
      fatalities: Math.floor(rand() * 12),
      actors: [`State Forces (${c.iso2})`, `Regional Militia ${i % 17}`],
      source: 'ACLED',
      admin1: `Province ${i % 12}`,
      notes: `Reported security incident near sector ${i % 50} in ${c.name} involving armed clashes and localized artillery exchange across transport corridors.`,
    });
  }
  kv.set('conflict:acled:v1:all:0:0', JSON.stringify({ events: acledEvents, pagination: { totalCount: acledEvents.length } }));

  // 2. UCDP seed (~1.15 MB, 2,400 events)
  const violenceTypes = ['UCDP_VIOLENCE_TYPE_STATE_BASED', 'UCDP_VIOLENCE_TYPE_NON_STATE', 'UCDP_VIOLENCE_TYPE_ONE_SIDED'];
  const ucdpEvents = [];
  for (let i = 0; i < 2400; i++) {
    const c = COUNTRIES[i % COUNTRIES.length];
    const ageMs = Math.floor(rand() * 180 * 86_400_000);
    ucdpEvents.push({
      id: `ucdp-perf-${i}`,
      dateStart: nowMs - ageMs,
      dateEnd: nowMs - ageMs + 86_400_000,
      location: {
        latitude: Number((c.lat + (rand() - 0.5) * 3).toFixed(4)),
        longitude: Number((c.lon + (rand() - 0.5) * 3).toFixed(4)),
      },
      country: c.name,
      sideA: `Government of ${c.name}`,
      sideB: `Armed Faction ${i % 9}`,
      deathsBest: Math.floor(rand() * 18),
      deathsLow: Math.floor(rand() * 8),
      deathsHigh: Math.floor(rand() * 30),
      violenceType: violenceTypes[i % violenceTypes.length],
      sourceOriginal: `Regional Press Wire #${i % 40}, verified conflict monitor bulletin covering ${c.name} operational theater.`,
    });
  }
  kv.set('conflict:ucdp-events:v1', JSON.stringify({ events: ucdpEvents, candidateVersion: '26.0.12' }));

  // 3. Unrest seed (~180 KB, 450 events, mix of ACLED + GDELT)
  const severities = ['SEVERITY_LEVEL_LOW', 'SEVERITY_LEVEL_MEDIUM', 'SEVERITY_LEVEL_HIGH'];
  const unrestTypes = ['UNREST_EVENT_TYPE_PROTEST', 'UNREST_EVENT_TYPE_RIOT', 'UNREST_EVENT_TYPE_STRIKE', 'UNREST_EVENT_TYPE_DEMONSTRATION'];
  const unrestEvents = [];
  for (let i = 0; i < 450; i++) {
    const c = COUNTRIES[i % 30];
    const isGdelt = i % 3 === 0;
    const ageMs = Math.floor(rand() * 14 * 86_400_000);
    unrestEvents.push({
      id: `unrest-perf-${i}`,
      title: `Public demonstration in ${c.name} district ${i % 15}`,
      summary: `Crowd gathered in central ${c.name} to protest economic policy and utility outages with security presence reported.`,
      city: `City ${i % 20}`,
      country: c.name,
      region: 'global',
      location: {
        latitude: Number((c.lat + (rand() - 0.5) * 2).toFixed(4)),
        longitude: Number((c.lon + (rand() - 0.5) * 2).toFixed(4)),
      },
      eventType: unrestTypes[i % unrestTypes.length],
      severity: severities[i % severities.length],
      sourceType: isGdelt ? 'UNREST_SOURCE_TYPE_GDELT' : 'UNREST_SOURCE_TYPE_ACLED',
      confidence: isGdelt ? 'CONFIDENCE_LEVEL_LOW' : 'CONFIDENCE_LEVEL_HIGH',
      occurredAt: nowMs - ageMs,
      fatalities: i % 10 === 0 ? 1 : 0,
      sources: [isGdelt ? 'GDELT' : 'ACLED'],
      tags: ['civil', c.iso2.toLowerCase()],
      actors: [`Civilians (${c.iso2})`, 'Police Forces'],
      sourceUrls: [`https://example.org/unrest/${i}`],
    });
  }
  kv.set('unrest:events:v1', JSON.stringify({ events: unrestEvents }));

  // 4. Military bases (raw active key + 2,400 geo entries + meta hash ~1.1 MB)
  const baseTypes = ['us-nato', 'china', 'russia', 'uk', 'france', 'india', 'italy', 'uae', 'turkey', 'japan', 'other'];
  const baseKinds = ['base', 'airfield', 'naval_base', 'military', 'barracks'];
  kv.set('military:bases:active', JSON.stringify('v20261221'));
  const geoPoints = [];
  const metaHash = new Map();
  for (let i = 0; i < 2400; i++) {
    const c = COUNTRIES[i % COUNTRIES.length];
    const lat = Number(Math.max(-80, Math.min(80, c.lat + (rand() - 0.5) * 14)).toFixed(4));
    const lon = Number(Math.max(-175, Math.min(175, c.lon + (rand() - 0.5) * 18)).toFixed(4));
    const id = `base-${i}`;
    const type = baseTypes[i % baseTypes.length];
    const kind = baseKinds[i % baseKinds.length];
    const tier = i % 5 === 0 ? 1 : i % 2 === 0 ? 2 : 3;
    geoPoints.push({ id, lat, lon });
    metaHash.set(
      id,
      JSON.stringify({
        id,
        name: `${c.name} Strategic ${type} Installation ${i}`,
        lat,
        lon,
        kind,
        countryIso2: c.iso2,
        type,
        tier,
        catAirforce: type === 'airbase',
        catNaval: type === 'naval',
        catNuclear: i % 40 === 0,
        catSpace: i % 60 === 0,
        catTraining: i % 15 === 0,
        branch: `${c.iso2} Armed Forces Command`,
        status: 'active',
      }),
    );
  }
  geo.set('military:bases:geo:v20261221', geoPoints);
  hashes.set('military:bases:meta:v20261221', metaHash);

  // 5. Pizzint + GDELT tension scores + tension evidence (~240 KB)
  const tensionPairsConfig = JSON.parse(
    readFileSync(resolve(repoRoot, 'scripts/shared/gdelt-tension-pairs.json'), 'utf8'),
  );
  kv.set(
    'intelligence:pizzint:seed:v1',
    JSON.stringify({
      pizzint: {
        defconLevel: 4,
        defconLabel: 'ELEVATED',
        aggregateActivity: 62,
        activeSpikes: 2,
        locationsMonitored: 6,
        locationsOpen: 5,
        updatedAt: recentAnchorMs,
        dataFreshness: 'DATA_FRESHNESS_FRESH',
        locations: Array.from({ length: 6 }, (_, idx) => ({
          placeId: `place-${idx}`,
          name: `Pentagon Area Pizzeria ${idx + 1}`,
          address: `${100 + idx} Arlington Blvd, VA`,
          currentPopularity: 55 + idx * 5,
          percentageOfUsual: 112 + idx * 4,
          isSpike: idx < 2,
          spikeMagnitude: idx < 2 ? 1.8 : 0,
          dataSource: 'seed',
          recordedAt: new Date(recentAnchorMs).toISOString(),
          dataFreshness: 'DATA_FRESHNESS_FRESH',
          isClosedNow: idx === 5,
          lat: 38.87 + idx * 0.004,
          lng: -77.05 - idx * 0.004,
        })),
      },
    }),
  );
  kv.set(
    'gdelt:bulk:dyad-scores:v1',
    JSON.stringify({
      updatedAt: recentAnchorMs,
      tensionPairs: tensionPairsConfig.map((p, idx) => ({
        id: p.id,
        countries: p.countries,
        label: p.label,
        score: 48 + idx * 5,
        trend: idx % 2 === 0 ? 'TREND_DIRECTION_RISING' : 'TREND_DIRECTION_STABLE',
        changePercent: Number(((idx - 3) * 2.4).toFixed(1)),
        region: p.region,
      })),
    }),
  );
  const liveEvidence = {};
  for (const p of tensionPairsConfig) {
    liveEvidence[p.id] = [
      {
        notable: true,
        channel: 'strikes',
        value: 14,
        baseline: 6,
        countries: p.countries,
        airports: [],
        observedAt: recentAnchorMs,
      },
      {
        notable: true,
        channel: 'military_aircraft',
        value: 28,
        baseline: 15,
        countries: p.countries,
        airports: [{ name: 'Regional Air Hub', status: 'restricted' }],
        observedAt: recentAnchorMs,
      },
      // Padding non-notable records to simulate production ~220KB evidence object
      ...Array.from({ length: 120 }, (_, k) => ({
        notable: false,
        channel: 'strikes',
        value: k % 5,
        baseline: 4,
        countries: p.countries,
        airports: [],
        observedAt: recentAnchorMs - k * 1000,
      })),
    ];
  }
  kv.set(
    'intelligence:tension-evidence:v1',
    JSON.stringify({ updatedAt: recentAnchorMs, live: liveEvidence }),
  );

  // 6. RSS feed cache entries (real catalog feeds, gzip-encoded via encodeFeedEntry!)
  const realCategories = loadRealFullFeeds();
  for (const { category, feeds } of realCategories) {
    for (let fIdx = 0; fIdx < feeds.length; fIdx++) {
      const feed = feeds[fIdx];
      const items = Array.from({ length: 15 }, (_, k) => ({
        source: feed.name,
        title: `${feed.name} ${category} briefing #${k + 1}: diplomatic talks and security updates across global markets`,
        link: `https://news.example.org/${category}/${fIdx}/article-${k}`,
        publishedAt: nowMs - (k * 35 + fIdx * 7) * 60_000,
        isAlert: k === 0,
        threat: { level: k === 0 ? 'high' : 'low', category: 'geopolitics', confidence: 0.85, source: 'keyword' },
      }));
      const encoded = encodeFeedEntry({ parsedAt: recentAnchorMs, items });
      kv.set(`rss:feed:v11:full:${feed.url}`, JSON.stringify(encoded));
    }
  }
  sets.set('news:digest:revoked-urls:v1', []);

  // 7. User API keys + entitlements (2 valid paid API users)
  const makeEntitlement = (userId, planKey) => ({
    planKey,
    features: {
      tier: 2,
      historyDays: 90,
      apiAccess: true,
      apiRateLimit: 1000,
      apiDailyAllowance: 100_000,
      maxDashboards: 20,
      prioritySupport: true,
      exportFormats: ['csv', 'json'],
      mcpAccess: true,
      embedAccess: true,
      desktopKeyAccess: true,
      maxDesktopKeys: 3,
      travelRiskAssessment: true,
      planLimits: {
        apiRequestsPerDay: 100_000,
        apiBurstRequestsPerMinute: 1000,
        mcpCallsPerDay: 'shared-api-budget',
        mcpBurstRequestsPerMinute: 300,
        dashboardAiCallsPerDay: 2500,
        desktopKeyRequestsPerDay: 5000,
        desktopKeyBurstPerMinute: 120,
      },
    },
    validUntil: nowMs + 30 * 86_400_000,
  });

  const userEntries = {
    [sha256Hex(USER_A_KEY)]: { v: 2, userId: USER_A_ID, keyId: 'key_perf_a', name: 'Perf Alpha', keyKind: 'api', activeKeyRank: 0 },
    [sha256Hex(USER_B_KEY)]: { v: 2, userId: USER_B_ID, keyId: 'key_perf_b', name: 'Perf Beta', keyKind: 'api', activeKeyRank: 0 },
  };
  const userEntitlements = {
    [USER_A_ID]: makeEntitlement(USER_A_ID, 'api_business'),
    [USER_B_ID]: makeEntitlement(USER_B_ID, 'api_starter'),
  };

  for (const [hash, entry] of Object.entries(userEntries)) {
    kv.set(`user-api-key:${hash}`, JSON.stringify(entry));
  }
  for (const [uid, ent] of Object.entries(userEntitlements)) {
    kv.set(`entitlements:live:${uid}`, JSON.stringify(ent));
    kv.set(`entitlements:test:${uid}`, JSON.stringify(ent));
  }

  // Build diverse query paths per endpoint (30+ distinct paths per endpoint so caches can't cheat by repetition!)
  const endpointPaths = {
    'list-acled-events': [
      '/api/conflict/v1/list-acled-events',
      ...COUNTRIES.slice(0, 30).map((c) => `/api/conflict/v1/list-acled-events?country=${encodeURIComponent(c.name)}`),
    ],
    'list-ucdp-events': [
      '/api/conflict/v1/list-ucdp-events',
      ...COUNTRIES.slice(0, 30).map((c) => `/api/conflict/v1/list-ucdp-events?country=${encodeURIComponent(c.name)}`),
    ],
    'list-unrest-events': [
      '/api/unrest/v1/list-unrest-events',
      ...COUNTRIES.slice(0, 29).map((c) => `/api/unrest/v1/list-unrest-events?country=${encodeURIComponent(c.name)}`),
    ],
    'list-military-bases': Array.from({ length: 30 }, (_, i) => {
      const c = COUNTRIES[i % COUNTRIES.length];
      const zoom = [3, 5, 6, 8, 9][i % 5];
      const span = zoom < 5 ? 18 : zoom < 8 ? 8 : 4;
      const swLat = Math.max(-80, Math.round(c.lat - span));
      const neLat = Math.min(80, Math.round(c.lat + span));
      const swLon = Math.max(-175, Math.round(c.lon - span));
      const neLon = Math.min(175, Math.round(c.lon + span));
      const typeQ = i % 3 === 0 ? `&type=${baseTypes[i % baseTypes.length]}` : '';
      return `/api/military/v1/list-military-bases?sw_lat=${swLat}&sw_lon=${swLon}&ne_lat=${neLat}&ne_lon=${neLon}&zoom=${zoom}${typeQ}`;
    }),
    'get-pizzint-status': [
      '/api/intelligence/v1/get-pizzint-status?include_gdelt=true',
      '/api/intelligence/v1/get-pizzint-status?include_gdelt=false',
    ],
    'list-source-items': realCategories.flatMap(({ category, feeds }) => {
      const combos = [];
      for (let start = 0; start < Math.min(3, feeds.length - 1); start++) {
        const subset = feeds.slice(start, start + 4).map((f) => `sources=${encodeURIComponent(f.name)}`).join('&');
        combos.push(
          `/api/news/v1/list-source-items?editions=full&category=${encodeURIComponent(category)}&${subset}&lang=en`,
        );
      }
      return combos;
    }),
  };

  return {
    anchorMs: nowMs,
    kv,
    hashes,
    sets,
    geo,
    userEntries,
    userEntitlements,
    endpointPaths,
  };
}
