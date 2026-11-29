#!/usr/bin/env node

/**
 * Collect weekly Google AI Overview citation counts for worldmonitor.app from
 * DataForSEO Labs (`ranked_keywords` filtered to `ai_overview_reference`), and
 * write a dated JSON snapshot plus markdown summary beside the GSC, Bing, and
 * Umami snapshots.
 *
 * Usage:
 *   node scripts/seo-aio-collect.mjs --fixtures tests/fixtures/aio/
 *   node scripts/seo-aio-collect.mjs --live
 *
 * Options:
 *   --fixtures <dir>      read a recorded DataForSEO response instead of calling the API
 *   --live                call DataForSEO using DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD
 *   --out-dir <dir>       snapshot directory (default docs/research/seo-ai-visibility/aio)
 *   --date <YYYY-MM-DD>   snapshot date (default today UTC)
 *   --stdout              print the snapshot instead of writing files
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CHROME_UA, loadEnvFile } from './_seed-utils.mjs';
import { isMainModule } from './lib/main-module.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DATAFORSEO_AIO_ENDPOINT = 'https://api.dataforseo.com/v3/dataforseo_labs/google/ranked_keywords/live';
export const TARGET_DOMAIN = 'worldmonitor.app';
const LOCATION_CODE_US = 2840;
const LANGUAGE_CODE = 'en';
const DEFAULT_LIMIT = 200;
const REQUEST_TIMEOUT_MS = 30_000;
const SNAPSHOT_SCHEMA_VERSION = 1;
const SECRET_MARKERS = Object.freeze(['Basic ', '"password":', 'Authorization']);

function invariant(condition, message) {
  if (!condition) throw new Error(`[seo-aio] ${message}`);
}

export function assertNoSecrets(serialized, { secrets = [] } = {}) {
  for (const marker of SECRET_MARKERS) {
    invariant(!serialized.includes(marker), `refusing to write output containing ${marker.trim()}`);
  }
  for (const value of secrets) {
    if (typeof value !== 'string' || value.length < 4) continue;
    invariant(
      !serialized.includes(value) && !serialized.includes(encodeURIComponent(value)),
      'refusing to write output containing a credential',
    );
  }
  return serialized;
}

export function createFixtureTransport(directory) {
  const root = resolve(directory);
  return {
    kind: 'fixtures',
    async fetchAioKeywords() {
      return JSON.parse(readFileSync(join(root, 'ranked_keywords_aio.json'), 'utf8'));
    },
  };
}

export function createLiveTransport({ login, password, fetchImpl = fetch }) {
  invariant(typeof login === 'string' && login.trim() !== '', 'DATAFORSEO_LOGIN is required');
  invariant(typeof password === 'string' && password.trim() !== '', 'DATAFORSEO_PASSWORD is required');
  const authHeader = `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`;

  return {
    kind: 'dataforseo-labs',
    async fetchAioKeywords({ limit = DEFAULT_LIMIT } = {}) {
      const response = await fetchImpl(DATAFORSEO_AIO_ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: authHeader,
          'User-Agent': CHROME_UA,
        },
        body: JSON.stringify([{
          target: TARGET_DOMAIN,
          location_code: LOCATION_CODE_US,
          language_code: LANGUAGE_CODE,
          item_types: ['ai_overview_reference'],
          limit,
        }]),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`[seo-aio] DataForSEO failed with HTTP ${response.status}`);
      }
      return response.json();
    },
  };
}

function extractItems(payload) {
  invariant(payload && typeof payload === 'object' && !Array.isArray(payload), 'DataForSEO response is not an object');
  if (payload.status_code !== undefined && payload.status_code !== 20000) {
    throw new Error(`[seo-aio] DataForSEO API failed: ${payload.status_message ?? payload.status_code}`);
  }
  if (Array.isArray(payload.items)) {
    const totalCount = Number.isInteger(payload.total_count) ? payload.total_count : payload.items.length;
    return { items: payload.items, totalCount };
  }
  const task = payload.tasks?.[0];
  invariant(task && typeof task === 'object', 'DataForSEO response contains no task');
  if (task.status_code !== undefined && task.status_code !== 20000) {
    throw new Error(`[seo-aio] DataForSEO task failed: ${task.status_message ?? task.status_code}`);
  }
  const result = task.result?.[0];
  invariant(result && typeof result === 'object', 'DataForSEO task contains no result');
  const items = result.items === null ? [] : result.items;
  invariant(Array.isArray(items), 'DataForSEO result contains no items array');
  const totalCount = Number.isInteger(result.total_count) ? result.total_count : items.length;
  return { items, totalCount };
}

function normalizeRelativeUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '/';
  if (text.startsWith('/')) return text;
  try {
    return new URL(text).pathname || '/';
  } catch {
    return '/';
  }
}

export async function collectAioSnapshot({ transport, observedAt }) {
  const payload = await transport.fetchAioKeywords();
  const { items: rawItems, totalCount } = extractItems(payload);
  const truncated = totalCount > rawItems.length;
  const rows = [];
  for (const item of rawItems) {
    const serpItem = item?.ranked_serp_element?.serp_item ?? item?.serp_item ?? {};
    const type = String(serpItem.type ?? item?.type ?? '').toLowerCase();
    if (type && type !== 'ai_overview_reference') continue;
    const keyword = String(item?.keyword_data?.keyword ?? item?.keyword ?? '').trim().toLowerCase();
    if (!keyword) continue;
    const searchVolume = Number(item?.keyword_data?.keyword_info?.search_volume ?? item?.search_volume ?? 0);
    const rankGroup = Number(serpItem.rank_group ?? item?.rank_group ?? 0);
    const etv = Number(serpItem.etv ?? item?.etv ?? 0);
    const relativeUrl = normalizeRelativeUrl(serpItem.relative_url ?? serpItem.url ?? item?.url);
    rows.push({
      keyword,
      rankGroup: Number.isFinite(rankGroup) ? rankGroup : 0,
      searchVolume: Number.isFinite(searchVolume) ? searchVolume : 0,
      etv: Number.isFinite(etv) ? Number(etv.toFixed(2)) : 0,
      relativeUrl,
    });
  }
  rows.sort((left, right) => right.searchVolume - left.searchVolume || left.keyword.localeCompare(right.keyword));

  const byUrlMap = new Map();
  for (const row of rows) {
    const entry = byUrlMap.get(row.relativeUrl) ?? { url: row.relativeUrl, citations: 0, totalSearchVolume: 0 };
    entry.citations += 1;
    entry.totalSearchVolume += row.searchVolume;
    byUrlMap.set(row.relativeUrl, entry);
  }
  const byUrl = [...byUrlMap.values()]
    .sort((left, right) => right.citations - left.citations || left.url.localeCompare(right.url));

  const date = observedAt.slice(0, 10);
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    snapshotId: `aio-${date}`,
    observedAt,
    source: transport.kind,
    target: TARGET_DOMAIN,
    locationCode: LOCATION_CODE_US,
    languageCode: LANGUAGE_CODE,
    availability: truncated ? 'partial' : 'available',
    reason: truncated
      ? `DataForSEO reported ${totalCount} matching rows but only ${rawItems.length} were returned; counts are lower bounds`
      : null,
    totalCitations: rows.length,
    reportedTotalCount: totalCount,
    uniqueUrls: byUrl.length,
    byUrl,
    keywords: rows,
    guardrails: [
      'Counts US Google AI Overview citations reported by DataForSEO Labs (modeled SERP index, not Google Search Console).',
      'Credentials stay in operator configuration and never reach this file.',
    ],
  };
}

export function formatAioMarkdown(snapshot) {
  const lines = [
    `# Google AI Overview citations — ${snapshot.observedAt.slice(0, 10)}`,
    '',
    `- Source: \`${snapshot.source}\` (US Google, \`ai_overview_reference\`)`,
    `- Total cited keywords: **${snapshot.totalCitations}** across **${snapshot.uniqueUrls}** URLs`,
    '',
    '## Citations by URL',
    '',
    '| URL | Cited keywords | Combined US monthly volume |',
    '|---|---:|---:|',
    ...snapshot.byUrl.map((row) => `| \`${row.url}\` | ${row.citations} | ${row.totalSearchVolume} |`),
    '',
    '## Top cited keywords',
    '',
    '| Keyword | Rank | US vol | URL |',
    '|---|---:|---:|---|',
    ...snapshot.keywords.slice(0, 30).map((row) => `| ${row.keyword} | ${row.rankGroup} | ${row.searchVolume} | \`${row.relativeUrl}\` |`),
    '',
  ];
  return `${lines.join('\n')}`;
}

export async function runCli(argv = process.argv.slice(2), {
  env = process.env,
  now = () => Date.now(),
  fetchImpl = fetch,
  log = console.log,
} = {}) {
  let fixturesDir = null;
  let live = false;
  let outDir = join(REPO_ROOT, 'docs/research/seo-ai-visibility/aio');
  let dateOverride = null;
  let toStdout = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fixtures') fixturesDir = argv[++i];
    else if (arg === '--live') live = true;
    else if (arg === '--out-dir') outDir = resolve(argv[++i]);
    else if (arg === '--date') dateOverride = argv[++i];
    else if (arg === '--stdout') toStdout = true;
    else throw new Error(`[seo-aio] unknown option: ${arg}`);
  }
  invariant(Boolean(fixturesDir) !== live, 'pass exactly one of --fixtures <dir> or --live');

  const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
  if (dateOverride !== null) {
    invariant(DATE_PATTERN.test(dateOverride), '--date must be YYYY-MM-DD');
    const parsed = Date.parse(`${dateOverride}T00:00:00.000Z`);
    invariant(
      Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === dateOverride,
      `--date is not a valid calendar date: ${dateOverride}`,
    );
  }
  const observedAt = dateOverride
    ? `${dateOverride}T00:00:00.000Z`
    : new Date(now()).toISOString();

  let secrets = [];
  let transport;
  if (fixturesDir) {
    transport = createFixtureTransport(fixturesDir);
  } else {
    if (env === process.env) loadEnvFile();
    const login = env.DATAFORSEO_LOGIN;
    const password = env.DATAFORSEO_PASSWORD;
    secrets = [login, password].filter(Boolean);
    transport = createLiveTransport({ login, password, fetchImpl });
  }

  const snapshot = await collectAioSnapshot({ transport, observedAt });
  const jsonText = assertNoSecrets(`${JSON.stringify(snapshot, null, 2)}\n`, { secrets });
  const markdown = assertNoSecrets(formatAioMarkdown(snapshot), { secrets });

  if (toStdout) {
    log(jsonText);
  } else {
    mkdirSync(outDir, { recursive: true });
    const date = observedAt.slice(0, 10);
    writeFileSync(join(outDir, `${date}.json`), jsonText, 'utf8');
    writeFileSync(join(outDir, `${date}.md`), markdown, 'utf8');
  }
  return { snapshot, markdown };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
