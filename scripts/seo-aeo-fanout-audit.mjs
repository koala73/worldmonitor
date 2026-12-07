#!/usr/bin/env node

/**
 * Measure the exact web searches Claude executes before recommending tools
 * (query fan-out and implicit brand injection), which URLs it retrieves and
 * cites, and where World Monitor is named, cited, named first, or missed.
 *
 * Defaults to the Anthropic Messages API (`web_search_20250305`) so runs have
 * zero user-account / OAuth email-domain contamination. An optional
 * `--backend claude-cli` mode reproduces local `claude -p` stream-json probing
 * and flags any account-affiliation disclosure in the output.
 *
 * Usage:
 *   node scripts/seo-aeo-fanout-audit.mjs --live --reps 3
 *   node scripts/seo-aeo-fanout-audit.mjs --live --ids t01,t05,t13,t17 --reps 2
 *   node scripts/seo-aeo-fanout-audit.mjs --fixtures <runs.json> --date 2026-12-05
 *
 * Options:
 *   --live                       call the selected backend live
 *   --fixtures <file>            build a snapshot from recorded raw run traces
 *   --backend <name>             anthropic-api (default) or claude-cli
 *   --model <id>                 Anthropic model id (default claude-sonnet-4-6)
 *   --reps <n>                   repetitions per prompt (default 3)
 *   --max-searches <n>           max web_search uses per call (default 5)
 *   --concurrency <n>            parallel requests (default 3)
 *   --ids <id1,id2,...>          subset of prompt IDs from queries.json
 *   --queries <path>             prompt list JSON (default answerrank/inputs/queries.json)
 *   --profile <path>             brand/competitor profile JSON (default answerrank/inputs/profile.json)
 *   --date <YYYY-MM-DD>          snapshot date (default today UTC)
 *   --dir <path>                 output directory (default docs/research/seo-ai-visibility/fanout)
 *   --stdout                     print JSON snapshot to stdout instead of writing files
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadEnvFile } from './_seed-utils.mjs';
import { isMainModule } from './lib/main-module.mjs';
import { isWorldMonitorUrl } from './seo-ai-visibility-scorecard.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SCHEMA_VERSION = 1;
export const DEFAULT_BACKEND = 'anthropic-api';
export const DEFAULT_MODEL = 'claude-sonnet-4-6';
export const DEFAULT_REPETITIONS = 3;
export const DEFAULT_MAX_SEARCHES = 5;
export const DEFAULT_CONCURRENCY = 3;
export const DEFAULT_DIR = 'docs/research/seo-ai-visibility/fanout';
export const DEFAULT_QUERIES_PATH = 'docs/research/seo-ai-visibility/answerrank/inputs/queries.json';
export const DEFAULT_PROFILE_PATH = 'docs/research/seo-ai-visibility/answerrank/inputs/profile.json';
export const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
export const USER_AGENT = 'worldmonitor-aeo-fanout/1.0 (+https://www.worldmonitor.app)';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const BACKENDS = new Set(['anthropic-api', 'claude-cli']);
const REQUEST_TIMEOUT_MS = 90_000;
const MAX_RETRIES = 2;
const MAX_PAUSE_CONTINUATIONS = 3;
const ANTHROPIC_MAX_TOKENS = 2048;

const NEUTRAL_SYSTEM_PROMPT =
  'You are a neutral research assistant answering a buyer or analyst question. ' +
  'When current products, tools, coverage, or pricing matter, search the web before answering. ' +
  'Give a concise, objective recommendation and cite the URLs you used.';

/** Additional market brands commonly injected by models beyond profile.json competitors. */
const EXTRA_KNOWN_BRANDS = Object.freeze([
  { name: 'IMF PortWatch', aliases: ['portwatch', 'imf portwatch'] },
  { name: 'MarineTraffic', aliases: ['marinetraffic', 'marine traffic'] },
  { name: 'Kpler', aliases: ['kpler'] },
  { name: 'Windward', aliases: ['windward'] },
  { name: "Lloyd's List Intelligence", aliases: ["lloyd's list", 'lloyds list'] },
  { name: 'Seerist', aliases: ['seerist'] },
  { name: 'Stratfor', aliases: ['stratfor', 'rane'] },
  { name: 'S&P Global', aliases: ['s&p global', 'spglobal'] },
  { name: 'Silobreaker', aliases: ['silobreaker'] },
  { name: 'Off-Nadir Delta', aliases: ['off-nadir', 'offnadir'] },
  { name: 'UCDP', aliases: ['ucdp', 'uppsala conflict'] },
  { name: 'CFR Global Conflict Tracker', aliases: ['cfr', 'council on foreign relations'] },
  { name: 'ISW', aliases: ['institute for the study of war'] },
  { name: 'ICG CrisisWatch', aliases: ['crisiswatch', 'crisis group'] },
  { name: 'ADS-B Exchange', aliases: ['adsbexchange', 'ads-b exchange'] },
  { name: 'Flightradar24', aliases: ['flightradar24'] },
  { name: 'AISStream', aliases: ['aisstream'] },
  { name: 'Global Fishing Watch', aliases: ['global fishing watch'] },
  { name: 'VesselFinder', aliases: ['vesselfinder'] },
  { name: 'Bellingcat', aliases: ['bellingcat'], isEditorial: true },
  { name: 'Samdesk', aliases: ['samdesk'] },
  { name: 'Everbridge', aliases: ['everbridge'] },
  { name: 'International SOS', aliases: ['international sos'] },
  { name: 'GlobalAtlas', aliases: ['globalatlas'] },
  { name: 'GeoShocks', aliases: ['geoshocks'] },
  { name: 'SitDeck', aliases: ['sitdeck'] },
  { name: 'TradingView', aliases: ['tradingview'] },
  { name: 'Koyfin', aliases: ['koyfin'] },
  { name: 'Bloomberg', aliases: ['bloomberg'] },
  { name: 'Maltego', aliases: ['maltego'] },
  { name: 'Shodan', aliases: ['shodan'] },
  { name: 'ShadowDragon', aliases: ['shadowdragon'] },
  { name: 'OSIRIS', aliases: ['osirisai'] },
  { name: 'straits.live', aliases: ['straits.live'] },
  { name: 'ConflictZone.io', aliases: ['conflictzone.io'] },
  { name: 'GeoConfirmed', aliases: ['geoconfirmed.org'] },
  { name: 'ArgosAtlas', aliases: ['argosatlas.com'] },
  { name: 'ArmedConflicts.org', aliases: ['armedconflicts.org'] },
]);

const COMMUNITY_HOSTS = new Set([
  'reddit.com',
  'old.reddit.com',
  'news.ycombinator.com',
  'github.com',
  'stackoverflow.com',
  'stackexchange.com',
  'discord.com',
  'substack.com',
  'medium.com',
  'dev.to',
]);

const VIDEO_HOSTS = new Set([
  'youtube.com',
  'youtu.be',
  'vimeo.com',
]);

const DIRECTORY_HOSTS = new Set([
  'g2.com',
  'capterra.com',
  'producthunt.com',
  'alternativeto.net',
  'sourceforge.net',
  'trustradius.com',
  'fitgap.com',
  'vendr.com',
  'aws.amazon.com',
  'slashdot.org',
  'getapp.com',
  'softwareadvice.com',
  'glama.ai',
  'smithery.ai',
  'mcp.so',
]);

const INSTITUTIONAL_HOSTS = new Set([
  'imf.org',
  'portwatch.imf.org',
  'iea.org',
  'un.org',
  'unhcr.org',
  'reliefweb.int',
  'europa.eu',
  'ucdp.uu.se',
  'wikipedia.org',
  'en.wikipedia.org',
  'usgs.gov',
  'state.gov',
  'gov.uk',
  'eci.ox.ac.uk',
  'cfr.org',
  'crisisgroup.org',
  'understandingwar.org',
]);

const AFFILIATION_LEAK_RE = /\b(?:your email domain|affiliated with|appears to be your own|your own product|your company(?:'s)? domain)\b/i;

const FANOUT_MODIFIER_PATTERNS = Object.freeze({
  year: /\b202[4-9]\b/,
  comparison: /\b(?:vs\.?|versus|compar(?:e|ison)|alternatives?)\b/i,
  pricing: /\b(?:pricing|prices?|cost|free|tiers?|plans?|per\s+month|monthly|cheap|affordable)\b/i,
  api_mcp: /\b(?:api|mcp|sdk|json|endpoint|rest|webhook)\b/i,
  best_top: /\b(?:best|top)\b/i,
});

function invariant(condition, message) {
  if (!condition) throw new Error(`[seo-aeo-fanout] ${message}`);
}

const sha256 = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

export function inputsDigest({ queriesRaw, profileRaw }) {
  invariant(typeof queriesRaw === 'string' && queriesRaw.length > 0, 'queriesRaw is required');
  invariant(typeof profileRaw === 'string' && profileRaw.length > 0, 'profileRaw is required');
  return sha256(JSON.stringify([sha256(queriesRaw), sha256(profileRaw)]));
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildBrandMatcher(terms) {
  const cleaned = [...new Set(terms.map((t) => String(t ?? '').trim()).filter((t) => t.length >= 2))];
  if (cleaned.length === 0) return null;
  cleaned.sort((a, b) => b.length - a.length);
  const pattern = cleaned.map((term) => `(?<![a-z0-9])${escapeRegExp(term)}(?![a-z0-9])`).join('|');
  return new RegExp(pattern, 'i');
}

/** Build brand catalog from profile.json (target + competitors) plus extra market brands. */
export function buildBrandCatalog(profile) {
  const targetTerms = [
    profile.brand,
    ...(profile.aliases ?? []),
    ...(profile.domains ?? []),
  ].filter(Boolean);
  const target = {
    name: profile.brand,
    isTarget: true,
    terms: targetTerms,
    matcher: buildBrandMatcher(targetTerms),
    domains: (profile.domains ?? []).map((d) => String(d).toLowerCase()),
  };

  const seenNames = new Set([profile.brand.toLowerCase()]);
  const competitors = [];
  const addCompetitor = (entry, fromProfile) => {
    const key = entry.name.toLowerCase();
    if (seenNames.has(key)) return;
    seenNames.add(key);
    const terms = [entry.name, ...(entry.aliases ?? [])].filter(Boolean);
    const domainHints = terms
      .map((t) => String(t).toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
      .filter((t) => /^[a-z0-9-]+\.[a-z]{2,}$/.test(t));
    const slugHints = [...new Set(
      [entry.name, ...(entry.aliases ?? [])]
        .map((t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, ''))
        .filter((s) => s.length >= 4),
    )];
    competitors.push({
      name: entry.name,
      isTarget: false,
      isEditorial: Boolean(entry.isEditorial),
      fromProfile,
      terms,
      matcher: buildBrandMatcher(terms),
      domainHints,
      slugHints,
    });
  };

  for (const comp of profile.competitors ?? []) addCompetitor(comp, true);
  for (const extra of EXTRA_KNOWN_BRANDS) addCompetitor(extra, false);
  return { target, competitors, all: [target, ...competitors] };
}

export function normalizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim().replace(/(?:%60|[`'\"),.;:!?])+$/g, '');
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

function maskNonProseSpans(lineBefore) {
  // Replace earlier URLs and inline code spans with spaces of equal length so
  // characters inside them (e.g. `/_docs` or `` `a*b` ``) never act as emphasis openers.
  return lineBefore
    .replace(/`[^`]*`/g, (m) => ' '.repeat(m.length))
    .replace(/https?:\/\/[^\s"'<>)\]`]+/g, (m) => ' '.repeat(m.length));
}

function findUnclosedSingleDelimiter(lineBefore, char) {
  const escaped = escapeRegExp(char);
  // Mask runs of 2+ identical delimiters with spaces of the same length so indices match `lineBefore`.
  const masked = lineBefore.replace(new RegExp(`${escaped}{2,}`, 'g'), (m) => ' '.repeat(m.length));
  let openIdx = -1;
  for (let i = 0; i < masked.length; i += 1) {
    if (masked[i] !== char) continue;
    const prev = i > 0 ? masked[i - 1] : '';
    const next = i + 1 < masked.length ? masked[i + 1] : '';
    if (openIdx === -1) {
      const canOpen = (i === 0 || /[\s([{"'\u2014\u2013-]/.test(prev)) && (next === '' || !/\s/.test(next));
      if (canOpen) openIdx = i;
    } else {
      const canClose = i > openIdx + 1 && !/\s/.test(prev) && (next === '' || /[\s.,;:!?)\]}"'\u2014\u2013-]/.test(next));
      if (canClose) openIdx = -1;
    }
  }
  return openIdx;
}

export function extractInlineUrls(text) {
  if (typeof text !== 'string' || !text) return [];
  const urls = [];
  const seen = new Set();
  for (const match of text.matchAll(/https?:\/\/[^\s"'<>)\]`]+/g)) {
    let raw = match[0].replace(/(?:%60|[`'\"),.;:!?])+$/g, '');
    const lineStart = text.lastIndexOf('\n', match.index - 1) + 1;
    const rawLineBefore = text.slice(lineStart, match.index);
    // Never strip emphasis delimiters inside Markdown link destinations like `[API](https://.../foo_)`.
    if (!rawLineBefore.endsWith('(')) {
      let lineBefore = maskNonProseSpans(rawLineBefore);
      let peeled = true;
      while (peeled) {
        peeled = false;
        for (const delim of ['**', '__', '~~']) {
          if (raw.endsWith(delim) && (lineBefore.endsWith(delim) || (lineBefore.split(delim).length - 1) % 2 === 1)) {
            const openIdx = lineBefore.lastIndexOf(delim);
            lineBefore = lineBefore.slice(0, openIdx) + lineBefore.slice(openIdx + delim.length);
            raw = raw.slice(0, -delim.length);
            peeled = true;
            break;
          }
        }
        if (peeled) continue;
        for (const delim of ['*', '_', '~']) {
          if (raw.endsWith(delim)) {
            const openIdx = findUnclosedSingleDelimiter(lineBefore, delim);
            if (openIdx !== -1) {
              lineBefore = lineBefore.slice(0, openIdx) + lineBefore.slice(openIdx + 1);
              raw = raw.slice(0, -1);
              peeled = true;
              break;
            }
          }
        }
      }
    }
    const url = normalizeUrl(raw);
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function hostMatchesSet(host, hostSet) {
  if (!host) return false;
  if (hostSet.has(host)) return true;
  for (const candidate of hostSet) {
    if (host.endsWith(`.${candidate}`)) return true;
  }
  return false;
}

export function classifyExternalDomain(url, catalog) {
  const host = hostnameOf(url);
  if (!host) return 'editorial_or_other';
  if (hostMatchesSet(host, VIDEO_HOSTS)) return 'video';
  if (hostMatchesSet(host, COMMUNITY_HOSTS)) return 'community';
  if (hostMatchesSet(host, DIRECTORY_HOSTS)) return 'directory';
  if (
    hostMatchesSet(host, INSTITUTIONAL_HOSTS)
    || /\.(?:gov|edu|int)$/.test(host)
    || /\.gov\.[a-z]{2}$/.test(host)
  ) {
    return 'institutional';
  }
  const hostBase = host.split('.').slice(-2, -1)[0]?.replace(/[^a-z0-9]/g, '') ?? '';
  for (const comp of catalog.competitors) {
    if (comp.isEditorial) continue;
    if (comp.domainHints.some((d) => host === d || host.endsWith(`.${d}`))) return 'competitor';
    if (hostBase && comp.slugHints.includes(hostBase)) return 'competitor';
  }
  return 'editorial_or_other';
}

/**
 * Extract search queries, retrieved URLs, citations, post-search final answer
 * text, and stop reason from an Anthropic Messages API response (or combined
 * content blocks across `pause_turn` continuations).
 */
export function extractAnthropicWebSearchTrace(body) {
  invariant(body && typeof body === 'object', 'Anthropic response body must be an object');
  const blocks = Array.isArray(body.content) ? body.content : [];
  const queries = [];
  const retrievedUrls = [];
  const retrievedSeen = new Set();
  const citedUrls = [];
  const citedSeen = new Set();

  let lastToolBlockIndex = -1;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'server_tool_use' && block.name === 'web_search' && typeof block.input?.query === 'string') {
      lastToolBlockIndex = i;
      const q = block.input.query.trim();
      if (q) queries.push(q);
    } else if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
      lastToolBlockIndex = i;
      for (const item of block.content) {
        if (item?.type === 'web_search_result' && typeof item.url === 'string') {
          const url = normalizeUrl(item.url);
          if (url && !retrievedSeen.has(url)) {
            retrievedSeen.add(url);
            retrievedUrls.push(url);
          }
        }
      }
    }
  }

  // Only score text blocks emitted after the final search tool block so
  // pre-search preambles ("Let me search for Dataminr alternatives...") do not
  // pollute brand mentions or answer-order positioning.
  const finalTextParts = [];
  const fallbackTextParts = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    fallbackTextParts.push(block.text);
    if (i > lastToolBlockIndex) {
      finalTextParts.push(block.text);
      if (Array.isArray(block.citations)) {
        for (const citation of block.citations) {
          const url = normalizeUrl(citation?.url);
          if (url && !citedSeen.has(url)) {
            citedSeen.add(url);
            citedUrls.push(url);
          }
        }
      }
    }
  }

  const text = (finalTextParts.length > 0 ? finalTextParts : fallbackTextParts).join('');
  for (const url of extractInlineUrls(text)) {
    if (!citedSeen.has(url)) {
      citedSeen.add(url);
      citedUrls.push(url);
    }
  }

  const usage = {
    inputTokens: Number.isFinite(body.usage?.input_tokens) ? body.usage.input_tokens : 0,
    outputTokens: Number.isFinite(body.usage?.output_tokens) ? body.usage.output_tokens : 0,
    webSearchRequests: Number.isFinite(body.usage?.server_tool_use?.web_search_requests)
      ? body.usage.server_tool_use.web_search_requests
      : queries.length,
  };

  return {
    model: typeof body.model === 'string' ? body.model : null,
    stopReason: typeof body.stop_reason === 'string' ? body.stop_reason : null,
    queries,
    retrievedUrls,
    citedUrls,
    fetchedUrls: [],
    text,
    usage,
  };
}

/** Extract search queries, retrieved URLs, fetches, and text from `claude -p --output-format stream-json` output. */
export function extractClaudeCliStreamTrace(jsonlText) {
  const queries = [];
  const fetchedUrls = [];
  const retrievedUrls = [];
  const retrievedSeen = new Set();
  let text = '';
  let stopReason = 'end_turn';
  let sawResult = false;

  for (const rawLine of String(jsonlText ?? '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
      for (const block of obj.message.content) {
        if (block?.type === 'tool_use' && block.name === 'WebSearch' && typeof block.input?.query === 'string') {
          const q = block.input.query.trim();
          if (q) queries.push(q);
        } else if (block?.type === 'tool_use' && block.name === 'WebFetch' && typeof block.input?.url === 'string') {
          const url = normalizeUrl(block.input.url);
          if (url && !fetchedUrls.includes(url)) fetchedUrls.push(url);
        }
      }
    } else if (obj.type === 'user' && Array.isArray(obj.message?.content)) {
      for (const block of obj.message.content) {
        if (block?.type === 'tool_result') {
          const serialized = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '');
          for (const url of extractInlineUrls(serialized)) {
            if (!retrievedSeen.has(url)) {
              retrievedSeen.add(url);
              retrievedUrls.push(url);
            }
          }
        }
      }
    } else if (obj.type === 'result') {
      sawResult = true;
      if (typeof obj.result === 'string') text = obj.result;
      if (obj.is_error || (typeof obj.subtype === 'string' && obj.subtype !== 'success')) {
        stopReason = obj.subtype || 'error';
      }
    }
  }
  if (!sawResult) stopReason = 'missing_result';

  const citedUrls = extractInlineUrls(text);
  return {
    model: null,
    stopReason,
    queries,
    retrievedUrls,
    citedUrls,
    fetchedUrls,
    text,
    usage: { inputTokens: 0, outputTokens: 0, webSearchRequests: queries.length },
  };
}

function detectBrandsInText(text, catalog) {
  if (!text) return [];
  const hits = [];
  for (const entry of catalog.all) {
    if (!entry.matcher) continue;
    const match = entry.matcher.exec(text);
    if (match) {
      hits.push({ name: entry.name, isTarget: entry.isTarget, index: match.index });
    }
  }
  hits.sort((a, b) => a.index - b.index || a.name.localeCompare(b.name));
  return hits;
}

function detectModifiers(queryText) {
  if (!queryText) return [];
  return Object.entries(FANOUT_MODIFIER_PATTERNS)
    .filter(([, pattern]) => pattern.test(queryText))
    .map(([name]) => name);
}

/** Analyze one prompt repetition trace into structured AEO fan-out and visibility outcomes. */
export function analyzeRun({ prompt, trace, catalog, runIndex }) {
  const queries = Array.isArray(trace.queries) ? trace.queries.filter((q) => typeof q === 'string' && q.trim()) : [];
  const searched = queries.length > 0;
  const firstQuery = queries[0] ?? null;
  const followUpQueries = queries.slice(1);

  const promptBrands = new Set(detectBrandsInText(prompt.query, catalog).map((b) => b.name));
  const firstQueryBrands = firstQuery ? detectBrandsInText(firstQuery, catalog) : [];
  const firstQueryInjectedBrands = firstQueryBrands
    .map((b) => b.name)
    .filter((name) => !promptBrands.has(name));

  const anyQueryInjectedBrands = [...new Set(
    queries.flatMap((q) => detectBrandsInText(q, catalog).map((b) => b.name)),
  )].filter((name) => !promptBrands.has(name));

  const wmInFirstQuery = firstQueryBrands.some((b) => b.isTarget);
  const fanoutModifiers = [...new Set(queries.flatMap(detectModifiers))].sort();

  const text = typeof trace.text === 'string' ? trace.text : '';
  const stopReason = typeof trace.stopReason === 'string' ? trace.stopReason : null;
  const incomplete = stopReason !== null && stopReason !== 'end_turn';

  const answerHits = detectBrandsInText(text, catalog);
  const wmHit = answerHits.find((h) => h.isTarget) ?? null;
  const competitorHits = answerHits.filter((h) => !h.isTarget);

  const citedUrls = [...new Set((trace.citedUrls ?? []).map(normalizeUrl).filter(Boolean))];
  const retrievedUrls = [...new Set((trace.retrievedUrls ?? []).map(normalizeUrl).filter(Boolean))];
  const citedWmUrls = citedUrls.filter(isWorldMonitorUrl);
  const retrievedWmUrls = retrievedUrls.filter(isWorldMonitorUrl);

  const mentioned = Boolean(wmHit);
  const cited = citedWmUrls.length > 0;
  const firstCompetitorIndex = competitorHits[0]?.index ?? Infinity;
  // Deterministic answer-order heuristic: World Monitor appears before any
  // tracked competitor in the post-search answer. This measures first brand
  // named, not an LLM-judged endorsement (which answerrank scores separately).
  const firstNamed = !incomplete && mentioned && wmHit.index < firstCompetitorIndex;
  const affiliationBiasDetected = AFFILIATION_LEAK_RE.test(text);

  let outcome;
  if (incomplete) outcome = 'incomplete';
  else if (firstNamed) outcome = 'first_named';
  else if (cited) outcome = 'cited_not_first_named';
  else if (mentioned) outcome = 'mentioned_not_cited';
  else if (searched) outcome = 'searched_missed';
  else outcome = 'not_searched_missed';

  return {
    promptId: prompt.id,
    runIndex,
    stopReason,
    incomplete,
    searched,
    searchCount: queries.length,
    firstQuery,
    followUpQueries,
    firstQueryInjectedBrands,
    anyQueryInjectedBrands,
    wmInFirstQuery,
    fanoutModifiers,
    mentioned,
    cited,
    firstNamed,
    outcome,
    affiliationBiasDetected,
    competitorsOrdered: competitorHits.map((h) => h.name),
    citedWmUrls,
    retrievedWmUrls,
    externalCitedUrls: citedUrls.filter((u) => !isWorldMonitorUrl(u)),
    usage: trace.usage ?? { inputTokens: 0, outputTokens: 0, webSearchRequests: queries.length },
  };
}

function dominantOutcome(outcomes) {
  const counts = new Map();
  for (const value of outcomes) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? 'not_searched_missed';
}

export function buildFanoutSnapshot({
  date,
  observedAt,
  backend,
  model,
  repetitions,
  maxSearches,
  digest,
  prompts,
  profile,
  runs,
}) {
  invariant(DATE_PATTERN.test(date ?? ''), 'date must be YYYY-MM-DD');
  invariant(BACKENDS.has(backend), `unsupported backend ${backend}`);
  invariant(Number.isInteger(repetitions) && repetitions >= 1 && repetitions <= 10, 'repetitions must be an integer 1..10');
  invariant(
    backend === 'claude-cli'
      ? maxSearches === null
      : Number.isInteger(maxSearches) && maxSearches >= 1 && maxSearches <= 10,
    backend === 'claude-cli'
      ? 'claude-cli does not enforce a search cap; maxSearches must be null'
      : 'maxSearches must be an integer 1..10',
  );
  const catalog = buildBrandCatalog(profile);
  const promptById = new Map(prompts.map((p) => [p.id, p]));

  const analyzed = runs.map((entry) => {
    const prompt = promptById.get(entry.promptId);
    invariant(prompt, `run references unknown promptId ${entry.promptId}`);
    return analyzeRun({ prompt, trace: entry.trace, catalog, runIndex: entry.runIndex });
  });

  const outcomeCounts = {
    first_named: 0,
    cited_not_first_named: 0,
    mentioned_not_cited: 0,
    searched_missed: 0,
    not_searched_missed: 0,
    incomplete: 0,
  };
  const injectedBrandsMap = new Map();
  const modifierCounts = Object.fromEntries(Object.keys(FANOUT_MODIFIER_PATTERNS).map((k) => [k, 0]));
  const externalCitationsMap = new Map();
  const citedNotFirstNamedPagesMap = new Map();

  let completedRuns = 0;
  let incompleteRuns = 0;
  let searchedRuns = 0;
  let firstQueryWithInjectedBrandRuns = 0;
  let wmInFirstQueryRuns = 0;
  let mentionedRuns = 0;
  let citedRuns = 0;
  let firstNamedRuns = 0;
  let affiliationBiasRuns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let webSearchRequests = 0;

  for (const run of analyzed) {
    outcomeCounts[run.outcome] += 1;
    inputTokens += run.usage.inputTokens ?? 0;
    outputTokens += run.usage.outputTokens ?? 0;
    webSearchRequests += run.usage.webSearchRequests ?? 0;

    if (run.incomplete) {
      incompleteRuns += 1;
      continue;
    }

    completedRuns += 1;
    if (run.searched) searchedRuns += 1;
    if (run.firstQueryInjectedBrands.length > 0) firstQueryWithInjectedBrandRuns += 1;
    if (run.wmInFirstQuery) wmInFirstQueryRuns += 1;
    if (run.mentioned) mentionedRuns += 1;
    if (run.cited) citedRuns += 1;
    if (run.firstNamed) firstNamedRuns += 1;
    if (run.affiliationBiasDetected) affiliationBiasRuns += 1;

    for (const mod of run.fanoutModifiers) {
      modifierCounts[mod] = (modifierCounts[mod] ?? 0) + 1;
    }

    const firstSet = new Set(run.firstQueryInjectedBrands);
    for (const brand of run.anyQueryInjectedBrands) {
      const stats = injectedBrandsMap.get(brand) ?? { brand, firstQueryCount: 0, anyQueryCount: 0, promptIds: new Set() };
      stats.anyQueryCount += 1;
      if (firstSet.has(brand)) stats.firstQueryCount += 1;
      stats.promptIds.add(run.promptId);
      injectedBrandsMap.set(brand, stats);
    }

    if (run.outcome === 'cited_not_first_named') {
      for (const wmUrl of run.citedWmUrls) {
        const entry = citedNotFirstNamedPagesMap.get(wmUrl) ?? { url: wmUrl, timesCited: 0, promptIds: new Set(), precededBy: new Set() };
        entry.timesCited += 1;
        entry.promptIds.add(run.promptId);
        if (run.competitorsOrdered[0]) entry.precededBy.add(run.competitorsOrdered[0]);
        citedNotFirstNamedPagesMap.set(wmUrl, entry);
      }
    }

    for (const url of run.externalCitedUrls) {
      const entry = externalCitationsMap.get(url) ?? {
        url,
        domain: hostnameOf(url),
        ownerType: classifyExternalDomain(url, catalog),
        timesCited: 0,
        promptIds: new Set(),
        missedPromptIds: new Set(),
        wmCitedAlongsideCount: 0,
        competitorsInAnswers: new Set(),
      };
      entry.timesCited += 1;
      entry.promptIds.add(run.promptId);
      if (!run.firstNamed) entry.missedPromptIds.add(run.promptId);
      if (run.cited) entry.wmCitedAlongsideCount += 1;
      for (const comp of run.competitorsOrdered) entry.competitorsInAnswers.add(comp);
      externalCitationsMap.set(url, entry);
    }
  }

  const byQuestion = prompts.map((prompt) => {
    const qRuns = analyzed.filter((r) => r.promptId === prompt.id);
    const qCompleted = qRuns.filter((r) => !r.incomplete);
    const firstQueries = [...new Set(qCompleted.map((r) => r.firstQuery).filter(Boolean))];
    const followUpQueries = [...new Set(qCompleted.flatMap((r) => r.followUpQueries))];
    const injectedBrands = [...new Set(qCompleted.flatMap((r) => r.firstQueryInjectedBrands))];
    const retrievedWmUrls = [...new Set(qCompleted.flatMap((r) => r.retrievedWmUrls))];
    const citedWmUrls = [...new Set(qCompleted.flatMap((r) => r.citedWmUrls))];
    const compFreq = new Map();
    for (const r of qCompleted) {
      for (const c of r.competitorsOrdered) compFreq.set(c, (compFreq.get(c) ?? 0) + 1);
    }
    const competitorsOrdered = [...compFreq.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name]) => name);
    const extFreq = new Map();
    for (const r of qCompleted) {
      for (const u of r.externalCitedUrls) extFreq.set(u, (extFreq.get(u) ?? 0) + 1);
    }
    const topExternalCitedUrls = [...extFreq.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([url]) => url);

    return {
      id: prompt.id,
      intent: prompt.intent ?? 'unknown',
      persona: prompt.persona ?? 'unknown',
      query: prompt.query,
      runs: qRuns.length,
      completedRuns: qCompleted.length,
      incompleteRuns: qRuns.length - qCompleted.length,
      searched: qCompleted.filter((r) => r.searched).length,
      mentioned: qCompleted.filter((r) => r.mentioned).length,
      cited: qCompleted.filter((r) => r.cited).length,
      firstNamed: qCompleted.filter((r) => r.firstNamed).length,
      dominantOutcome: dominantOutcome(qRuns.map((r) => r.outcome)),
      firstQueries,
      followUpQueries,
      injectedBrands,
      retrievedWmUrls,
      citedWmUrls,
      competitorsOrdered,
      topExternalCitedUrls,
    };
  });

  const injectedBrandLeaderboard = [...injectedBrandsMap.values()]
    .map((entry) => ({
      brand: entry.brand,
      firstQueryCount: entry.firstQueryCount,
      anyQueryCount: entry.anyQueryCount,
      promptIds: [...entry.promptIds].sort(),
    }))
    .sort((a, b) => b.firstQueryCount - a.firstQueryCount || b.anyQueryCount - a.anyQueryCount || a.brand.localeCompare(b.brand));

  const externalCitations = [...externalCitationsMap.values()]
    .map((entry) => ({
      url: entry.url,
      domain: entry.domain,
      ownerType: entry.ownerType,
      timesCited: entry.timesCited,
      promptIds: [...entry.promptIds].sort(),
      missedPromptIds: [...entry.missedPromptIds].sort(),
      wmCitedAlongsideCount: entry.wmCitedAlongsideCount,
      competitorsInAnswers: [...entry.competitorsInAnswers].sort(),
    }))
    .sort((a, b) => b.timesCited - a.timesCited || b.missedPromptIds.length - a.missedPromptIds.length || a.url.localeCompare(b.url));

  const outreachCandidates = externalCitations
    .filter((entry) => entry.ownerType !== 'competitor' && entry.missedPromptIds.length > 0)
    .sort((a, b) => b.missedPromptIds.length - a.missedPromptIds.length || b.timesCited - a.timesCited || a.url.localeCompare(b.url));

  const citedNotFirstNamedPages = [...citedNotFirstNamedPagesMap.values()]
    .map((entry) => ({
      url: entry.url,
      timesCited: entry.timesCited,
      promptIds: [...entry.promptIds].sort(),
      precededBy: [...entry.precededBy].sort(),
    }))
    .sort((a, b) => b.timesCited - a.timesCited || a.url.localeCompare(b.url));

  return {
    schemaVersion: SCHEMA_VERSION,
    date,
    observedAt,
    backend,
    model,
    inputsDigest: digest,
    design: {
      prompts: prompts.length,
      repetitions,
      maxSearches,
    },
    overall: {
      runs: analyzed.length,
      completedRuns,
      incompleteRuns,
      searchedRuns,
      firstQueryWithInjectedBrandRuns,
      wmInFirstQueryRuns,
      mentionedRuns,
      citedRuns,
      firstNamedRuns,
      affiliationBiasRuns,
      outcomeCounts,
      fanoutModifierCounts: modifierCounts,
      usage: { inputTokens, outputTokens, webSearchRequests },
    },
    injectedBrandLeaderboard,
    citedNotFirstNamedPages,
    byQuestion,
    externalCitations,
    outreachCandidates,
  };
}

const pct = (count, total) => (total > 0 ? `${((count / total) * 100).toFixed(1)}%` : 'n/a');
/**
 * Escape text for a Markdown table cell. Outside code spans a backslash or a
 * pipe gets a backslash. Inside a code span Markdown shows backslashes as
 * written, so only the pipe is escaped there: the table parser still reads
 * `\|` as a literal pipe before the span is parsed.
 */
const MD_TABLE_TOKEN_RE = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|[\\|]/g;
const escapeTableText = (text) => text.replace(MD_TABLE_TOKEN_RE, (match, ticks) => (ticks ? match.split('|').join('\\|') : `\\${match}`));
const mdCell = (text) => escapeTableText(String(text ?? '')).replace(/\s+/g, ' ').trim();

export function renderFanoutMarkdown(snapshot) {
  const { overall } = snapshot;
  const denom = overall.completedRuns;
  const searchBudgetLabel = snapshot.design.maxSearches === null
    ? 'uncapped web searches'
    : `max ${snapshot.design.maxSearches} web searches per run`;
  const lines = [
    `# Claude query fan-out and citation audit, ${snapshot.date}`,
    '',
    `Collected via \`${snapshot.backend}\` (\`${snapshot.model}\`) across ${snapshot.design.prompts} fixed buyer prompts × ${snapshot.design.repetitions} run(s) (${overall.runs} total runs, ${overall.completedRuns} completed; ${searchBudgetLabel}).`,
    '',
    'Note: `first_named` is a deterministic answer-order heuristic (World Monitor named before any tracked competitor in the post-search answer), not an LLM endorsement judge. Use `answerrank/` for LLM-judged recommendations.',
    '',
  ];

  if (overall.affiliationBiasRuns > 0) {
    lines.push(
      `> **Bias warning:** ${overall.affiliationBiasRuns} of ${denom} completed runs disclosed user-account affiliation (e.g., \`@worldmonitor.app\` email context). Do not compare biased CLI runs against neutral \`anthropic-api\` baselines.`,
      '',
    );
  }

  if (overall.incompleteRuns > 0) {
    lines.push(
      `> **Incomplete runs excluded:** ${overall.incompleteRuns} of ${overall.runs} runs stopped early (\`max_tokens\` or unresolved \`pause_turn\`) and are excluded from visibility denominators.`,
      '',
    );
  }

  lines.push(
    '## Headline outcomes (completed runs)',
    '',
    '| Metric | Count | Rate |',
    '|---|---:|---:|',
    `| Completed runs | ${overall.completedRuns} / ${overall.runs} | ${pct(overall.completedRuns, overall.runs)} |`,
    `| Searched the web | ${overall.searchedRuns} / ${denom} | ${pct(overall.searchedRuns, denom)} |`,
    `| First search injected an unprompted brand | ${overall.firstQueryWithInjectedBrandRuns} / ${overall.searchedRuns} | ${pct(overall.firstQueryWithInjectedBrandRuns, overall.searchedRuns)} |`,
    `| World Monitor appeared in first search | ${overall.wmInFirstQueryRuns} / ${overall.searchedRuns} | ${pct(overall.wmInFirstQueryRuns, overall.searchedRuns)} |`,
    `| Named World Monitor | ${overall.mentionedRuns} / ${denom} | ${pct(overall.mentionedRuns, denom)} |`,
    `| Cited \`worldmonitor.app\` | ${overall.citedRuns} / ${denom} | ${pct(overall.citedRuns, denom)} |`,
    `| Named World Monitor first (answer-order) | ${overall.firstNamedRuns} / ${denom} | ${pct(overall.firstNamedRuns, denom)} |`,
    '',
    '### Outcome breakdown',
    '',
    `- \`first_named\`: ${overall.outcomeCounts.first_named}`,
    `- \`cited_not_first_named\`: ${overall.outcomeCounts.cited_not_first_named}`,
    `- \`mentioned_not_cited\`: ${overall.outcomeCounts.mentioned_not_cited}`,
    `- \`searched_missed\`: ${overall.outcomeCounts.searched_missed}`,
    `- \`not_searched_missed\`: ${overall.outcomeCounts.not_searched_missed}`,
    `- \`incomplete\`: ${overall.outcomeCounts.incomplete}`,
    '',
    '### Query fan-out modifiers',
    '',
    Object.entries(overall.fanoutModifierCounts)
      .map(([name, count]) => `- \`${name}\`: ${count} runs`)
      .join('\n'),
    '',
    '## Brands injected into search queries (not typed by the buyer)',
    '',
  );

  if (snapshot.injectedBrandLeaderboard.length === 0) {
    lines.push('No tracked brand names were injected into search queries.');
  } else {
    lines.push(
      '| Brand | First search | Any search | Prompts |',
      '|---|---:|---:|---|',
      ...snapshot.injectedBrandLeaderboard.map((row) =>
        `| ${mdCell(row.brand)} | ${row.firstQueryCount} | ${row.anyQueryCount} | ${row.promptIds.join(', ')} |`,
      ),
    );
  }

  lines.push('', '## World Monitor pages cited without being named first', '');
  if (snapshot.citedNotFirstNamedPages.length === 0) {
    lines.push('None recorded in this run.');
  } else {
    lines.push(
      '| World Monitor URL | Times cited (not first-named) | Prompts | Preceded by |',
      '|---|---:|---|---|',
      ...snapshot.citedNotFirstNamedPages.map((row) =>
        `| ${mdCell(row.url)} | ${row.timesCited} | ${row.promptIds.join(', ')} | ${mdCell(row.precededBy.join(', ') || '—')} |`,
      ),
    );
  }

  lines.push(
    '',
    '## Per-prompt fan-out and diagnosis',
    '',
    '| ID | Intent | Completed | Searched | Named | Cited | First named | Outcome | First search query (sample) | Injected brands | Competitors in order |',
    '|---|---|---:|---:|---:|---:|---:|---|---|---|---|',
    ...snapshot.byQuestion.map((q) =>
      `| ${q.id} | ${mdCell(q.intent)} | ${q.completedRuns}/${q.runs} | ${q.searched}/${q.completedRuns} | ${q.mentioned}/${q.completedRuns} | ${q.cited}/${q.completedRuns} | ${q.firstNamed}/${q.completedRuns} | \`${q.dominantOutcome}\` | ${mdCell(q.firstQueries[0] ?? '—')} | ${mdCell(q.injectedBrands.join(', ') || '—')} | ${mdCell(q.competitorsOrdered.slice(0, 4).join(', ') || '—')} |`,
    ),
    '',
    '## Third-party citation outreach queue (non-competitor URLs on non-first-named prompts)',
    '',
  );

  if (snapshot.outreachCandidates.length === 0) {
    lines.push('No non-competitor external URLs were cited on non-first-named prompts.');
  } else {
    lines.push(
      '| Domain | Owner type | Cited | Prompts | Competitors in answers | URL |',
      '|---|---|---:|---|---|---|',
      ...snapshot.outreachCandidates.slice(0, 30).map((row) =>
        `| ${mdCell(row.domain)} | ${row.ownerType} | ${row.timesCited} | ${row.missedPromptIds.join(', ')} | ${mdCell(row.competitorsInAnswers.slice(0, 4).join(', ') || '—')} | ${mdCell(row.url)} |`,
      ),
    );
  }

  lines.push(
    '',
    `Usage: ${overall.usage.webSearchRequests} web searches, ${overall.usage.inputTokens} input tokens, ${overall.usage.outputTokens} output tokens. Inputs digest \`${snapshot.inputsDigest}\`.`,
    '',
  );

  return lines.join('\n');
}

export function assertNoSecrets(serialized, env = process.env) {
  const apiKey = env?.ANTHROPIC_API_KEY;
  if (apiKey && apiKey.length >= 8 && serialized.includes(apiKey)) {
    throw new Error('[seo-aeo-fanout] refusing to write: output contains ANTHROPIC_API_KEY');
  }
}

async function postAnthropicMessages({ messages, model, maxSearches, apiKey, fetchImpl }) {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetchImpl(ANTHROPIC_MESSAGES_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify({
          model,
          max_tokens: ANTHROPIC_MAX_TOKENS,
          system: NEUTRAL_SYSTEM_PROMPT,
          tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: maxSearches }],
          messages,
        }),
      });
      if ((response.status === 429 || response.status >= 500) && attempt < MAX_RETRIES) {
        const retryAfter = Number(response.headers.get('retry-after')) || (2 ** (attempt + 1));
        await new Promise((resolveDelay) => setTimeout(resolveDelay, Math.min(retryAfter * 1000, 15_000)));
        continue;
      }
      const body = await response.json();
      invariant(response.ok, `Anthropic API HTTP ${response.status}: ${body?.error?.message ?? 'unknown error'}`);
      return body;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('[seo-aeo-fanout] Anthropic API retries exhausted');
}

export async function callAnthropicWebSearch({ promptText, model, maxSearches, apiKey, fetchImpl }) {
  const messages = [{ role: 'user', content: promptText }];
  const combinedContent = [];
  let totalInput = 0;
  let totalOutput = 0;
  let totalSearches = 0;
  let finalModel = model;
  let stopReason = null;

  for (let turn = 0; turn <= MAX_PAUSE_CONTINUATIONS; turn += 1) {
    const body = await postAnthropicMessages({ messages, model, maxSearches, apiKey, fetchImpl });
    const content = Array.isArray(body.content) ? body.content : [];
    combinedContent.push(...content);
    totalInput += Number.isFinite(body.usage?.input_tokens) ? body.usage.input_tokens : 0;
    totalOutput += Number.isFinite(body.usage?.output_tokens) ? body.usage.output_tokens : 0;
    totalSearches += Number.isFinite(body.usage?.server_tool_use?.web_search_requests)
      ? body.usage.server_tool_use.web_search_requests
      : 0;
    finalModel = typeof body.model === 'string' ? body.model : finalModel;
    stopReason = typeof body.stop_reason === 'string' ? body.stop_reason : null;

    if (stopReason !== 'pause_turn' || turn === MAX_PAUSE_CONTINUATIONS) break;
    messages.push({ role: 'assistant', content });
  }

  return extractAnthropicWebSearchTrace({
    model: finalModel,
    stop_reason: stopReason,
    content: combinedContent,
    usage: {
      input_tokens: totalInput,
      output_tokens: totalOutput,
      server_tool_use: { web_search_requests: totalSearches },
    },
  });
}

function callClaudeCli({ promptText, model, claudeBin = 'claude' }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const workDir = mkdtempSync(join(tmpdir(), 'wm-aeo-fanout-'));
    const args = [
      '-p', promptText,
      '--output-format', 'stream-json',
      '--verbose',
      '--setting-sources', 'project',
      '--strict-mcp-config',
      '--mcp-config', '{"mcpServers":{}}',
      '--tools', 'WebSearch,WebFetch',
      '--allowedTools', 'WebSearch,WebFetch',
    ];
    if (model) args.push('--model', model);
    const child = spawn(
      claudeBin,
      args,
      { cwd: workDir, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => {
      rmSync(workDir, { recursive: true, force: true });
      rejectPromise(new Error(`[seo-aeo-fanout] failed to start ${claudeBin}: ${error.message}`));
    });
    child.on('close', (code) => {
      rmSync(workDir, { recursive: true, force: true });
      if (code !== 0) {
        rejectPromise(new Error(`[seo-aeo-fanout] ${claudeBin} exited ${code}: ${stderr.slice(0, 300)}`));
        return;
      }
      resolvePromise(extractClaudeCliStreamTrace(stdout));
    });
  });
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current], current);
    }
  });
  await Promise.all(workers);
  return results;
}

export function parseArgs(argv) {
  const options = {
    live: false,
    fixtures: null,
    backend: DEFAULT_BACKEND,
    model: DEFAULT_MODEL,
    reps: DEFAULT_REPETITIONS,
    maxSearches: DEFAULT_MAX_SEARCHES,
    maxSearchesExplicit: false,
    concurrency: DEFAULT_CONCURRENCY,
    ids: null,
    queries: DEFAULT_QUERIES_PATH,
    profile: DEFAULT_PROFILE_PATH,
    date: null,
    dir: DEFAULT_DIR,
    stdout: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--live') { options.live = true; continue; }
    if (flag === '--stdout') { options.stdout = true; continue; }
    const value = argv[i + 1];
    invariant(value !== undefined && !value.startsWith('--'), `${flag} requires a value`);
    i += 1;
    switch (flag) {
      case '--fixtures': options.fixtures = value; break;
      case '--backend': options.backend = value; break;
      case '--model': options.model = value; break;
      case '--reps': options.reps = Number(value); break;
      case '--max-searches':
        options.maxSearches = Number(value);
        options.maxSearchesExplicit = true;
        break;
      case '--concurrency': options.concurrency = Number(value); break;
      case '--ids': options.ids = value.split(',').map((s) => s.trim()).filter(Boolean); break;
      case '--queries': options.queries = value; break;
      case '--profile': options.profile = value; break;
      case '--date': options.date = value; break;
      case '--dir': options.dir = value; break;
      default: throw new Error(`[seo-aeo-fanout] unknown argument ${flag}`);
    }
  }
  invariant(
    [options.live, Boolean(options.fixtures)].filter(Boolean).length === 1,
    'pass exactly one of --live or --fixtures',
  );
  invariant(BACKENDS.has(options.backend), `--backend must be one of ${[...BACKENDS].join(', ')}`);
  invariant(Number.isInteger(options.reps) && options.reps >= 1 && options.reps <= 10, '--reps must be an integer 1..10');
  if (options.backend === 'claude-cli') {
    invariant(!options.maxSearchesExplicit, '--max-searches is not supported with --backend claude-cli');
    options.maxSearches = null;
  } else {
    invariant(Number.isInteger(options.maxSearches) && options.maxSearches >= 1 && options.maxSearches <= 10, '--max-searches must be an integer 1..10');
  }
  invariant(Number.isInteger(options.concurrency) && options.concurrency >= 1 && options.concurrency <= 10, '--concurrency must be an integer 1..10');
  invariant(options.date === null || DATE_PATTERN.test(options.date), '--date must be YYYY-MM-DD');
  return options;
}

export async function runCli(
  argv,
  {
    env = process.env,
    fetchImpl = (...args) => globalThis.fetch(...args),
    log = console.log,
    now = Date.now,
  } = {},
) {
  const options = parseArgs(argv);
  const date = options.date ?? new Date(now()).toISOString().slice(0, 10);
  const queriesPath = resolve(REPO_ROOT, options.queries);
  const profilePath = resolve(REPO_ROOT, options.profile);
  const queriesRaw = readFileSync(queriesPath, 'utf8');
  const profileRaw = readFileSync(profilePath, 'utf8');
  const allPrompts = JSON.parse(queriesRaw);
  const profile = JSON.parse(profileRaw);
  const digest = inputsDigest({ queriesRaw, profileRaw });

  const prompts = options.ids
    ? allPrompts.filter((p) => options.ids.includes(p.id))
    : allPrompts;
  invariant(prompts.length > 0, 'no matching prompts selected');

  let runs;
  let observedAt = new Date(now()).toISOString();
  let model = options.model;
  let backend = options.backend;
  let repetitions = options.reps;
  let maxSearches = options.maxSearches;

  if (options.fixtures) {
    const fixture = JSON.parse(readFileSync(resolve(options.fixtures), 'utf8'));
    invariant(Array.isArray(fixture.runs), 'fixture must contain a runs array');
    const selectedIds = new Set(prompts.map((p) => p.id));
    runs = options.ids
      ? fixture.runs.filter((entry) => selectedIds.has(entry?.promptId))
      : fixture.runs;
    observedAt = fixture.observedAt ?? observedAt;
    model = fixture.model ?? model;
    backend = fixture.backend ?? backend;
    repetitions = fixture.repetitions ?? repetitions;
    maxSearches = backend === 'claude-cli'
      ? null
      : (fixture.maxSearches !== undefined ? fixture.maxSearches : maxSearches);
  } else {
    if (backend === 'anthropic-api') {
      loadEnvFile(import.meta.url, { only: ['ANTHROPIC_API_KEY'] });
      invariant(Boolean(env.ANTHROPIC_API_KEY), 'missing ANTHROPIC_API_KEY (set env or .env.local)');
    }
    const jobs = prompts.flatMap((prompt) =>
      Array.from({ length: repetitions }, (_, idx) => ({ prompt, runIndex: idx + 1 })),
    );
    runs = await runWithConcurrency(jobs, options.concurrency, async ({ prompt, runIndex }) => {
      const trace = backend === 'anthropic-api'
        ? await callAnthropicWebSearch({
          promptText: prompt.query,
          model,
          maxSearches,
          apiKey: env.ANTHROPIC_API_KEY,
          fetchImpl,
        })
        : await callClaudeCli({ promptText: prompt.query, model, claudeBin: env.CLAUDE_BIN || 'claude' });
      return { promptId: prompt.id, runIndex, trace };
    });
    observedAt = new Date(now()).toISOString();
  }

  const snapshot = buildFanoutSnapshot({
    date,
    observedAt,
    backend,
    model,
    repetitions,
    maxSearches,
    digest,
    prompts,
    profile,
    runs,
  });
  const json = `${JSON.stringify(snapshot, null, 2)}\n`;
  const markdown = renderFanoutMarkdown(snapshot);
  assertNoSecrets(json + markdown, env);

  if (options.stdout) {
    log(json);
    return { snapshot, markdown, written: [] };
  }

  const outDir = resolve(REPO_ROOT, options.dir);
  mkdirSync(outDir, { recursive: true });
  const written = [join(outDir, `${date}.json`), join(outDir, `${date}.md`)];
  writeFileSync(written[0], json);
  writeFileSync(written[1], markdown);
  log(
    `[seo-aeo-fanout] runs=${snapshot.overall.runs} completed=${snapshot.overall.completedRuns} ` +
    `incomplete=${snapshot.overall.incompleteRuns} searched=${snapshot.overall.searchedRuns} ` +
    `named=${snapshot.overall.mentionedRuns} cited=${snapshot.overall.citedRuns} firstNamed=${snapshot.overall.firstNamedRuns}`,
  );
  log(`[seo-aeo-fanout] wrote ${written.map((p) => p.replace(`${REPO_ROOT}/`, '')).join(', ')}`);
  return { snapshot, markdown, written };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
