import { INSIGHTS_MAX_AGE_MS } from './insights-snapshot.js';

/**
 * The World Brief shown in the dashboard's boot skeleton. Two callers paint it:
 * api/dashboard-shell.ts puts it in the page's HTML, and
 * src/bootstrap/shell-world-brief.ts paints it from the fast bootstrap tier
 * when the page came without one.
 */

export const PANELS_STORAGE_KEY = 'worldmonitor-panels';
/** Where index.html wants the brief: after the skeleton, so its panels are parsed. */
export const SHELL_BRIEF_MARKER = '<!--wm-shell-brief-->';
export const SHELL_BRIEF_MAX_CHARS = 600;
/** performance mark: the brief in the page's HTML is on screen. Set by the page, before any module runs. */
export const SHELL_BRIEF_PAINTED_MARK = 'wm:shell-brief-painted';
/** Carries the visitor's query past the rewrite that drops it, for the fallback redirect. */
export const DASHBOARD_SEARCH_HEADER = 'x-wm-dashboard-search';

/** The AI panel title each covered site shows; happy has no World Brief. */
export function shellBriefPanelTitle(variant: string): string | null {
  switch (variant) {
    case 'full':
    case 'tech':
      return 'AI Insights';
    case 'finance':
      return 'AI Market Insights';
    case 'commodity':
      return 'AI Commodity Insights';
    case 'energy':
      return 'AI Energy Insights';
    default:
      return null;
  }
}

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

/**
 * The script that writes `text` into the skeleton's second panel while the
 * page is being parsed, so the brief is part of the first paint. A script and
 * not plain markup, because the page is shared by every visitor and only the
 * browser knows whether this one turned AI Insights off, or whether a cached
 * page has outlived the age the dashboard accepts for a brief.
 *
 * It must leave the same DOM as paintShellWorldBrief() does for that panel,
 * except that data-shell-brief is "page": shell-headlines.ts must not move a
 * brief that has been on screen since the first paint.
 * tests/dom/prepainted-shell-brief.test.mts compares the two. The nonce is the
 * static one the site's CSP allows. It removes itself so the App finds only
 * the skeleton in #app.
 */
export function shellBriefScript(text: string, generatedAtMs: number, panelTitle = 'AI Insights'): string {
  // Escaped so no text can close the script element or end a line in old parsers.
  const data = JSON.stringify({ text, at: generatedAtMs, title: panelTitle })
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `<script nonce="wm-static-bootstrap" data-wm-shell-brief>(function(b){`
    + `var d=document,s=d.currentScript;if(s)s.remove();`
    // main.ts opens the standalone windows on the same two checks.
    + `var q=new URLSearchParams(location.search);if(q.get('settings')==='1'||q.get('live-channels')==='1')return;`
    + `var age=Date.now()-b.at;if(!(age>=0&&age<${INSIGHTS_MAX_AGE_MS}))return;`
    + `try{if(JSON.parse(localStorage.getItem('${PANELS_STORAGE_KEY}')).insights.enabled===false)return}catch(e){}`
    + `var p=d.querySelectorAll('.skeleton-shell .skeleton-grid .skeleton-panel')[1];if(!p)return;`
    + `var t=p.querySelector('.skeleton-panel-title'),k=p.querySelector('.skeleton-panel-kicker'),c=p.querySelector('.skeleton-panel-copy');`
    + `if(!t||!k||!c)return;`
    + `p.setAttribute('data-shell-brief','page');p.setAttribute('aria-label',b.title+' world brief');`
    + `t.textContent=b.title;k.textContent='World brief';`
    + `var n=d.createElement('p');n.className='skeleton-panel-copy skeleton-panel-brief';n.textContent=b.text;c.replaceWith(n);`
    + `p.querySelectorAll('.skeleton-line').forEach(function(l){l.remove()});`
    // A timer queued from a frame callback runs after that frame paints.
    + `requestAnimationFrame(function(){if(n.getBoundingClientRect().top<innerHeight)`
    + `setTimeout(function(){performance.mark('${SHELL_BRIEF_PAINTED_MARK}')},0)})`
    + `})(${data})</script>`;
}
