#!/usr/bin/env node

/**
 * Collect per-URL index state and per-family search performance from the
 * Google Search Console API, and write a dated snapshot plus a markdown
 * summary next to the reviewed scorecard baselines.
 *
 * Contract, mirrored from `scripts/seo-ai-visibility-collector.mjs`:
 *
 * - named fields are picked out of each API response, never copied wholesale.
 *   `inspectionResult.inspectionResultLink` embeds the property identifier, so
 *   copying a payload would publish it;
 * - a missing value stays `null` and carries a reason. It never becomes zero,
 *   because zero is a measurement and "we could not ask" is not;
 * - credentials arrive only through `loadEnvFile()` and are never printed, and
 *   the writer refuses to emit a snapshot that contains one.
 *
 * Three reporting rules exist because the 2026-09-24 hand-parse showed a
 * report without them is actively misleading:
 *
 * 1. Every URL carries a `kind` as well as a family. 61% of the
 *    "Crawled, currently not indexed" population was `/docs/_next/*` render
 *    assets already serving `noindex`; a headline that counts them moves on
 *    Mintlify redeploys rather than on anything we control. HTML indexability
 *    is reported on its own.
 * 2. A live probe status sits next to Google `coverageState` and disagreement
 *    is flagged, never resolved silently. 428 of 666 reported 404s already
 *    redirected on export day.
 * 3. Every URL carries its host. The apex and the variant dashboards are all
 *    in the Domain property, so per-family denominators that ignore the host
 *    are wrong.
 *
 * Search totals come in two bases and are never mixed. Rows grouped by page
 * count a search once per URL it shows; `siteTotals` and the daily series are
 * requested by property and count it once, as the performance chart does.
 * Both are split into brand and non-brand with `BRAND_QUERY_PATTERN`.
 *
 * And one arithmetic rule: a sampled share is never multiplied up into a
 * reported total. Google caps its example URL exports at 1,000 rows with
 * unspecified ordering, so only an export whose row count equals its reported
 * total is complete. Everything derived from a capped export is labelled.
 *
 * Usage:
 *   node scripts/seo-gsc-collect.mjs --fixtures tests/fixtures/gsc/
 *   node scripts/seo-gsc-collect.mjs --live
 *
 * Options:
 *   --fixtures <dir>      read recorded API responses instead of calling Google
 *   --live                call the API using GSC_SERVICE_ACCOUNT_JSON
 *   --out-dir <dir>       snapshot directory (default docs/research/seo-ai-visibility/gsc)
 *   --date <YYYY-MM-DD>   snapshot date (default the observation date)
 *   --search-export <p>   also write the scorecard search-export for
 *                         scripts/seo-ai-visibility-collector.mjs
 *   --query-set <path>    reviewed queries to look up (default
 *                         docs/research/seo-ai-visibility/query-set.json)
 *   --sample-cap <n>      urlInspection calls per run (default 2000, the quota)
 *   --concurrency <n>     inspections in flight at once (default 5, max 10)
 *   --stdout              print the snapshot instead of writing files
 *   --window-end <date>   end the 28d and 90d windows on this date instead of
 *                         the day before the run, for an experiment readout
 *                         with registered dates; requires --stdout
 */

import { createSign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadEnvFile } from './_seed-utils.mjs';
import { isMainModule } from './lib/main-module.mjs';
import {
  HOST_CLASSES,
  URL_KINDS,
  classifyUrl,
  kindForContentType,
  robotsTagBlocksIndexing,
  sitemapUrls,
} from './lib/seo-url-taxonomy.mjs';
import { PAGE_FAMILIES, computeQuerySetDigest } from './seo-ai-visibility-scorecard.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const SEARCH_CONSOLE_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const SEARCH_ANALYTICS_ENDPOINT = 'https://searchconsole.googleapis.com/webmasters/v3/sites';
const URL_INSPECTION_ENDPOINT = 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect';

/** searchanalytics.query caps a page at 25,000 rows. */
const SEARCH_ANALYTICS_ROW_LIMIT = 25_000;
/** urlInspection.index.inspect is quota-limited to 2,000 calls a day. */
const DEFAULT_SAMPLE_CAP = 2_000;
/**
 * An inspection takes about 6.6 s (measured 2026-09-25), so 888 sequential
 * calls run past the workflow's 60-minute limit. Five in flight stays far
 * under the 600-per-minute quota and keeps the probes gentle on Mintlify,
 * which answered 502 to 24 concurrent requests.
 */
const DEFAULT_CONCURRENCY = 5;
const REQUEST_TIMEOUT_MS = Object.freeze({ api: 60_000, sitemap: 30_000, probe: 20_000 });
/** Delays between attempts; four attempts in total. */
const RETRY_DELAYS_MS = Object.freeze([2_000, 8_000, 30_000]);
const MAX_PAGES_PER_WINDOW = 40;
const MAX_URLS_PER_LIST = 5;
const MAX_FLAGGED_URLS = 50;
const MAX_TOP_QUERIES = 20;
const MAX_NON_BRAND_QUERIES = 500;
const MAX_QUERY_PAGE_QUERIES = 500;
const MAX_PAGES_PER_QUERY = 10;
const QUERY_PAGE_HOST = 'www.worldmonitor.app';
const MAX_LOW_CLICK_QUERIES_IN_SUMMARY = 30;
const LOW_CLICK_CTR = 0.05;
/**
 * This repository is public, so a query needs real volume before its text is
 * committed. Rarer ones still count toward the summary.
 */
const MIN_LISTED_QUERY_IMPRESSIONS = 20;
/**
 * In October 2026 "kerch strait" and "korea strait" took 25,000 impressions at
 * 97-98% desktop and never one click, while queries people clearly search sat
 * at 20-44% desktop. Rank trackers fit that shape. Search Console cannot name
 * who searched, so this stays a labelled inference.
 */
const LIKELY_AUTOMATED = Object.freeze({ minImpressions: 200, minDesktopShare: 0.9, clicks: 0 });
const MAX_SITEMAP_DOCUMENTS = 50;
const SNAPSHOT_SCHEMA_VERSION = 1;
const PAGE_FAMILY_SCHEMA_VERSION = 2;

const WINDOW_DAYS = Object.freeze({ '28d': 28, '90d': 90 });

/**
 * Queries that name World Monitor itself, including the misspellings and the
 * Japanese name that reach the top of the query report. Everything else is
 * non-brand: the searches the corpus pages exist to win. "war monitor" and
 * "monitor the situation" are generic and stay non-brand.
 *
 * One pattern serves both sides. Search Console evaluates it as RE2 with a
 * `(?i)` prefix, and the snapshot classifies its own top queries with the same
 * source compiled as a case-insensitive JavaScript RegExp, so the two can
 * never drift. It uses only syntax the two engines share.
 */
/**
 * The second alternative takes the misspellings Bing reported on 2026-11-02
 * (moniter, montior, monitar, monotor, moniteur and so on). A vowel cluster or
 * "in"/"ti" sits on at least one side of the `t`, which keeps "monetary" and
 * "montreal" out, and requiring a non-letter (any script) or the end after it
 * keeps "monterrey" and "montería" out while still accepting `_`, `.` and spaces.
 * The first alternative stays unbounded so every query it matched before
 * (worldmonitorapp, world monitoring) is still brand.
 */
export const BRAND_QUERY_PATTERN = '(world|word|wolrd|wrold)[ ._-]*monitor|(world|word|wolrd|wrold|worl|wold|wordl)[ ._-]*mon((i|o|a|in|ti)t(o|e|i|a|io|oe|eu|p)?|t(o|e|i|a|io|oe|eu|p))r(o|s|ing)?(app)?(\\P{L}|$)|ワールドモニター';
const BRAND_QUERY_REGEX = new RegExp(BRAND_QUERY_PATTERN, 'iu');
export const isBrandQuery = (query) => BRAND_QUERY_REGEX.test(String(query ?? ''));
const BRAND_FILTER_EXPRESSION = `(?i)${BRAND_QUERY_PATTERN}`;
const queryFilter = (operator) => ({
  groupType: 'and',
  filters: [{ dimension: 'query', operator, expression: BRAND_FILTER_EXPRESSION }],
});

/**
 * The Search Analytics views collected for every window, besides the existing
 * `page` and `query` rows.
 *
 * Google aggregates a page-grouped query by URL: one search that shows the
 * homepage, three of its sitelinks and `/pro` counts five impressions, one per
 * URL. The UI performance chart aggregates by property and counts it once. So
 * the sum of page rows is not the site total, and on 2026-09-25 it came out
 * about twice the chart. `site` asks for the by-property total directly.
 *
 * A query filter excludes anonymized queries, so `site` minus `siteBrand` minus
 * `siteNonBrand` is the anonymized remainder rather than a rounding error, and
 * `pageNonBrand` is non-brand traffic Google attributes to a query.
 */
const SITE_VIEWS = Object.freeze({
  site: { dimensions: [], filter: null },
  siteBrand: { dimensions: [], filter: 'includingRegex' },
  siteNonBrand: { dimensions: [], filter: 'excludingRegex' },
  daily: { dimensions: ['date'], filter: null },
  dailyNonBrand: { dimensions: ['date'], filter: 'excludingRegex' },
});
const PAGE_NON_BRAND_VIEW = 'pageNonBrand';
const QUERY_DEVICE_VIEW = 'queryNonBrandDevice';
const QUERY_PAGE_VIEW = 'queryNonBrandPage';

/**
 * Reviewed queries are looked up one at a time rather than matched against
 * the top queries: in every snapshot from 2026-09-25 to 2026-11-03 none of
 * the 25 reached the top 20.
 *
 * Probed live on 2026-11-09: `equals` ignores case ("World Monitor" and
 * "WORLD MONITOR" both return the row keyed "world monitor") but not spacing
 * (a leading or doubled space returns nothing). The expression is therefore
 * the reviewed text trimmed, with inner whitespace collapsed, and lowercased
 * to the form Google stores.
 */
const REVIEWED_QUERY_OPERATOR = 'equals';
const REVIEWED_QUERY_ROW_LIMIT = 10;
export const reviewedQueryExpression = (text) => text.trim().replace(/\s+/g, ' ').toLowerCase();
/**
 * Google answers a lookup with no row both for a query nobody searched and
 * for an anonymized one under its privacy threshold. Neither is a zero.
 */
export const NOT_REPORTED_REASON = 'Not reported by Search Console: below its privacy threshold or no impressions in this window.';
/**
 * Google's generative AI features in Search (AI Overviews and AI Mode) and in
 * Discover, requested with `scope: "generativeAi"` (API added 2026-12-09).
 *
 * - Data starts on 2026-05-18; a window reaching further back is clamped and
 *   says so, because the days before it were never measured.
 * - Google returns no position and no query breakdown for this scope, so there
 *   is no brand split and no position to average.
 * - Discover cannot aggregate by property, so its totals are page-row sums.
 * - A view with only `dimensions` sends exactly the request it sent before
 *   this scope existed: `type` and `scope` are added only where set.
 */
export const GENERATIVE_AI_START_DATE = '2026-05-18';
const GENERATIVE_AI_SCOPE = 'generativeAi';
const GENERATIVE_AI_VIEWS = Object.freeze({
  aiWebSite: { dimensions: [], filter: null, type: 'web', scope: GENERATIVE_AI_SCOPE },
  aiWebPage: { dimensions: ['page'], filter: null, type: 'web', scope: GENERATIVE_AI_SCOPE },
  aiWebDaily: { dimensions: ['date'], filter: null, type: 'web', scope: GENERATIVE_AI_SCOPE },
  aiDiscoverPage: { dimensions: ['page'], filter: null, type: 'discover', scope: GENERATIVE_AI_SCOPE },
  aiDiscoverDaily: { dimensions: ['date'], filter: null, type: 'discover', scope: GENERATIVE_AI_SCOPE },
});
const VIEW_REQUESTS = Object.freeze({
  page: { dimensions: ['page'], filter: null },
  query: { dimensions: ['query'], filter: null },
  [PAGE_NON_BRAND_VIEW]: { dimensions: ['page'], filter: 'excludingRegex' },
  [QUERY_DEVICE_VIEW]: { dimensions: ['query', 'device'], filter: 'excludingRegex' },
  [QUERY_PAGE_VIEW]: { dimensions: ['query', 'page'], filter: 'excludingRegex' },
  ...SITE_VIEWS,
  ...GENERATIVE_AI_VIEWS,
});

/**
 * Coverage states Google reports for a URL it crawled and chose not to index,
 * and for one it knows about but has not crawled yet. They are kept apart: the
 * first is a verdict on the page, the second only a queue position, and
 * counting them together overstated declined pages by 5x on 2026-09-25.
 * Matched case-insensitively on a normalized string because the API returns
 * display text rather than an enum.
 */
const CRAWLED_NOT_INDEXED_STATES = Object.freeze([
  'crawled - currently not indexed',
  'crawled currently not indexed',
]);
const DISCOVERED_NOT_CRAWLED_STATES = Object.freeze([
  'discovered - currently not indexed',
  'discovered currently not indexed',
]);
const INDEXED_VERDICT = 'PASS';

const SECRET_MARKERS = Object.freeze([
  'private_key',
  'private_key_id',
  'client_email',
  'client_secret',
  'BEGIN PRIVATE KEY',
  'BEGIN RSA PRIVATE KEY',
  'refresh_token',
  'access_token',
  'inspectionResultLink',
  'sc-domain:',
]);

function invariant(condition, message) {
  if (!condition) throw new Error(`[seo-gsc] ${message}`);
}

class QuotaExhaustedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QuotaExhaustedError';
  }
}

const normalizeState = (value) => String(value ?? '')
  .toLowerCase()
  .replace(/–|—/g, '-')
  .replace(/\s+/g, ' ')
  .trim();

const isCrawledNotIndexed = (coverageState) => (
  CRAWLED_NOT_INDEXED_STATES.includes(normalizeState(coverageState))
);
const isDiscoveredNotCrawled = (coverageState) => (
  DISCOVERED_NOT_CRAWLED_STATES.includes(normalizeState(coverageState))
);

const finite = (value) => (Number.isFinite(value) ? value : null);
const roundTo = (value, digits) => (
  value === null ? null : Number(value.toFixed(digits))
);

/**
 * A ratio that always says what it was measured over.
 *
 * `basis` names the denominator the ratio was measured over, so a reader can
 * never mistake an inspected-sample share for a population share.
 * `extrapolated` is always false: this collector does not multiply a sampled
 * share up to a reported total, and the field exists so that stays visible
 * rather than implicit.
 */
function share(numerator, denominator, basis) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return {
      value: null,
      numerator: Number.isFinite(numerator) ? numerator : null,
      denominator: Number.isFinite(denominator) ? denominator : null,
      basis,
      extrapolated: false,
      reason: 'no denominator was measured',
    };
  }
  return {
    value: roundTo(numerator / denominator, 4),
    numerator,
    denominator,
    basis,
    extrapolated: false,
    reason: null,
  };
}

function finalizeMetrics(accumulator) {
  const { clicks, impressions, positionWeight, positionTotal, urls } = accumulator;
  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? roundTo(clicks / impressions, 4) : null,
    averagePosition: positionWeight > 0 ? roundTo(positionTotal / positionWeight, 2) : null,
    urls,
  };
}

const newAccumulator = () => ({
  clicks: 0,
  impressions: 0,
  positionTotal: 0,
  positionWeight: 0,
  urls: 0,
});

function addRow(accumulator, row) {
  accumulator.clicks += row.clicks;
  accumulator.impressions += row.impressions;
  if (row.position !== null && row.impressions > 0) {
    accumulator.positionTotal += row.position * row.impressions;
    accumulator.positionWeight += row.impressions;
  }
  accumulator.urls += 1;
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

/**
 * Decode the service-account key.
 *
 * The variable holds base64 so a PEM newline cannot break a `.env.local` line.
 * A raw JSON value is accepted too, because that is what a first attempt
 * usually produces and failing on it teaches nothing.
 */
export function decodeServiceAccount(rawValue) {
  invariant(
    typeof rawValue === 'string' && rawValue.trim() !== '',
    'GSC_SERVICE_ACCOUNT_JSON is empty',
  );
  const trimmed = rawValue.trim();
  const decoded = trimmed.startsWith('{')
    ? trimmed
    : Buffer.from(trimmed, 'base64').toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    throw new Error('[seo-gsc] GSC_SERVICE_ACCOUNT_JSON is not base64-encoded JSON');
  }
  for (const field of ['client_email', 'private_key']) {
    invariant(
      typeof parsed[field] === 'string' && parsed[field] !== '',
      `GSC_SERVICE_ACCOUNT_JSON is missing ${field}`,
    );
  }
  return parsed;
}

const base64Url = (value) => Buffer.from(value).toString('base64')
  .replace(/\+/g, '-')
  .replace(/\//g, '_')
  .replace(/=+$/, '');

export function createServiceAccountAssertion(serviceAccount, { nowSeconds, scope = SEARCH_CONSOLE_SCOPE }) {
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64Url(JSON.stringify({
    iss: serviceAccount.client_email,
    scope,
    aud: TOKEN_ENDPOINT,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  }));
  const signature = createSign('RSA-SHA256')
    .update(`${header}.${claims}`)
    .sign(serviceAccount.private_key)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${header}.${claims}.${signature}`;
}

async function requestAccessToken(serviceAccount, { fetchImpl = fetch, nowSeconds }) {
  const assertion = createServiceAccountAssertion(serviceAccount, { nowSeconds });
  const response = await fetchImpl(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  });
  // The body can echo the assertion back in an error, so only the status is
  // ever surfaced.
  invariant(response.ok, `token exchange failed with HTTP ${response.status}`);
  const payload = await response.json();
  invariant(
    typeof payload?.access_token === 'string' && payload.access_token !== '',
    'token exchange returned no access token',
  );
  return payload.access_token;
}

// ---------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/**
 * Replay recorded API responses.
 *
 * The manifest names each recorded page, so pagination, a quota-exhausted
 * response and a canonical mismatch are all exercised by data rather than by a
 * flag that only the test sets.
 */
export function createFixtureTransport(directory) {
  const root = resolve(directory);
  const manifest = readJson(join(root, 'manifest.json'));
  const rowLimit = manifest.rowLimit ?? SEARCH_ANALYTICS_ROW_LIMIT;
  const inspections = manifest.urlInspection
    ? readJson(join(root, manifest.urlInspection))
    : {};
  const probes = manifest.liveProbes ? readJson(join(root, manifest.liveProbes)) : {};

  const readRecorded = (file) => {
    const payload = readJson(join(root, file));
    if (payload?.error) {
      const code = payload.error.code ?? 0;
      if (code === 429) {
        throw new QuotaExhaustedError(payload.error.message ?? 'quota exhausted');
      }
      throw new Error(`[seo-gsc] recorded response ${file} failed with HTTP ${code}`);
    }
    return payload;
  };

  return {
    kind: 'fixtures',
    manifest,
    rowLimit,
    sitemaps: () => (manifest.sitemaps ?? []).map((entry) => ({
      url: entry.url,
      xml: readFileSync(join(root, entry.file), 'utf8'),
    })),
    // An unrecorded view answers null, which the collector reports as not
    // measured. An empty recording is a real zero.
    async searchAnalytics({ windowLabel, dimension, page }) {
      const pages = manifest.searchAnalytics?.[windowLabel]?.[dimension];
      if (pages === undefined) return null;
      if (page >= pages.length) return { rows: [] };
      return readRecorded(pages[page]);
    },
    // Recorded by window and the expression actually sent, so a fixture keyed
    // by the lowercased text also proves the reviewed text was normalized.
    async lookupQuery({ windowLabel, expression }) {
      const file = manifest.reviewedQueries?.[windowLabel]?.[expression];
      return file === undefined ? null : readRecorded(file);
    },
    async inspect(url) {
      const recorded = inspections[url];
      if (recorded === undefined) return null;
      if (recorded?.error) {
        const code = recorded.error.code ?? 0;
        if (code === 429) throw new QuotaExhaustedError(recorded.error.message ?? 'quota exhausted');
        throw new Error(`[seo-gsc] recorded inspection for a URL failed with HTTP ${code}`);
      }
      return recorded;
    },
    async probe(url) {
      return probes[url] ?? null;
    },
  };
}

const defaultSleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** True when a 429 body names the daily quota, which no backoff can recover. */
async function isDailyQuota(response) {
  try {
    const payload = await response.json();
    return /per day|daily/i.test(String(payload?.error?.message ?? ''));
  } catch {
    return false;
  }
}

export function createLiveTransport({ accessToken, property, fetchImpl = fetch, sleep = defaultSleep }) {
  const authorized = (extra = {}) => ({
    'content-type': 'application/json',
    authorization: `Bearer ${accessToken}`,
    ...extra,
  });
  const attempts = RETRY_DELAYS_MS.length + 1;

  // The endpoint path carries the property identifier, so neither the URL nor
  // the response body ever reaches an error message.
  const post = async (endpoint, body) => {
    let failure = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (attempt > 1) await sleep(RETRY_DELAYS_MS[attempt - 2]);
      let response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: authorized(),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS.api),
        });
      } catch (error) {
        failure = error?.name ?? 'network error';
        continue;
      }
      if (response.ok) return response.json();
      if (response.status === 429) {
        if (await isDailyQuota(response)) {
          throw new QuotaExhaustedError('Search Console daily quota is exhausted (HTTP 429)');
        }
        failure = 'HTTP 429';
        continue;
      }
      await response.body?.cancel().catch(() => {});
      invariant(response.status >= 500, `Search Console request failed with HTTP ${response.status}`);
      failure = `HTTP ${response.status}`;
    }
    if (failure === 'HTTP 429') {
      throw new QuotaExhaustedError(`Search Console returned HTTP 429 after ${attempts} attempts`);
    }
    throw new Error(`[seo-gsc] Search Console request failed with ${failure} after ${attempts} attempts`);
  };

  return {
    kind: 'search-console-api',
    rowLimit: SEARCH_ANALYTICS_ROW_LIMIT,
    // Follows a sitemap index down to its children. The blog sitemap is an
    // index, so stopping at the top level would silently drop every post from
    // the inventory and report the blog family as undeclared.
    async sitemaps(urls) {
      const documents = [];
      const seen = new Set();
      const queue = [...urls];
      while (queue.length > 0 && documents.length < MAX_SITEMAP_DOCUMENTS) {
        const url = queue.shift();
        if (seen.has(url)) continue;
        seen.add(url);
        const response = await fetchImpl(url, {
          headers: { accept: 'application/xml' },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS.sitemap),
        });
        invariant(response.ok, `sitemap fetch failed with HTTP ${response.status}`);
        const xml = await response.text();
        documents.push({ url, xml });
        if (/<sitemapindex[\s>]/.test(xml)) queue.push(...sitemapUrls(xml));
      }
      invariant(
        queue.length === 0,
        `sitemap expansion exceeded the ${MAX_SITEMAP_DOCUMENTS}-document limit`,
      );
      return documents;
    },
    // `windowLabel` selects the recording in the fixture transport; live calls
    // carry the dates instead, so the parameter is accepted and ignored to keep
    // one call shape across both.
    async searchAnalytics({ dimension, page, startDate, endDate }) {
      const endpoint = `${SEARCH_ANALYTICS_ENDPOINT}/${encodeURIComponent(property)}/searchAnalytics/query`;
      const request = VIEW_REQUESTS[dimension];
      invariant(request, `unknown Search Analytics view ${dimension}`);
      return post(endpoint, {
        startDate,
        endDate,
        dimensions: request.dimensions,
        ...(request.type ? { type: request.type } : {}),
        ...(request.scope ? { scope: request.scope } : {}),
        ...(request.filter ? { dimensionFilterGroups: [queryFilter(request.filter)] } : {}),
        rowLimit: SEARCH_ANALYTICS_ROW_LIMIT,
        startRow: page * SEARCH_ANALYTICS_ROW_LIMIT,
        dataState: 'final',
      });
    },
    // Grouped by query on purpose: with no dimension Google answers a query it
    // never saw with a zero row, and grouped it answers with no row at all.
    async lookupQuery({ expression, startDate, endDate }) {
      return post(`${SEARCH_ANALYTICS_ENDPOINT}/${encodeURIComponent(property)}/searchAnalytics/query`, {
        startDate,
        endDate,
        dimensions: ['query'],
        dimensionFilterGroups: [{
          groupType: 'and',
          filters: [{ dimension: 'query', operator: REVIEWED_QUERY_OPERATOR, expression }],
        }],
        rowLimit: REVIEWED_QUERY_ROW_LIMIT,
        dataState: 'final',
      });
    },
    async inspect(url) {
      return post(URL_INSPECTION_ENDPOINT, {
        inspectionUrl: url,
        siteUrl: property,
      });
    },
    async probe(url) {
      // GET rather than HEAD: some origins answer HEAD from a different path
      // and would report a content-type the crawler never sees. `manual`
      // keeps the first hop, which is the hop Google recorded.
      const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS.probe),
      });
      // Only the headers are needed. Cancelling the body releases the socket
      // instead of holding it until garbage collection.
      await response.body?.cancel().catch(() => {});
      return {
        status: response.status,
        contentType: response.headers.get('content-type'),
        xRobotsTag: response.headers.get('x-robots-tag'),
        location: response.headers.get('location'),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

/**
 * Expand sitemap documents into a classified URL inventory.
 *
 * A sitemap index contributes its children rather than itself, and an unmapped
 * URL stops the run. A catch-all bucket is exactly what made the 2026-09-24
 * coverage read unusable.
 */
export function buildInventory(documents) {
  const byUrl = new Map();
  const sitemaps = [];
  for (const { url, xml } of documents) {
    const locations = sitemapUrls(xml);
    const isIndex = /<sitemapindex[\s>]/.test(xml);
    sitemaps.push({
      url,
      kind: isIndex ? 'index' : 'urlset',
      urlCount: isIndex ? 0 : locations.length,
      childCount: isIndex ? locations.length : 0,
    });
    if (isIndex) continue;
    for (const location of locations) {
      if (byUrl.has(location)) continue;
      byUrl.set(location, classifyUrl(location));
    }
  }
  const urls = [...byUrl.values()].sort((left, right) => left.url.localeCompare(right.url));
  return { sitemaps, urls };
}

/**
 * Pick the URLs to inspect.
 *
 * Round-robin across families so every family is represented before any family
 * gets a second slot. A proportional sample would spend the whole quota on
 * `/countries/`, which is 197 of the root sitemap alone, and tell us nothing
 * about the families the tracker is actually asking about.
 */
export function stratifiedSample(urls, cap) {
  const byFamily = new Map();
  for (const entry of urls) {
    const bucket = byFamily.get(entry.family) ?? [];
    bucket.push(entry);
    byFamily.set(entry.family, bucket);
  }
  const families = [...byFamily.keys()].sort();
  const picked = [];
  let round = 0;
  let added = true;
  while (picked.length < cap && added) {
    added = false;
    for (const family of families) {
      if (picked.length >= cap) break;
      const bucket = byFamily.get(family);
      if (round >= bucket.length) continue;
      picked.push(bucket[round]);
      added = true;
    }
    round += 1;
  }
  return picked;
}

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

/**
 * Verdicts Google documents as an outcome. `VERDICT_UNSPECIFIED` means the
 * outcome is unknown, so it is no measurement at all, not a "not indexed".
 */
const KNOWN_VERDICTS = new Set(['PASS', 'PARTIAL', 'FAIL', 'NEUTRAL']);

/** Pick the named index-status fields. Never copy the payload. */
export function pickIndexStatus(response) {
  const status = response?.inspectionResult?.indexStatusResult;
  if (!status || typeof status !== 'object') return null;
  if (!KNOWN_VERDICTS.has(status.verdict)) return null;
  const asString = (value) => (typeof value === 'string' && value !== '' ? value : null);
  return {
    verdict: asString(status.verdict),
    coverageState: asString(status.coverageState),
    indexingState: asString(status.indexingState),
    robotsTxtState: asString(status.robotsTxtState),
    pageFetchState: asString(status.pageFetchState),
    lastCrawlTime: asString(status.lastCrawlTime),
    googleCanonical: asString(status.googleCanonical),
    userCanonical: asString(status.userCanonical),
  };
}

function normalizeProbe(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      status: null,
      contentType: null,
      xRobotsTag: null,
      location: null,
      reason: 'no live probe was recorded for this URL',
    };
  }
  return {
    status: Number.isFinite(raw.status) ? raw.status : null,
    contentType: typeof raw.contentType === 'string' ? raw.contentType : null,
    xRobotsTag: typeof raw.xRobotsTag === 'string' ? raw.xRobotsTag : null,
    location: typeof raw.location === 'string' ? raw.location : null,
    reason: Number.isFinite(raw.status) ? null : 'the live probe returned no status',
  };
}

/**
 * Describe how Google's recorded state and today's live response disagree.
 *
 * Returns null when they agree or when there is not enough evidence. The
 * disagreement is recorded, never resolved: a trend line built on
 * `coverageState` alone reports defects that were fixed before the export.
 */
export function describeDisagreement(indexStatus, probe) {
  if (!indexStatus || probe.status === null) return null;
  const state = normalizeState(indexStatus.coverageState);
  const live = probe.status;
  if (state.includes('not found') || state.includes('404')) {
    if (live >= 300 && live < 400) return 'google-recorded-404-live-redirects';
    if (live >= 200 && live < 300) return 'google-recorded-404-live-serves-200';
  }
  if (state.includes('redirect') && live >= 200 && live < 300) {
    return 'google-recorded-redirect-live-serves-200';
  }
  if (indexStatus.verdict === INDEXED_VERDICT && live >= 400) {
    return 'google-recorded-indexed-live-errors';
  }
  if (isCrawledNotIndexed(indexStatus.coverageState)
    && robotsTagBlocksIndexing(probe.xRobotsTag)) {
    return 'google-recorded-crawled-not-indexed-live-serves-noindex';
  }
  return null;
}

async function probeOrReason(transport, url) {
  try {
    return normalizeProbe(await transport.probe(url));
  } catch (error) {
    return { ...normalizeProbe(null), reason: `the live probe failed: ${error?.name ?? 'error'}` };
  }
}

async function inspectOne(transport, entry) {
  let response = null;
  let inspectionError = null;
  try {
    response = await transport.inspect(entry.url);
  } catch (error) {
    if (error instanceof QuotaExhaustedError) throw error;
    inspectionError = error?.message ?? String(error);
  }
  const indexStatus = pickIndexStatus(response);
  const probe = await probeOrReason(transport, entry.url);
  return {
    url: entry.url,
    family: entry.family,
    kind: entry.kind,
    host: entry.host,
    hostClass: entry.hostClass,
    indexStatus,
    indexStatusReason: indexStatus
      ? null
      : (inspectionError
        ? `urlInspection failed: ${inspectionError}`
        : 'urlInspection returned no index status for this URL'),
    inspectionError,
    probe,
    observedKind: kindForContentType(probe.contentType),
    noindex: robotsTagBlocksIndexing(probe.xRobotsTag),
    disagreement: describeDisagreement(indexStatus, probe),
  };
}

/**
 * Inspect the sample with a bounded pool. Records keep sample order, so the
 * snapshot stays deterministic whatever order the calls finish in. One URL's
 * failure is recorded against that URL; only the daily quota stops the pool.
 */
async function collectIndexation(transport, inventory, { sampleCap, concurrency }) {
  const sample = stratifiedSample(inventory.urls, sampleCap);
  const slots = new Array(sample.length);
  let next = 0;
  let quotaError = null;
  const worker = async () => {
    while (quotaError === null && next < sample.length) {
      const index = next;
      next += 1;
      try {
        slots[index] = await inspectOne(transport, sample[index]);
      } catch (error) {
        if (!(error instanceof QuotaExhaustedError)) throw error;
        quotaError ??= error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, sample.length) }, worker));
  const records = slots.filter(Boolean);
  const quotaReason = quotaError
    ? `urlInspection quota was exhausted after ${records.length} of ${sample.length} URLs: ${quotaError.message}`
    : null;
  return { sample, records, quotaReason };
}

async function collectPagedRows(transport, window, dimension) {
  const rows = [];
  let truncationReason = null;
  let recorded = true;
  for (let page = 0; page < MAX_PAGES_PER_WINDOW; page += 1) {
    let response;
    try {
      response = await transport.searchAnalytics({
        windowLabel: window.label,
        dimension,
        page,
        startDate: window.startDate,
        endDate: window.endDate,
      });
    } catch (error) {
      if (error instanceof QuotaExhaustedError) {
        truncationReason = `searchanalytics quota was exhausted after ${rows.length} ${dimension} rows: ${error.message}`;
        // Nothing was measured, so the view is absent rather than empty.
        if (page === 0) recorded = false;
        break;
      }
      throw error;
    }
    if (response === null && page === 0) {
      recorded = false;
      break;
    }
    const returned = Array.isArray(response?.rows) ? response.rows : [];
    for (const row of returned) {
      const key = Array.isArray(row.keys) ? row.keys[0] : null;
      if (typeof key !== 'string' || key === '') continue;
      rows.push({
        key,
        secondKey: row.keys[1] ?? null,
        clicks: finite(row.clicks) ?? 0,
        impressions: finite(row.impressions) ?? 0,
        position: finite(row.position),
      });
    }
    if (returned.length < transport.rowLimit) break;
    if (page === MAX_PAGES_PER_WINDOW - 1) {
      truncationReason = `stopped after ${MAX_PAGES_PER_WINDOW} pages of ${dimension} rows`;
    }
  }
  return { rows, truncationReason, recorded };
}

async function collectPerformance(transport, windows) {
  const results = [];
  for (const window of windows) {
    const dimensions = {};
    for (const dimension of ['page', 'query', PAGE_NON_BRAND_VIEW]) {
      dimensions[dimension] = await collectPagedRows(transport, window, dimension);
    }
    const site = {};
    for (const view of ['site', 'siteBrand', 'siteNonBrand']) {
      site[view] = await collectSiteView(transport, window, view);
    }
    results.push({ window, dimensions, site });
  }
  return results;
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

/**
 * One by-property view: a single request with no pagination. A view the
 * transport could not answer is recorded as unavailable with its reason, never
 * as zero. A view Google answered with no rows is a real zero.
 */
async function collectSiteView(transport, window, view) {
  let response;
  try {
    response = await transport.searchAnalytics({
      windowLabel: window.label,
      dimension: view,
      page: 0,
      startDate: window.startDate,
      endDate: window.endDate,
    });
  } catch (error) {
    if (error instanceof QuotaExhaustedError) {
      return { status: 'unavailable', reason: `searchanalytics quota was exhausted: ${error.message}`, rows: null };
    }
    throw error;
  }
  if (response === null) {
    return { status: 'unavailable', reason: `the ${view} view was not collected`, rows: null };
  }
  const rows = (Array.isArray(response.rows) ? response.rows : []).map((row) => ({
    key: Array.isArray(row.keys) ? (row.keys[0] ?? null) : null,
    clicks: finite(row.clicks) ?? 0,
    impressions: finite(row.impressions) ?? 0,
    position: finite(row.position),
  }));
  return { status: 'available', reason: null, rows };
}

const unmeasuredLookup = (lookup, status, reason) => ({
  ...lookup, status, reason, clicks: null, impressions: null, position: null,
});

function readLookup(lookup, response) {
  if (response === null) return unmeasuredLookup(lookup, 'unavailable', 'no lookup was recorded for this query');
  const rows = Array.isArray(response?.rows) ? response.rows : [];
  if (rows.length === 0) return unmeasuredLookup(lookup, 'not-reported', NOT_REPORTED_REASON);
  const matching = rows.filter((row) => Array.isArray(row.keys) && row.keys[0] === lookup.expression);
  if (matching.length !== 1) {
    return unmeasuredLookup(lookup, 'unavailable', 'Search Console answered with rows for other queries');
  }
  const [row] = matching;
  const clicks = finite(row.clicks);
  const impressions = finite(row.impressions);
  if (clicks === null || impressions === null) {
    return unmeasuredLookup(lookup, 'unavailable', 'Search Console returned a row without clicks or impressions');
  }
  return { ...lookup, status: 'reported', reason: null, clicks, impressions, position: finite(row.position) };
}

/**
 * One exact-match lookup per reviewed query and window: 33 queries and two
 * windows are 66 small requests through the same retrying transport. A failed
 * lookup is recorded against its query and the rest continue; the quota stops
 * them all, and every query left unasked says so.
 */
async function collectReviewedQueries(transport, windows, querySet) {
  if (!querySet) {
    return {
      status: 'unavailable',
      reason: 'no reviewed query set was supplied',
      querySetId: null,
      querySetDigest: null,
      operator: REVIEWED_QUERY_OPERATOR,
      windows: [],
    };
  }
  invariant(typeof transport.lookupQuery === 'function', 'the transport cannot look up reviewed queries');
  let quotaReason = null;
  const collected = [];
  for (const window of windows) {
    const lookups = [];
    for (const query of querySet.queries) {
      const lookup = { queryId: query.id, query: query.query, expression: reviewedQueryExpression(query.query) };
      if (quotaReason) {
        lookups.push(unmeasuredLookup(lookup, 'unavailable', quotaReason));
        continue;
      }
      try {
        lookups.push(readLookup(lookup, await transport.lookupQuery({
          windowLabel: window.label,
          expression: lookup.expression,
          startDate: window.startDate,
          endDate: window.endDate,
        })));
      } catch (error) {
        if (error instanceof QuotaExhaustedError) {
          quotaReason = `searchanalytics quota was exhausted: ${error.message}`;
        }
        lookups.push(unmeasuredLookup(
          lookup,
          'unavailable',
          quotaReason ?? `the lookup failed: ${error?.message ?? String(error)}`,
        ));
      }
    }
    collected.push({ label: window.label, startDate: window.startDate, endDate: window.endDate, lookups });
  }
  const gaps = collected
    .map((window) => [window.label, window.lookups.filter((lookup) => lookup.status === 'unavailable').length])
    .filter(([, count]) => count > 0);
  const answered = collected.some((window) => window.lookups.some((lookup) => lookup.status !== 'unavailable'));
  return {
    status: gaps.length === 0 ? 'available' : (answered ? 'partial' : 'unavailable'),
    reason: gaps.length === 0
      ? null
      : gaps.map(([label, count]) => `${label}: ${count} of ${querySet.queries.length} lookups unavailable`).join('; '),
    querySetId: querySet.querySetId,
    querySetDigest: computeQuerySetDigest(querySet),
    operator: REVIEWED_QUERY_OPERATOR,
    windows: collected,
  };
}

/** The non-brand query rows, collected for the first window only. */
async function collectNonBrandQueries(transport, windows) {
  const [window] = windows;
  if (!window) return null;
  return {
    window,
    device: await collectPagedRows(transport, window, QUERY_DEVICE_VIEW),
    page: await collectPagedRows(transport, window, QUERY_PAGE_VIEW),
  };
}

const widestWindow = (windows) => [...windows].sort((left, right) => (
  Date.parse(left.startDate) - Date.parse(right.startDate)
))[0];

/** Every page each non-brand query showed, collected once over the widest window. */
async function collectQueryPages(transport, windows) {
  const widest = widestWindow(windows);
  if (!widest) return null;
  return { window: widest, page: await collectPagedRows(transport, widest, QUERY_PAGE_VIEW) };
}

/** The daily by-property series, collected once over the widest window. */
async function collectDaily(transport, windows) {
  const widest = widestWindow(windows);
  if (!widest) return null;
  return {
    window: widest,
    all: await collectSiteView(transport, widest, 'daily'),
    nonBrand: await collectSiteView(transport, widest, 'dailyNonBrand'),
  };
}

/**
 * Runs one generative AI request and turns any failure into an unavailable
 * view. These views are new and collected after every existing one, so a
 * rejected request (an unsupported field, a property without the report)
 * costs only this section and never the weekly snapshot.
 */
async function collectOptionalView(label, collect) {
  try {
    return await collect();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'unavailable', reason: `the ${label} request failed: ${message}`, rows: null, failed: true };
  }
}

/** Clamp a window to the first date Google measured generative AI. */
export function clampToGenerativeAi(window) {
  if (window.endDate < GENERATIVE_AI_START_DATE) {
    return { ...window, measurable: false, clamped: false };
  }
  const clamped = window.startDate < GENERATIVE_AI_START_DATE;
  return {
    ...window,
    startDate: clamped ? GENERATIVE_AI_START_DATE : window.startDate,
    requestedStartDate: window.startDate,
    measurable: true,
    clamped,
  };
}

async function collectGenerativeAiPages(transport, window, view) {
  const collected = await collectOptionalView(view, () => collectPagedRows(transport, window, view));
  if (collected.failed) return { rows: [], truncationReason: null, recorded: false, reason: collected.reason };
  return { ...collected, reason: collected.recorded ? null : `the ${view} view was not collected` };
}

/**
 * Generative AI performance for every window, plus the daily web series over
 * the widest one. Collected last, after the existing views.
 */
async function collectGenerativeAi(transport, windows) {
  const results = [];
  for (const original of windows) {
    const window = clampToGenerativeAi(original);
    if (!window.measurable) {
      results.push({ window, site: null, webPages: null, discoverPages: null });
      continue;
    }
    results.push({
      window,
      site: await collectOptionalView('aiWebSite', () => collectSiteView(transport, window, 'aiWebSite')),
      webPages: await collectGenerativeAiPages(transport, window, 'aiWebPage'),
      discoverPages: await collectGenerativeAiPages(transport, window, 'aiDiscoverPage'),
    });
  }
  const widest = widestWindow(windows);
  const dailyWindow = widest ? clampToGenerativeAi(widest) : null;
  const daily = dailyWindow?.measurable
    ? await collectOptionalView('aiWebDaily', () => collectSiteView(transport, dailyWindow, 'aiWebDaily'))
    : null;
  return { windows: results, daily: daily ? { window: dailyWindow, view: daily } : null };
}

function siteMetrics(view) {
  if (view.status !== 'available') return null;
  const accumulator = newAccumulator();
  for (const row of view.rows) addRow(accumulator, row);
  const { clicks, impressions, ctr, averagePosition } = finalizeMetrics(accumulator);
  return { clicks, impressions, ctr, averagePosition };
}

/**
 * Totals counted once per search, as the Search Console performance chart
 * counts them, split into brand, non-brand and the anonymized remainder.
 */
function buildSiteTotals(site) {
  const all = siteMetrics(site.site);
  const brand = siteMetrics(site.siteBrand);
  const nonBrand = siteMetrics(site.siteNonBrand);
  const unavailable = Object.entries(site)
    .filter(([, view]) => view.status !== 'available')
    .map(([, view]) => view.reason);
  const remainder = (field) => (
    all && brand && nonBrand ? Math.max(0, all[field] - brand[field] - nonBrand[field]) : null
  );
  return {
    status: unavailable.length === 0 ? 'available' : (all ? 'partial' : 'unavailable'),
    reason: unavailable.length === 0 ? null : unavailable.join('; '),
    basis: 'by-property',
    brandPattern: BRAND_QUERY_PATTERN,
    all,
    brand,
    nonBrand,
    anonymized: all && brand && nonBrand
      ? { clicks: remainder('clicks'), impressions: remainder('impressions') }
      : null,
    nonBrandShare: share(nonBrand?.impressions ?? null, all?.impressions ?? null, 'by-property-impressions'),
  };
}

function buildDaily(daily) {
  if (!daily) return { status: 'unavailable', reason: 'no window was requested', rows: [] };
  const { window, all, nonBrand } = daily;
  if (all.status !== 'available') {
    return { status: 'unavailable', reason: all.reason, startDate: window.startDate, endDate: window.endDate, rows: [] };
  }
  const nonBrandByDate = new Map(
    (nonBrand.rows ?? []).map((row) => [row.key, row]),
  );
  const rows = all.rows
    .filter((row) => typeof row.key === 'string')
    .sort((left, right) => left.key.localeCompare(right.key))
    .map((row) => {
      const nb = nonBrand.status === 'available' ? (nonBrandByDate.get(row.key) ?? null) : null;
      return {
        date: row.key,
        clicks: row.clicks,
        impressions: row.impressions,
        position: row.position === null ? null : roundTo(row.position, 2),
        // A date with no non-brand row is a real zero when the view answered;
        // null only when the non-brand view itself was not measured.
        nonBrandClicks: nonBrand.status === 'available' ? (nb?.clicks ?? 0) : null,
        nonBrandImpressions: nonBrand.status === 'available' ? (nb?.impressions ?? 0) : null,
      };
    });
  return {
    status: nonBrand.status === 'available' ? 'available' : 'partial',
    reason: nonBrand.status === 'available' ? null : nonBrand.reason,
    basis: 'by-property',
    startDate: window.startDate,
    endDate: window.endDate,
    rows,
  };
}

function countBy(entries, selector) {
  const counts = {};
  for (const entry of entries) {
    const key = selector(entry);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}

function groupIndexation(records, declaredCounts, selector, groupIds) {
  const groups = {};
  for (const id of groupIds) {
    const inGroup = records.filter((record) => selector(record) === id);
    const declared = declaredCounts[id] ?? 0;
    if (declared === 0 && inGroup.length === 0) continue;
    const indexed = inGroup.filter((record) => record.indexStatus?.verdict === INDEXED_VERDICT).length;
    const withStatus = inGroup.filter((record) => record.indexStatus !== null);
    const coverageStates = countBy(
      withStatus,
      (record) => record.indexStatus.coverageState ?? 'unreported',
    );
    const notIndexedCoverageStates = countBy(
      withStatus.filter((record) => record.indexStatus.verdict !== INDEXED_VERDICT),
      (record) => record.indexStatus.coverageState ?? 'unreported',
    );
    groups[id] = {
      declared,
      inspected: inGroup.length,
      indexed: withStatus.length > 0 ? indexed : null,
      indexedReason: withStatus.length > 0 ? null : 'no URL in this group returned an index status',
      indexedShare: share(indexed, withStatus.length, 'inspected'),
      crawledNotIndexed: withStatus.filter(
        (record) => isCrawledNotIndexed(record.indexStatus.coverageState),
      ).length,
      discoveredNotCrawled: withStatus.filter(
        (record) => isDiscoveredNotCrawled(record.indexStatus.coverageState),
      ).length,
      servingNoindex: inGroup.filter((record) => record.noindex).length,
      coverageStates,
      notIndexedCoverageStates,
    };
  }
  return groups;
}

function topCoverageReasons(records) {
  const counts = countBy(
    records.filter((record) => record.indexStatus?.verdict !== INDEXED_VERDICT
      && record.indexStatus !== null),
    (record) => record.indexStatus.coverageState ?? 'unreported',
  );
  return Object.entries(counts)
    .sort(([leftKey, left], [rightKey, right]) => right - left || leftKey.localeCompare(rightKey))
    .slice(0, 3)
    .map(([state, count]) => ({ state, count }));
}

/**
 * One row per non-brand query. Metrics come from the query-by-device rows,
 * which Google aggregates by property; the query-by-page rows, which count a
 * search once per URL, only name the page.
 *
 * A device view cut short leaves desktop shares and totals wrong rather than
 * merely incomplete, so it reports nothing instead of a smaller list.
 */
export const POSITION_BUCKETS = Object.freeze([
  { id: 'pos_1_3', label: '1-3', minExclusive: -Infinity, maxInclusive: 3 },
  { id: 'pos_3_5', label: '3-5', minExclusive: 3, maxInclusive: 5 },
  { id: 'pos_5_10', label: '5-10', minExclusive: 5, maxInclusive: 10 },
  { id: 'pos_10_20', label: '10-20', minExclusive: 10, maxInclusive: 20 },
  { id: 'pos_20_plus', label: '20+', minExclusive: 20, maxInclusive: Infinity },
]);

export function classifyPositionBucket(position) {
  if (typeof position !== 'number' || !Number.isFinite(position) || position <= 0) return null;
  return POSITION_BUCKETS.find(
    (bucket) => position > bucket.minExclusive && position <= bucket.maxInclusive,
  ) ?? null;
}

const newBucketStats = () => ({
  queries: 0,
  impressions: 0,
  clicks: 0,
  weighted: 0,
  positioned: 0,
  humanQueries: 0,
  humanImpressions: 0,
  humanClicks: 0,
  humanWeighted: 0,
  humanPositioned: 0,
});

export function buildPositionBuckets(queries) {
  const byId = new Map(POSITION_BUCKETS.map((bucket) => [bucket.id, newBucketStats()]));
  let totalQueries = 0;
  let totalImpressions = 0;
  let totalClicks = 0;
  let humanQueries = 0;
  let humanImpressions = 0;
  let humanClicks = 0;

  for (const row of queries) {
    const position = row.rawPosition ?? row.position;
    const bucket = classifyPositionBucket(position);
    if (!bucket) continue;
    const acc = byId.get(bucket.id);
    acc.queries += 1;
    acc.impressions += row.impressions;
    acc.clicks += row.clicks;
    if (position !== null && row.impressions > 0) {
      acc.weighted += position * row.impressions;
      acc.positioned += row.impressions;
    }
    totalQueries += 1;
    totalImpressions += row.impressions;
    totalClicks += row.clicks;
    if (!row.likelyAutomated) {
      acc.humanQueries += 1;
      acc.humanImpressions += row.impressions;
      acc.humanClicks += row.clicks;
      if (position !== null && row.impressions > 0) {
        acc.humanWeighted += position * row.impressions;
        acc.humanPositioned += row.impressions;
      }
      humanQueries += 1;
      humanImpressions += row.impressions;
      humanClicks += row.clicks;
    }
  }

  const buckets = POSITION_BUCKETS.map((bucket) => {
    const acc = byId.get(bucket.id);
    return {
      id: bucket.id,
      label: bucket.label,
      queries: acc.queries,
      impressions: acc.impressions,
      clicks: acc.clicks,
      ctr: acc.impressions > 0 ? roundTo(acc.clicks / acc.impressions, 4) : null,
      averagePosition: acc.positioned > 0 ? roundTo(acc.weighted / acc.positioned, 2) : null,
      impressionShare: totalImpressions > 0 ? roundTo(acc.impressions / totalImpressions, 4) : null,
      humanQueries: acc.humanQueries,
      humanImpressions: acc.humanImpressions,
      humanClicks: acc.humanClicks,
      humanCtr: acc.humanImpressions > 0 ? roundTo(acc.humanClicks / acc.humanImpressions, 4) : null,
      humanAveragePosition: acc.humanPositioned > 0 ? roundTo(acc.humanWeighted / acc.humanPositioned, 2) : null,
      humanImpressionShare: humanImpressions > 0 ? roundTo(acc.humanImpressions / humanImpressions, 4) : null,
    };
  });

  const meanCtr = (values) => (values.length > 0
    ? roundTo(values.reduce((sum, value) => sum + value, 0) / values.length, 4)
    : null);
  const top10 = buckets.filter((bucket) => bucket.id === 'pos_1_3' || bucket.id === 'pos_3_5' || bucket.id === 'pos_5_10');

  return {
    basis: 'query-nonbrand-device',
    totalQueries,
    totalImpressions,
    totalClicks,
    blendedCtr: totalImpressions > 0 ? roundTo(totalClicks / totalImpressions, 4) : null,
    humanQueries,
    humanImpressions,
    humanClicks,
    humanBlendedCtr: humanImpressions > 0 ? roundTo(humanClicks / humanImpressions, 4) : null,
    top10EqualBucketCtr: meanCtr(top10.map((bucket) => bucket.ctr).filter((value) => value !== null)),
    humanTop10EqualBucketCtr: meanCtr(top10.map((bucket) => bucket.humanCtr).filter((value) => value !== null)),
    buckets,
  };
}

/**
 * Laspeyres mix-adjusted CTR comparing `currentBuckets` against
 * `referenceBuckets`: holds the reference snapshot's impression distribution
 * across position buckets fixed to separate true within-bucket CTR movement
 * from impression-mix shifts (e.g., new Page-1 bottom impressions diluting CTR).
 */
export function computeMixAdjustedCtr(
  currentBuckets,
  referenceBuckets,
  { excludeLikelyAutomated = true } = {},
) {
  if (!Array.isArray(currentBuckets) || !Array.isArray(referenceBuckets)) return null;
  const impKey = excludeLikelyAutomated ? 'humanImpressions' : 'impressions';
  const clkKey = excludeLikelyAutomated ? 'humanClicks' : 'clicks';
  const refById = new Map(referenceBuckets.map((bucket) => [bucket.id, bucket]));
  const matched = [];
  let allCurrImp = 0;
  let allCurrClk = 0;
  for (const curr of currentBuckets) {
    const currImp = curr[impKey] ?? 0;
    const currClk = curr[clkKey] ?? 0;
    if (currImp > 0) {
      allCurrImp += currImp;
      allCurrClk += currClk;
    }
    const ref = refById.get(curr.id);
    if (!ref) continue;
    const refImp = ref[impKey] ?? 0;
    if (currImp > 0 && refImp > 0) {
      matched.push({
        id: curr.id,
        currImp,
        currClk,
        refImp,
        refClk: ref[clkKey] ?? 0,
      });
    }
  }
  let allRefImp = 0;
  let allRefClk = 0;
  for (const ref of referenceBuckets) {
    const refImp = ref[impKey] ?? 0;
    if (refImp > 0) {
      allRefImp += refImp;
      allRefClk += ref[clkKey] ?? 0;
    }
  }
  if (matched.length === 0) return null;
  const totalRefImp = matched.reduce((sum, entry) => sum + entry.refImp, 0);
  const totalRefClk = matched.reduce((sum, entry) => sum + entry.refClk, 0);
  const totalCurrImp = matched.reduce((sum, entry) => sum + entry.currImp, 0);
  const totalCurrClk = matched.reduce((sum, entry) => sum + entry.currClk, 0);
  if (totalRefImp <= 0 || totalCurrImp <= 0 || allRefImp <= 0 || allCurrImp <= 0) return null;

  const referenceCtr = totalRefClk / totalRefImp;
  const currentUnadjustedCtr = totalCurrClk / totalCurrImp;
  const overallReferenceCtr = allRefClk / allRefImp;
  const overallCurrentCtr = allCurrClk / allCurrImp;
  const mixAdjustedCtr = matched.reduce(
    (sum, entry) => sum + (entry.refImp / totalRefImp) * (entry.currClk / entry.currImp),
    0,
  );
  return {
    referenceBasis: excludeLikelyAutomated ? 'excludingLikelyAutomated' : 'all',
    matchedBuckets: matched.length,
    matchedCurrentImpressions: totalCurrImp,
    totalCurrentImpressions: allCurrImp,
    matchedCurrentImpressionShare: roundTo(totalCurrImp / allCurrImp, 4) || 0,
    matchedReferenceImpressions: totalRefImp,
    totalReferenceImpressions: allRefImp,
    matchedReferenceImpressionShare: roundTo(totalRefImp / allRefImp, 4) || 0,
    referenceCtr: roundTo(referenceCtr, 4) || 0,
    currentUnadjustedCtr: roundTo(currentUnadjustedCtr, 4) || 0,
    overallReferenceCtr: roundTo(overallReferenceCtr, 4) || 0,
    overallCurrentCtr: roundTo(overallCurrentCtr, 4) || 0,
    mixAdjustedCtr: roundTo(mixAdjustedCtr, 4) || 0,
    withinBucketDelta: roundTo(mixAdjustedCtr - referenceCtr, 4) || 0,
    mixShiftDelta: roundTo(currentUnadjustedCtr - mixAdjustedCtr, 4) || 0,
  };
}

export function buildNonBrandQueries(raw) {
  const unavailable = (reason, window = null) => ({
    status: 'unavailable',
    reason,
    window,
    method: null,
    summary: null,
    positionBuckets: null,
    rows: [],
  });
  if (!raw) return unavailable('no window was requested');
  const { window, device, page } = raw;
  if (!device.recorded) return unavailable(`the ${QUERY_DEVICE_VIEW} view was not collected`, window.label);
  if (device.truncationReason) return unavailable(device.truncationReason, window.label);

  const byQuery = new Map();
  for (const row of device.rows) {
    const entry = byQuery.get(row.key) ?? { clicks: 0, impressions: 0, desktop: 0, weighted: 0, positioned: 0 };
    entry.clicks += row.clicks;
    entry.impressions += row.impressions;
    if (row.secondKey === 'DESKTOP') entry.desktop += row.impressions;
    if (row.position !== null) {
      entry.weighted += row.position * row.impressions;
      entry.positioned += row.impressions;
    }
    byQuery.set(row.key, entry);
  }
  const topPage = new Map();
  for (const row of page.rows) {
    const current = topPage.get(row.key);
    if (!current || row.impressions > current.impressions) topPage.set(row.key, row);
  }

  const pageGap = page.recorded
    ? page.truncationReason
    : `the ${QUERY_PAGE_VIEW} view was not collected`;
  const queries = [...byQuery].map(([query, entry]) => {
    const desktopShare = entry.impressions > 0 ? entry.desktop / entry.impressions : null;
    const rawPosition = entry.positioned > 0 ? entry.weighted / entry.positioned : null;
    return {
      query,
      // The true top page may be in rows the cut-short view never returned.
      page: pageGap ? null : (topPage.get(query)?.secondKey ?? null),
      clicks: entry.clicks,
      impressions: entry.impressions,
      rawPosition,
      position: rawPosition === null ? null : roundTo(rawPosition, 2),
      desktopShare: desktopShare === null ? null : roundTo(desktopShare, 3),
      likelyAutomated: entry.clicks === LIKELY_AUTOMATED.clicks
        && entry.impressions >= LIKELY_AUTOMATED.minImpressions
        && desktopShare !== null
        && desktopShare >= LIKELY_AUTOMATED.minDesktopShare,
    };
  }).sort((left, right) => right.impressions - left.impressions
    || left.query.localeCompare(right.query));

  const sumImpressions = (rows) => rows.reduce((sum, row) => sum + row.impressions, 0);
  const automated = queries.filter((row) => row.likelyAutomated);
  const nonBrandImpressions = sumImpressions(queries);
  const likelyAutomatedImpressions = sumImpressions(automated);
  return {
    status: pageGap ? 'partial' : 'available',
    reason: pageGap ?? null,
    window: window.label,
    method: {
      basis: 'inference from zero clicks and desktop share; existing non-brand totals still include these queries',
      ...LIKELY_AUTOMATED,
      minListedImpressions: MIN_LISTED_QUERY_IMPRESSIONS,
      maxListed: MAX_NON_BRAND_QUERIES,
    },
    summary: {
      queries: queries.length,
      nonBrandImpressions,
      likelyAutomatedQueries: automated.length,
      likelyAutomatedImpressions,
      nonBrandImpressionsExcludingLikelyAutomated: nonBrandImpressions - likelyAutomatedImpressions,
    },
    positionBuckets: buildPositionBuckets(queries),
    rows: queries
      .filter((row) => row.impressions >= MIN_LISTED_QUERY_IMPRESSIONS)
      .slice(0, MAX_NON_BRAND_QUERIES)
      .map(({ rawPosition: _rawPosition, ...row }) => row),
  };
}

/** A www URL as a bare path, or null for another host or a non-URL. */
function queryPagePath(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  return parsed.host === QUERY_PAGE_HOST ? parsed.pathname : null;
}

/**
 * Every www page each non-brand query showed, with that page's own impressions
 * and position for the query, so a page that ranks for a query can be told
 * apart from the page that ranks best. Rows that differ only by fragment or
 * query string are one page.
 *
 * A page-grouped row counts a search once per URL shown, so the query total is
 * a sum of page rows. Only a single URL's row counts distinct searches, so the
 * publication floor is the largest one. A view cut short can be missing a query's
 * top page, so it reports nothing instead of a smaller list. `likelyAutomated`
 * comes from the first window's device view and is null without it.
 */
export function buildQueryPages(raw, nonBrandQueries) {
  const unavailable = (reason, window = null) => ({ status: 'unavailable', reason, window, method: null, rows: [] });
  if (!raw) return unavailable('no window was requested');
  const { window, page } = raw;
  if (!page.recorded) return unavailable(`the ${window.label} ${QUERY_PAGE_VIEW} view was not collected`, window.label);
  if (page.truncationReason) return unavailable(page.truncationReason, window.label);

  const byQuery = new Map();
  for (const row of page.rows) {
    const path = queryPagePath(row.secondKey);
    if (path === null || isBrandQuery(row.key)) continue;
    const pages = byQuery.get(row.key) ?? new Map();
    const entry = pages.get(path) ?? { impressions: 0, weighted: 0, positioned: 0, largestUrl: 0 };
    entry.impressions += row.impressions;
    // Merged URL variants can count one search twice, so the floor reads one URL.
    entry.largestUrl = Math.max(entry.largestUrl, row.impressions);
    if (row.position !== null) {
      entry.weighted += row.position * row.impressions;
      entry.positioned += row.impressions;
    }
    pages.set(path, entry);
    byQuery.set(row.key, pages);
  }
  const automated = nonBrandQueries.status === 'unavailable'
    ? null
    : new Set(nonBrandQueries.rows.filter((row) => row.likelyAutomated).map((row) => row.query));
  const rows = [...byQuery].map(([query, pages]) => {
    const ranked = [...pages].map(([path, entry]) => ({
      path,
      impressions: entry.impressions,
      position: entry.positioned > 0 ? roundTo(entry.weighted / entry.positioned, 2) : null,
    })).sort((left, right) => right.impressions - left.impressions || left.path.localeCompare(right.path));
    return {
      query,
      impressions: ranked.reduce((sum, entry) => sum + entry.impressions, 0),
      likelyAutomated: automated === null ? null : automated.has(query),
      pages: ranked.slice(0, MAX_PAGES_PER_QUERY),
      largestUrl: Math.max(...[...pages.values()].map((entry) => entry.largestUrl)),
    };
  })
    .filter((row) => row.largestUrl >= MIN_LISTED_QUERY_IMPRESSIONS)
    .map(({ largestUrl, ...row }) => row)
    .sort((left, right) => right.impressions - left.impressions || left.query.localeCompare(right.query))
    .slice(0, MAX_QUERY_PAGE_QUERIES);
  return {
    status: 'available',
    reason: null,
    window: window.label,
    method: {
      host: QUERY_PAGE_HOST,
      impressionsBasis: 'sum-of-page-rows',
      minSingleUrlImpressions: MIN_LISTED_QUERY_IMPRESSIONS,
      maxQueries: MAX_QUERY_PAGE_QUERIES,
      maxPagesPerQuery: MAX_PAGES_PER_QUERY,
      likelyAutomatedWindow: nonBrandQueries.window,
    },
    rows,
  };
}

function buildPerformance(performance, inventory, indexedByFamily, daily, nonBrandQueriesRaw, queryPagesRaw) {
  const routeFamily = new Map(inventory.urls.map((entry) => [entry.url, entry]));
  const windows = performance.map(({ window, dimensions, site }) => {
    const totals = newAccumulator();
    // Non-brand rows per family, measured only when the filtered view was
    // collected. Rows outside every family are left out here; the unmapped
    // list above already names them.
    // A truncated view is an undercount, which is reported as unmeasured with
    // the truncation reason rather than published as a smaller number.
    const nonBrandView = dimensions[PAGE_NON_BRAND_VIEW];
    const nonBrandRecorded = nonBrandView.recorded && nonBrandView.truncationReason === null;
    const nonBrandUnmeasuredReason = nonBrandView.truncationReason
      ?? 'the non-brand page view was not collected';
    const nonBrandByFamily = new Map(PAGE_FAMILIES.map((family) => [family, newAccumulator()]));
    for (const row of dimensions[PAGE_NON_BRAND_VIEW].rows) {
      let classified = routeFamily.get(row.key);
      if (!classified) {
        try {
          classified = classifyUrl(row.key);
        } catch {
          continue;
        }
      }
      addRow(nonBrandByFamily.get(classified.family), row);
    }
    const families = new Map(PAGE_FAMILIES.map((family) => [family, newAccumulator()]));
    // Google reports URLs we never declared: legacy paths, other hosts in the
    // Domain property. They stay in the totals and are listed by name, so the
    // report shows exactly what needs a family instead of hiding it in "other"
    // or failing the run over data we do not control.
    const unmapped = newAccumulator();
    const unmappedRows = [];
    const pageRows = [];
    for (const row of dimensions.page.rows) {
      addRow(totals, row);
      let classified = routeFamily.get(row.key);
      if (!classified) {
        try {
          classified = classifyUrl(row.key);
        } catch (error) {
          addRow(unmapped, row);
          unmappedRows.push({ ...row, reason: error.message.replace(/^\[seo-url-taxonomy\] /, '') });
          continue;
        }
      }
      addRow(families.get(classified.family), row);
      pageRows.push({ ...row, family: classified.family });
    }
    const byFamily = {};
    for (const [family, accumulator] of families) {
      if (accumulator.urls === 0 && (indexedByFamily[family]?.declared ?? 0) === 0) continue;
      const metrics = finalizeMetrics(accumulator);
      const indexed = indexedByFamily[family]?.indexed ?? null;
      const rowsForFamily = pageRows
        .filter((row) => row.family === family)
        .sort((left, right) => right.impressions - left.impressions
          || left.key.localeCompare(right.key));
      const nonBrand = finalizeMetrics(nonBrandByFamily.get(family));
      byFamily[family] = {
        ...metrics,
        nonBrandImpressions: nonBrandRecorded ? nonBrand.impressions : null,
        nonBrandClicks: nonBrandRecorded ? nonBrand.clicks : null,
        nonBrandReason: nonBrandRecorded ? null : nonBrandUnmeasuredReason,
        impressionsPerIndexedUrl: indexed !== null && indexed > 0
          ? roundTo(metrics.impressions / indexed, 2)
          : null,
        impressionsPerIndexedUrlReason: indexed !== null && indexed > 0
          ? null
          : 'no URL in this family was confirmed indexed in the sample',
        impressionsPerIndexedUrlBasis: 'sampled-indexed-count',
        bestUrls: rowsForFamily.slice(0, MAX_URLS_PER_LIST).map(pageRowSummary),
        worstUrls: rowsForFamily.slice(-MAX_URLS_PER_LIST).reverse().map(pageRowSummary),
      };
    }
    const queryRows = [...dimensions.query.rows]
      .sort((left, right) => right.impressions - left.impressions
        || left.key.localeCompare(right.key))
      .slice(0, MAX_TOP_QUERIES)
      .map((row) => ({
        query: row.key,
        brand: isBrandQuery(row.key),
        clicks: row.clicks,
        impressions: row.impressions,
        position: row.position,
      }));
    const truncation = [
      dimensions.page.truncationReason,
      dimensions.query.truncationReason,
      dimensions[PAGE_NON_BRAND_VIEW].truncationReason,
    ].filter(Boolean);
    return {
      label: window.label,
      startDate: window.startDate,
      endDate: window.endDate,
      status: truncation.length > 0 ? 'partial' : 'available',
      reason: truncation.length > 0 ? truncation.join('; ') : null,
      // Counted once per URL shown, so one search can count several times.
      // `siteTotals` is the by-property number the performance chart shows.
      totalsBasis: 'sum-of-page-rows',
      totals: finalizeMetrics(totals),
      siteTotals: buildSiteTotals(site),
      rowCounts: {
        page: dimensions.page.rows.length,
        query: dimensions.query.rows.length,
      },
      byFamily,
      unmapped: {
        urls: unmapped.urls,
        clicks: unmapped.clicks,
        impressions: unmapped.impressions,
        topUrls: unmappedRows
          .sort((left, right) => right.impressions - left.impressions
            || left.key.localeCompare(right.key))
          .map((row) => ({ ...pageRowSummary(row), reason: row.reason })),
      },
      topQueries: queryRows,
    };
  });
  const partial = windows.some((window) => window.status !== 'available');
  const nonBrandQueries = buildNonBrandQueries(nonBrandQueriesRaw);
  return {
    status: windows.length === 0 ? 'unavailable' : (partial ? 'partial' : 'available'),
    reason: windows.length === 0 ? 'no window was requested' : null,
    windows,
    daily: buildDaily(daily),
    nonBrandQueries,
    queryPages: buildQueryPages(queryPagesRaw, nonBrandQueries),
  };
}

const MAX_GENERATIVE_AI_PAGES = 20;
const GENERATIVE_AI_NOTES = Object.freeze([
  'Search covers AI Overviews and AI Mode together; Google does not split them.',
  'Google reports no position and no query for this scope, so there is no brand split.',
  `Measured from ${GENERATIVE_AI_START_DATE}, the first date Google reports; earlier days are not measured, not zero.`,
  'These clicks and impressions are a subset of the web totals, not an addition to them.',
]);

const ratio = (clicks, impressions) => (impressions > 0 ? roundTo(clicks / impressions, 4) : null);

function familyOf(url, routeFamily) {
  const declared = routeFamily.get(url);
  if (declared) return declared.family;
  try {
    return classifyUrl(url).family;
  } catch {
    return null;
  }
}

/** Page rows of one generative AI view, summed and grouped by family. */
function buildGenerativeAiPages(collected, routeFamily, { limit }) {
  if (!collected || !collected.recorded) {
    return { status: 'unavailable', reason: collected?.reason ?? 'not collected', basis: 'sum-of-page-rows', clicks: null, impressions: null, ctr: null, rowCount: null, byFamily: {}, topPages: [] };
  }
  let clicks = 0;
  let impressions = 0;
  const byFamily = {};
  const rows = collected.rows.map((row) => ({ ...row, family: familyOf(row.key, routeFamily) }));
  for (const row of rows) {
    clicks += row.clicks;
    impressions += row.impressions;
    const family = row.family ?? 'unmapped';
    byFamily[family] ??= { clicks: 0, impressions: 0, urls: 0 };
    byFamily[family].clicks += row.clicks;
    byFamily[family].impressions += row.impressions;
    byFamily[family].urls += 1;
  }
  for (const entry of Object.values(byFamily)) entry.ctr = ratio(entry.clicks, entry.impressions);
  return {
    status: collected.truncationReason ? 'partial' : 'available',
    reason: collected.truncationReason,
    // One search showing two of our URLs counts twice here; the web total
    // below is by property and counts it once.
    basis: 'sum-of-page-rows',
    clicks,
    impressions,
    ctr: ratio(clicks, impressions),
    rowCount: rows.length,
    byFamily: Object.fromEntries(Object.entries(byFamily).sort(([left], [right]) => left.localeCompare(right))),
    topPages: rows
      .sort((left, right) => right.impressions - left.impressions || right.clicks - left.clicks
        || left.key.localeCompare(right.key))
      .slice(0, limit)
      .map((row) => ({
        url: row.key,
        family: row.family,
        clicks: row.clicks,
        impressions: row.impressions,
        ctr: ratio(row.clicks, row.impressions),
      })),
  };
}

function buildGenerativeAiDaily(daily) {
  if (!daily) return { status: 'unavailable', reason: 'no window reaches the generative AI start date', rows: [] };
  const { window, view } = daily;
  if (view.status !== 'available') {
    return { status: 'unavailable', reason: view.reason, startDate: window.startDate, endDate: window.endDate, rows: [] };
  }
  return {
    status: 'available',
    reason: null,
    basis: 'by-property',
    startDate: window.startDate,
    endDate: window.endDate,
    rows: view.rows
      .filter((row) => typeof row.key === 'string')
      .sort((left, right) => left.key.localeCompare(right.key))
      .map((row) => ({ date: row.key, clicks: row.clicks, impressions: row.impressions })),
  };
}

/**
 * Generative AI totals per window. The web total is by property, so it shares
 * a basis with `siteTotals.all` and its share of the web total is meaningful;
 * the share is withheld when the window was clamped, because the two totals
 * would then cover different days.
 */
export function buildGenerativeAi(raw, performanceWindows, inventory) {
  const routeFamily = new Map(inventory.urls.map((entry) => [entry.url, entry]));
  const windows = raw.windows.map(({ window, site, webPages, discoverPages }) => {
    const base = {
      label: window.label,
      startDate: window.startDate,
      endDate: window.endDate,
      requestedStartDate: window.requestedStartDate ?? window.startDate,
      clamped: window.clamped,
    };
    if (!window.measurable) {
      const reason = `the window ends before ${GENERATIVE_AI_START_DATE}, when Google's generative AI data starts`;
      return { ...base, status: 'unavailable', reason, web: null, webPages: null, discover: null };
    }
    const metrics = site ? siteMetrics(site) : null;
    const webTotal = site?.status === 'available' && metrics
      ? { status: 'available', reason: null, basis: 'by-property', clicks: metrics.clicks, impressions: metrics.impressions, ctr: metrics.ctr }
      : { status: 'unavailable', reason: site?.reason ?? 'not collected', basis: 'by-property', clicks: null, impressions: null, ctr: null };
    const overall = performanceWindows.find((entry) => entry.label === window.label)?.siteTotals?.all ?? null;
    const shareOf = (field) => {
      if (window.clamped) {
        return { ...share(null, null, `by-property-web-${field}`), reason: `the generative AI window starts on ${GENERATIVE_AI_START_DATE} and the web total does not` };
      }
      if (webTotal.status !== 'available') {
        return { ...share(null, overall?.[field] ?? null, `by-property-web-${field}`), reason: 'the generative AI total was not measured' };
      }
      return share(webTotal[field], overall?.[field] ?? null, `by-property-web-${field}`);
    };
    const pages = buildGenerativeAiPages(webPages, routeFamily, { limit: MAX_GENERATIVE_AI_PAGES });
    const discover = buildGenerativeAiPages(discoverPages, routeFamily, { limit: MAX_URLS_PER_LIST });
    const reasons = [webTotal, pages, discover]
      .filter((part) => part.status !== 'available')
      .map((part) => part.reason)
      .filter(Boolean);
    return {
      ...base,
      status: reasons.length === 0 ? 'available' : (webTotal.status === 'available' ? 'partial' : 'unavailable'),
      reason: reasons.length === 0 ? null : reasons.join('; '),
      web: {
        ...webTotal,
        shareOfWebImpressions: shareOf('impressions'),
        shareOfWebClicks: shareOf('clicks'),
      },
      webPages: pages,
      discover,
    };
  });
  const statuses = windows.map((window) => window.status);
  return {
    status: statuses.length === 0 ? 'unavailable'
      : (statuses.every((status) => status === 'available') ? 'available'
        : (statuses.some((status) => status !== 'unavailable') ? 'partial' : 'unavailable')),
    scope: GENERATIVE_AI_SCOPE,
    firstMeasuredDate: GENERATIVE_AI_START_DATE,
    notes: [...GENERATIVE_AI_NOTES],
    windows,
    daily: buildGenerativeAiDaily(raw.daily),
  };
}

const pageRowSummary = (row) => ({
  url: row.key,
  clicks: row.clicks,
  impressions: row.impressions,
  position: row.position,
});

export function deriveWindows(observedAt) {
  const end = new Date(Date.parse(observedAt));
  const endDate = new Date(end.getTime() - 86_400_000);
  const iso = (date) => date.toISOString().slice(0, 10);
  return Object.entries(WINDOW_DAYS).map(([label, days]) => ({
    label,
    startDate: iso(new Date(endDate.getTime() - (days - 1) * 86_400_000)),
    endDate: iso(endDate),
  }));
}

function repositoryRevision() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

/**
 * Build the snapshot.
 *
 * `reportedTotals` is where a Search Console coverage report total goes when
 * the operator has one. Whenever a total is present and larger than the rows
 * we saw, the snapshot says so and refuses to treat the sampled share as the
 * population share.
 */
const WATCHED_HOST = 'www.worldmonitor.app';
const WATCHED_PATH_PATTERN = /^\/[a-z0-9\-/]*$/;

/** Validate the committed watch list: a few site paths, each with a label. */
export function parseWatchList(raw) {
  invariant(raw && Array.isArray(raw.pages), 'the watch list has no pages array');
  const seen = new Set();
  return raw.pages.map((page) => {
    invariant(typeof page?.path === 'string' && WATCHED_PATH_PATTERN.test(page.path), `watched path ${page?.path} is not a site path`);
    invariant(typeof page.label === 'string' && page.label.trim() !== '', `watched path ${page.path} has no label`);
    invariant(!seen.has(page.path), `watched path ${page.path} is listed twice`);
    seen.add(page.path);
    return { path: page.path, label: page.label.trim(), issue: Number.isInteger(page.issue) ? page.issue : null };
  });
}

/**
 * One row per watched page: Google's state for that URL and its search
 * performance per window. A page missing from the sitemap was never
 * inspected, which is reported as such rather than as "not indexed". A page
 * absent from a complete page view had no impressions (zero); absent from a
 * truncated view it is unmeasured (null).
 */
export function buildWatchedPages(watchList, inventory, records, performanceRaw) {
  if (!watchList) return null;
  const byUrl = new Map(records.map((record) => [record.url, record]));
  const declared = new Set(inventory.urls.map((entry) => entry.url));
  return watchList.map((page) => {
    const url = `https://${WATCHED_HOST}${page.path}`;
    const record = byUrl.get(url) ?? null;
    const windows = performanceRaw.map(({ window, dimensions }) => {
      const view = dimensions?.page;
      const row = view?.rows?.find((candidate) => candidate.key === url) ?? null;
      const complete = Boolean(view?.recorded) && view.truncationReason === null;
      if (row) return { label: window.label, clicks: row.clicks, impressions: row.impressions, position: row.position ?? null };
      return complete
        ? { label: window.label, clicks: 0, impressions: 0, position: null }
        : { label: window.label, clicks: null, impressions: null, position: null };
    });
    return {
      ...page,
      url,
      inSitemap: declared.has(url),
      inspected: record !== null,
      verdict: record?.indexStatus?.verdict ?? null,
      coverageState: record?.indexStatus?.coverageState ?? null,
      lastCrawlTime: record?.indexStatus?.lastCrawlTime ?? null,
      googleCanonical: record?.indexStatus?.googleCanonical ?? null,
      liveStatus: record?.probe?.status ?? null,
      reason: record === null
        ? (declared.has(url) ? 'declared in the sitemap but not inspected this run' : 'not declared in any sitemap, so it was not inspected')
        : record.indexStatusReason,
      windows,
    };
  });
}

export async function collectGscSnapshot({
  transport,
  documents,
  observedAt,
  windows,
  sampleCap = DEFAULT_SAMPLE_CAP,
  concurrency = DEFAULT_CONCURRENCY,
  propertyKind = null,
  reportedTotals = {},
  querySet = null,
  watchList = null,
  revision = repositoryRevision(),
}) {
  const inventory = buildInventory(documents);
  invariant(inventory.urls.length > 0, 'the sitemap inventory is empty');
  // Search Analytics first: it is cheap, and an auth or permission failure
  // there must stop the run before any of the daily inspection quota is spent.
  const performanceRaw = await collectPerformance(transport, windows);
  const dailyRaw = await collectDaily(transport, windows);
  const reviewedQueries = await collectReviewedQueries(transport, windows, querySet);
  const nonBrandQueriesRaw = await collectNonBrandQueries(transport, windows);
  const queryPagesRaw = await collectQueryPages(transport, windows);
  // Last of the Search Analytics calls: new, optional, and isolated.
  const generativeAiRaw = await collectGenerativeAi(transport, windows);
  const { sample, records, quotaReason } = await collectIndexation(
    transport,
    inventory,
    { sampleCap, concurrency },
  );

  const declaredByFamily = countBy(inventory.urls, (entry) => entry.family);
  const declaredByKind = countBy(inventory.urls, (entry) => entry.kind);
  const declaredByHost = countBy(inventory.urls, (entry) => entry.host);

  const byFamily = groupIndexation(records, declaredByFamily, (r) => r.family, PAGE_FAMILIES);
  const byKind = groupIndexation(records, declaredByKind, (r) => r.kind, URL_KINDS);
  const byHost = groupIndexation(
    records,
    declaredByHost,
    (r) => r.host,
    Object.keys(declaredByHost),
  );

  const htmlRecords = records.filter((record) => record.kind === 'html');
  const htmlWithStatus = htmlRecords.filter((record) => record.indexStatus !== null);
  const htmlIndexed = htmlWithStatus.filter(
    (record) => record.indexStatus.verdict === INDEXED_VERDICT,
  );
  // The only cell that warrants attention: crawled and declined, not serving
  // noindex, and actually answering as HTML today.
  const actionable = htmlWithStatus.filter((record) => (
    isCrawledNotIndexed(record.indexStatus.coverageState)
    && !record.noindex
    && (record.observedKind === 'html' || record.observedKind === null)
    && (record.probe.status === null || (record.probe.status >= 200 && record.probe.status < 300))
  ));

  // A URL whose inspection failed or came back empty is an absence of a
  // measurement, not a "not indexed", so it keeps the sample incomplete.
  const inspectionErrors = records.filter((record) => record.inspectionError !== null);
  const unmeasured = records.filter((record) => record.indexStatus === null).length;
  const unmeasuredReason = unmeasured > 0
    ? `${unmeasured} ${unmeasured === 1 ? 'inspection' : 'inspections'} failed or returned no index status; the sample is not complete`
    : null;
  const sampleComplete = records.length === inventory.urls.length
    && quotaReason === null
    && unmeasured === 0;
  const samplingNotes = [];
  if (records.length < inventory.urls.length) {
    samplingNotes.push(
      `Inspected ${records.length} of ${inventory.urls.length} declared URLs. Shares below are measured over the inspected rows and are not projected onto the declared total.`,
    );
  }
  if (quotaReason) samplingNotes.push(quotaReason);
  if (unmeasuredReason) samplingNotes.push(`${unmeasuredReason}.`);
  for (const [label, total] of Object.entries(reportedTotals)) {
    const seen = records.filter(
      (record) => normalizeState(record.indexStatus?.coverageState) === normalizeState(label),
    ).length;
    const rowWord = seen === 1 ? 'row' : 'rows';
    samplingNotes.push(
      seen === total
        ? `The ${label} export is complete: ${seen} ${rowWord} for a reported total of ${total}.`
        : `The ${label} export is capped: ${seen} ${rowWord} for a reported total of ${total}. Do not multiply a share from these rows up to ${total}.`,
    );
  }

  const performance = buildPerformance(performanceRaw, inventory, byFamily, dailyRaw, nonBrandQueriesRaw, queryPagesRaw);
  performance.generativeAi = buildGenerativeAi(generativeAiRaw, performance.windows, inventory);
  for (const window of performance.generativeAi.windows) {
    if (window.status !== 'available') samplingNotes.push(`Generative AI ${window.label}: ${window.reason}`);
  }
  for (const window of performance.windows) {
    if (window.status !== 'available') samplingNotes.push(`${window.label}: ${window.reason}`);
    if (window.unmapped.urls > 0) {
      samplingNotes.push(
        `${window.label}: ${window.unmapped.urls} page rows map to no family (${window.unmapped.impressions} impressions). They count in the totals and are listed under unmapped.`,
      );
    }
  }
  // A family's HTML count is exact only when every declared HTML URL in it
  // returned an index status; otherwise it is null rather than an undercount.
  const htmlDeclaredByFamily = countBy(
    inventory.urls.filter((entry) => entry.kind === 'html'),
    (entry) => entry.family,
  );
  const htmlIndexedByFamily = {};
  for (const [family, declared] of Object.entries(htmlDeclaredByFamily)) {
    const measured = htmlWithStatus.filter((record) => record.family === family);
    htmlIndexedByFamily[family] = measured.length === declared
      ? measured.filter((record) => record.indexStatus.verdict === INDEXED_VERDICT).length
      : null;
  }

  const flagged = (predicate, mapper) => records
    .filter(predicate)
    .slice(0, MAX_FLAGGED_URLS)
    .map(mapper);

  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    pageFamilySchemaVersion: PAGE_FAMILY_SCHEMA_VERSION,
    snapshotId: `gsc-${observedAt.slice(0, 10)}`,
    observedAt,
    repositoryRevision: revision,
    source: transport.kind,
    // The property identifier belongs in operator configuration only. Its
    // shape is recorded so a reader knows whether the numbers cover every
    // host in the property.
    property: null,
    propertyKind,
    sitemaps: inventory.sitemaps,
    inventory: {
      declared: inventory.urls.length,
      byFamily: declaredByFamily,
      byKind: declaredByKind,
      byHost: declaredByHost,
    },
    indexation: {
      status: records.length === 0 ? 'unavailable' : (sampleComplete ? 'available' : 'partial'),
      reason: records.length === 0
        ? (quotaReason ?? 'no URL was inspected')
        : (sampleComplete ? null : (quotaReason ?? unmeasuredReason ?? 'the inspection sample is capped')),
      sample: {
        cap: sampleCap,
        selected: sample.length,
        inspected: records.length,
        declared: inventory.urls.length,
        complete: sampleComplete,
        basis: 'round-robin across page families',
        extrapolated: false,
      },
      byFamily,
      byKind,
      byHost,
      htmlPages: {
        declared: declaredByKind.html ?? 0,
        inspected: htmlRecords.length,
        withIndexStatus: htmlWithStatus.length,
        indexed: htmlWithStatus.length > 0 ? htmlIndexed.length : null,
        indexedReason: htmlWithStatus.length > 0
          ? null
          : 'no HTML page in the sample returned an index status',
        indexedShare: share(htmlIndexed.length, htmlWithStatus.length, 'inspected-html'),
        indexedByFamily: htmlIndexedByFamily,
        crawledNotIndexed: htmlWithStatus.filter(
          (record) => isCrawledNotIndexed(record.indexStatus.coverageState),
        ).length,
        discoveredNotCrawled: htmlWithStatus.filter(
          (record) => isDiscoveredNotCrawled(record.indexStatus.coverageState),
        ).length,
        actionable: actionable.length,
        actionableUrls: actionable.slice(0, MAX_FLAGGED_URLS).map((record) => ({
          url: record.url,
          family: record.family,
          host: record.host,
          coverageState: record.indexStatus.coverageState,
          liveStatus: record.probe.status,
          liveContentType: record.probe.contentType,
        })),
      },
      topNotIndexedReasons: topCoverageReasons(records),
      inspectionErrors: inspectionErrors.slice(0, MAX_FLAGGED_URLS).map((record) => ({
        url: record.url,
        family: record.family,
        reason: record.inspectionError,
      })),
      canonicalMismatches: flagged(
        (record) => record.indexStatus?.googleCanonical
          && record.indexStatus.userCanonical
          && record.indexStatus.googleCanonical !== record.indexStatus.userCanonical,
        (record) => ({
          url: record.url,
          family: record.family,
          host: record.host,
          googleCanonical: record.indexStatus.googleCanonical,
          userCanonical: record.indexStatus.userCanonical,
          coverageState: record.indexStatus.coverageState,
        }),
      ),
      liveStateDisagreements: flagged(
        (record) => record.disagreement !== null,
        (record) => ({
          url: record.url,
          family: record.family,
          host: record.host,
          coverageState: record.indexStatus?.coverageState ?? null,
          liveStatus: record.probe.status,
          liveLocation: record.probe.location,
          liveRobotsTag: record.probe.xRobotsTag,
          disagreement: record.disagreement,
        }),
      ),
      kindDisagreements: flagged(
        (record) => record.observedKind !== null && record.observedKind !== record.kind,
        (record) => ({
          url: record.url,
          declaredKind: record.kind,
          observedKind: record.observedKind,
          contentType: record.probe.contentType,
        }),
      ),
    },
    performance,
    reviewedQueries,
    watchedPages: buildWatchedPages(watchList, inventory, records, performanceRaw),
    samplingNotes,
    guardrails: [
      'Shares are measured over inspected rows. No sampled share is projected onto a reported total.',
      'Google coverage state and the live probe status are both recorded; disagreement is flagged, never resolved.',
      'Property identifiers and credentials stay in operator configuration and never reach this file.',
    ],
  };
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

/**
 * The daily record kept past Google's retention.
 *
 * Search Analytics keeps about 16 months, and each weekly snapshot stores only
 * its own 90 days, so older days are lost unless something keeps them. Every
 * run asks for the whole retained range of each series in one request and
 * overwrites the stored days it returns; days it does not return stay
 * as they were. Rows are upserted by date and never deleted. The first run
 * is therefore the backfill, and a series that failed one week fills in the
 * next. Only final data is requested, so a day
 * that is still being counted is absent until it is final, never stored low.
 *
 * Monthly generative AI page rows answer which pages AI features show. A month
 * is fetched once it is complete and kept from then on.
 */
export const HISTORY_SCHEMA_VERSION = 1;
const HISTORY_RETENTION_MONTHS = 16;
const MAX_HISTORY_MONTH_PAGES = 50;
const MONTH_SETTLE_DAYS = 5;
export const HISTORY_SERIES = Object.freeze({
  web: { view: 'daily', firstDate: null, fields: ['clicks', 'impressions', 'position'] },
  webNonBrand: { view: 'dailyNonBrand', firstDate: null, fields: ['clicks', 'impressions'] },
  webGenerativeAi: { view: 'aiWebDaily', firstDate: GENERATIVE_AI_START_DATE, fields: ['clicks', 'impressions'] },
  discoverGenerativeAi: { view: 'aiDiscoverDaily', firstDate: GENERATIVE_AI_START_DATE, fields: ['clicks', 'impressions'] },
});
export const HISTORY_LABEL = 'history';
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** The oldest date Search Analytics still serves for a range ending on `endDate`. */
export function retentionStartDate(endDate) {
  const end = new Date(`${endDate}T00:00:00Z`);
  const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - HISTORY_RETENTION_MONTHS, end.getUTCDate() + 1));
  return isoDay(start.getTime());
}

/** Complete, settled calendar months from the generative AI start up to `endDate`. */
export function completeMonths(endDate) {
  const months = [];
  // Final data for the last days of a month can arrive a few days late, and a
  // month is stored once, so it waits until those days are safely final.
  const settled = isoDay(Date.parse(`${endDate}T00:00:00Z`) - MONTH_SETTLE_DAYS * 86_400_000);
  const first = new Date(`${GENERATIVE_AI_START_DATE.slice(0, 7)}-01T00:00:00Z`);
  for (let cursor = first; ; cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1))) {
    const last = isoDay(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 0));
    if (last > settled) break;
    const startDate = isoDay(cursor.getTime());
    months.push({
      month: startDate.slice(0, 7),
      startDate: startDate < GENERATIVE_AI_START_DATE ? GENERATIVE_AI_START_DATE : startDate,
      endDate: last,
    });
  }
  return months;
}

export async function collectGscHistory(transport, { endDate, existing = null }) {
  const retained = retentionStartDate(endDate);
  const series = {};
  for (const [name, spec] of Object.entries(HISTORY_SERIES)) {
    const startDate = spec.firstDate && spec.firstDate > retained ? spec.firstDate : retained;
    const window = { label: HISTORY_LABEL, startDate, endDate };
    const view = await collectOptionalView(spec.view, () => collectSiteView(transport, window, spec.view));
    series[name] = view.status === 'available'
      ? {
        status: 'available',
        reason: null,
        startDate,
        endDate,
        rows: view.rows
          .filter((row) => typeof row.key === 'string')
          .map((row) => {
            const entry = { date: row.key };
            for (const field of spec.fields) {
              entry[field] = field === 'position'
                ? (row.position === null ? null : roundTo(row.position, 2))
                : row[field];
            }
            return entry;
          }),
      }
      : { status: 'unavailable', reason: view.reason, startDate, endDate, rows: [] };
  }
  const stored = new Set((existing?.generativeAiPagesByMonth ?? []).map((entry) => entry.month));
  const months = [];
  for (const month of completeMonths(endDate)) {
    if (stored.has(month.month)) continue;
    const window = { label: `${HISTORY_LABEL}:${month.month}`, startDate: month.startDate, endDate: month.endDate };
    const collected = await collectGenerativeAiPages(transport, window, 'aiWebPage');
    months.push({ ...month, collected });
  }
  return { endDate, retainedFrom: retained, series, months };
}

/**
 * Upsert by date and never delete. A stored day Google no longer returns, at
 * the retention edge or in an empty answer, is exactly what this file keeps.
 */
function mergeRows(previous, fetched) {
  if (fetched.status !== 'available') return previous;
  const byDate = new Map(previous.map((row) => [row.date, row]));
  for (const row of fetched.rows) byDate.set(row.date, row);
  return [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
}

/**
 * Fold one collection into the stored history. A series that failed keeps its
 * stored rows and records why it was not refreshed.
 */
export function mergeGscHistory(existing, collected, { inventory = null, updatedAt }) {
  const routeFamily = new Map((inventory?.urls ?? []).map((entry) => [entry.url, entry]));
  const series = {};
  for (const [name, spec] of Object.entries(HISTORY_SERIES)) {
    const previous = existing?.series?.[name] ?? null;
    const fetched = collected.series[name];
    const rows = mergeRows(previous?.rows ?? [], fetched);
    // The span successful refreshes measured: from the first date one asked
    // for to the last final date one returned. A requested day Google did not
    // return may only be not final yet, so it does not count as measured.
    // Weekly refreshes each reach back 16 months, so successive spans overlap.
    const before = previous?.coverage ?? null;
    const returnedThrough = fetched.status === 'available' && fetched.rows.length > 0
      ? fetched.rows.reduce((last, row) => (row.date > last ? row.date : last), fetched.rows[0].date)
      : null;
    const endDate = [before?.endDate ?? null, returnedThrough]
      .filter(Boolean)
      .reduce((left, right) => (left > right ? left : right), null);
    const coverage = fetched.status === 'available' && endDate
      ? {
        startDate: before && before.startDate < fetched.startDate ? before.startDate : fetched.startDate,
        endDate,
      }
      : before;
    series[name] = {
      view: spec.view,
      basis: name === 'discoverGenerativeAi' ? 'by-page-aggregation' : 'by-property',
      fields: spec.fields,
      firstMeasurableDate: spec.firstDate,
      firstDate: rows[0]?.date ?? null,
      lastDate: rows.at(-1)?.date ?? null,
      coverage,
      lastRefresh: fetched.status === 'available'
        ? { status: 'available', reason: null, startDate: fetched.startDate, endDate: fetched.endDate, rowsReturned: fetched.rows.length }
        : { status: 'unavailable', reason: fetched.reason, startDate: fetched.startDate, endDate: fetched.endDate, rowsReturned: null },
      rows,
    };
  }
  const months = new Map((existing?.generativeAiPagesByMonth ?? []).map((entry) => [entry.month, entry]));
  for (const { month, startDate, endDate, collected: pages } of collected.months) {
    if (!pages.recorded) continue;
    const built = buildGenerativeAiPages(pages, routeFamily, { limit: MAX_HISTORY_MONTH_PAGES });
    if (built.status === 'partial') continue;
    months.set(month, {
      month,
      startDate,
      endDate,
      basis: built.basis,
      clicks: built.clicks,
      impressions: built.impressions,
      ctr: built.ctr,
      rowCount: built.rowCount,
      byFamily: built.byFamily,
      topPages: built.topPages,
    });
  }
  const pending = collected.months.filter((entry) => !months.has(entry.month))
    .map((entry) => ({ month: entry.month, reason: entry.collected.reason ?? entry.collected.truncationReason ?? 'not collected' }));
  return {
    schemaVersion: HISTORY_SCHEMA_VERSION,
    updatedAt,
    source: 'Search Console Search Analytics, dataState final, by date',
    notes: [
      'Dates are Pacific Time, as Search Console reports them.',
      'A date with no row was not reported: no data, or not yet final. It is not a zero.',
      ...GENERATIVE_AI_NOTES,
      'Discover cannot be totalled by property, so its daily rows count a search once per page shown.',
    ],
    series,
    generativeAiPagesByMonth: [...months.values()].sort((left, right) => left.month.localeCompare(right.month)),
    pendingMonths: pending,
  };
}

/**
 * Sums per month. A month inside a range the series last answered for counts
 * a missing date as zero: an unfiltered by-property total has no privacy
 * threshold, so no row there means no impressions. Outside that range the
 * month is not measured.
 */
function monthlyRollup(series, { from = null, to = null } = {}) {
  const months = new Map();
  const refresh = series.lastRefresh;
  if (refresh.status === 'available') {
    const first = series.firstDate && series.firstDate < refresh.startDate ? series.firstDate : refresh.startDate;
    for (let cursor = Date.parse(`${first.slice(0, 7)}-01T00:00:00Z`); isoDay(cursor) <= refresh.endDate;) {
      const date = new Date(cursor);
      months.set(isoDay(cursor).slice(0, 7), { days: 0, clicks: 0, impressions: 0 });
      cursor = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
    }
  }
  for (const row of series.rows) {
    if (from && row.date < from) continue;
    if (to && row.date > to) continue;
    const month = row.date.slice(0, 7);
    if (!months.has(month)) months.set(month, { days: 0, clicks: 0, impressions: 0 });
    const entry = months.get(month);
    entry.days += 1;
    entry.clicks += row.clicks ?? 0;
    entry.impressions += row.impressions ?? 0;
  }
  return months;
}

export function renderGscHistoryMarkdown(history) {
  const lines = ['# Search Console daily history', ''];
  lines.push(`Updated ${history.updatedAt.slice(0, 10)} by \`scripts/seo-gsc-collect.mjs\`. The rows live in \`search.json\`; this file is generated from it.`);
  lines.push('');
  for (const note of history.notes) lines.push(`- ${note}`);
  lines.push('');
  lines.push('## Series');
  lines.push('');
  lines.push('| Series | First date | Last date | Days stored | Last refresh |');
  lines.push('|---|---|---|---:|---|');
  for (const [name, series] of Object.entries(history.series)) {
    const refresh = series.lastRefresh.status === 'available'
      ? `${series.lastRefresh.startDate} to ${series.lastRefresh.endDate}, ${series.lastRefresh.rowsReturned} rows`
      : `failed: ${markdownCell(series.lastRefresh.reason)}`;
    lines.push(`| ${name} | ${series.firstDate ?? 'n/a'} | ${series.lastDate ?? 'n/a'} | ${series.rows.length} | ${refresh} |`);
  }
  lines.push('');
  lines.push('## By month');
  lines.push('');
  lines.push('Sums of the stored days; Days is how many dates Google reported, so a month in progress or at the edge of retention is partial.');
  lines.push('');
  lines.push('| Month | Days | Web impressions | Web clicks | Non-brand impressions | Non-brand clicks | AI impressions | AI clicks | AI share of web impressions | Discover AI impressions |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  const web = monthlyRollup(history.series.web);
  // The AI share compares the same days: those inside both series' measured
  // coverage, from the AI start date on. Older stored rows stay in history.
  const webCoverage = history.series.web.coverage ?? null;
  const aiCoverage = history.series.webGenerativeAi.coverage ?? null;
  const latest = (...dates) => dates.reduce((left, right) => (left > right ? left : right));
  const earliest = (...dates) => dates.reduce((left, right) => (left < right ? left : right));
  const commonStart = webCoverage && aiCoverage
    ? latest(GENERATIVE_AI_START_DATE, webCoverage.startDate, aiCoverage.startDate)
    : null;
  const commonEnd = webCoverage && aiCoverage ? earliest(webCoverage.endDate, aiCoverage.endDate) : null;
  const shareWindow = commonStart && commonEnd && commonStart <= commonEnd
    ? { from: commonStart, to: commonEnd }
    : { from: '9999-12-31', to: '0000-00-00' };
  const webForShare = monthlyRollup(history.series.web, shareWindow);
  const aiForShare = monthlyRollup(history.series.webGenerativeAi, shareWindow);
  const nonBrand = monthlyRollup(history.series.webNonBrand);
  const ai = monthlyRollup(history.series.webGenerativeAi);
  const discover = monthlyRollup(history.series.discoverGenerativeAi);
  const monthNames = [...new Set([...history.series.web.rows, ...history.series.webGenerativeAi.rows]
    .map((row) => row.date.slice(0, 7)))].sort();
  const aiMonth = GENERATIVE_AI_START_DATE.slice(0, 7);
  for (const month of monthNames) {
    const w = web.get(month) ?? null;
    const nb = nonBrand.get(month) ?? null;
    const a = month >= aiMonth ? (ai.get(month) ?? null) : null;
    const d = month >= aiMonth ? (discover.get(month) ?? null) : null;
    const base = webForShare.get(month) ?? null;
    const shared = month >= aiMonth ? (aiForShare.get(month) ?? null) : null;
    const aiShare = shared && base && base.impressions > 0 ? shared.impressions / base.impressions : null;
    lines.push(`| ${month} | ${w?.days ?? 0} | ${number(w?.impressions ?? null)} | ${number(w?.clicks ?? null)} | ${number(nb?.impressions ?? null)} | ${number(nb?.clicks ?? null)} | ${number(a?.impressions ?? null)} | ${number(a?.clicks ?? null)} | ${percent(aiShare)} | ${number(d?.impressions ?? null)} |`);
  }
  lines.push('');
  lines.push(`AI columns before ${aiMonth} read n/a because Google did not measure them, not because they were zero. The AI share divides AI by web impressions over the same days: ${shareWindow.from <= shareWindow.to ? `${shareWindow.from} through ${shareWindow.to}, the days both series have final data for` : 'none yet, because the two series share no measured days'}.`);
  lines.push('');
  lines.push('## Pages shown in AI features, by month');
  lines.push('');
  if (history.generativeAiPagesByMonth.length === 0) {
    lines.push('No complete month has been collected yet.');
    lines.push('');
  }
  for (const month of history.generativeAiPagesByMonth) {
    lines.push(`### ${month.month} (${month.startDate} to ${month.endDate})`);
    lines.push('');
    lines.push(`${month.rowCount} pages, ${month.impressions} impressions and ${month.clicks} clicks summed over page rows.`);
    lines.push('');
    lines.push('| Page | Family | AI impressions | AI clicks |');
    lines.push('|---|---|---:|---:|');
    for (const page of month.topPages.slice(0, 10)) {
      lines.push(`| ${markdownCell(page.url)} | ${page.family ?? 'unmapped'} | ${page.impressions} | ${page.clicks} |`);
    }
    lines.push('');
  }
  for (const entry of history.pendingMonths) lines.push(`- ${entry.month} not collected yet: ${entry.reason}`);
  if (history.pendingMonths.length > 0) lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/**
 * Refuse to write anything that looks like a credential or a property id.
 *
 * The collector already picks named fields, so this is the belt to that
 * braces: a future field addition that reintroduces a payload copy fails here
 * rather than in a published commit.
 */
export function assertNoSecrets(serialized, { property = null } = {}) {
  for (const marker of SECRET_MARKERS) {
    invariant(
      !serialized.includes(marker),
      `refusing to write output containing ${marker}`,
    );
  }
  // A URL-prefix property is the site's own public origin, which every URL in
  // the snapshot starts with. Only an opaque identifier can leak.
  if (typeof property === 'string' && property !== '' && !/^https?:\/\//i.test(property)) {
    invariant(
      !serialized.includes(property),
      'refusing to write output containing the property identifier',
    );
  }
  return serialized;
}

/**
 * Sum a daily series into seven-day periods ending on its latest date, oldest
 * first, so the newest period is always a full seven days. These are rolling
 * periods, not Monday-to-Sunday weeks. Rows are bucketed by date rather than
 * by position, because Google omits a day with no data instead of returning a
 * zero row.
 */
export function weeklyTotals(rows) {
  if (rows.length === 0) return [];
  const DAY_MS = 86_400_000;
  const last = Date.parse(rows.at(-1).date);
  const buckets = new Map();
  for (const row of rows) {
    const index = Math.floor((last - Date.parse(row.date)) / (7 * DAY_MS));
    if (!buckets.has(index)) buckets.set(index, []);
    buckets.get(index).push(row);
  }
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  return [...buckets.entries()]
    .sort(([left], [right]) => right - left)
    .map(([index, slice]) => {
      const sum = (field) => (slice.some((row) => row[field] === null)
        ? null
        : slice.reduce((total, row) => total + row[field], 0));
      return {
        startDate: iso(last - (index * 7 + 6) * DAY_MS),
        endDate: iso(last - index * 7 * DAY_MS),
        days: slice.length,
        impressions: sum('impressions'),
        clicks: sum('clicks'),
        nonBrandImpressions: sum('nonBrandImpressions'),
        nonBrandClicks: sum('nonBrandClicks'),
      };
    });
}

function dailyRangeDescription(daily) {
  const lastReturnedDate = daily.rows.at(-1)?.date ?? null;
  return lastReturnedDate && lastReturnedDate !== daily.endDate
    ? `requested ${daily.startDate} to ${daily.endDate}, last returned date ${lastReturnedDate}`
    : `${daily.startDate} to ${daily.endDate}`;
}

function isIndexedCoverageState(state) {
  return typeof state === 'string' && /^(?:submitted and indexed|indexed\b)/i.test(state);
}

function formatSignedPp(delta) {
  if (delta === null || delta === undefined) return 'n/a';
  const pp = delta * 100;
  return `${pp >= 0 ? '+' : ''}${pp.toFixed(2)} pp`;
}

function renderPositionBuckets(list, previousSnapshot) {
  const pb = list?.positionBuckets;
  if (!pb || !Array.isArray(pb.buckets)) return [];
  const lines = [`### Non-brand position buckets (${list.window})`, ''];
  lines.push(`All ${pb.totalQueries} non-brand queries grouped by 28d average position. Blended CTR: ${percent(pb.blendedCtr)} all / ${percent(pb.humanBlendedCtr)} excluding likely automated; equal-weighted Pos 1-10 CTR: ${percent(pb.top10EqualBucketCtr)} all / ${percent(pb.humanTop10EqualBucketCtr)} human.`);
  const prevPb = previousSnapshot?.performance?.nonBrandQueries?.positionBuckets;
  const mix = prevPb?.buckets ? computeMixAdjustedCtr(pb.buckets, prevPb.buckets, { excludeLikelyAutomated: true }) : null;
  if (mix) {
    const prevDate = previousSnapshot.observedAt?.slice(0, 10) ?? 'previous';
    const fullCoverage = mix.matchedCurrentImpressionShare === 1 && mix.matchedReferenceImpressionShare === 1;
    if (fullCoverage) {
      lines.push(`Mix-adjusted human CTR vs \`${prevDate}\` (${mix.matchedBuckets} matched buckets): ${percent(mix.referenceCtr)} -> ${percent(mix.currentUnadjustedCtr)} unadjusted; **${percent(mix.mixAdjustedCtr)}** at \`${prevDate}\` position weights (within-bucket change ${formatSignedPp(mix.withinBucketDelta)}, position-mix shift ${formatSignedPp(mix.mixShiftDelta)}).`);
    } else {
      lines.push(`Mix-adjusted human CTR vs \`${prevDate}\` (${mix.matchedBuckets} matched buckets covering ${percent(mix.matchedCurrentImpressionShare)} of current / ${percent(mix.matchedReferenceImpressionShare)} of prior impressions): matched-only ${percent(mix.referenceCtr)} -> ${percent(mix.currentUnadjustedCtr)} unadjusted (overall ${percent(mix.overallReferenceCtr)} -> ${percent(mix.overallCurrentCtr)}); **${percent(mix.mixAdjustedCtr)}** matched-only at \`${prevDate}\` position weights (matched within-bucket ${formatSignedPp(mix.withinBucketDelta)}, matched mix shift ${formatSignedPp(mix.mixShiftDelta)}).`);
    }
  }
  lines.push('');
  lines.push('| Position bucket | Queries | Impressions | Clicks | CTR | Human imp (excl. auto) | Human clicks | Human CTR | Avg pos |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const bucket of pb.buckets) {
    lines.push([
      `| ${bucket.label}`,
      bucket.queries,
      bucket.impressions,
      bucket.clicks,
      percent(bucket.ctr),
      bucket.humanImpressions,
      bucket.humanClicks,
      percent(bucket.humanCtr),
      `${bucket.averagePosition === null ? 'n/a' : bucket.averagePosition.toFixed(2)} |`,
    ].join(' | '));
  }
  lines.push('');
  return lines;
}

function renderSearchTotals(performance, { previousSnapshot = null } = {}) {
  const lines = ['## Search totals', ''];
  lines.push('Counted by property: one search is one impression however many of our');
  lines.push('URLs it shows, as in the Search Console performance chart. The page-row');
  lines.push('sum counts the same search once per URL, so it runs higher.');
  lines.push('');
  lines.push('| Window | Impressions | Clicks | Brand impressions | Non-brand impressions | Non-brand clicks | Anonymized impressions | Non-brand share | Page-row sum impressions |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const window of performance.windows) {
    const site = window.siteTotals;
    lines.push([
      `| ${window.label} (${window.startDate} to ${window.endDate})`,
      number(site.all?.impressions ?? null),
      number(site.all?.clicks ?? null),
      number(site.brand?.impressions ?? null),
      number(site.nonBrand?.impressions ?? null),
      number(site.nonBrand?.clicks ?? null),
      number(site.anonymized?.impressions ?? null),
      percent(site.nonBrandShare.value),
      `${window.totals.impressions} |`,
    ].join(' | '));
  }
  lines.push('');
  const unavailable = performance.windows.filter((window) => window.siteTotals.status !== 'available');
  for (const window of unavailable) lines.push(`- ${window.label}: ${window.siteTotals.reason}`);
  if (unavailable.length > 0) lines.push('');
  const brandPattern = performance.windows[0]?.siteTotals.brandPattern ?? BRAND_QUERY_PATTERN;
  lines.push(`Brand queries match \`${brandPattern}\`, case-insensitive. Google drops anonymized queries from any query-filtered view, so they are reported as the remainder.`);
  lines.push('');

  const { daily } = performance;
  lines.push('### Seven-day trend');
  lines.push('');
  if (daily.status === 'unavailable' || daily.rows.length === 0) {
    lines.push(`Not measured: ${daily.reason ?? 'the daily series returned no rows'}.`);
  } else {
    lines.push(`By property, ${dailyRangeDescription(daily)}, final data only. Each row is a seven-day period ending on the latest returned date, not a Monday-to-Sunday week. Days counts the dates Google returned; it omits a date with no data, and the oldest period can fall partly outside the window.`);
    lines.push('');
    lines.push('| Period | Days | Impressions | Clicks | Non-brand impressions | Non-brand clicks |');
    lines.push('|---|---:|---:|---:|---:|---:|');
    for (const week of weeklyTotals(daily.rows)) {
      lines.push(`| ${week.startDate} to ${week.endDate} | ${week.days} | ${number(week.impressions)} | ${number(week.clicks)} | ${number(week.nonBrandImpressions)} | ${number(week.nonBrandClicks)} |`);
    }
  }
  lines.push('');

  const primary = performance.windows[0] ?? null;
  if (primary && primary.topQueries.length > 0) {
    lines.push(`### Top queries (${primary.label})`);
    lines.push('');
    lines.push('| Query | Brand | Impressions | Clicks | CTR | Position |');
    lines.push('|---|---|---:|---:|---:|---:|');
    for (const row of primary.topQueries) {
      const ctr = row.impressions > 0 ? row.clicks / row.impressions : null;
      lines.push(`| ${queryCell(row.query)} | ${row.brand ? 'yes' : 'no'} | ${row.impressions} | ${row.clicks} | ${percent(ctr)} | ${row.position === null ? 'n/a' : row.position.toFixed(1)} |`);
    }
    lines.push('');
  }

  const list = performance.nonBrandQueries;
  if (list.summary === null) {
    lines.push(`Non-brand queries: unavailable (${list.reason}).`);
    lines.push('');
    return lines;
  }
  const { summary } = list;
  lines.push(`### Non-brand queries with few clicks (${list.window})`);
  lines.push('');
  lines.push(`${summary.likelyAutomatedQueries} of ${summary.queries} non-brand queries look automated, ${summary.likelyAutomatedImpressions} of ${summary.nonBrandImpressions} impressions. That is an inference from zero clicks and at least ${Math.round(list.method.minDesktopShare * 100)}% desktop, and the non-brand totals above still include them. Most impressions first, below ${Math.round(LOW_CLICK_CTR * 100)}% CTR.`);
  lines.push('');
  if (list.reason) {
    lines.push(`Top pages are withheld: ${list.reason}.`);
    lines.push('');
  }
  lines.push('| Query | Top page | Impressions | Clicks | CTR | Position | Desktop | Likely automated |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---|');
  const lowClick = list.rows
    .filter((row) => row.impressions > 0 && row.clicks / row.impressions < LOW_CLICK_CTR)
    .slice(0, MAX_LOW_CLICK_QUERIES_IN_SUMMARY);
  for (const row of lowClick) {
    const page = row.page === null ? 'n/a' : markdownCell(row.page.replace('https://www.worldmonitor.app', '') || '/');
    const desktop = row.desktopShare === null ? 'n/a' : `${Math.round(row.desktopShare * 100)}%`;
    lines.push(`| ${queryCell(row.query)} | ${page} | ${row.impressions} | ${row.clicks} | ${percent(row.clicks / row.impressions)} | ${row.position === null ? 'n/a' : row.position.toFixed(1)} | ${desktop} | ${row.likelyAutomated ? 'yes' : 'no'} |`);
  }
  lines.push('');
  lines.push(...renderPositionBuckets(list, previousSnapshot));
  return lines;
}

function renderReviewedQueries(section) {
  if (!section) return [];
  const lines = ['### Reviewed queries', ''];
  if (section.windows.length === 0) {
    lines.push(`Not measured: ${section.reason}.`, '');
    return lines;
  }
  lines.push(`One \`${section.operator}\` lookup per reviewed query (\`${section.querySetId}\`) and window, on the reviewed text lowercased with spaces collapsed, the form Search Console stores. Not reported means Google returned no row: the query fell below its privacy threshold or had no impressions. That is not a zero.`);
  lines.push('');
  lines.push('| Window | Looked up | Reported | Not reported | Unavailable |');
  lines.push('|---|---:|---:|---:|---:|');
  const count = (window, status) => window.lookups.filter((lookup) => lookup.status === status).length;
  for (const window of section.windows) {
    lines.push(`| ${window.label} | ${window.lookups.length} | ${count(window, 'reported')} | ${count(window, 'not-reported')} | ${count(window, 'unavailable')} |`);
  }
  lines.push('');
  const [primary] = section.windows;
  const reported = primary.lookups.filter((lookup) => lookup.status === 'reported');
  if (reported.length > 0) {
    lines.push(`| Reviewed query (${primary.label}) | Impressions | Clicks | CTR | Position |`);
    lines.push('|---|---:|---:|---:|---:|');
    for (const lookup of reported) {
      const ctr = lookup.impressions > 0 ? lookup.clicks / lookup.impressions : null;
      lines.push(`| ${markdownCell(lookup.query)} | ${lookup.impressions} | ${lookup.clicks} | ${percent(ctr)} | ${lookup.position === null ? 'n/a' : lookup.position.toFixed(1)} |`);
    }
    lines.push('');
  }
  return lines;
}

// Escape the backslash first, then the pipe that would end the table cell, and
// flatten line breaks.
const markdownCell = (value) => String(value)
  .replace(/\\/g, '\\\\')
  .replace(/\|/g, '\\|')
  .replace(/[\r\n]+/g, ' ');

// A query is user text in a report that merges without a person reading it, so
// nothing in it may render as a link, image or HTML. `:` and `.` are included
// because GFM autolinks a bare URL, www. host or email address.
export const queryCell = (value) => String(value)
  .replace(/[\\|`*_[\]()<>!~:.]/g, '\\$&')
  .replace(/[\r\n]+/g, ' ');

const percent = (ratio) => (ratio === null ? 'n/a' : `${(ratio * 100).toFixed(1)}%`);
const number = (value) => (value === null ? 'n/a' : String(value));
const urlList = (entries) => (
  entries.length === 0
    ? 'n/a'
    : entries.map((entry) => `${entry.url} (${entry.impressions})`).join('<br>')
);

function renderGenerativeAi(section) {
  const lines = ['## Google AI features (AI Overviews and AI Mode)', ''];
  if (!section) {
    lines.push('Not collected: this snapshot predates the generative AI scope.', '');
    return lines;
  }
  for (const note of section.notes) lines.push(`- ${note}`);
  lines.push('');
  lines.push('| Window | AI impressions | AI clicks | AI CTR | Share of web impressions | Share of web clicks | Discover AI impressions | Discover AI clicks |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const window of section.windows) {
    const range = `${window.label} (${window.startDate} to ${window.endDate})${window.clamped ? ', clamped' : ''}`;
    lines.push([
      `| ${range}`,
      number(window.web?.impressions ?? null),
      number(window.web?.clicks ?? null),
      percent(window.web?.ctr ?? null),
      percent(window.web?.shareOfWebImpressions.value ?? null),
      percent(window.web?.shareOfWebClicks.value ?? null),
      number(window.discover?.impressions ?? null),
      `${number(window.discover?.clicks ?? null)} |`,
    ].join(' | '));
  }
  lines.push('');
  for (const window of section.windows.filter((entry) => entry.status !== 'available')) {
    lines.push(`- ${window.label}: ${window.reason}`);
  }
  if (section.windows.some((entry) => entry.status !== 'available')) lines.push('');
  lines.push('Discover totals are page-row sums: Google cannot total Discover by property.');
  lines.push('');

  const { daily } = section;
  lines.push('### AI seven-day trend');
  lines.push('');
  if (daily.status !== 'available' || daily.rows.length === 0) {
    lines.push(`Not measured: ${daily.reason ?? 'the daily series returned no rows'}.`);
  } else {
    lines.push(`By property, ${dailyRangeDescription(daily)}, final data only. Each row is a seven-day period ending on the latest date Google returned for this series.`);
    lines.push('');
    lines.push('| Period | Days | AI impressions | AI clicks | AI CTR |');
    lines.push('|---|---:|---:|---:|---:|');
    const weeks = weeklyTotals(daily.rows.map((row) => ({ ...row, nonBrandImpressions: null, nonBrandClicks: null })));
    for (const week of weeks) {
      const ctr = week.impressions > 0 ? week.clicks / week.impressions : null;
      lines.push(`| ${week.startDate} to ${week.endDate} | ${week.days} | ${number(week.impressions)} | ${number(week.clicks)} | ${percent(ctr)} |`);
    }
  }
  lines.push('');

  const primary = section.windows.find((window) => window.webPages?.status !== 'unavailable' && window.webPages) ?? null;
  if (primary && primary.webPages.topPages.length > 0) {
    lines.push(`### Pages shown in AI features (${primary.label})`);
    lines.push('');
    lines.push('| Page | Family | AI impressions | AI clicks | AI CTR |');
    lines.push('|---|---|---:|---:|---:|');
    for (const page of primary.webPages.topPages) {
      lines.push(`| ${markdownCell(page.url)} | ${page.family ?? 'unmapped'} | ${page.impressions} | ${page.clicks} | ${percent(page.ctr)} |`);
    }
    lines.push('');
    lines.push('| Family | Pages | AI impressions | AI clicks | AI CTR |');
    lines.push('|---|---:|---:|---:|---:|');
    for (const [family, entry] of Object.entries(primary.webPages.byFamily)) {
      lines.push(`| ${family} | ${entry.urls} | ${entry.impressions} | ${entry.clicks} | ${percent(entry.ctr)} |`);
    }
    lines.push('');
  }
  return lines;
}

export function renderGscMarkdown(snapshot, { previousSnapshot = null } = {}) {
  const primary = snapshot.performance.windows[0] ?? null;
  const lines = [];
  lines.push(`# Search Console snapshot ${snapshot.observedAt.slice(0, 10)}`);
  lines.push('');
  lines.push(`Source: \`${snapshot.source}\`. Repository revision \`${snapshot.repositoryRevision}\`.`);
  lines.push(`Property identifier: withheld (kind: ${snapshot.propertyKind ?? 'unrecorded'}).`);
  lines.push('');
  lines.push('## Headline');
  lines.push('');
  lines.push(`- Declared URLs: ${snapshot.inventory.declared}`);
  lines.push(`- Inspected: ${snapshot.indexation.sample.inspected} (${snapshot.indexation.status})`);
  lines.push(
    `- HTML pages indexed: ${number(snapshot.indexation.htmlPages.indexed)} of ${snapshot.indexation.htmlPages.withIndexStatus} inspected (${percent(snapshot.indexation.htmlPages.indexedShare.value)})`,
  );
  lines.push(
    `- HTML pages crawled and declined, serving no \`noindex\`: ${snapshot.indexation.htmlPages.actionable}`,
  );
  lines.push(
    `- HTML pages discovered but not yet crawled: ${snapshot.indexation.htmlPages.discoveredNotCrawled}`,
  );
  lines.push(
    `- Live-state disagreements flagged: ${snapshot.indexation.liveStateDisagreements.length}`,
  );
  lines.push('');
  lines.push('Indexability is reported for declared HTML pages on their own. Render');
  lines.push('subresources and machine-readable twins are counted under `By declared kind`');
  lines.push('below (with live `Content-Type` mismatches flagged separately), because a');
  lines.push('coverage number that mixes them moves when the docs build renames a chunk');
  lines.push('rather than when a page changes.');
  lines.push('');

  lines.push(...renderSearchTotals(snapshot.performance, { previousSnapshot }));
  lines.push(...renderGenerativeAi(snapshot.performance.generativeAi ?? null));
  lines.push(...renderReviewedQueries(snapshot.reviewedQueries));

  lines.push('## By page family');
  lines.push('');
  lines.push('Impressions and clicks here are summed over page rows, so one search counts once per URL it shows. Non-brand impressions exclude brand and anonymized queries.');
  lines.push('');
  lines.push('| Family | Declared | Inspected | Indexed | Indexed share | Top declined reasons | Impressions | Non-brand impressions | Clicks | CTR | Impressions per indexed URL |');
  lines.push('|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|');
  // The union, not just the declared families: a family that earns impressions
  // without appearing in a sitemap is exactly the row worth seeing, and
  // iterating only the indexation keys would drop it.
  const reportedFamilies = PAGE_FAMILIES.filter((family) => (
    snapshot.indexation.byFamily[family] !== undefined
    || primary?.byFamily?.[family] !== undefined
  ));
  for (const family of reportedFamilies) {
    const index = snapshot.indexation.byFamily[family] ?? null;
    const perf = primary?.byFamily?.[family] ?? null;
    if (!index) {
      lines.push(
        `| ${family} | 0 | 0 | n/a | n/a | not declared in any sitemap | ${perf.impressions} | ${number(perf.nonBrandImpressions)} | ${perf.clicks} | ${percent(perf.ctr)} | n/a |`,
      );
      continue;
    }
    const declinedEntries = index.notIndexedCoverageStates
      ? Object.entries(index.notIndexedCoverageStates)
      : Object.entries(index.coverageStates).filter(([state]) => !isIndexedCoverageState(state));
    const reasons = index.indexed === null
      ? 'n/a'
      : declinedEntries
        .sort(([leftState, left], [rightState, right]) => right - left || leftState.localeCompare(rightState))
        .slice(0, 2)
        .map(([state, count]) => `${state} (${count})`)
        .join('; ') || 'None';
    lines.push([
      `| ${family}`,
      index.declared,
      index.inspected,
      number(index.indexed),
      percent(index.indexedShare.value),
      reasons,
      perf ? perf.impressions : 'n/a',
      perf ? number(perf.nonBrandImpressions) : 'n/a',
      perf ? perf.clicks : 'n/a',
      perf ? percent(perf.ctr) : 'n/a',
      `${perf ? number(perf.impressionsPerIndexedUrl) : 'n/a'} |`,
    ].join(' | '));
  }
  lines.push('');

  lines.push('## By declared kind');
  lines.push('');
  lines.push('Grouped by declared URL kind from sitemap classification. Live probe `Content-Type` mismatches are listed below without removing the URL from its declared inventory.');
  lines.push('');
  lines.push('| Declared kind | Declared | Inspected | Indexed | Crawled and declined | Discovered, not crawled | Serving noindex |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const kind of URL_KINDS) {
    const index = snapshot.indexation.byKind[kind];
    if (!index) continue;
    lines.push(`| ${kind} | ${index.declared} | ${index.inspected} | ${number(index.indexed)} | ${index.crawledNotIndexed} | ${index.discoveredNotCrawled} | ${index.servingNoindex} |`);
  }
  lines.push('');
  if (snapshot.indexation.kindDisagreements?.length > 0) {
    lines.push('### Observed response-kind mismatches');
    lines.push('');
    lines.push('| URL | Declared kind | Observed kind | Live Content-Type |');
    lines.push('|---|---|---|---|');
    for (const row of snapshot.indexation.kindDisagreements) {
      lines.push(`| ${markdownCell(row.url)} | ${markdownCell(row.declaredKind)} | ${markdownCell(row.observedKind)} | ${markdownCell(row.contentType ?? 'n/a')} |`);
    }
    lines.push('');
  }

  lines.push('## By host');
  lines.push('');
  lines.push('| Host | Declared | Inspected | Indexed |');
  lines.push('|---|---:|---:|---:|');
  for (const [host, index] of Object.entries(snapshot.indexation.byHost)) {
    lines.push(`| ${host} | ${index.declared} | ${index.inspected} | ${number(index.indexed)} |`);
  }
  lines.push('');
  lines.push(`Host classes in the property: ${HOST_CLASSES.join(', ')}.`);
  lines.push('');

  if (primary) {
    lines.push(`## Best and worst URLs (${primary.label})`);
    lines.push('');
    lines.push('| Family | Best by impressions | Worst by impressions |');
    lines.push('|---|---|---|');
    for (const [family, perf] of Object.entries(primary.byFamily)) {
      lines.push(`| ${family} | ${urlList(perf.bestUrls)} | ${urlList(perf.worstUrls)} |`);
    }
    lines.push('');
  }

  if (primary && primary.unmapped.urls > 0) {
    lines.push(`## URLs outside every family (${primary.label})`);
    lines.push('');
    lines.push(`${primary.unmapped.urls} page rows, ${primary.unmapped.impressions} impressions, ${primary.unmapped.clicks} clicks. They count in the totals above. Give each recurring one a family.`);
    lines.push('');
    lines.push('| URL | Impressions | Clicks | Reason |');
    lines.push('|---|---:|---:|---|');
    for (const row of primary.unmapped.topUrls) {
      lines.push(`| ${row.url} | ${row.impressions} | ${row.clicks} | ${row.reason} |`);
    }
    lines.push('');
  }

  if (snapshot.indexation.inspectionErrors.length > 0) {
    lines.push('## Failed inspections');
    lines.push('');
    lines.push('| URL | Family | Reason |');
    lines.push('|---|---|---|');
    for (const row of snapshot.indexation.inspectionErrors) {
      lines.push(`| ${row.url} | ${row.family} | ${row.reason} |`);
    }
    lines.push('');
  }

  if (snapshot.indexation.liveStateDisagreements.length > 0) {
    lines.push('## Google state versus live response');
    lines.push('');
    lines.push('Recorded, not resolved. A trend built on `coverageState` alone reports defects that no longer exist.');
    lines.push('');
    lines.push('| URL | Google state | Live status | Disagreement |');
    lines.push('|---|---|---:|---|');
    for (const row of snapshot.indexation.liveStateDisagreements) {
      lines.push(`| ${row.url} | ${row.coverageState ?? 'n/a'} | ${number(row.liveStatus)} | ${row.disagreement} |`);
    }
    lines.push('');
  }

  if (snapshot.indexation.canonicalMismatches.length > 0) {
    lines.push('## Canonical mismatches');
    lines.push('');
    lines.push('| URL | Google canonical | Declared canonical |');
    lines.push('|---|---|---|');
    for (const row of snapshot.indexation.canonicalMismatches) {
      lines.push(`| ${row.url} | ${row.googleCanonical} | ${row.userCanonical} |`);
    }
    lines.push('');
  }

  if (snapshot.watchedPages?.length) {
    lines.push('## Watched pages');
    lines.push('');
    lines.push('| Page | Google state | Last crawl | Live | 28d impressions | 28d clicks |');
    lines.push('|---|---|---|---:|---:|---:|');
    for (const page of snapshot.watchedPages) {
      const window = page.windows.find((entry) => entry.label === '28d');
      const state = page.coverageState ?? `n/a (${page.reason})`;
      lines.push(`| ${markdownCell(page.label)} (${page.path}) | ${markdownCell(state)} | ${page.lastCrawlTime ?? 'n/a'} | ${number(page.liveStatus)} | ${number(window?.impressions ?? null)} | ${number(window?.clicks ?? null)} |`);
    }
    lines.push('');
  }

  lines.push('## Sampling');
  lines.push('');
  if (snapshot.samplingNotes.length === 0) {
    lines.push('- The inspected set covers every declared URL.');
  } else {
    for (const note of snapshot.samplingNotes) lines.push(`- ${note}`);
  }
  lines.push('');
  lines.push('## Guardrails');
  lines.push('');
  for (const guardrail of snapshot.guardrails) lines.push(`- ${guardrail}`);
  lines.push('');
  return lines.join('\n');
}

/**
 * The lookups usable for `querySet`, by window label, and the note that says
 * how they were measured or why there are none.
 *
 * A snapshot that predates the lookups has no query rows. The top-query list is
 * not a fallback: no reviewed query appeared in it in any snapshot through
 * 2026-11-03, and its keys are lowercased, so most reviewed text could not match.
 */
function reviewedLookups(section, querySet) {
  const none = (note) => ({ byWindow: new Map(), note });
  if (!querySet) return none('No reviewed query set was supplied, so there are no query rows');
  if (!section) {
    return none('This snapshot predates reviewed-query lookups, so it has no query rows; the reviewed queries are unmeasured, not zero');
  }
  if (section.querySetId === null) return none(`Reviewed-query lookups were not collected: ${section.reason}`);
  const digest = computeQuerySetDigest(querySet);
  if (section.querySetId !== querySet.querySetId || section.querySetDigest !== digest) {
    const short = (value) => value.slice(0, 'sha256:'.length + 12);
    return none(`Reviewed-query lookups were made for query set ${section.querySetId} (${short(section.querySetDigest)}), not the supplied ${querySet.querySetId} (${short(digest)}), so no query rows are mapped`);
  }
  const count = (window, status) => window.lookups.filter((lookup) => lookup.status === status).length;
  const counts = section.windows
    .map((window) => `${window.label}: ${count(window, 'reported')} of ${window.lookups.length} reported, ${count(window, 'not-reported')} not reported, ${count(window, 'unavailable')} unavailable`)
    .join('; ');
  return {
    byWindow: new Map(section.windows.map((window) => [window.label, window.lookups])),
    note: `Query rows come from one Search Console lookup per reviewed query and window, on the reviewed text lowercased with spaces collapsed (${counts}). A query Search Console does not report has null metrics with that reason: it fell below Google's privacy threshold or had no impressions, which is not a zero`,
  };
}

/**
 * Shape the per-family numbers for `scripts/seo-ai-visibility-collector.mjs`.
 *
 * The scorecard stays the single report. This is the feed into it, not a
 * parallel one.
 *
 * - Window totals are the by-property `siteTotals.all`, the site aggregate the
 *   performance chart shows. The page-row sum counts one search once per URL
 *   it shows, so it is never passed off as a site total; without by-property
 *   totals the window metrics are null.
 * - Page-family rows are page-grouped sums, which is what a family can mean.
 *   A family with no page row in a truncated window is unmeasured, not zero,
 *   so it gets no row there.
 * - Query rows come from the snapshot's per-query lookups, one per reviewed
 *   query and window. A query Google did not report keeps null metrics with
 *   that reason. Pass `querySet`; lookups made for a different set are refused.
 *
 * `reason` is always set, because the collector downgrades a window without
 * full query and family coverage to partial and must say why.
 */
export function toScorecardSearchExport(snapshot, { querySet = null } = {}) {
  const { performance } = snapshot;
  if (performance.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: `Search Console performance was not collected: ${performance.reason}`,
    };
  }
  // The scorecard's indexedPages means HTML pages in the declared inventory.
  // The site total is only that number when every declared URL returned an
  // index status; a family row is exact when its own URLs all did. Anything
  // else is an absence of a measurement, so null.
  const { htmlPages, sample } = snapshot.indexation;
  const complete = sample.complete === true;
  const lookups = reviewedLookups(snapshot.reviewedQueries, querySet);
  const sentence = (text) => (/[.!?]$/.test(text) ? text : `${text}.`);
  const notes = [
    'Window totals are Search Console by-property site totals. Page-family rows sum page-grouped rows, where one search counts once per URL it shows, so they are not shares of the site total.',
    sentence(lookups.note),
    complete
      ? `indexedPages counts sitemap-declared HTML URLs that URL Inspection reported indexed when the snapshot ran (${snapshot.observedAt.slice(0, 10)}); the same count stands in both windows.`
      : sentence(`indexedPages is null: the URL Inspection sample is not a complete count of the ${sample.declared} declared URLs (${snapshot.indexation.reason ?? 'no reason recorded'})`),
  ];
  const windows = performance.windows.map((window) => {
    // `all` is null only when the by-property view itself failed. A failed
    // brand or non-brand split makes siteTotals partial but leaves it valid.
    const site = window.siteTotals?.all ?? null;
    if (!site) notes.push(`${window.label}: no by-property site totals, so the window metrics are null (${window.siteTotals?.reason ?? 'not collected'}).`);
    const truncated = window.status !== 'available';
    if (truncated) notes.push(`${sentence(`${window.label}: ${window.reason}`)} Families with no page row in this window get no row.`);
    return {
      label: window.label,
      startDate: window.startDate,
      endDate: window.endDate,
      clicks: site ? site.clicks : null,
      impressions: site ? site.impressions : null,
      ctr: site ? site.ctr : null,
      position: site ? site.averagePosition : null,
      indexedPages: complete ? htmlPages.indexed : null,
      declaredPages: complete ? htmlPages.declared : null,
      pageFamilyRows: Object.entries(window.byFamily)
        .filter(([, metrics]) => !truncated || metrics.urls > 0)
        .map(([pageFamily, metrics]) => ({
          pageFamily,
          clicks: metrics.clicks,
          impressions: metrics.impressions,
          ctr: metrics.ctr,
          position: metrics.averagePosition,
          indexedPages: htmlPages.indexedByFamily[pageFamily] ?? null,
        })),
      queryRows: (lookups.byWindow.get(window.label) ?? []).map((lookup) => ({
        queryId: lookup.queryId,
        query: lookup.query,
        clicks: lookup.clicks,
        impressions: lookup.impressions,
        ctr: lookup.impressions > 0 ? roundTo(lookup.clicks / lookup.impressions, 4) : null,
        position: lookup.position,
        reason: lookup.reason,
      })),
    };
  });
  return {
    status: performance.status === 'available' ? 'available' : 'partial',
    reason: notes.join(' '),
    windows,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  const options = {
    fixtures: null,
    live: false,
    outDir: 'docs/research/seo-ai-visibility/gsc',
    date: null,
    previous: null,
    searchExport: null,
    querySet: DEFAULT_QUERY_SET,
    sampleCap: DEFAULT_SAMPLE_CAP,
    concurrency: DEFAULT_CONCURRENCY,
    stdout: false,
    outDirGiven: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = () => {
      const value = argv[index + 1];
      invariant(value !== undefined && !value.startsWith('--'), `${flag} requires a value`);
      index += 1;
      return value;
    };
    switch (flag) {
      case '--fixtures': options.fixtures = next(); break;
      case '--live': options.live = true; break;
      case '--out-dir': options.outDir = next(); options.outDirGiven = true; break;
      case '--date': options.date = next(); break;
      case '--window-end': options.windowEnd = next(); break;
      case '--previous': options.previous = next(); break;
      case '--search-export': options.searchExport = next(); break;
      case '--query-set': options.querySet = next(); break;
      case '--sample-cap': options.sampleCap = Number.parseInt(next(), 10); break;
      case '--concurrency': options.concurrency = Number.parseInt(next(), 10); break;
      case '--stdout': options.stdout = true; break;
      default: throw new Error(`[seo-gsc] unknown argument ${flag}`);
    }
  }
  invariant(
    options.fixtures !== null || options.live,
    'pass --fixtures <dir> or --live',
  );
  invariant(
    !(options.fixtures !== null && options.live),
    '--fixtures and --live are mutually exclusive',
  );
  if (options.windowEnd !== undefined) {
    // An experiment readout names exact dates; the weekly run derives its
    // windows from the run time. A backdated snapshot must not replace a
    // weekly file or the stored history, so it only prints.
    invariant(options.stdout, '--window-end requires --stdout');
    const parsed = Date.parse(`${options.windowEnd}T00:00:00Z`);
    invariant(
      /^\d{4}-\d{2}-\d{2}$/.test(options.windowEnd)
        && Number.isFinite(parsed)
        && new Date(parsed).toISOString().slice(0, 10) === options.windowEnd,
      '--window-end must be a calendar date (YYYY-MM-DD)',
    );
  }
  invariant(
    Number.isInteger(options.sampleCap) && options.sampleCap > 0,
    '--sample-cap must be a positive integer',
  );
  invariant(
    Number.isInteger(options.concurrency) && options.concurrency > 0 && options.concurrency <= 10,
    '--concurrency must be an integer from 1 to 10',
  );
  return options;
}

const DEFAULT_QUERY_SET = 'docs/research/seo-ai-visibility/query-set.json';
const WATCH_LIST = 'docs/research/seo-ai-visibility/watched-pages.json';

const LIVE_SITEMAPS = Object.freeze([
  'https://www.worldmonitor.app/sitemap-main.xml',
  'https://www.worldmonitor.app/blog/sitemap-index.xml',
  'https://www.worldmonitor.app/docs/sitemap.xml',
]);

function findPreviousGscSnapshot(outDir, date) {
  if (!existsSync(outDir)) return null;
  const candidates = readdirSync(outDir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name) && name.slice(0, 10) < date)
    .sort()
    .reverse();
  for (const name of candidates) {
    try {
      const parsed = readJson(join(outDir, name));
      if (parsed?.performance?.nonBrandQueries?.positionBuckets?.buckets) return parsed;
    } catch {
      // Ignore unreadable historical files and keep looking.
    }
  }
  return null;
}

/**
 * The committed history is live data. A fixture run updates a history only in
 * a directory it was given, so the documented fixture command never merges
 * recorded rows into the real file.
 */
export const shouldUpdateHistory = (options) => options.live || options.outDirGiven;

export const HISTORY_DIR = 'history';
export const HISTORY_FILE = 'search.json';

/**
 * Refresh the stored daily history. It is a second output of the same run,
 * not a gate on it: a failure is logged and the weekly snapshot still ships.
 */
async function updateHistory({ transport, outDir, endDate, inventory, updatedAt, property, log }) {
  try {
    const directory = join(outDir, HISTORY_DIR);
    const jsonPath = join(directory, HISTORY_FILE);
    const existing = existsSync(jsonPath) ? readJson(jsonPath) : null;
    const collected = await collectGscHistory(transport, { endDate, existing });
    const answered = Object.values(collected.series).some((series) => series.status === 'available')
      || collected.months.some((month) => month.collected.recorded);
    if (!existing && !answered) {
      log('[seo-gsc] history not written: no series answered and none is stored yet');
      return [];
    }
    const history = mergeGscHistory(existing, collected, { inventory, updatedAt });
    const json = assertNoSecrets(`${JSON.stringify(history, null, 2)}\n`, { property });
    const markdown = assertNoSecrets(renderGscHistoryMarkdown(history), { property });
    mkdirSync(directory, { recursive: true });
    const markdownPath = join(directory, HISTORY_FILE.replace(/\.json$/, '.md'));
    // Both files are written in full beside their targets before either is
    // renamed over, so a failed write leaves the stored history as it was.
    writeFileSync(`${jsonPath}.tmp`, json);
    writeFileSync(`${markdownPath}.tmp`, markdown);
    renameSync(`${jsonPath}.tmp`, jsonPath);
    renameSync(`${markdownPath}.tmp`, markdownPath);
    return [jsonPath, markdownPath];
  } catch (error) {
    // The workflow stages the whole directory, so no temporary file may stay.
    for (const name of [HISTORY_FILE, HISTORY_FILE.replace(/\.json$/, '.md')]) {
      try {
        rmSync(join(outDir, HISTORY_DIR, `${name}.tmp`), { recursive: true, force: true });
      } catch {
        // Nothing to remove.
      }
    }
    log(`[seo-gsc] history not updated: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

export async function runCli(argv, { env = process.env, log = console.log, now = Date.now } = {}) {
  const options = parseArgs(argv);

  let transport;
  let documents;
  let observedAt;
  let propertyKind = null;
  let property = null;
  let reportedTotals = {};

  if (options.fixtures) {
    transport = createFixtureTransport(resolve(REPO_ROOT, options.fixtures));
    documents = transport.sitemaps();
    observedAt = transport.manifest.recordedAt;
    propertyKind = transport.manifest.propertyKind ?? null;
    reportedTotals = transport.manifest.reportedTotals ?? {};
    invariant(
      typeof observedAt === 'string' && observedAt !== '',
      'the fixture manifest must record recordedAt so the run is deterministic',
    );
  } else {
    loadEnvFile(import.meta.url, { only: ['GSC_SERVICE_ACCOUNT_JSON', 'GSC_PROPERTY'] });
    const rawKey = env.GSC_SERVICE_ACCOUNT_JSON;
    invariant(
      typeof rawKey === 'string' && rawKey.trim() !== '',
      'GSC_SERVICE_ACCOUNT_JSON is not set. The owner creates the service account, '
        + 'grants it Restricted access on the property, and stores the base64 key in .env.local.',
    );
    property = env.GSC_PROPERTY;
    invariant(
      typeof property === 'string' && property.trim() !== '',
      'GSC_PROPERTY is not set (for example sc-domain:example.com)',
    );
    propertyKind = property.startsWith('sc-domain:') ? 'domain' : 'url-prefix';
    const serviceAccount = decodeServiceAccount(rawKey);
    const accessToken = await requestAccessToken(serviceAccount, {
      nowSeconds: Math.floor(now() / 1000),
    });
    transport = createLiveTransport({ accessToken, property });
    documents = await transport.sitemaps(LIVE_SITEMAPS);
    observedAt = new Date(now()).toISOString();
  }

  let windows = deriveWindows(observedAt);
  if (options.windowEnd !== undefined) {
    invariant(options.windowEnd < observedAt.slice(0, 10), '--window-end must be before the run date');
    // deriveWindows ends each window the day before the time it is given.
    windows = deriveWindows(new Date(Date.parse(`${options.windowEnd}T00:00:00Z`) + 86_400_000).toISOString());
  }
  const querySet = readJson(resolve(REPO_ROOT, options.querySet));
  const snapshot = await collectGscSnapshot({
    transport,
    documents,
    observedAt,
    windows,
    sampleCap: options.sampleCap,
    concurrency: options.concurrency,
    propertyKind,
    reportedTotals,
    querySet,
    watchList: parseWatchList(readJson(resolve(REPO_ROOT, WATCH_LIST))),
  });

  const date = options.date ?? observedAt.slice(0, 10);
  const outDir = resolve(REPO_ROOT, options.outDir);
  const previousSnapshot = options.previous
    ? readJson(resolve(REPO_ROOT, options.previous))
    : (options.live ? findPreviousGscSnapshot(outDir, date) : null);
  const json = assertNoSecrets(`${JSON.stringify(snapshot, null, 2)}\n`, { property });
  const markdown = assertNoSecrets(renderGscMarkdown(snapshot, { previousSnapshot }), { property });

  if (options.stdout) {
    log(json);
    return { snapshot, markdown, written: [] };
  }

  mkdirSync(outDir, { recursive: true });
  const jsonPath = join(outDir, `${date}.json`);
  const markdownPath = join(outDir, `${date}.md`);
  writeFileSync(jsonPath, json);
  writeFileSync(markdownPath, markdown);
  const written = [jsonPath, markdownPath];

  if (options.searchExport) {
    const exportPath = resolve(REPO_ROOT, options.searchExport);
    mkdirSync(dirname(exportPath), { recursive: true });
    const exportJson = assertNoSecrets(
      `${JSON.stringify(toScorecardSearchExport(snapshot, { querySet }), null, 2)}\n`,
      { property },
    );
    writeFileSync(exportPath, exportJson);
    written.push(exportPath);
  }

  if (shouldUpdateHistory(options)) written.push(...await updateHistory({ transport, outDir, endDate: windows[0].endDate, inventory: buildInventory(documents), updatedAt: observedAt, property, log }));

  log(`[seo-gsc] wrote ${written.map((path) => path.replace(`${REPO_ROOT}/`, '')).join(', ')}`);
  return { snapshot, markdown, written };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

export { QuotaExhaustedError, DEFAULT_SAMPLE_CAP, isCrawledNotIndexed, markdownCell, number, percent };
