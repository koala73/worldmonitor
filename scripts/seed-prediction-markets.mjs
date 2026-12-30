#!/usr/bin/env node

import { loadEnvFile, CHROME_UA, readCanonicalValue, sleep, runSeed, withRetry } from './_seed-utils.mjs';
import {
  CATEGORIES,
  buildBootstrapPools,
  predictionPoolCounts,
  validateBootstrapPayload,
} from './_prediction-classify.mjs';
import {
  isExcluded, parseYesPrice, selectPricedPolymarketMarket, parseKalshiYesPrice, parsePredictionMarketVolume, parsePolymarketLiquidity,
  selectPricedKalshiMarket, isExpired, kalshiMarketUrl, parsePolymarketChange, parseKalshiChange24h,
} from './_prediction-scoring.mjs';
import {
  buildCountryMarketIndex,
  countCountryMarkets,
  projectCountryMarketIndex,
  selectKalshiSeriesTickers,
} from './_prediction-country-index.mjs';
import {
  attachKalshiLiquidity,
  fetchKalshiEvents as fetchKalshiEventPages,
  fetchKalshiMarketsBySeries,
  fetchKalshiSeries,
  fetchPolymarketEventsByTag,
} from './_prediction-upstream.mjs';
import { getOptionalUpstashCreds, upstashCommand } from './_upstash-rest.mjs';
import predictionTags from './data/prediction-tags.json' with { type: 'json' };

loadEnvFile(import.meta.url);

const CANONICAL_KEY = 'prediction:markets-bootstrap:v1';
const COUNTRY_INDEX_KEY = 'prediction:markets-country-index:v1';
const COUNTRY_INDEX_META_KEY = 'seed-meta:prediction:markets-country-index';
const COUNTRY_INDEX_ACTIVATION_KEY = 'seed-activated:prediction:markets-country-index';
const CACHE_TTL = 10800; // 3h — 6x the 30 min cron interval (gold standard: survive 5 missed runs)

const GAMMA_BASE = 'https://gamma-api.polymarket.com';
const KALSHI_BASE = 'https://api.elections.kalshi.com/trade-api/v2';
const FETCH_TIMEOUT = 10_000;
const TAG_DELAY_MS = 300;
const MAX_KALSHI_COUNTRY_REQUESTS = 24;
const MAX_KALSHI_COUNTRY_ROUNDS = 4;
const KALSHI_COUNTRY_LOCK_TTL_MS = 300_000;
// Time kept for the order books that follow the country reads. A throttled chunk
// of 100 markets takes up to 40 s: three 10 s attempts and two 5 s waits. This
// covers three chunks; production fills one (14-38 markets, December 2026).
const KALSHI_ORDERBOOK_RESERVE_MS = 120_000;

const GEOPOLITICAL_TAGS = predictionTags.geopolitical;
const TECH_TAGS = predictionTags.tech;
const FINANCE_TAGS = predictionTags.finance;

async function fetchKalshiEvents() {
  try {
    let complete = true;
    const events = await fetchKalshiEventPages({
      baseUrl: KALSHI_BASE,
      userAgent: CHROME_UA,
      timeoutMs: FETCH_TIMEOUT,
      onPageError: (err, page) => {
        complete = false;
        console.warn(`  [kalshi] page ${page} failed; using earlier pages: ${err.message}`);
      },
    });
    return { events, complete };
  } catch (err) {
    console.warn(`  [kalshi] error fetching events: ${err.message}`);
    return { events: [], complete: false };
  }
}

function kalshiTitle(marketTitle, eventTitle) {
  if (!marketTitle) return eventTitle || '';
  if (marketTitle.includes('?') || marketTitle.length > 60) return marketTitle;
  if (!eventTitle || marketTitle === eventTitle) return marketTitle;
  return `${eventTitle}: ${marketTitle}`;
}

function kalshiCountryCandidate(market, eventTitle, seriesTicker = market.series_ticker) {
  const yesPrice = parseKalshiYesPrice(market);
  if (yesPrice === null) return null;
  const marketTitle = eventTitle
    ? market.yes_sub_title || market.title || ''
    : market.title || market.yes_sub_title || '';
  return {
    title: kalshiTitle(marketTitle, eventTitle),
    yesPrice,
    volume: parseFloat(market.volume_fp) || 0,
    url: `https://kalshi.com/markets/${market.ticker}`,
    displayUrl: kalshiMarketUrl(seriesTicker),
    endDate: market.close_time ?? undefined,
    tags: [],
    source: 'kalshi',
    eventKey: `kalshi:${market.event_ticker || market.ticker}`,
  };
}

async function fetchKalshiMarkets() {
  const { events, complete } = await fetchKalshiEvents();
  const featured = [];
  const countryCandidates = [];

  for (const event of events) {
    if (!Array.isArray(event.markets) || event.markets.length === 0) continue;
    if (isExcluded(event.title)) continue;

    const binaryActive = event.markets.filter(
      m => m.market_type === 'binary' && m.status === 'active',
    );
    if (binaryActive.length === 0) continue;

    const selected = selectPricedKalshiMarket(binaryActive);
    if (!selected) continue;
    const { market: topMarket, yesPrice } = selected;

    const eventKey = `kalshi:${event.event_ticker || event.ticker || event.id || event.title}`;
    for (const market of binaryActive) {
      const candidate = kalshiCountryCandidate(market, event.title, event.series_ticker);
      if (candidate) countryCandidates.push({ ...candidate, eventKey });
    }

    const volume = parseFloat(topMarket.volume_fp) || 0;
    if (volume <= 5000) continue;

    const marketTitle = topMarket.yes_sub_title || topMarket.title || '';
    const title = kalshiTitle(marketTitle, event.title);
    const change24h = parseKalshiChange24h(topMarket);

    featured.push({
      title,
      yesPrice,
      ...(change24h === null ? {} : { change24h }),
      volume,
      url: `https://kalshi.com/markets/${topMarket.ticker}`,
      displayUrl: kalshiMarketUrl(event.series_ticker),
      endDate: topMarket.close_time ?? undefined,
      tags: [],
      source: 'kalshi',
    });
  }

  return { featured, countryCandidates, complete };
}

async function fetchKalshiCountryMarkets(targetCountryCodes, fetchDeadlineAtMs) {
  if (targetCountryCodes.length === 0) return { countryCandidates: [], complete: true };
  const deadlineAtMs = fetchDeadlineAtMs - KALSHI_ORDERBOOK_RESERVE_MS;
  try {
    const series = await fetchKalshiSeries({
      baseUrl: KALSHI_BASE,
      userAgent: CHROME_UA,
      timeoutMs: FETCH_TIMEOUT,
      deadlineAtMs,
    });
    const pendingCountryCodes = new Set(targetCountryCodes);
    const triedSeriesTickers = [];
    const countryCandidates = [];
    let requestsUsed = 0;

    for (
      let round = 1;
      round <= MAX_KALSHI_COUNTRY_ROUNDS
        && pendingCountryCodes.size > 0
        && requestsUsed < MAX_KALSHI_COUNTRY_REQUESTS;
      round += 1
    ) {
      const seriesTickers = selectKalshiSeriesTickers(series, [...pendingCountryCodes], {
        perCountryLimit: 1,
        excludedTickers: triedSeriesTickers,
        totalLimit: MAX_KALSHI_COUNTRY_REQUESTS - requestsUsed,
      });
      if (seriesTickers.length === 0) break;
      triedSeriesTickers.push(...seriesTickers);
      console.log(
        `  [kalshi] hydrating ${seriesTickers.length} country series in round ${round}`,
      );
      const seriesMarkets = await fetchKalshiMarketsBySeries(seriesTickers, {
        baseUrl: KALSHI_BASE,
        userAgent: CHROME_UA,
        timeoutMs: FETCH_TIMEOUT,
        deadlineAtMs,
        maxRequests: MAX_KALSHI_COUNTRY_REQUESTS - requestsUsed,
        onRequest: () => { requestsUsed += 1; },
      });
      countryCandidates.push(...seriesMarkets
        .filter((market) => market.market_type === 'binary' && market.status === 'active')
        .map((market) => kalshiCountryCandidate(market))
        .filter(Boolean));

      for (const countryCode of Object.keys(buildCountryMarketIndex(countryCandidates))) {
        pendingCountryCodes.delete(countryCode);
      }
    }
    console.log(
      `  [kalshi] country series used ${requestsUsed}/${MAX_KALSHI_COUNTRY_REQUESTS} requests; ${pendingCountryCodes.size} countries remain uncovered`,
    );
    return {
      countryCandidates,
      complete: true,
    };
  } catch (err) {
    console.warn(`  [kalshi] error fetching country series: ${err.message}`);
    return { countryCandidates: [], complete: false };
  }
}

// When every Polymarket tag fails, a published snapshot that holds Polymarket
// markets is worth more than a Kalshi-only replacement. With nothing published,
// or only an earlier Kalshi-only snapshot, there is nothing to protect. Blocking
// then would leave an install that cannot reach Polymarket with no markets, or
// with its first Kalshi-only snapshot kept alive and never refreshed.
async function hasPublishedPolymarketMarkets() {
  try {
    const published = await readCanonicalValue(CANONICAL_KEY, { strict: true });
    return CATEGORIES.some((category) => (
      (published?.[category] ?? []).some((market) => market.source !== 'kalshi')
    ));
  } catch (err) {
    console.warn(`  could not read the published snapshot; keeping it: ${err.message}`);
    return true;
  }
}

async function fetchAllPredictions({ fetchDeadlineAtMs }) {
  const allTags = [...new Set([...GEOPOLITICAL_TAGS, ...TECH_TAGS, ...FINANCE_TAGS])];
  const seen = new Set();
  const markets = [];
  const countryCandidates = [];
  let polymarketTagsFetched = 0;
  let countryProjectionComplete = true;

  // Start Kalshi fetch early so it overlaps with Polymarket tag iterations
  const kalshiPromise = fetchKalshiMarkets();

  for (const tag of allTags) {
    try {
      const events = await fetchPolymarketEventsByTag(tag, {
        baseUrl: GAMMA_BASE,
        userAgent: CHROME_UA,
        timeoutMs: FETCH_TIMEOUT,
      });
      polymarketTagsFetched += 1;
      console.log(`  [${tag}] ${events.length} events`);

      for (const event of events) {
        if (event.closed || seen.has(event.id)) continue;
        seen.add(event.id);
        if (isExcluded(event.title)) continue;

        const eventVolume = event.volume ?? 0;
        if (eventVolume < 1000) continue;

        if (event.markets?.length > 0) {
          const active = event.markets.filter(m => !m.closed && !isExpired(m.endDate));
          if (active.length === 0) continue;

          const selected = selectPricedPolymarketMarket(active);
          if (!selected) continue;
          const { market: topMarket, yesPrice } = selected;

          const eventKey = `polymarket:${event.id}`;
          const change24h = parsePolymarketChange(topMarket, 'oneDayPriceChange');
          const change7d = parsePolymarketChange(topMarket, 'oneWeekPriceChange');
          const eventLiquidity = parsePolymarketLiquidity(event);
          markets.push({
            title: topMarket.question || event.title,
            yesPrice,
            ...(change24h === null ? {} : { change24h }),
            ...(change7d === null ? {} : { change7d }),
            volume: eventVolume,
            ...(eventLiquidity === null ? {} : { liquidity: eventLiquidity }),
            url: `https://polymarket.com/event/${event.slug}`,
            endDate: topMarket.endDate ?? event.endDate ?? undefined,
            tags: (event.tags ?? []).map(t => t.slug),
            source: 'polymarket',
          });

          for (const market of active) {
            const candidatePrice = parseYesPrice(market);
            if (candidatePrice === null) continue;
            const candidateChange24h = parsePolymarketChange(market, 'oneDayPriceChange');
            const candidateChange7d = parsePolymarketChange(market, 'oneWeekPriceChange');
            const candidateLiquidity = parsePolymarketLiquidity(market);
            countryCandidates.push({
              title: market.question || event.title,
              yesPrice: candidatePrice,
              ...(candidateChange24h === null ? {} : { change24h: candidateChange24h }),
              ...(candidateChange7d === null ? {} : { change7d: candidateChange7d }),
              volume: parsePredictionMarketVolume(market),
              ...(candidateLiquidity === null ? {} : { liquidity: candidateLiquidity }),
              url: `https://polymarket.com/event/${event.slug}`,
              endDate: market.endDate ?? event.endDate ?? undefined,
              tags: (event.tags ?? []).map(t => t.slug),
              source: 'polymarket',
              eventKey,
            });
          }
        }
      }
    } catch (err) {
      countryProjectionComplete = false;
      const cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : '';
      console.warn(`  [${tag}] error: ${err.message}${cause}`);
    }
    await sleep(TAG_DELAY_MS);
  }

  // Await the Kalshi fetch that was started in parallel with tag iterations
  const kalshiMarkets = await kalshiPromise;
  if (!kalshiMarkets.complete) countryProjectionComplete = false;
  console.log(`  [kalshi] ${kalshiMarkets.featured.length} featured markets`);
  markets.push(...kalshiMarkets.featured);
  const polymarketCountryCodes = Object.keys(buildCountryMarketIndex(countryCandidates));
  const coveredKalshiCountryCodes = new Set(
    Object.keys(buildCountryMarketIndex(kalshiMarkets.countryCandidates)),
  );
  const uncoveredCountryCodes = polymarketCountryCodes
    .filter((countryCode) => !coveredKalshiCountryCodes.has(countryCode));
  const kalshiCountryMarkets = await fetchKalshiCountryMarkets(uncoveredCountryCodes, fetchDeadlineAtMs);
  if (!kalshiCountryMarkets.complete) countryProjectionComplete = false;
  countryCandidates.push(...kalshiMarkets.countryCandidates);
  countryCandidates.push(...kalshiCountryMarkets.countryCandidates);

  console.log(`  total raw markets: ${markets.length}`);

  // #5733: assign each market ONE primary category, then rank WITHIN that pool.
  // The pools used to be three independent filters over `markets` — with
  // `geopolitical` taking no filter at all, so it was a copy of everything, and
  // tech/finance overlapping on the economy/crypto/business tags. Partitioning
  // first is what makes the published labels mean something and stops the same
  // record being published three times. The whole pool-building path lives in
  // _prediction-classify.mjs so the tests exercise THIS wiring, not a replica of
  // it (this module can never be imported by a test — runSeed runs at import).
  const { pools, classified, duplicatesDropped } = buildBootstrapPools(markets);
  const countryMarkets = projectCountryMarketIndex(countryCandidates, {
    complete: countryProjectionComplete,
  });

  // Kalshi's market payload has no liquidity field, so published Kalshi records
  // are priced from their order books. A failed chunk leaves liquidity unknown.
  const kalshiLiquidity = await attachKalshiLiquidity(
    [...pools.geopolitical, ...pools.tech, ...pools.finance, ...Object.values(countryMarkets).flat()],
    {
      baseUrl: KALSHI_BASE,
      userAgent: CHROME_UA,
      timeoutMs: FETCH_TIMEOUT,
      retry: (fn) => withRetry(fn, 2, 500),
      onChunkError: (err, chunk) => {
        console.warn(`  [kalshi] orderbooks for ${chunk.length} markets failed; liquidity left unknown: ${err.message}`);
      },
    },
  );
  console.log(`  [kalshi] order-book liquidity for ${kalshiLiquidity.priced}/${kalshiLiquidity.tickers} published markets`);

  if (duplicatesDropped > 0) {
    console.log(`  deduped ${duplicatesDropped} same-identity record(s) before classification`);
  }
  console.log(
    `  classified: geopolitical ${classified.geopolitical}, tech ${classified.tech}, finance ${classified.finance}`
    + ` → selected: ${pools.geopolitical.length}/${pools.tech.length}/${pools.finance.length}`,
  );
  if (countryProjectionComplete) {
    console.log(`  country index: ${Object.keys(countryMarkets).length} countries`);
  } else {
    console.warn('  country index: incomplete source fetch; skipping publish to retain last-good');
  }

  const polymarketTotalTags = allTags.length;
  const polymarketFailedTags = polymarketTotalTags - polymarketTagsFetched;
  const polymarketUnreachable = polymarketTotalTags > 0 && polymarketFailedTags === polymarketTotalTags;
  const publishBlocked = polymarketUnreachable
    && (declareRecords(pools) === 0 || await hasPublishedPolymarketMarkets());
  if (polymarketUnreachable && !publishBlocked) {
    console.warn('  Polymarket unreachable and no Polymarket snapshot to keep; publishing Kalshi markets only');
  }
  return {
    ...pools,
    countryMarkets,
    fetchedAt: Date.now(),
    polymarketFailedTags,
    polymarketTotalTags,
    publishBlocked: publishBlocked
      ? `prediction bootstrap: incomplete source fetch; ${polymarketFailedTags}/${polymarketTotalTags} Polymarket tags failed`
      : undefined,
  };
}

export function declareRecords(data) {
  return (data?.geopolitical?.length || 0) + (data?.tech?.length || 0) + (data?.finance?.length || 0);
}

async function markCountryIndexActivated(data) {
  if (countCountryMarkets(data?.countryMarkets) === 0) return;
  try {
    const creds = getOptionalUpstashCreds();
    if (!creds) return;
    await upstashCommand(creds, ['SET', COUNTRY_INDEX_ACTIVATION_KEY, '1']);
  } catch (err) {
    console.warn(`  WARN: country-index activation marker write failed: ${err?.message || err}`);
  }
}

await runSeed('prediction', 'markets', CANONICAL_KEY, fetchAllPredictions, {
  ttlSeconds: CACHE_TTL,
  lockTtlMs: KALSHI_COUNTRY_LOCK_TTL_MS,
  // Population requirement + #5733 category-integrity gate. Lives in
  // _prediction-classify.mjs so the gate is unit-testable (this module runs
  // runSeed at import time, so a test can never import it).
  validateFn: validateBootstrapPayload,

  declareRecords,
  // A blocked source fetch yields no publishable records, so runSeed retains
  // last-good and reports the raw publishBlocked reason without updating freshness.
  publishTransform: ({ countryMarkets: _countryMarkets,
    polymarketFailedTags: _polymarketFailedTags,
    polymarketTotalTags: _polymarketTotalTags,
    publishBlocked,
    ...bootstrap
  }) => (publishBlocked ? null : bootstrap),
  extraKeys: [{
    key: COUNTRY_INDEX_KEY,
    transform: (data) => ({ countries: data.countryMarkets, fetchedAt: data.fetchedAt }),
    declareRecords: (data) => countCountryMarkets(data?.countries),
    skipWhenEmpty: true,
    metaKey: COUNTRY_INDEX_META_KEY,
    metaCritical: true,
  }],
  afterPublish: async (data) => {
    await markCountryIndexActivated(data);
    return {
      freshnessMetaPatch: {
        poolCounts: predictionPoolCounts(data),
      },
    };
  },
  schemaVersion: 1,
  maxStaleMin: 90,
  sourceVersion: 'prediction-markets-v1',
});
