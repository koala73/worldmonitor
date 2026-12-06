#!/usr/bin/env node

/**
 * Collect weekly Google AI Overview citation counts for worldmonitor.app from
 * DataForSEO Labs (`ranked_keywords` filtered to `ai_overview_reference`),
 * reached through OpenSEO's MCP endpoint with an OpenSEO API key, and
 * write a dated JSON snapshot plus markdown summary beside the GSC, Bing, and
 * Umami snapshots.
 *
 * Usage:
 *   node scripts/seo-aio-collect.mjs --fixtures tests/fixtures/aio/
 *   node scripts/seo-aio-collect.mjs --live
 *
 * Options:
 *   --fixtures <dir>      read a recorded DataForSEO response instead of calling the API
 *   --live                call OpenSEO using OPENSEO_API_KEY (OPENSEO_PROJECT_ID overrides the project)
 *   --out-dir <dir>       snapshot directory (default docs/research/seo-ai-visibility/aio)
 *   --date <YYYY-MM-DD>   snapshot date (default today UTC)
 *   --stdout              print the snapshot instead of writing files
 *
 * When writing files, the newest earlier snapshot in the output directory is
 * the comparison: the snapshot records the change in cited searches and which
 * searches started or stopped citing worldmonitor.app since then.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CHROME_UA, loadEnvFile } from './_seed-utils.mjs';
import { queryCell } from './seo-gsc-collect.mjs';
import { isMainModule } from './lib/main-module.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const OPENSEO_MCP_ENDPOINT = 'https://app.openseo.so/mcp';
// The worldmonitor.app project in OpenSEO; an id, not a credential. Credits are
// billed to the organization the API key was created in.
export const OPENSEO_PROJECT_ID = '140b42c8-0ec6-4457-8961-d2a44a4675c6';
export const TARGET_DOMAIN = 'worldmonitor.app';
const LOCATION_CODE_US = 2840;
const LANGUAGE_CODE = 'en';
// OpenSEO's get_ranked_keywords returns up to 100 rows per call and accepts
// offsets up to 1000, so a snapshot holds at most 1100 rows; a larger reported
// total marks it partial.
const PAGE_SIZE = 100;
const MAX_OFFSET = 1000;
const REQUEST_TIMEOUT_MS = 30_000;
const SNAPSHOT_SCHEMA_VERSION = 1;
const COMPARISON_LIST_LIMIT = 20;
const SNAPSHOT_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}\.json$/;
const SECRET_MARKERS = Object.freeze(['Basic ', 'Bearer ', 'oseo_', '"password":', 'Authorization']);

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

export function createLiveTransport({ apiKey, projectId = OPENSEO_PROJECT_ID, fetchImpl = fetch }) {
  invariant(typeof apiKey === 'string' && apiKey.trim() !== '', 'OPENSEO_API_KEY is required');
  invariant(typeof projectId === 'string' && projectId.trim() !== '', 'an OpenSEO project id is required');
  const authHeader = `Bearer ${apiKey.trim()}`;

  async function callTool(id, args) {
    const response = await fetchImpl(OPENSEO_MCP_ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: authHeader,
        'User-Agent': CHROME_UA,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'get_ranked_keywords', arguments: args },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`[seo-aio] OpenSEO failed with HTTP ${response.status}`);
    }
    return parseToolResult(await readRpcMessage(response));
  }

  return {
    kind: 'openseo-dataforseo-labs',
    // OpenSEO returns at most PAGE_SIZE rows per call and accepts offsets up to
    // MAX_OFFSET, so the pages are walked until the reported total is reached.
    async fetchAioKeywords() {
      const items = [];
      let totalCount = null;
      for (let offset = 0; offset <= MAX_OFFSET; offset += PAGE_SIZE) {
        const page = await callTool(offset / PAGE_SIZE + 1, {
          projectId,
          target: TARGET_DOMAIN,
          locationCode: LOCATION_CODE_US,
          languageCode: LANGUAGE_CODE,
          resultTypes: ['ai_overview_reference'],
          sortBy: 'search_volume',
          limit: PAGE_SIZE,
          offset,
        });
        invariant(Array.isArray(page.keywords), 'OpenSEO result contains no keywords array');
        invariant(Number.isInteger(page.totalCount), 'OpenSEO result contains no totalCount');
        totalCount = page.totalCount;
        items.push(...page.keywords);
        if (page.keywords.length < PAGE_SIZE || items.length >= totalCount) break;
      }
      return { items, total_count: totalCount ?? items.length };
    },
  };
}

/** The JSON-RPC message from a JSON body or from the first SSE `data:` event. */
async function readRpcMessage(response) {
  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    const data = text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
    invariant(data.length > 0, 'OpenSEO event stream contained no data');
    return JSON.parse(data.at(-1));
  }
  return JSON.parse(text);
}

function parseToolResult(message) {
  invariant(message && typeof message === 'object', 'OpenSEO response is not a JSON-RPC message');
  if (message.error) {
    throw new Error(`[seo-aio] OpenSEO request failed: ${message.error.message ?? message.error.code}`);
  }
  const result = message.result;
  invariant(result && typeof result === 'object', 'OpenSEO response contains no result');
  const text = (result.content ?? []).filter((part) => part?.type === 'text').map((part) => part.text).join('');
  if (result.isError) throw new Error(`[seo-aio] OpenSEO tool failed: ${text.slice(0, 300) || 'no message'}`);
  if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  invariant(text, 'OpenSEO result contains no content');
  return JSON.parse(text);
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
    comparison: null,
    guardrails: [
      'Counts US Google AI Overview citations reported by DataForSEO Labs through OpenSEO (modeled SERP index, not Google Search Console).',
      'Credentials stay in operator configuration and never reach this file.',
    ],
  };
}

/**
 * Change since an earlier snapshot. A partial snapshot holds only the rows
 * DataForSEO returned, a subset of the cited searches, so a keyword missing
 * from one week is not a lost citation and an extra one is not a gain. When
 * either snapshot is partial the per-keyword differences and the count change
 * are withheld (null) rather than reported as if they were measured.
 */
export function compareAioSnapshots(previous, current) {
  invariant(previous && current, 'both snapshots are required to compare');
  const comparison = {
    previousDate: previous.observedAt.slice(0, 10),
    previousCitations: previous.totalCitations,
    previousUniqueUrls: previous.uniqueUrls,
    complete: previous.availability === 'available' && current.availability === 'available',
    citationsChange: null,
    newlyCitedCount: null,
    noLongerCitedCount: null,
    newlyCited: [],
    noLongerCited: [],
  };
  if (!comparison.complete) return comparison;
  const before = new Set(previous.keywords.map((row) => row.keyword));
  const after = new Set(current.keywords.map((row) => row.keyword));
  const byVolume = (rows) => rows
    .sort((left, right) => right.searchVolume - left.searchVolume || left.keyword.localeCompare(right.keyword))
    .slice(0, COMPARISON_LIST_LIMIT)
    .map((row) => ({ keyword: row.keyword, searchVolume: row.searchVolume, relativeUrl: row.relativeUrl }));
  const newlyCited = current.keywords.filter((row) => !before.has(row.keyword));
  const noLongerCited = previous.keywords.filter((row) => !after.has(row.keyword));
  return {
    ...comparison,
    citationsChange: current.totalCitations - previous.totalCitations,
    newlyCitedCount: newlyCited.length,
    noLongerCitedCount: noLongerCited.length,
    newlyCited: byVolume(newlyCited),
    noLongerCited: byVolume(noLongerCited),
  };
}

/** The newest `<date>.json` in `directory` strictly before `date`, or null. */
export function findPreviousAioSnapshot(directory, date) {
  if (!existsSync(directory)) return null;
  const earlier = readdirSync(directory)
    .filter((name) => SNAPSHOT_FILE_PATTERN.test(name) && name.slice(0, 10) < date)
    .sort();
  return earlier.length > 0 ? JSON.parse(readFileSync(join(directory, earlier.at(-1)), 'utf8')) : null;
}

function formatComparison(comparison) {
  if (!comparison) return ['## Change since the last snapshot', '', 'No earlier snapshot to compare with.', ''];
  if (!comparison.complete) {
    return [
      `## Change since ${comparison.previousDate}`,
      '',
      `- ${comparison.previousDate} had ${comparison.previousCitations} returned cited searches. At least one of the two snapshots is partial (DataForSEO returned only part of the matching rows), so they are not compared keyword by keyword: a missing row is not a lost citation.`,
      '',
    ];
  }
  const sign = comparison.citationsChange > 0 ? '+' : '';
  const keywordRows = (rows) => rows.map((row) => `| ${queryCell(row.keyword)} | ${row.searchVolume} | ${queryCell(row.relativeUrl)} |`);
  return [
    `## Change since ${comparison.previousDate}`,
    '',
    `- Cited searches: ${comparison.previousCitations} → ${comparison.previousCitations + comparison.citationsChange} (${sign}${comparison.citationsChange})`,
    `- Newly cited: ${comparison.newlyCitedCount}; no longer cited: ${comparison.noLongerCitedCount}`,
    '',
    ...(comparison.newlyCited.length ? [
      `### Newly cited (top ${comparison.newlyCited.length} by US volume)`,
      '',
      '| Keyword | US vol | URL |',
      '|---|---:|---|',
      ...keywordRows(comparison.newlyCited),
      '',
    ] : []),
    ...(comparison.noLongerCited.length ? [
      `### No longer cited (top ${comparison.noLongerCited.length} by US volume)`,
      '',
      '| Keyword | US vol | URL |',
      '|---|---:|---|',
      ...keywordRows(comparison.noLongerCited),
      '',
    ] : []),
  ];
}

export function formatAioMarkdown(snapshot) {
  const lines = [
    `# Google AI Overview citations — ${snapshot.observedAt.slice(0, 10)}`,
    '',
    `- Source: \`${snapshot.source}\` (US Google, \`ai_overview_reference\`)`,
    `- Total cited keywords: **${snapshot.totalCitations}** across **${snapshot.uniqueUrls}** URLs`,
    ...(snapshot.reason ? [`- ${snapshot.reason}`] : []),
    '',
    ...formatComparison(snapshot.comparison ?? null),
    '## Citations by URL',
    '',
    '| URL | Cited keywords | Combined US monthly volume |',
    '|---|---:|---:|',
    ...snapshot.byUrl.map((row) => `| ${queryCell(row.url)} | ${row.citations} | ${row.totalSearchVolume} |`),
    '',
    '## Top cited keywords',
    '',
    '| Keyword | Rank | US vol | URL |',
    '|---|---:|---:|---|',
    ...snapshot.keywords.slice(0, 30).map((row) => `| ${queryCell(row.keyword)} | ${row.rankGroup} | ${row.searchVolume} | ${queryCell(row.relativeUrl)} |`),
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
    const apiKey = env.OPENSEO_API_KEY;
    secrets = [apiKey].filter(Boolean);
    transport = createLiveTransport({ apiKey, projectId: env.OPENSEO_PROJECT_ID || OPENSEO_PROJECT_ID, fetchImpl });
  }

  const snapshot = await collectAioSnapshot({ transport, observedAt });
  if (!toStdout) {
    const previous = findPreviousAioSnapshot(outDir, observedAt.slice(0, 10));
    snapshot.comparison = previous ? compareAioSnapshots(previous, snapshot) : null;
  }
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
