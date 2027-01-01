import { SITE_VARIANT } from '@/config/variant';
import { safeStorageGet } from '@/utils/safe-storage';
import { isAcceptedInsightsSnapshot } from '../../shared/insights-snapshot.js';
import { PANELS_STORAGE_KEY, SHELL_BRIEF_PAINTED_MARK, shellBriefPanelTitle, shellBriefText } from '../../shared/shell-brief';
import { reportFirstData } from './first-data-mark';
import { shellHeadlinesExpected } from './shell-headlines';

/**
 * Paints the server World Brief into the static boot skeleton as soon as the
 * fast bootstrap tier lands, when the page did not bring one with it.
 *
 * On www and the covered variant hosts the HTML normally carries the brief
 * already (api/dashboard-shell.ts), and this module only adopts it. This path
 * covers the other hosts and a page served without a brief.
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

const PAINTED_PANEL = '.skeleton-shell .skeleton-panel[data-shell-brief]';

/** The page's own script painted the brief before any module ran: count it as first data, at the time it painted. */
export function adoptPrepaintedShellBrief(): void {
  if (typeof document === 'undefined') return;
  const brief = document.querySelector(`${PAINTED_PANEL} .skeleton-panel-brief`);
  if (!brief) return;
  reportFirstData('shell-brief', brief, performance.getEntriesByName(SHELL_BRIEF_PAINTED_MARK, 'mark')[0]?.startTime);
}

export function paintShellWorldBrief(root: ParentNode, rawBrief: string): boolean {
  const panelTitle = shellBriefPanelTitle(SITE_VARIANT);
  if (!panelTitle) return false;
  // Any panel: the page's script always uses the second one, whatever happens
  // to the headlines, and a second copy must not join it.
  if (root.querySelector(PAINTED_PANEL)) return false;
  // World News is the first dashboard panel and AI Insights the second. The
  // brief takes the first skeleton panel only when no headlines are coming for
  // it (shell-headlines.ts), so a failed headline request still leaves real
  // content at the top. On the variant sites the first panel is Live News, so
  // the brief stays in the second panel.
  const panels = root.querySelectorAll<HTMLElement>('.skeleton-shell .skeleton-grid .skeleton-panel');
  const first = panels[0];
  const panel = SITE_VARIANT === 'full'
    ? (first && (shellHeadlinesExpected() || first.dataset.shellHeadlines !== undefined) ? panels[1] : first)
    : panels[1];
  if (!panel) return false;
  const text = shellBriefText(rawBrief);
  if (!text) return false;

  const title = panel.querySelector('.skeleton-panel-title');
  const kicker = panel.querySelector('.skeleton-panel-kicker');
  const copy = panel.querySelector('.skeleton-panel-copy');
  if (!title || !kicker || !copy) return false;

  panel.dataset.shellBrief = '';
  panel.setAttribute('aria-label', `${panelTitle} world brief`);
  title.textContent = panelTitle;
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
  if (typeof document === 'undefined' || !shellBriefPanelTitle(SITE_VARIANT)) return false;
  if (!document.querySelector('.skeleton-shell') || document.querySelector(PAINTED_PANEL)) return false;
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
