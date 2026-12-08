import { SITE_VARIANT } from '@/config/variant';
import { safeStorageGet } from '@/utils/safe-storage';
import { isAcceptedInsightsSnapshot } from '../../shared/insights-snapshot.js';
import { reportFirstData } from './first-data-mark';
import { shellHeadlinesExpected } from './shell-headlines';

/**
 * Paints the server World Brief into the static boot skeleton as soon as the
 * fast bootstrap tier lands.
 *
 * #11588 moved World News and AI Insights into the first screen, so the first
 * panel text to paint became the LCP element. The brief is in the fast tier by
 * ~1.3 s, but the panel grid is only built once the App chunk finishes
 * initialising (~3.6 s desktop, ~12 s on a throttled phone), and lab LCP
 * waited for it. Writing the same text into the skeleton puts real content on
 * screen while the App boots; the hydrated panel replaces it.
 *
 * App reads the fast tier only once its init runs and builds the panel grid in
 * the same pass, so this cannot wait for App: bootstrap-prefetch.ts hands it a
 * clone of the entry script's primed fast-tier response. The App still adopts
 * the original response, so hydration is unchanged.
 */

const PANELS_STORAGE_KEY = 'worldmonitor-panels';
export const SHELL_BRIEF_MAX_CHARS = 600;

const FIXED_SECTION_HEADER = /^(?:SITUATION NOW|KEY RISKS|OUTLOOK|WATCH ITEMS)$/i;

// Same rule as format-intel-brief.ts: "WHAT THIS MEANS FOR X" is a header only
// in capitals, so a prose sentence that starts with those words is kept.
function isSectionHeader(line: string): boolean {
  const heading = line.replace(/:$/, '').trim();
  return FIXED_SECTION_HEADER.test(heading)
    || (/^WHAT THIS MEANS FOR \S/.test(heading) && heading === heading.toUpperCase());
}

/** Plain-text brief for the shell: no citations, emphasis markers, or section headers. */
export function shellBriefText(raw: string): string {
  const lines = raw
    .split('\n')
    .map((line) => line
      .trim()
      .replace(/^#{1,6}\s+/, '')
      .replace(/\*\*/g, '')
      .replace(/^(?:[•\-]\s*|\*\s+)/, '')
      .trim())
    .filter((line) => line && !isSectionHeader(line));
  const text = lines
    .join(' ')
    .replace(/\s*\[E?\d+\](?:\s*\[E?\d+\])*/g, '')
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (text.length <= SHELL_BRIEF_MAX_CHARS) return text;
  const cut = text.slice(0, SHELL_BRIEF_MAX_CHARS);
  const sentenceEnd = cut.lastIndexOf('. ');
  if (sentenceEnd > SHELL_BRIEF_MAX_CHARS / 2) return cut.slice(0, sentenceEnd + 1);
  return `${cut.slice(0, SHELL_BRIEF_MAX_CHARS - 1).trimEnd()}…`;
}

/** A visitor who turned AI Insights off should not see it while the dashboard loads. */
function insightsPanelDisabled(): boolean {
  const saved = safeStorageGet(PANELS_STORAGE_KEY);
  if (!saved) return false;
  try {
    const panels = JSON.parse(saved) as Record<string, { enabled?: unknown } | undefined> | null;
    return panels?.insights?.enabled === false;
  } catch {
    return false;
  }
}

export function paintShellWorldBrief(root: ParentNode, rawBrief: string): boolean {
  // World News is the first dashboard panel and AI Insights the second. The
  // brief takes the first skeleton panel only when no headlines are coming for
  // it (shell-headlines.ts), so a failed headline request still leaves real
  // content at the top.
  const panels = root.querySelectorAll<HTMLElement>('.skeleton-shell .skeleton-grid .skeleton-panel');
  const first = panels[0];
  const panel = first && (shellHeadlinesExpected() || first.dataset.shellHeadlines !== undefined) ? panels[1] : first;
  if (!panel || panel.dataset.shellBrief !== undefined) return false;
  const text = shellBriefText(rawBrief);
  if (!text) return false;

  const title = panel.querySelector('.skeleton-panel-title');
  const kicker = panel.querySelector('.skeleton-panel-kicker');
  const copy = panel.querySelector('.skeleton-panel-copy');
  if (!title || !kicker || !copy) return false;

  panel.dataset.shellBrief = '';
  panel.setAttribute('aria-label', 'AI Insights world brief');
  title.textContent = 'AI Insights';
  kicker.textContent = 'World brief';
  // A new element, not new text in the old one: Chrome reports an element as
  // an LCP candidate only on its first paint, and the placeholder copy has
  // already painted.
  const brief = copy.ownerDocument.createElement('p');
  brief.className = 'skeleton-panel-copy skeleton-panel-brief';
  brief.textContent = text;
  copy.replaceWith(brief);
  for (const line of panel.querySelectorAll('.skeleton-line')) line.remove();
  reportFirstData('shell-brief', brief);
  return true;
}

/** Whether the boot skeleton should show the brief; checked before cloning the fast tier. */
export function isShellBriefWanted(): boolean {
  if (SITE_VARIANT !== 'full' || typeof document === 'undefined') return false;
  if (!document.querySelector('.skeleton-shell')) return false;
  return !insightsPanelDisabled();
}

/** Reads `data.insights` from a fast-tier response and paints its brief if fresh. */
export async function paintShellWorldBriefFromResponse(response: Response): Promise<boolean> {
  if (!response.ok || !isShellBriefWanted()) {
    // A clone's unread branch would buffer a second copy of the fast tier.
    void response.body?.cancel().catch(() => {});
    return false;
  }
  const payload = await response.json() as { data?: { insights?: unknown } } | null;
  const insights = payload?.data?.insights;
  if (!isAcceptedInsightsSnapshot(insights)) return false;
  const brief = (insights as { worldBrief?: unknown }).worldBrief;
  if (typeof brief !== 'string' || !brief) return false;
  // Re-check in the paint's task: the setting can change while the body is read.
  if (!isShellBriefWanted()) return false;
  return paintShellWorldBrief(document, brief);
}
