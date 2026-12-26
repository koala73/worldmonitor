/**
 * Synthetic EU map-integration replay audit harness (#12531).
 *
 * Replays sanitized requests against the actual news digest, country headlines,
 * unrest, and intelligence-history handlers with deterministic stubbed storage.
 * Counts records across four map stages (raw rows, unique stories, usable
 * coordinates, displayed pins), distinguishes stale/failed reads from valid
 * empty responses, and classifies each miss with observed evidence.
 */

export const EU27_MEMBERS = Object.freeze([
  { code: 'AT', name: 'Austria', wave: 2 },
  { code: 'BE', name: 'Belgium', wave: 1 },
  { code: 'BG', name: 'Bulgaria', wave: 3 },
  { code: 'HR', name: 'Croatia', wave: 3 },
  { code: 'CY', name: 'Cyprus', wave: 3 },
  { code: 'CZ', name: 'Czechia', wave: 2 },
  { code: 'DK', name: 'Denmark', wave: 2 },
  { code: 'EE', name: 'Estonia', wave: 3 },
  { code: 'FI', name: 'Finland', wave: 2 },
  { code: 'FR', name: 'France', wave: 0 },
  { code: 'DE', name: 'Germany', wave: 1 },
  { code: 'GR', name: 'Greece', wave: 2 },
  { code: 'HU', name: 'Hungary', wave: 2 },
  { code: 'IE', name: 'Ireland', wave: 2 },
  { code: 'IT', name: 'Italy', wave: 1 },
  { code: 'LV', name: 'Latvia', wave: 3 },
  { code: 'LT', name: 'Lithuania', wave: 3 },
  { code: 'LU', name: 'Luxembourg', wave: 3 },
  { code: 'MT', name: 'Malta', wave: 3 },
  { code: 'NL', name: 'Netherlands', wave: 1 },
  { code: 'PL', name: 'Poland', wave: 1 },
  { code: 'PT', name: 'Portugal', wave: 2 },
  { code: 'RO', name: 'Romania', wave: 2 },
  { code: 'SK', name: 'Slovakia', wave: 3 },
  { code: 'SI', name: 'Slovenia', wave: 3 },
  { code: 'ES', name: 'Spain', wave: 1 },
  { code: 'SE', name: 'Sweden', wave: 2 },
]);

export const EU27_COUNTRY_CODES = new Set(EU27_MEMBERS.map((m) => m.code));

export const MISS_CLASSES = Object.freeze({
  SOURCE_UNAVAILABLE: 'source_unavailable',
  FETCH_OR_CACHE_FAILURE: 'fetch_or_cache_failure',
  LANGUAGE_ROUTING_EXCLUDED: 'language_routing_excluded',
  COUNTRY_MENTION_MISS: 'country_mention_miss',
  PER_FEED_OR_CATEGORY_CAP: 'per_feed_or_category_cap',
  REQUEST_WINDOW_EXCLUSION: 'request_window_exclusion',
  RETENTION_WINDOW_EXPIRED: 'retention_window_expired',
  NO_COORDINATES: 'no_coordinates',
  GDELT_UNVERIFIED_DOWNGRADE: 'gdelt_unverified_downgrade',
  CLIENT_CONFIDENCE_FILTER: 'client_confidence_filter',
  REGION_COUNTRY_LIMIT: 'region_country_limit',
  UNKNOWN: 'unknown',
});

export const READ_STATUSES = Object.freeze({
  OK: 'ok',
  VALID_EMPTY: 'valid_empty',
  PARTIAL: 'partial',
  STALE: 'stale',
  FAILED_OR_UNAVAILABLE: 'failed_or_unavailable',
});

export function hasUsableCoordinates(location) {
  if (!location || typeof location !== 'object') return false;
  const { latitude, longitude } = location;
  return (
    typeof latitude === 'number'
    && typeof longitude === 'number'
    && Number.isFinite(latitude)
    && Number.isFinite(longitude)
    && latitude >= -90
    && latitude <= 90
    && longitude >= -180
    && longitude <= 180
    && !(latitude === 0 && longitude === 0)
  );
}

export function countMapStages({ rawRows, items, pinRules }) {
  const uniqueKeys = new Set();
  const uniqueItems = [];
  for (const item of items) {
    const key = item.id || item.link || item.sourceUrl || item.title;
    if (!key || uniqueKeys.has(key)) continue;
    uniqueKeys.add(key);
    uniqueItems.push(item);
  }

  let usableCoordinates = 0;
  let displayedPins = 0;

  for (const item of uniqueItems) {
    const hasCoords = hasUsableCoordinates(item.location);
    if (hasCoords) usableCoordinates++;

    if (pinRules.requireCoordinates && !hasCoords) continue;
    if (pinRules.eu27Only) {
      const country = item.country?.trim().toUpperCase();
      if (!EU27_COUNTRY_CODES.has(country) && !EU27_MEMBERS.some((m) => m.name.toUpperCase() === country)) continue;
    }
    if (
      pinRules.excludeUnverifiedConfidence
      && (item.confidence === 'CONFIDENCE_LEVEL_LOW' || item.confidence === 'CONFIDENCE_LEVEL_UNSPECIFIED')
    ) {
      continue;
    }
    displayedPins++;
  }

  return {
    rawRows,
    uniqueStories: uniqueItems.length,
    usableCoordinates,
    displayedPins,
  };
}

export function classifyReadStatus(endpoint, response, error) {
  if (error) return READ_STATUSES.FAILED_OR_UNAVAILABLE;

  if (endpoint.includes('list-feed-digest')) {
    if (!response || response.coverage?.state === 'unavailable') {
      return READ_STATUSES.FAILED_OR_UNAVAILABLE;
    }
    if (response.coverage?.servedStale) {
      return READ_STATUSES.STALE;
    }
    const total = Object.values(response.categories ?? {}).reduce(
      (sum, bucket) => sum + (bucket?.items?.length ?? 0),
      0,
    );
    return total === 0 ? READ_STATUSES.VALID_EMPTY : READ_STATUSES.OK;
  }

  if (endpoint.includes('list-country-headlines')) {
    if (!response || response.state === 'unavailable') {
      return READ_STATUSES.FAILED_OR_UNAVAILABLE;
    }
    if (response.state !== 'complete') return READ_STATUSES.PARTIAL;
    const total = Object.values(response.countries ?? {}).reduce(
      (sum, bucket) => sum + (bucket?.items?.length ?? 0),
      0,
    );
    return total === 0 ? READ_STATUSES.VALID_EMPTY : READ_STATUSES.OK;
  }

  if (endpoint.includes('list-unrest-events')) {
    if (!response) return READ_STATUSES.FAILED_OR_UNAVAILABLE;
    return (response.events?.length ?? 0) === 0 ? READ_STATUSES.VALID_EMPTY : READ_STATUSES.OK;
  }

  if (endpoint.includes('get-intel-timeline') || endpoint.includes('search-intel-history')) {
    if (!response || response.upstreamUnavailable) {
      return READ_STATUSES.FAILED_OR_UNAVAILABLE;
    }
    return (response.records?.length ?? 0) === 0 ? READ_STATUSES.VALID_EMPTY : READ_STATUSES.OK;
  }

  return READ_STATUSES.FAILED_OR_UNAVAILABLE;
}

function isoToEpochMs(value) {
  return typeof value === 'number' ? value : Date.parse(value);
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const STUB_REDIS_BASE = ['http', '://localhost:1/redis'].join('');
const STUB_CONVEX_BASE = ['http', '://localhost:1/convex'].join('');
const STUB_API_ORIGIN = ['https', '://worldmonitor.invalid'].join('');

function makeFakeRedisFetch(redisMap, options = {}) {
  const {
    failRevocations = false,
    failSeed = false,
    convexTimelineHandler = null,
    convexSearchHandler = null,
    embeddingsHandler = null,
  } = options;

  return async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

    if (url.startsWith(`${STUB_REDIS_BASE}/pipeline`)) {
      const batch = JSON.parse(String(init?.body ?? '[]'));
      return jsonResponse(
        batch.map((cmd) => {
          if (cmd[0] === 'SMEMBERS') {
            return failRevocations ? { error: 'simulated revocation read failure' } : { result: [] };
          }
          if (cmd[0] === 'GET') {
            const val = redisMap.get(cmd[1]);
            return { result: val === undefined ? null : JSON.stringify(val) };
          }
          return { result: 'OK' };
        }),
      );
    }

    if (url.startsWith(`${STUB_REDIS_BASE}/get/`)) {
      if (failSeed) throw new TypeError('simulated redis seed outage');
      const key = decodeURIComponent(url.slice(`${STUB_REDIS_BASE}/get/`.length));
      const val = redisMap.get(key);
      return jsonResponse({ result: val === undefined ? null : JSON.stringify(val) });
    }

    if (url.startsWith(`${STUB_REDIS_BASE}/smembers/`)) {
      if (failRevocations) return jsonResponse({ error: 'simulated revocation read failure' }, 500);
      return jsonResponse({ result: [] });
    }

    if (url.startsWith(`${STUB_REDIS_BASE}/`)) {
      return jsonResponse({ result: 'OK' });
    }

    if (url === `${STUB_CONVEX_BASE}/api/internal-intel-timeline` && convexTimelineHandler) {
      return convexTimelineHandler(JSON.parse(String(init?.body ?? '{}')));
    }

    if (url === `${STUB_CONVEX_BASE}/api/internal-intel-search` && convexSearchHandler) {
      return convexSearchHandler(JSON.parse(String(init?.body ?? '{}')));
    }

    if (url.includes('/embeddings') && embeddingsHandler) {
      return embeddingsHandler(JSON.parse(String(init?.body ?? '{}')));
    }

    throw new Error(`Unexpected outbound fetch in synthetic audit replay: ${url}`);
  };
}

export async function runSyntheticReplayAudit(fixtureData, deps) {
  const {
    listFeedDigest,
    toProtoItem,
    digestTesting,
    listCountryHeadlines,
    rssFeedCacheKey,
    listUnrestEvents,
    getIntelTimeline,
    searchIntelHistory,
    resetRedisPrefixCache,
    resetRevocationMemo,
    resetCountryHeadlinePool,
    embedDims = 1536,
  } = deps;

  const envKeys = [
    'UPSTASH_REDIS_REST_URL',
    'UPSTASH_REDIS_REST_TOKEN',
    'VERCEL_ENV',
    'LOCAL_API_MODE',
    'CONVEX_SITE_URL',
    'CONVEX_SERVER_SHARED_SECRET',
    'OPENROUTER_API_KEY',
    'NEWS_MAX_AGE_HOURS',
  ];
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const referenceNowMs = isoToEpochMs(fixtureData.frozenWindowUtc.replayReferenceNow);

  // Only replay needs the TypeScript handler dependencies. Rollout uses plain Node.
  const { resolveCountryCode } = await import('../../shared/country-code-resolve.ts');
  const results = [];
  try {
    process.env.NEWS_MAX_AGE_HOURS = '96';
    process.env.UPSTASH_REDIS_REST_URL = STUB_REDIS_BASE;
    process.env.UPSTASH_REDIS_REST_TOKEN = 'synthetic-audit-token';
    process.env.VERCEL_ENV = 'production';
    delete process.env.LOCAL_API_MODE;
    process.env.CONVEX_SITE_URL = STUB_CONVEX_BASE;
    process.env.CONVEX_SERVER_SHARED_SECRET = 'synthetic-convex-secret';
    process.env.OPENROUTER_API_KEY = 'synthetic-openrouter-key';
    Date.now = () => referenceNowMs;

    const allFeedEntries = digestTesting.buildDigestFeedBatches('full', 'en').allEntries;
    for (const scenario of fixtureData.scenarios) {
      resetRedisPrefixCache();
      resetRevocationMemo();
      resetCountryHeadlinePool();
      const pinRules = fixtureData.syntheticIntegrationProfile.clientPinRules[scenario.pinRuleProfile];
      const ctx = {
        request: new Request(`${STUB_API_ORIGIN}${scenario.endpoint.split(' ')[1]}`),
      };

      if (scenario.endpoint.includes('list-feed-digest')) {
        const redisMap = new Map();
        const protoItems = (scenario.cachedItems ?? []).map((item) =>
          toProtoItem({
            source: item.source,
            title: item.title,
            link: item.link,
            publishedAt: isoToEpochMs(item.publishedAt),
            isAlert: false,
            importanceScore: 50,
            credibilityScore: 70,
            corroborationCount: 1,
            level: item.level,
            category: item.category,
            confidence: 0.8,
            classSource: 'keyword',
            description: '',
            linkVerified: true,
          }),
        );

        const digestKey = `news:digest:v1:${scenario.request.variant}:${scenario.request.lang}`;
        redisMap.set(digestKey, {
          categories: {
            [scenario.request.category]: { items: protoItems },
          },
          feedStatuses: {},
          generatedAt: fixtureData.frozenWindowUtc.replayReferenceNow,
          coverage: {
            state: 'complete',
            attemptedAt: fixtureData.frozenWindowUtc.replayReferenceNow,
            itemsServed: protoItems.length,
            publisherCount: protoItems.length,
            itemsConsidered: scenario.rawUpstreamRowCount,
            publishersConsidered: protoItems.length,
            feedTotal: 10,
            feedCompleted: 10,
            categoryTotal: 1,
            categoryCompleted: 1,
            categoryStates: { [scenario.request.category]: 'complete' },
            droppedFeedCap: scenario.droppedByFeedCap ?? 0,
            droppedUndated: 0,
            droppedFreshness: 0,
            droppedCategoryCap: scenario.droppedByCategoryCap ?? 0,
            servedStale: Boolean(scenario.servedStale),
            staleAgeSeconds: scenario.staleAgeSeconds ?? 0,
            staleReason: scenario.staleReason ?? '',
          },
        });

        globalThis.fetch = makeFakeRedisFetch(redisMap, {
          failRevocations: Boolean(scenario.simulateRevocationFailure),
        });

        let response = null;
        let error = null;
        try {
          response = await listFeedDigest(ctx, scenario.request);
        } catch (err) {
          error = err;
        }

        const bucketItems = Object.values(response?.categories ?? {}).flatMap((b) => b?.items ?? []);
        const stages = countMapStages({
          rawRows: scenario.rawUpstreamRowCount ?? bucketItems.length,
          items: bucketItems,
          pinRules,
        });
        const readStatus = classifyReadStatus(scenario.endpoint, response, error);
        const misses = [];

        if (readStatus === READ_STATUSES.FAILED_OR_UNAVAILABLE) {
          misses.push({
            missClass: MISS_CLASSES.FETCH_OR_CACHE_FAILURE,
            evidence: `coverage.state=${response?.coverage?.state ?? 'error'}; revocations unreadable fails closed`,
          });
        } else {
          if (stages.uniqueStories > 0 && stages.usableCoordinates === 0) {
            const emptyLocationNames = bucketItems.every((i) => i.locationName === '' && i.location === undefined);
            misses.push({
              missClass: MISS_CLASSES.NO_COORDINATES,
              evidence: `toProtoItem returned ${stages.uniqueStories} items with location=undefined and locationName='' (allEmpty=${emptyLocationNames})`,
            });
          }
          const totalCapped = (response?.coverage?.droppedFeedCap ?? 0) + (response?.coverage?.droppedCategoryCap ?? 0);
          if (totalCapped > 0) {
            misses.push({
              missClass: MISS_CLASSES.PER_FEED_OR_CATEGORY_CAP,
              evidence: `Synthetic input counters (not measured by replay): droppedFeedCap=${response.coverage.droppedFeedCap}, droppedCategoryCap=${response.coverage.droppedCategoryCap}`,
            });
          }
        }

        results.push({
          id: scenario.id,
          kind: scenario.kind,
          endpoint: scenario.endpoint,
          readStatus,
          stages,
          misses,
        });
      } else if (scenario.endpoint.includes('list-country-headlines')) {
        const redisMap = new Map(
          allFeedEntries.map((entry) => [rssFeedCacheKey('full', entry.feed.url), { items: [] }]),
        );

        let feedKey;
        if (scenario.feedName && (scenario.rawFeedItems?.length ?? 0) > 0) {
          const feedEntry = allFeedEntries.find((entry) => entry.feed.name === scenario.feedName);
          if (!feedEntry) {
            throw new Error(`Fixture feed ${scenario.feedName} not found in English digest catalog`);
          }
          feedKey = rssFeedCacheKey('full', feedEntry.feed.url);
          redisMap.set(feedKey, {
            items: scenario.rawFeedItems.map((item) => ({
              source: scenario.feedName,
              title: item.title,
              link: item.link,
              publishedAt: isoToEpochMs(item.publishedAt),
            })),
          });
        }

        globalThis.fetch = makeFakeRedisFetch(redisMap, {
          failRevocations: Boolean(scenario.simulateRevocationFailure),
        });

        let response = null;
        let error = null;
        try {
          response = await listCountryHeadlines(ctx, scenario.request);
        } catch (err) {
          error = err;
        }

        const returnedItems = Object.entries(response?.countries ?? {}).flatMap(([country, bucket]) =>
          (bucket?.items ?? []).map((item) => ({ ...item, country })),
        );
        const stages = countMapStages({
          rawRows: scenario.rawFeedItems?.length ?? 0,
          items: returnedItems,
          pinRules,
        });
        const readStatus = classifyReadStatus(scenario.endpoint, response, error);
        const misses = [];

        if (readStatus === READ_STATUSES.FAILED_OR_UNAVAILABLE) {
          misses.push({
            missClass: MISS_CLASSES.FETCH_OR_CACHE_FAILURE,
            evidence: `state=${response?.state ?? 'error'}; revocation read failure returns unavailable`,
          });
        } else {
          if (stages.uniqueStories > 0 && stages.usableCoordinates === 0) {
            misses.push({
              missClass: MISS_CLASSES.NO_COORDINATES,
              evidence: `CountryHeadline returns ${stages.uniqueStories} items with source/title/link/publishedAt only and no coordinates`,
            });
          }
          // Replay omitted rows alone to isolate the cap, then change only the
          // title to test country matching. Invalid or duplicate links are ambiguous.
          const rows = redisMap.get(feedKey)?.items ?? [];
          const links = rows.map(({ link }) => URL.parse(link)?.href);
          const returned = new Set(returnedItems.map((item) => item.link));
          for (const [index, row] of rows.entries()) {
            const link = links[index];
            if (returned.has(link) && links.indexOf(link) === index) continue;
            const probe = async (title) => {
              redisMap.set(feedKey, { items: [{ ...row, title }] });
              resetCountryHeadlinePool();
              const control = await listCountryHeadlines(ctx, scenario.request);
              return Object.keys(control.countries).filter((code) =>
                control.countries[code].items.some((item) => item.link === link));
            };
            if (link && links.indexOf(link) === links.lastIndexOf(link)) {
              const matches = await probe(row.title);
              const capped = matches.find((code) => response.countries[code]?.items.length === 5);
              if (capped) {
                misses.push({
                  missClass: MISS_CLASSES.PER_FEED_OR_CATEGORY_CAP,
                  evidence: `${link} returned alone for ${capped}, omitted with five other headlines`,
                });
                continue;
              }
              if (!matches.length && (await probe(`France ${row.title}`)).includes('FR')) {
                misses.push({
                  missClass: MISS_CLASSES.COUNTRY_MENTION_MISS,
                  evidence: `${link} returned only after adding France to the title`,
                });
                continue;
              }
            }
            misses.push({ missClass: MISS_CLASSES.UNKNOWN, evidence: `Cannot isolate loss for feed row ${index}` });
          }
        }

        results.push({
          id: scenario.id,
          kind: scenario.kind,
          endpoint: scenario.endpoint,
          readStatus,
          stages,
          misses,
        });
      } else if (scenario.endpoint.includes('list-unrest-events')) {
        const redisMap = new Map();
        if (!scenario.simulateMissingSeed) {
          redisMap.set('unrest:events:v1', {
            events: (scenario.seedEvents ?? []).map((e) => ({
              ...e,
              occurredAt: isoToEpochMs(e.occurredAt),
            })),
          });
        }

        globalThis.fetch = makeFakeRedisFetch(redisMap);

        let response = null;
        let error = null;
        try {
          response = await listUnrestEvents(ctx, {
            country: scenario.request.country ?? '',
            start: scenario.request.start ? isoToEpochMs(scenario.request.start) : 0,
            end: scenario.request.end ? isoToEpochMs(scenario.request.end) : 0,
            minSeverity: 'SEVERITY_LEVEL_UNSPECIFIED',
            pageSize: 0,
            cursor: '',
          });
        } catch (err) {
          error = err;
        }

        const events = (response?.events ?? []).map((event) => ({
          ...event, country: resolveCountryCode(event.country),
        }));
        const stages = countMapStages({
          rawRows: scenario.seedEvents?.length ?? 0,
          items: events,
          pinRules,
        });
        const readStatus = classifyReadStatus(scenario.endpoint, response, error);
        const misses = [];

        if (readStatus === READ_STATUSES.FAILED_OR_UNAVAILABLE) {
          misses.push({
            missClass: MISS_CLASSES.FETCH_OR_CACHE_FAILURE,
            evidence: `readRequiredSeed failed (${error?.message ?? 'missing seed'}); returns 503 instead of valid empty`,
          });
        } else {
          const reqStart = scenario.request.start ? isoToEpochMs(scenario.request.start) : 0;
          const reqEnd = scenario.request.end ? isoToEpochMs(scenario.request.end) : 0;
          const country = resolveCountryCode(scenario.request.country);
          const expiredCount = (scenario.seedEvents ?? []).filter((event) => {
            if (scenario.request.country && (!country || resolveCountryCode(event.country) !== country)) return false;
            const time = isoToEpochMs(event.occurredAt);
            return (reqStart > 0 && time < reqStart) || (reqEnd > 0 && time > reqEnd);
          }).length;
          if (expiredCount > 0) {
            misses.push({
              missClass: MISS_CLASSES.REQUEST_WINDOW_EXCLUSION,
              evidence: `${expiredCount} seeded event(s) excluded by the request time bounds (separately, worldmonitor.app GDELT unrest seeds retain ~2h)`,
            });
          }

          const gdeltDowngraded = events.filter(
            (e) => e.sourceType === 'UNREST_SOURCE_TYPE_GDELT' && e.confidence === 'CONFIDENCE_LEVEL_LOW',
          ).length;
          if (gdeltDowngraded > 0) {
            misses.push({
              missClass: MISS_CLASSES.GDELT_UNVERIFIED_DOWNGRADE,
              evidence: `${gdeltDowngraded} GDELT event(s) downgraded by decodeUnrestSeed to CONFIDENCE_LEVEL_LOW and SEVERITY_LEVEL_UNSPECIFIED`,
            });
            const relaxed = countMapStages({
              rawRows: stages.rawRows, items: events, pinRules: { ...pinRules, excludeUnverifiedConfidence: false },
            });
            const rejected = relaxed.displayedPins - stages.displayedPins;
            if (rejected > 0) {
              misses.push({
                missClass: MISS_CLASSES.CLIENT_CONFIDENCE_FILTER,
                evidence: `strict map pin rule dropped ${rejected} low or unspecified confidence pin(s)`,
              });
            }
          }
        }

        results.push({
          id: scenario.id,
          kind: scenario.kind,
          endpoint: scenario.endpoint,
          readStatus,
          stages,
          misses,
        });
      } else if (scenario.endpoint.includes('get-intel-timeline')) {
        const redisMap = new Map();
        globalThis.fetch = makeFakeRedisFetch(redisMap, {
          convexTimelineHandler: () => {
            if (scenario.simulateConvexOutage) {
              return jsonResponse({ error: 'convex unavailable' }, 503);
            }
            return jsonResponse({
              records: (scenario.convexRecords ?? []).map((r) => ({
                ...r,
                occurredAt: isoToEpochMs(r.occurredAt),
                ingestedAt: isoToEpochMs(r.ingestedAt),
              })),
              partial: false,
              nextCursor: '',
            });
          },
        });

        let response = null;
        let error = null;
        try {
          response = await getIntelTimeline(ctx, {
            domain: scenario.request.domain ?? '',
            country: scenario.request.country ?? '',
            region: scenario.request.region ?? '',
            from: scenario.request.from ? isoToEpochMs(scenario.request.from) : 0,
            to: scenario.request.to ? isoToEpochMs(scenario.request.to) : 0,
            limit: scenario.request.limit ?? 50,
            cursor: '',
          });
        } catch (err) {
          error = err;
        }

        const records = response?.records ?? [];
        const stages = countMapStages({
          rawRows: scenario.convexRecords?.length ?? 0,
          items: records,
          pinRules,
        });
        const readStatus = classifyReadStatus(scenario.endpoint, response, error);
        const misses = [];

        const violationText = Array.isArray(error?.violations)
          ? error.violations.map((v) => v.description).join('; ')
          : String(error?.message ?? '');
        if (error && /max \d+|countries/i.test(violationText)) {
          misses.push({
            missClass: MISS_CLASSES.REGION_COUNTRY_LIMIT,
            evidence: violationText,
          });
        } else if (readStatus === READ_STATUSES.FAILED_OR_UNAVAILABLE) {
          misses.push({
            missClass: MISS_CLASSES.FETCH_OR_CACHE_FAILURE,
            evidence: `upstreamUnavailable=${response?.upstreamUnavailable ?? 'error'} distinguishes failed store read from valid empty`,
          });
        } else if (stages.uniqueStories > 0 && stages.usableCoordinates === 0) {
          misses.push({
            missClass: MISS_CLASSES.NO_COORDINATES,
            evidence: `IntelHistoryRecord carries country only and omits coordinates (${stages.uniqueStories} stories -> 0 pins)`,
          });
        }

        results.push({
          id: scenario.id,
          kind: scenario.kind,
          endpoint: scenario.endpoint,
          readStatus,
          stages,
          misses,
        });
      } else if (scenario.endpoint.includes('search-intel-history')) {
        const redisMap = new Map();
        globalThis.fetch = makeFakeRedisFetch(redisMap, {
          embeddingsHandler: () => {
            if (scenario.simulateEmbeddingFailure) {
              return jsonResponse({ error: 'embeddings unavailable' }, 503);
            }
            return jsonResponse({ data: [{ index: 0, embedding: new Array(embedDims).fill(0.1) }] });
          },
          convexSearchHandler: () =>
            jsonResponse({
              records: (scenario.convexRecords ?? []).map((r) => ({
                ...r,
                occurredAt: isoToEpochMs(r.occurredAt),
                ingestedAt: isoToEpochMs(r.ingestedAt),
              })),
              partial: false,
            }),
        });

        let response = null;
        let error = null;
        try {
          response = await searchIntelHistory(ctx, {
            query: scenario.request.query,
            domain: scenario.request.domain ?? '',
            country: scenario.request.country ?? '',
            from: scenario.request.from ? isoToEpochMs(scenario.request.from) : 0,
            to: scenario.request.to ? isoToEpochMs(scenario.request.to) : 0,
            limit: scenario.request.limit ?? 20,
          });
        } catch (err) {
          error = err;
        }

        const records = response?.records ?? [];
        const stages = countMapStages({
          rawRows: scenario.convexRecords?.length ?? 0,
          items: records,
          pinRules,
        });
        const readStatus = classifyReadStatus(scenario.endpoint, response, error);
        const misses = [];

        if (readStatus === READ_STATUSES.FAILED_OR_UNAVAILABLE) {
          misses.push({
            missClass: MISS_CLASSES.FETCH_OR_CACHE_FAILURE,
            evidence: `upstreamUnavailable=${response?.upstreamUnavailable ?? 'error'} when embedding or store fails`,
          });
        } else if (stages.uniqueStories > 0 && stages.usableCoordinates === 0) {
          misses.push({
            missClass: MISS_CLASSES.NO_COORDINATES,
            evidence: `searchIntelHistory returns ${stages.uniqueStories} ranked record(s) without coordinates`,
          });
        }

        results.push({
          id: scenario.id,
          kind: scenario.kind,
          endpoint: scenario.endpoint,
          readStatus,
          stages,
          misses,
        });
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    resetRedisPrefixCache();
    resetRevocationMemo();
  }

  return {
    reconstructionType: fixtureData.reconstructionType,
    originalCaseReproduced: fixtureData.originalCaseReproduced,
    frozenWindowUtc: fixtureData.frozenWindowUtc,
    scenarioCount: results.length,
    scenarios: results,
  };
}
