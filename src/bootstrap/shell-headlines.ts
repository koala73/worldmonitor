import { safeStorageGet } from '@/utils/safe-storage';
import { reportFirstData } from './first-data-mark';

/**
 * Paints the first World News rows before the App chunk and the full news
 * digest arrive.
 *
 * #11588 made World News the first dashboard panel, so its rows became the
 * LCP element on phones. They waited for the App chunk, the NewsPanel chunk
 * and the whole 18-category digest (~72 KB), which on a throttled phone lands
 * ~12 s after navigation. first-headlines-prefetch.ts asks for that one
 * category from the entry script (~5 KB) and hands the rows here.
 *
 * The rows are shown in two places, in the markup and order of NewsPanel's
 * first render, so the dashboard stylesheet styles them once it loads:
 *  - the boot skeleton's first panel, until the App replaces the skeleton;
 *  - the deferred World News shell in the panel grid, until NewsPanel mounts.
 * The data loader then renders the same items into the real panel (see
 * primedFirstHeadlines), so the headlines stay on screen throughout.
 *
 * NewsPanel only shows sources the visitor has enabled, and the boot skeleton
 * must show the same rows: a different, larger row later would move LCP to
 * that later paint and swap the headlines under the reader. A returning
 * visitor's choice is in storage. A first visit has none until the App
 * computes it (defaults, the visitor's language, then the free-tier source
 * cap), so the result for a new visitor is kept here: firstVisitWorldNewsSources.
 * The deferred shell applies the App's own answer once it exists.
 */

export interface ShellHeadline {
  source: string;
  title: string;
  snippet: string;
  importance: number;
  publishedAt: number;
}

export type HeadlineSourceFilter = (source: string) => boolean;

/** The skeleton panel and the deferred shell show about two rows on a phone. */
const MAX_ROWS = 6;
const SNIPPET_MAX_CHARS = 200;
/** STORAGE_KEYS.disabledFeeds; config/variants/base.ts would pull the variant config into the entry chunk. */
export const DISABLED_FEEDS_STORAGE_KEY = 'worldmonitor-disabled-feeds';
const EXPLICIT_LANGUAGE_STORAGE_KEY = 'wm-locale-explicit';
const FIRST_VISIT_CATEGORY = 'politics';
const FIRST_VISIT_SOURCES: readonly string[] = ['BBC World', 'Guardian World'];
/** Languages whose own boosted sources push a default World News source under the cap. */
const FIRST_VISIT_SOURCES_BY_LANGUAGE: Readonly<Record<string, readonly string[]>> = {
  fr: ['BBC World'],
};

/**
 * The World News (`politics`) sources left on for a new free visitor: the
 * category's default sources that survive the free-tier source cap for that
 * language. The feed catalog cannot be imported into the entry chunk, so
 * tests/dom/shell-headlines.test.mts keeps this equal to what the App
 * computes; update the lists above when that test says a set changed.
 */
export function firstVisitWorldNewsSources(language: string): readonly string[] {
  return Object.prototype.hasOwnProperty.call(FIRST_VISIT_SOURCES_BY_LANGUAGE, language)
    ? FIRST_VISIT_SOURCES_BY_LANGUAGE[language]!
    : FIRST_VISIT_SOURCES;
}

let held: ShellHeadline[] | null = null;
let expected = false;
let deferredFilter: HeadlineSourceFilter | null = null;

/** True while a headline request is in flight or has delivered: the World Brief then takes the second skeleton panel. */
export function shellHeadlinesExpected(): boolean {
  return expected;
}

export function setShellHeadlinesExpected(value: boolean): void {
  expected = value;
  if (!value) raiseShellBrief();
}

/**
 * The World Brief may have taken the second skeleton panel while headlines
 * were expected (shell-world-brief.ts). When they do not come, it moves up, so
 * the top of a phone screen is not left as a placeholder above real content.
 * A brief that came with the page (data-shell-brief="page") stays: it has been
 * on screen since the first paint, so moving it would be a visible jump.
 */
function raiseShellBrief(): void {
  if (typeof document === 'undefined') return;
  const brief = document.querySelector<HTMLElement>('.skeleton-shell .skeleton-grid .skeleton-panel[data-shell-brief=""]');
  const first = brief?.parentElement?.firstElementChild as HTMLElement | null | undefined;
  if (!brief || !first || first === brief || first.dataset.shellHeadlines !== undefined) return;
  first.before(brief);
}

/**
 * Reads the rows of one digest category in NewsPanel's order: importance then
 * recency, or recency alone when the visitor chose "newest" for the panel.
 * Anything malformed yields no rows.
 */
export function shellHeadlinesFromDigest(payload: unknown, category: string, newestFirst = false): ShellHeadline[] {
  const items = (payload as { categories?: Record<string, { items?: unknown } | undefined> } | null)
    ?.categories?.[category]?.items;
  if (!Array.isArray(items)) return [];
  const rows: ShellHeadline[] = [];
  for (const item of items as Array<Record<string, unknown> | null>) {
    const title = typeof item?.title === 'string' ? item.title.trim() : '';
    if (!title || typeof item?.source !== 'string') continue;
    rows.push({
      source: item.source,
      title,
      snippet: typeof item.snippet === 'string' ? item.snippet : '',
      importance: typeof item.importanceScore === 'number' ? item.importanceScore : 0,
      publishedAt: typeof item.publishedAt === 'number' ? item.publishedAt : 0,
    });
  }
  return rows.sort((a, b) => (newestFirst ? 0 : b.importance - a.importance) || b.publishedAt - a.publishedAt);
}

/** The sources a returning visitor turned off, or that the free-tier cap turned off for them. */
function storedSourceFilter(): HeadlineSourceFilter | null {
  const saved = safeStorageGet(DISABLED_FEEDS_STORAGE_KEY);
  if (!saved) return null;
  try {
    const disabled = JSON.parse(saved) as unknown;
    if (!Array.isArray(disabled)) return null;
    const names = new Set(disabled);
    return (source) => !names.has(source);
  } catch {
    return null;
  }
}

/** A first visit: the known default set for the language App.currentSourceCapLanguage sees. */
function firstVisitSourceFilter(category: string): HeadlineSourceFilter | null {
  if (category !== FIRST_VISIT_CATEGORY || safeStorageGet(DISABLED_FEEDS_STORAGE_KEY)) return null;
  const tag = safeStorageGet(EXPLICIT_LANGUAGE_STORAGE_KEY) || (typeof navigator !== 'undefined' && navigator.language) || 'en';
  const sources = firstVisitWorldNewsSources((tag.split('-')[0] ?? 'en').toLowerCase());
  return (source) => sources.includes(source);
}

/**
 * Same row markup as NewsPanel's first (flat) render, without the badges that
 * need the app. The title is not a link: these rows are replaced within
 * seconds, and the deferred shell they also sit in takes no pointer input.
 */
function buildRows(doc: Document, rows: ShellHeadline[], filter: HeadlineSourceFilter | null): DocumentFragment | null {
  const shown = (filter ? rows.filter((row) => filter(row.source)) : rows).slice(0, MAX_ROWS);
  if (shown.length === 0) return null;
  const fragment = doc.createDocumentFragment();
  for (const row of shown) {
    const item = doc.createElement('div');
    item.className = 'item';
    const source = doc.createElement('div');
    source.className = 'item-source';
    source.textContent = row.source;
    const title = doc.createElement('span');
    title.className = 'item-title';
    title.textContent = row.title;
    item.append(source, title);
    if (row.snippet) {
      const snippet = doc.createElement('div');
      snippet.className = 'item-snippet';
      snippet.textContent = row.snippet.length > SNIPPET_MAX_CHARS
        ? `${row.snippet.slice(0, SNIPPET_MAX_CHARS).replace(/\s+\S*$/, '')}…`
        : row.snippet;
      item.append(snippet);
    }
    fragment.append(item);
  }
  return fragment;
}

function paintBootSkeleton(root: ParentNode, rows: ShellHeadline[], category: string): boolean {
  const panel = root.querySelector<HTMLElement>('.skeleton-shell .skeleton-grid .skeleton-panel');
  if (!panel || panel.dataset.shellHeadlines !== undefined || panel.dataset.shellBrief !== undefined) return false;
  const title = panel.querySelector('.skeleton-panel-title');
  const body = panel.querySelector('.skeleton-panel-body');
  if (!title || !body) return false;
  const doc = body.ownerDocument;
  // No row from a source the visitor will see: paint nothing. The panel would
  // drop any other row, and the caller hands the panel to the World Brief.
  const fragment = buildRows(doc, rows, storedSourceFilter() ?? firstVisitSourceFilter(category));
  if (!fragment) return false;
  panel.dataset.shellHeadlines = '';
  panel.setAttribute('aria-label', 'World News headlines');
  title.textContent = 'World News';
  body.replaceChildren(fragment);
  reportFirstData('shell-headlines', body.querySelector('.item-title'));
  return true;
}

/**
 * Fills the deferred World News shell (panel-mount-deferral.ts) with the held
 * rows of the sources `isSourceEnabled` accepts. Called when the shell is
 * created, and again from paintShellHeadlines when the rows arrive after the
 * panel grid was built, with the filter remembered from the first call.
 */
export function fillDeferredHeadlines(shell: Element | null | undefined, isSourceEnabled?: HeadlineSourceFilter): boolean {
  if (isSourceEnabled) deferredFilter = isSourceEnabled;
  if (!held || !shell || !shell.hasAttribute('data-deferred-panel')) return false;
  const content = shell.querySelector<HTMLElement>('.panel-content');
  if (!content || content.dataset.shellHeadlines !== undefined) return false;
  const fragment = buildRows(content.ownerDocument, held, deferredFilter ?? storedSourceFilter());
  if (!fragment) return false;
  content.dataset.shellHeadlines = '';
  content.replaceChildren(fragment);
  reportFirstData('shell-headlines', () => content.querySelector('.item-title'));
  return true;
}

/** Holds the rows and paints them wherever the page currently is: boot skeleton or deferred shell. */
export function paintShellHeadlines(root: ParentNode, rows: ShellHeadline[], category: string): boolean {
  if (rows.length === 0) return false;
  held = rows;
  return paintBootSkeleton(root, rows, category)
    || fillDeferredHeadlines(root.querySelector(`.panel[data-panel="${category}"][data-deferred-panel]`));
}

export function resetShellHeadlinesForTests(): void {
  held = null;
  expected = false;
  deferredFilter = null;
}
