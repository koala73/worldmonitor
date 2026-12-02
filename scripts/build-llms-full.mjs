#!/usr/bin/env node
/**
 * Generate the two agent files (#7463, #7746):
 *   - public/llms.txt is hand-authored except its `## Comparisons` section,
 *     which is rendered from the comparison-page registry and spliced in
 *     ahead of `## Live Instances` on every run, and its `## Current figures`
 *     section and the current values on the matching common-question links,
 *     rendered from the latest weekly pulse snapshot.
 *   - public/llms-full.txt keeps its hand-authored brief above `## Generated
 *     corpus`; the comparisons index, glossary bodies, chokepoint
 *     methodology, published chokepoint explainers, the forecast accuracy
 *     record, CRI methodology, the corrections log, and the current ranking
 *     snapshot are inlined below that heading.
 *
 * Usage:
 *   npm run build:llms-full          # rewrite whichever file is stale
 *   npm run build:llms-full:check    # exit 1 naming every stale file
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { GLOSSARY_TERMS } from '../blog-site/src/data/glossary.ts';
import { getRootlessDocsDestination } from '../src/config/docs-root-redirects.ts';
import { comparisonDiscoveryEntries } from './build-comparison-pages.mjs';
import { renderAccuracyLlmsSection } from './build-accuracy-page.mjs';
import { readAnswerFacts } from './answer-facts.mjs';
import {
  RESILIENCE_COVERAGE_PATTERN,
  buildCiiRankingEntries,
  loadCountryCorpusIdentities,
  normalizeActiveWars,
  publishedRankedCountries,
  resilienceCoveragePhrase,
  resolveLatestLivePulseSnapshotPath,
  resolveLatestResilienceSnapshotPath,
  slugify,
} from './build-crawlable-corpus.mjs';
import { CHOKEPOINT_CONTENT } from './chokepoint-page-content.mjs';
import { SITE_ORIGIN } from './discover-content-corpus-pages.mjs';
import { buildSourceCatalog, buildSourcePages } from './crawlable-sources-page.mjs';
import { activeSourceAttributionEntries, loadManifest } from './source-attribution.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_PATH = 'public/llms-full.txt';
export const LLMS_TXT_PATH = 'public/llms.txt';
export const LLMS_FULL_GENERATED_HEADING = '## Generated corpus';
export const COMPARISONS_HEADING = '## Comparisons';
const COMPARISONS_ANCHOR_HEADING = '## Live Instances';
export const CURRENT_FIGURES_HEADING = '## Current figures';
export const COMMON_QUESTIONS_HEADING = '## Common questions this site answers';
// How long each figure's line may run, by fact id. Each cap sits just above the
// longest line its reader builds from the registries' longest names, so no
// reading the registries allow is dropped, and together the caps keep llms.txt
// under its 29,000-character ceiling however the readings move. The CII line
// names five countries, so it gets the most room.
export const CURRENT_FIGURE_LINE_MAX = Object.freeze({
  'active-wars': 165,
  'hormuz-status': 195,
  'chokepoints-disrupted': 200,
  'cii-top-five': 260,
  'crisis-trackers': 155,
  'military-air': 195,
});

export function currentFigureLineMax(id) {
  const max = CURRENT_FIGURE_LINE_MAX[id];
  if (!max) throw new Error(`answer fact ${id} needs a line cap in CURRENT_FIGURE_LINE_MAX`);
  return max;
}
// Marks the current value appended to a common-question link, so a rerun
// replaces it instead of appending a second one.
export const CURRENT_VALUE_MARK = ' Now: ';

const CHOKEPOINT_BLOGS = [
  'blog-site/src/content/blog/what-is-a-maritime-chokepoint.md',
  'blog-site/src/content/blog/tracking-global-trade-routes-chokepoints-freight-costs.md',
  'blog-site/src/content/blog/energy-shock-monitoring-chokepoints-worldmonitor.md',
];

function read(rootDir, relativePath) {
  return readFileSync(join(rootDir, relativePath), 'utf8');
}

function stripFrontmatter(source) {
  return redactInternalApiOrigins(String(source).replace(/^---\n[\s\S]*?\n---\n/, '').trim());
}

const PUBLIC_API_HOSTNAME = 'api.worldmonitor.app';
const PUBLIC_API_ALLOWLIST_COMMENT = ' <!-- // pragma: allowlist secret -->';

export function redactInternalApiOrigins(text) {
  // The generated corpus copies methodology markdown. Some source pages cite
  // preview or internal API-prefixed hosts, which this repo treats as
  // configured secrets. Collapse those hosts to the existing [REDACTED]
  // placeholder used in the hand-authored brief. Keep the canonical public
  // API origin so agents can follow documented runtime-manifest links, and
  // stamp the existing allowlist pragma so the committed corpus can keep it.
  const redacted = String(text).replace(
    /https?:\/\/([^/\s)"'`<>]+)([^\s)"'`<>]*)/g,
    (full, host, rest) => {
      const hostname = String(host).toLowerCase();
      if (hostname === PUBLIC_API_HOSTNAME) return full;
      if (hostname === 'api' || hostname.split('.')[0] === 'api') {
        return `[REDACTED]${rest}`;
      }
      return full;
    },
  );
  return redacted.split('\n').map((line) => {
    if (!line.toLowerCase().includes(PUBLIC_API_HOSTNAME)) return line;
    if (line.includes('pragma: allowlist secret')) return line;
    return `${line}${PUBLIC_API_ALLOWLIST_COMMENT}`;
  }).join('\n');
}

/**
 * Mintlify resolves a root-relative href against /docs. llms-full.txt is
 * served from the site root, so the same href 308s (middleware rootless docs
 * map, or vercel /api-reference/:match*). Rewrite only those paths. A site
 * route such as /countries/ stays put.
 */
function rebaseInlinedDocsHref(href) {
  const splitAt = [href.indexOf('#'), href.indexOf('?')].filter((index) => index >= 0);
  const cut = splitAt.length > 0 ? Math.min(...splitAt) : href.length;
  const path = href.slice(0, cut);
  const suffix = href.slice(cut);
  const normalized = path.length > 1 ? path.replace(/\/+$/, '') : path;
  const destination = getRootlessDocsDestination(normalized);
  if (destination) return `${new URL(destination).pathname}${suffix}`;
  if (normalized === '/api-reference' || normalized.startsWith('/api-reference/')) {
    return `/docs${normalized}${suffix}`;
  }
  return null;
}

function rebaseInlinedDocsLinks(text) {
  return mapProseLines(text, (line) => line.replace(
    /\]\((\/[^)\s]+)(\s+"[^"]*")?\)/g,
    (full, href, title = '') => {
      const next = rebaseInlinedDocsHref(href);
      return next ? `](${next}${title})` : full;
    },
  ).replace(
    /(<a\b[^>]*\bhref=")(\/[^"]+)(")/g,
    (full, open, href, close) => {
      const next = rebaseInlinedDocsHref(href);
      return next ? `${open}${next}${close}` : full;
    },
  ));
}

function stripMdx(source) {
  let text = stripFrontmatter(source);
  text = text.replace(/<[A-Z][A-Za-z0-9]*[^>]*\/>/g, '');
  text = text.replace(/<\/?[A-Z][A-Za-z0-9]*[^>]*>/g, '');
  text = rebaseInlinedDocsLinks(text);
  return redactInternalApiOrigins(text.replace(/\n{3,}/g, '\n\n').trim());
}

function briefPrefix(existing) {
  existing = existing
    .replace(/<!-- corpus-navigation:start -->[\s\S]*?<!-- corpus-navigation:end -->\n*/g, '')
    .replace(/^<a id="corpus-[^"]+"><\/a>\n/gm, '');
  const heading = `\n${LLMS_FULL_GENERATED_HEADING}\n`;
  const idx = existing.indexOf(heading);
  const prefix = idx === -1 ? existing : existing.slice(0, idx);
  return prefix.replace(/\s+$/, '');
}

function mapProseLines(source, transform) {
  let fence = null;
  return source.split('\n').map((line) => {
    const delimiter = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length) fence = null;
      return line;
    }
    return fence ? line : transform(line);
  }).join('\n');
}

/** Keep imported documents' links local even when their headings collide. */
export function withCorpusNavigation(sections) {
  const used = new Set();
  const contents = [];
  const body = sections.map(({ title: scope, text }) => {
    const anchors = new Map();
    const renamed = mapProseLines(text, (line) => {
      const heading = line.match(/^(#{1,6}) (.+)$/);
      if (!heading) return line;
      const [, level, original] = heading;
      const originalSlug = slugify(original);
      let title = original;
      if (used.has(originalSlug)) title = `${original} (${scope})`;
      const qualified = title;
      for (let n = 2; used.has(slugify(title)); n += 1) title = `${qualified} ${n}`;
      const slug = slugify(title);
      used.add(slug);
      const anchor = `corpus-${slug}`;
      if (!anchors.has(originalSlug)) anchors.set(originalSlug, anchor);
      if (level === '##') contents.push(`- [${title}](#${anchor})`);
      const marker = `<a id="${anchor}"></a>`;
      return level === '#' ? `${level} ${title}\n${marker}` : `${marker}\n${level} ${title}`;
    });
    return mapProseLines(renamed, (line) => line.replace(/\]\(#([^)]+)\)/g, (link, fragment) => (
      anchors.has(fragment) ? `](#${anchors.get(fragment)})` : link
    )));
  }).join('\n\n');
  const navigation = ['<!-- corpus-navigation:start -->', '**Contents**', '', ...contents,
    '<!-- corpus-navigation:end -->'].join('\n');
  return body.replace(/\n(?=<a id="corpus-[^"]+"><\/a>\n## )/, `\n${navigation}\n\n`);
}

export const VERSION_HEADER_RE = /^> Version: \d+\.\d+\.\d+ · Last updated: \d{4}-\d{2}-\d{2}$/m;

/**
 * llms.txt declares the corpus version and date; llms-full.txt did not, so a
 * consumer had no way to tell whether the 240 KB file was current (#6038).
 * Copy the short briefing's header verbatim rather than restating it, so the
 * two files cannot claim different versions of the same product.
 */
export function readVersionHeader(rootDir) {
  const header = read(rootDir, 'public/llms.txt').match(VERSION_HEADER_RE)?.[0];
  if (!header) {
    throw new Error('public/llms.txt must carry a "> Version: X.Y.Z · Last updated: YYYY-MM-DD" line');
  }
  return header;
}

export function withVersionHeader(prefix, versionHeader) {
  if (prefix.trim() === '') {
    throw new Error(`${OUTPUT_PATH} must exist with its hand-authored brief — this generator appends a corpus, it does not author the file`);
  }
  const lines = prefix.split('\n').filter((line) => !line.startsWith('> Version: '));
  const summaryAt = lines.findIndex((line) => line.startsWith('> '));
  if (summaryAt === -1) {
    throw new Error(`${OUTPUT_PATH} must open with the llms.txt-style summary blockquote`);
  }
  // Past the WHOLE first blockquote, not just its opening line: a two-line
  // summary would otherwise be split in half by the inserted header.
  let insertAt = summaryAt;
  while (lines[insertAt + 1]?.startsWith('> ')) insertAt += 1;
  const rest = lines.slice(insertAt + 1);
  // Collapse the blank left behind by a removed header so re-runs are stable.
  while (rest[0] === '' && rest[1] === '') rest.shift();
  return [...lines.slice(0, insertAt + 1), '', versionHeader, ...rest].join('\n');
}

function renderGlossary() {
  const lines = ['## Glossary', ''];
  for (const term of GLOSSARY_TERMS) {
    const title = term.abbr ? `${term.term} (${term.abbr})` : term.term;
    lines.push(`### ${title}`, '', term.short, '');
    for (const paragraph of term.body || []) {
      lines.push(paragraph, '');
    }
  }
  return lines.join('\n');
}

function renderChokepointBlurbs() {
  const lines = ['## Monitored chokepoints', ''];
  for (const content of Object.values(CHOKEPOINT_CONTENT)) {
    lines.push(`### ${content.region}`, '', content.blurb, '');
  }
  return lines.join('\n');
}

function renderAccuracyFromSnapshot(rootDir) {
  const snapshotPath = resolveLatestLivePulseSnapshotPath(rootDir);
  const snapshot = JSON.parse(read(rootDir, snapshotPath));
  return renderAccuracyLlmsSection(snapshot.forecastScorecard ?? null).trim();
}

function renderSnapshotTable(rootDir) {
  const snapshotPath = resolveLatestResilienceSnapshotPath(rootDir);
  const snapshot = JSON.parse(read(rootDir, snapshotPath));
  const lines = [
    '## Published country resilience ranking',
    '',
    `Snapshot \`${snapshotPath}\` captured ${snapshot.capturedAt}. ${snapshot.snapshotNote}`,
    '',
    '| Rank | Country | Code | Score | Coverage |',
    '| ---: | --- | --- | ---: | ---: |',
  ];
  for (const item of snapshot.items || []) {
    const name = item.identity?.commonName || item.countryName || item.countryCode;
    const coverage = Number.isFinite(item.dimensionCoverage)
      ? `${Math.round(item.dimensionCoverage * 100)}%`
      : '—';
    const score = Number.isFinite(item.overallScore) ? item.overallScore.toFixed(1) : '—';
    lines.push(`| ${item.rank} | ${name} | ${item.countryCode} | ${score} | ${coverage} |`);
  }
  if (Array.isArray(snapshot.greyedOut) && snapshot.greyedOut.length > 0) {
    lines.push('', 'Unranked (greyed-out) countries in the same capture:', '');
    for (const item of snapshot.greyedOut) {
      const name = item.identity?.commonName || item.countryName || item.countryCode;
      lines.push(`- ${name} (${item.countryCode})`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * The /compare/ family scored 85–92 on citability yet was referenced from
 * none of the discovery surfaces (#7746). One entry per route, derived from
 * the same COMPARISON_PAGES that emit the pages, so a new comparison cannot
 * ship without an entry and a renamed one cannot leave a stale link.
 */
export function renderComparisons() {
  const entries = comparisonDiscoveryEntries(SITE_ORIGIN);
  const [hub, ...pages] = entries;
  const common = hub.matrixColumns;
  const shortlist = pages.find(({ matrixColumns }) => matrixColumns.length > common.length);
  const extra = shortlist?.matrixColumns.slice(common.length) ?? [];
  const shortlistSummary = extra.length ? ` The shortlist adds ${extra.length} columns (${extra.join(', ')}).` : '';
  return [
    COMPARISONS_HEADING,
    '',
    `A comparison hub plus ${pages.length} head-to-head and category pages. Each comparison matrix starts with ${common.length} common columns (${common.join(', ')}).${shortlistSummary} The pages explain where competitors excel and answer common questions. Prices were checked at publication and can change.`,
    '',
    ...entries.map((entry) => `- [${entry.title}](${entry.url}): ${entry.description}`),
  ].join('\n');
}

function renderSourceDirectory(rootDir) {
  const manifest = loadManifest(rootDir);
  const catalog = buildSourceCatalog(activeSourceAttributionEntries(manifest), {
    logicalProviders: manifest.logicalProviders || [],
  });
  const pages = buildSourcePages(catalog);
  return [
    '## Source provider directory',
    '',
    `World Monitor publishes ${catalog.length} named providers across ${pages.length} source catalog pages. Each linked page contains provider names, source hosts, origins and coverage in static HTML; no search or JavaScript is required.`,
    '',
    ...pages.map((page) => `- [${page.name}](${SITE_ORIGIN}${page.path}): ${page.providers.length} providers.`),
  ].join('\n');
}

/**
 * Restate resilience coverage in the agent briefs from the newest published
 * snapshot: "{ranked} of {universe} countries". Both numbers are read from the
 * snapshot (ranked rows; ranked plus greyed-out rows), so a new snapshot
 * rewrites the briefs instead of leaving a stale count behind.
 */
export function withResilienceCoverage(text, coverage) {
  const source = String(text);
  if (!source.match(RESILIENCE_COVERAGE_PATTERN)) {
    throw new Error('expected "structural resilience ranked for <n> of <m> countries" in the llms brief');
  }
  return source.replace(RESILIENCE_COVERAGE_PATTERN, resilienceCoveragePhrase(coverage));
}

/**
 * Splice the generated Comparisons section into the hand-maintained
 * llms.txt: replace the existing section in place, or insert it ahead of
 * Live Instances the first time. Idempotent, so --check can diff it.
 */
export function withComparisonsSection(llmsTxt) {
  const text = String(llmsTxt);
  const block = renderComparisons();
  const headings = [...text.matchAll(/^## Comparisons$/gm)];
  if (headings.length > 1) {
    throw new Error(`${LLMS_TXT_PATH} carries ${headings.length} "${COMPARISONS_HEADING}" headings; keep exactly one`);
  }
  if (headings.length === 1) {
    const start = headings[0].index;
    const nextHeading = text.indexOf('\n## ', start + COMPARISONS_HEADING.length);
    const end = nextHeading === -1 ? text.length : nextHeading;
    return `${text.slice(0, start)}${block}\n${text.slice(end)}`;
  }
  const anchor = `\n${COMPARISONS_ANCHOR_HEADING}\n`;
  const at = text.indexOf(anchor);
  if (at === -1) {
    throw new Error(`${LLMS_TXT_PATH} must carry a "${COMPARISONS_ANCHOR_HEADING}" heading to anchor the Comparisons section`);
  }
  return `${text.slice(0, at + 1)}${block}\n${text.slice(at)}`;
}

/**
 * The inputs every answer-fact reader takes, read from the latest weekly pulse
 * snapshot and the registries the corpus pages use, so a figure here matches
 * the page it links.
 */
export function loadAnswerInputs(rootDir = ROOT) {
  const livePulse = JSON.parse(read(rootDir, resolveLatestLivePulseSnapshotPath(rootDir)));
  return {
    livePulse,
    activeWars: normalizeActiveWars(livePulse.activeWars, livePulse.capturedAt),
    // `now` only sets the ranking's movement wording, which no fact reads; the
    // capture date keeps the output free of the build clock.
    ciiRanking: buildCiiRankingEntries(loadCountryCorpusIdentities(rootDir), livePulse, {
      now: Date.parse(`${livePulse.capturedAt}T00:00:00Z`),
    }),
    crises: JSON.parse(read(rootDir, 'scripts/shared/crawlable-crises.json')),
  };
}

// A fact's source is plain text shared with the HTML pages, and a licence
// credit can carry its URL (adsb.lol's ODbL credit does). llms.txt is
// Markdown whose list items carry no bare URL, so each one becomes a link
// named by its host. The weekly refresh rewrites these lines unreviewed; a
// source that gains a URL has to render as a link, not fail that PR.
const BARE_URL_RE = /https?:\/\/[^\s,;()]+/g;
function markdownSource(source) {
  return String(source).replace(BARE_URL_RE, (url) => `[${new URL(url).host}](${url})`);
}

export function currentFigureLine(fact) {
  return `- [${fact.label}](${SITE_ORIGIN}${fact.path}): ${fact.value} (${markdownSource(fact.source)}; ${fact.asOf})`;
}

/**
 * The facts whose line fits its cap, in registry order, each carrying the
 * first of its value and compact value that fits.
 */
export function statableFacts(facts) {
  return facts.flatMap((fact) => {
    const max = currentFigureLineMax(fact.id);
    const fitted = [fact.value, fact.compactValue]
      .filter(Boolean)
      .map((value) => ({ ...fact, value }))
      .find((candidate) => [...currentFigureLine(candidate)].length <= max);
    return fitted ? [fitted] : [];
  });
}

export function renderCurrentFigures(facts, capturedAt) {
  const lines = statableFacts(facts).map(currentFigureLine);
  if (lines.length === 0) return '';
  return [
    CURRENT_FIGURES_HEADING,
    '',
    `As of ${capturedAt} (weekly snapshot).`,
    '',
    ...lines,
    '',
    `Cite as World Monitor (${SITE_ORIGIN}) with the page and its date. The [chokepoint dataset](${SITE_ORIGIN}/data/v1/chokepoints/README.md) is CC BY 4.0; other pages fall under the [Terms](${SITE_ORIGIN}/docs/terms). UCDP and IMF PortWatch figures remain their owners'.`,
    '',
  ].join('\n');
}

/**
 * Splice the `## Current figures` section in ahead of the common questions,
 * replacing an earlier one, and set the current value on each common-question
 * link whose page states a figure. A figure the snapshot cannot state leaves
 * its link bare, and a snapshot that states none drops the section.
 * Idempotent, so --check can diff it.
 */
export function withCurrentFigures(llmsTxt, { facts, capturedAt }) {
  const text = String(llmsTxt);
  const headings = [...text.matchAll(new RegExp(`^${CURRENT_FIGURES_HEADING}$`, 'gm'))];
  if (headings.length > 1) {
    throw new Error(`${LLMS_TXT_PATH} carries ${headings.length} "${CURRENT_FIGURES_HEADING}" headings; keep exactly one`);
  }
  let rest = text;
  if (headings.length === 1) {
    const start = headings[0].index;
    const next = text.indexOf('\n## ', start + CURRENT_FIGURES_HEADING.length);
    rest = `${text.slice(0, start)}${next === -1 ? '' : text.slice(next + 1)}`;
  }
  const anchor = `\n${COMMON_QUESTIONS_HEADING}\n`;
  const at = rest.indexOf(anchor);
  if (at === -1) {
    throw new Error(`${LLMS_TXT_PATH} must carry a "${COMMON_QUESTIONS_HEADING}" heading to anchor the Current figures section`);
  }
  const sectionEnd = rest.indexOf('\n## ', at + anchor.length);
  const questions = rest.slice(at + 1, sectionEnd === -1 ? rest.length : sectionEnd + 1);
  const factByUrl = new Map(statableFacts(facts).map((fact) => [`${SITE_ORIGIN}${fact.path}`, fact]));
  const valued = questions.split('\n').map((line) => {
    const url = line.match(/^- \[[^\]]+\]\(([^)]+)\)/)?.[1];
    if (!url) return line;
    const bare = line.includes(CURRENT_VALUE_MARK) ? line.slice(0, line.indexOf(CURRENT_VALUE_MARK)) : line;
    const fact = factByUrl.get(url);
    return fact ? `${bare}${CURRENT_VALUE_MARK}${fact.value} (${fact.asOf}).` : bare;
  }).join('\n');
  const figures = renderCurrentFigures(facts, capturedAt);
  return `${rest.slice(0, at + 1)}${figures && `${figures}\n`}${valued}${sectionEnd === -1 ? '' : rest.slice(sectionEnd + 1)}`;
}

export function buildLlmsTxt({ rootDir = ROOT } = {}) {
  const inputs = loadAnswerInputs(rootDir);
  return withResilienceCoverage(
    withCurrentFigures(withComparisonsSection(read(rootDir, LLMS_TXT_PATH)), {
      facts: readAnswerFacts(inputs),
      capturedAt: inputs.livePulse.capturedAt,
    }),
    publishedRankedCountries(rootDir),
  );
}

export function buildLlmsFullText({ rootDir = ROOT } = {}) {
  const existing = existsSync(join(rootDir, OUTPUT_PATH))
    ? read(rootDir, OUTPUT_PATH)
    : '';
  const prefix = withResilienceCoverage(
    withVersionHeader(briefPrefix(existing), readVersionHeader(rootDir)),
    publishedRankedCountries(rootDir),
  );
  const introduction = [
    LLMS_FULL_GENERATED_HEADING,
    '',
    'The sections below are produced by `npm run build:llms-full` from the source catalog, comparison-page registry, glossary terms, chokepoint methodology, published chokepoint explainers, the forecast accuracy snapshot, the Country Resilience Index methodology, the corrections log, and the current published ranking snapshot.',
    '',
    renderSourceDirectory(rootDir),
    '',
    renderComparisons().trim(),
    '',
    renderGlossary().trim(),
    '',
    renderChokepointBlurbs().trim(),
  ].join('\n');
  return withCorpusNavigation([
    { title: 'World Monitor', text: prefix },
    { title: 'Generated corpus', text: introduction },
    { title: 'Forecast accuracy', text: renderAccuracyFromSnapshot(rootDir) },
    { title: 'Chokepoint methodology', text: `## Chokepoint methodology\n\n${stripMdx(read(rootDir, 'docs/methodology/chokepoints.mdx'))}` },
    { title: 'Chokepoint explainers', text: '## Chokepoint explainers' },
    ...CHOKEPOINT_BLOGS.map((relativePath) => {
      const source = read(rootDir, relativePath);
      const title = source.match(/^title: "(.+)"$/m)[1];
      return { title, text: `### ${relativePath}\n\n${stripFrontmatter(source)}` };
    }),
    { title: 'Country Resilience Index methodology', text: `## Country Resilience Index methodology\n\n${stripMdx(read(rootDir, 'docs/methodology/country-resilience-index.mdx'))}` },
    { title: 'Revision and corrections log', text: `## Revision and corrections log\n\n${stripMdx(read(rootDir, 'docs/corrections.mdx'))}` },
    { title: 'Published country resilience ranking', text: renderSnapshotTable(rootDir).trim() },
  ]) + '\n';
}

/**
 * Writes both agent files: the Comparisons section spliced into llms.txt and
 * the full corpus. One script owns both so the section cannot drift between
 * them (#7746). Both outputs are rendered before anything is written or
 * judged, so --check names every stale file at once and a render failure
 * never leaves the pair half-written. Returns one entry per file.
 */
export function writeLlmsFull({ rootDir = ROOT, check = false } = {}) {
  const outputs = [
    {
      relativePath: LLMS_TXT_PATH,
      next: buildLlmsTxt({ rootDir }),
    },
    { relativePath: OUTPUT_PATH, next: buildLlmsFullText({ rootDir }) },
  ].map(({ relativePath, next }) => {
    const path = join(rootDir, relativePath);
    const current = existsSync(path) ? readFileSync(path, 'utf8') : null;
    return { path, relativePath, next, changed: current !== next, bytes: Buffer.byteLength(next) };
  });
  const stale = outputs.filter((output) => output.changed);
  if (check && stale.length > 0) {
    throw new Error(`${stale.map((output) => output.relativePath).join(' and ')} stale — run npm run build:llms-full`);
  }
  for (const output of stale) writeFileSync(output.path, output.next);
  return { files: outputs.map(({ relativePath, changed, bytes }) => ({ path: relativePath, changed, bytes })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const check = process.argv.includes('--check');
  try {
    const result = writeLlmsFull({ check });
    for (const file of result.files) {
      const kb = (file.bytes / 1000).toFixed(1);
      process.stdout.write(
        `${file.changed ? 'Wrote' : 'Unchanged'} ${file.path} (${kb} KB)\n`,
      );
    }
  } catch (err) {
    process.stderr.write(`${err.stack || err.message}\n`);
    process.exit(1);
  }
}
