/**
 * Reading text has one size (panel design language, batch 13).
 *
 * The type ratchet (panel-design-type) checks that every size sits on the scale. It
 * could not check that the same kind of text uses the same step. A production sweep
 * on 2026-12-01 found these sizes for headlines, summaries and descriptions:
 * - 9, 10 and 11px in some panels, while news headlines were 12px;
 * - 14px (the number size) for whole sentences in the Physical premium tab.
 *
 * The rule:
 * 1. Reading text uses --fs-body: every headline, item title, summary, description
 *    and paragraph read as a sentence. That is 12px on every viewport. A phone-only
 *    14px made descriptions larger than their 12px titles, so there is no override.
 * 2. A panel rule whose class names a reading role (…title, …headline, …summary,
 *    …description, …desc, …story, …text, …question, …measure) takes its size from
 *    --fs-body. The exceptions are listed below, each with its role: caps section
 *    labels, counts, panel chrome, and surfaces outside the dashboard grid.
 * 3. Notes use --fs-xs (10px, batch 14): a panel rule whose class names a note role
 *    (…note, …notes, …hint, …caveat, …methodology, …disclaimer, …coverage) takes its
 *    size from --fs-xs. A census found the same kind of caveat at 9, 10 and 11px.
 *
 * What this cannot see: reading text styled inline in a template string, or a reading
 * class with another name. Those were moved to --fs-body by hand from the production
 * sweep (Daily Market Brief, Disease Outbreaks, Market Implications, Forecast,
 * Energy Disruptions).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(css|ts)$/.test(f)) out.push(p);
  }
  return out;
}

const READING = /(?:^|[-_])(title|headline|summary|description|desc|story|text|question|measure)$/;
const NOTE = /(?:^|[-_])(note|notes|hint|caveat|methodology|disclaimer|coverage)$/;
// Not dashboard panels: their own type scale.
const OTHER_FILES = /country-deep-dive|settings-window|route-explorer|orbital-/;
const OTHER_SELECTORS = /(^|[\s,>+~])\.(cdp-|country-|map-|popup|layer-|settings|wm-|unified|search|mcp-(?!content|panel|meta|vis)|auth-|pro-|upgrade|account|passkey|onboarding|toast|banner|tooltip|modal|story-modal|live-news-manage|live-channels-|mobile-|analyst-hud|analyst-floating|ai-flow|fw-|api-|embed-|signup|about-you|re-|ow-|ies-|osat-|cb-|resilience-|hotspot|vessel|us-page|panel-locked|panel-loading|latest-brief-empty|insights-disabled)|\[data-variant|\[data-tv-mode/;

const LABEL = 'caps or section label, not a sentence';
const COUNT = 'count or coverage line (meta)';
const CHROME = 'panel header chrome';
const OUTSIDE = 'outside the dashboard grid';
const EXEMPT = {
  '.chat-options-summary': 'the current source selection beside the Options toggle, a chip label',
  '.market-disclosure-title': LABEL,
  '.gulf-section-title': LABEL,
  '.us-status-section-title': LABEL,
  '.energy-section-title': LABEL,
  '.sanctions-section-title': LABEL,
  '.cascade-section-title': LABEL,
  '.risk-section-title': LABEL,
  '.id-section-title': LABEL,
  '.insights-section-title': LABEL,
  '.stable-section-title': LABEL,
  '.fx-section-title': LABEL,
  '.hz-dependencies .hz-dependencies-title': LABEL,
  '.oref-history-title': LABEL,
  '.fc-section-title': LABEL,
  '.fc-signals-title': LABEL,
  '.fc-footer-title': LABEL,
  '.threat-timeline-groups-title': LABEL,
  '.bis-section-title': LABEL,
  '.iwr-section-title': LABEL,
  '.ed-summary': LABEL,
  '.fs-summary': LABEL,
  '.global-procurement-summary': COUNT,
  '.readiness-coverage-summary': COUNT,
  '.panel-title': CHROME,
  '.latest-brief-cover-title': 'brief cover headline: display type',
  '.update-toast-title': OUTSIDE,
  '.cached-mode-banner__text': OUTSIDE,
  '.deckgl-webcam-popup-title': OUTSIDE,
  '.deckgl-legend .legend-label-title': OUTSIDE,
  '.signal-modal-title': OUTSIDE,
  '.signal-article-item .news-title': OUTSIDE,
  '.export-locked-desc': OUTSIDE,
  '.tab-cap-notice-desc': OUTSIDE,
  '.pizzint-title': OUTSIDE,
  '.pizzint-tensions-title': OUTSIDE,
  '.findings-header .header-title': OUTSIDE,
  '.findings-empty .empty-text': OUTSIDE,
  '.finding-description': OUTSIDE,
  '.findings-modal-title': OUTSIDE,
  '.findings-modal-item-desc': OUTSIDE,
  '.us-row-desc': OUTSIDE,
  '.runtime-config-summary': OUTSIDE,
  '.runtime-feature-desc': OUTSIDE,
  '.us-notif-ladder-banner-text': OUTSIDE,
  '.market-title': 'country page market card: not a dashboard panel',
};

/** Every rule with a font-size whose selector part ends in a class of the given role. */
const STYLE_SOURCES = ['src/styles', 'src/components'].flatMap((d) => walk(join(ROOT, d)))
  .map((p) => ({ file: relative(ROOT, p), text: readFileSync(p, 'utf8') }));

function roleRules(role, { sized = true, sources = STYLE_SOURCES } = {}) {
  const out = [];
  for (const { file, text: raw } of sources) {
    if (OTHER_FILES.test(file)) continue;
    const text = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of text.matchAll(/([^{}`;]+)\{([^{}`]*)\}/g)) {
      const selector = m[1].trim().replace(/\s+/g, ' ');
      if (!/^[.#\w[:*&>]/.test(selector)) continue;
      // The Happy variant's panels are dashboard panels; only their variant scope differs.
      const unscoped = (s) => s.replace(/(^|,\s*)\[data-variant=['"]happy['"]\]\s+/g, '$1');
      if (/[()=]/.test(unscoped(selector).replace(/:(not|is|where|has)\([^)]*\)/g, ''))) continue;
      const size = /font-size\s*:\s*([^;]+)/.exec(m[2])?.[1].trim() ?? null;
      if (sized && !size) continue;
      for (const part of selector.split(',').map((s) => s.trim())) {
        const last = part.split(/[\s>+~]+/).pop().replace(/::?[\w-]+(\([^)]*\))?/g, '');
        const cls = last.split('.').filter(Boolean).pop() ?? '';
        if (!last.includes('.') || !role.test(cls)) continue;
        if (OTHER_SELECTORS.test(` ${unscoped(part)}`)) continue;
        out.push({ file, selector: part, size });
      }
    }
  }
  return out;
}

const RULES = roleRules(READING);
const NOTE_RULES = roleRules(NOTE);

const NOTE_EXEMPT = {
  '.cascade-hint': 'empty-state message: reading text at --fs-body',
  '.focus-editor-hint': OUTSIDE,
  '.signal-context-item.confidence-note': OUTSIDE,
  '.readiness-coverage': 'component count (3/4), not a note',
  '.runtime-secret-hint': OUTSIDE,
  '.us-notif-country-hint': OUTSIDE,
};
const CSS = readFileSync(join(ROOT, 'src/styles/main.css'), 'utf8');

/** Every --fs-body definition in any stylesheet or component, including injected styles and other variants. */
const SOURCES = ['src/styles', 'src/components', 'src/utils', 'src/app']
  .flatMap((d) => walk(join(ROOT, d)))
  .map((p) => ({ path: relative(ROOT, p), text: readFileSync(p, 'utf8') }));

function bodyDefinitions(sources = SOURCES) {
  const out = [];
  for (const { path, text: raw } of sources) {
    const text = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of text.matchAll(/--fs-body\s*:\s*([^;}\n]+)/g)) out.push(`${path}: ${m[1].trim()}`);
    // A script can set it too: style.setProperty('--fs-body', …).
    for (const m of text.matchAll(/setProperty\(\s*['"`]--fs-body['"`]/g)) out.push(`${path}: setProperty`);
  }
  return out;
}

/**
 * Note-role rules that set no size and are not covered by a sized rule that applies
 * to them: the same selector, or the bare class (which applies in every scope).
 */
function unsizedNotes(sources = STYLE_SOURCES) {
  const all = roleRules(NOTE, { sized: false, sources });
  const sized = new Set(all.filter((r) => r.size).map((r) => r.selector));
  const out = all.filter((r) => !r.size && !NOTE_EXEMPT[r.selector] && !sized.has(r.selector)
    && !sized.has(`.${r.selector.split(/[\s>+~]+/).pop().split('.').filter(Boolean).pop()}`))
    .map((r) => `${r.file} ${r.selector}`);
  return [...new Set(out)];
}

describe('panel reading text has one size', () => {
  it('defines --fs-body once, as 12px', () => {
    assert.match(CSS, /:root[^{]*\{[^}]*--fs-body:\s*12px;/);
    assert.deepEqual(bodyDefinitions(), ['src/styles/main.css: 12px'], 'no viewport or panel override, in any file: a description must not outgrow its title');
  });

  it('catches an --fs-body override outside main.css', () => {
    const planted = [
      { path: 'src/styles/panels.css', text: '@media (max-width: 768px) { .panel-content { --fs-body: 14px; } }' },
      { path: 'src/components/X.ts', text: "el.style.setProperty('--fs-body', '14px');" },
    ];
    assert.deepEqual(bodyDefinitions(planted), ['src/styles/panels.css: 14px', 'src/components/X.ts: setProperty']);
  });

  it('sizes every reading-role panel class from --fs-body', () => {
    const offenders = RULES.filter((r) => !/--fs-body/.test(r.size) && !EXEMPT[r.selector])
      .map((r) => `${r.file} ${r.selector}: ${r.size}`);
    assert.deepEqual(offenders, [], 'Reading text takes calc(var(--fs-body) * var(--wm-panel-effective-scale, 1)); a label, count or non-panel surface goes in EXEMPT with its role');
  });

  it('lists only exemptions that still apply', () => {
    const live = new Set(RULES.filter((r) => !/--fs-body/.test(r.size)).map((r) => r.selector));
    const stale = Object.keys(EXEMPT).filter((s) => !live.has(s));
    assert.deepEqual(stale, [], 'These EXEMPT selectors no longer match a reading rule off --fs-body; remove them');
  });

  it('sizes every note-role panel class from --fs-xs', () => {
    const offenders = NOTE_RULES.filter((r) => !/--fs-xs/.test(r.size) && !NOTE_EXEMPT[r.selector])
      .map((r) => `${r.file} ${r.selector}: ${r.size}`);
    assert.deepEqual(offenders, [], 'A note, hint, caveat or coverage line takes calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1)); anything else goes in NOTE_EXEMPT with its role');
  });

  it('checks Happy panel rules under their variant scope', () => {
    const sources = [{ file: 'src/styles/happy-theme.css', text: `[data-variant="happy"] .hero-card-title { font-size: calc(var(--fs-lg) * 1); }\n[data-variant='happy'] .digest-card-summary { font-size: calc(var(--fs-body) * 1); }\n[data-tv-mode] .positive-card-title { font-size: 2rem; }` }];
    assert.deepEqual(roleRules(READING, { sources }).map((r) => [r.selector, r.size]), [
      ['[data-variant="happy"] .hero-card-title', 'calc(var(--fs-lg) * 1)'],
      ["[data-variant='happy'] .digest-card-summary", 'calc(var(--fs-body) * 1)'],
    ]);
  });

  it('sees a note rule that sets no size', () => {
    const sources = [{ file: 'src/styles/x.css', text: '.x-note { color: red; }\n.y-hint { font-size: calc(var(--fs-xs) * 1); }' }];
    assert.deepEqual(roleRules(NOTE, { sized: false, sources }).map((r) => [r.selector, r.size]), [['.x-note', null], ['.y-hint', 'calc(var(--fs-xs) * 1)']]);
  });

  it('gives every note-role class a size of its own', () => {
    // A note that sets no size inherits its container's (12px reading text, or the
    // 14px phone base), so the guard above would never see it.
    assert.deepEqual(unsizedNotes(), [], 'Give each note a font-size of calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1))');
  });

  it('does not let a size in one scope excuse a note in another', () => {
    const fixture = (text) => unsizedNotes([{ file: 'src/styles/x.css', text }]);
    assert.deepEqual(fixture('.alpha .x-note { font-size: 10px; }\n.beta .x-note { color: red; }'), ['src/styles/x.css .beta .x-note']);
    // The bare class or the same selector does cover it.
    assert.deepEqual(fixture('.x-note { font-size: 10px; }\n.beta .x-note { color: red; }'), []);
    assert.deepEqual(fixture('.beta .x-note { font-size: 10px; }\n.beta .x-note { color: red; }'), []);
  });

  it('lists only note exemptions that still apply', () => {
    const live = new Set(roleRules(NOTE, { sized: false }).filter((r) => !r.size || !/--fs-xs/.test(r.size)).map((r) => r.selector));
    assert.deepEqual(Object.keys(NOTE_EXEMPT).filter((s) => !live.has(s)), []);
  });

  it('puts the batch 14 stragglers on their role sizes', () => {
    const css = (p) => readFileSync(join(ROOT, p), 'utf8');
    const rule = (text, sel) => new RegExp(`(^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(text)?.[2] ?? '';
    const main = css('src/styles/main.css');
    // The source-tier caveat inherited 9px from the news row.
    assert.match(rule(main, '.tier-legend'), /font-size:\s*calc\(var\(--fs-xs\)/);
    // 0.9em of an 11px cell rendered 9.9px, off the scale.
    assert.match(rule(main, '.sc-mineral-residual,\n.sc-mineral-vintage'), /font-size:\s*calc\(var\(--fs-xs\)/);
    // Buttons don't inherit font size; the airline Track and Search buttons rendered at the browser's 13.33px.
    assert.match(rule(css('src/styles/panels.css'), '.airline-intel-content .icon-btn'), /font-size:\s*calc\(var\(--fs-sm\)/);
  });

  it('gives empty, loading and no-data messages the reading size on every viewport', () => {
    // Unsized, they inherited the 14px phone .panel-content base and outgrew 12px titles.
    const main = readFileSync(join(ROOT, 'src/styles/main.css'), 'utf8');
    for (const sel of ['.panel-empty', '.panel-loading', '.panel-loading-text', '.empty-state,\n.no-data']) {
      const body = new RegExp(`(^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(main)?.[2] ?? '';
      assert.match(body, /font-size:\s*calc\(var\(--fs-body\)/, `${sel} uses --fs-body`);
    }
  });

  it('sizes inline panel text by role (batch 15)', () => {
    // Inline styles carry no class for the rules above, so each corrected element is found by what it prints.
    const cases = [
      ['src/components/StockAnalysisPanel.ts', '${escapeHtml(item.name || item.symbol)}</strong>', 'md'],
      ['src/components/StockBacktestPanel.ts', '${escapeHtml(item.name || item.symbol)}</strong>', 'md'],
      ['src/components/regional-intelligence-board-utils.ts', "${escapeHtml(label.replace(/_/g, ' '))}", 'md'],
      ['src/components/regional-intelligence-board-utils.ts', '${escapeHtml(brief.riskOutlook)}', 'body'],
      ['src/components/regional-intelligence-board-utils.ts', '${escapeHtml(d)}</div>`)', 'body'],
      ['src/components/regional-intelligence-board-utils.ts', 'No regime transitions recorded yet', 'body'],
      ['src/components/MaterialEventsPanel.ts', '${escapeHtml(primary.description)}', 'body'],
      ['src/components/MarketBreadthPanel.ts', 'Collecting data. Chart appears after 2+ days.', 'body'],
      ['src/components/OilInventoriesPanel.ts', 'Insufficient data for chart', 'body'],
      ['src/components/CotPositioningPanel.ts', '${escapeHtml(smallTraderCaveat)}', 'xs'],
      ['src/components/HormuzPanel.ts', "t('components.hormuzTracker.indexNote')", 'xs'],
      ['src/components/ForecastPanel.ts', '.fc-section-copy {', 'body'],
      ['src/components/ForecastPanel.ts', '.fc-list-item {', 'body'],
      ['src/components/ForecastPanel.ts', '.fc-perspective {', 'body'],
      ['src/components/ForecastPanel.ts', '.fc-signal {', 'body'],
    ];
    for (const [file, anchor, token] of cases) {
      const line = readFileSync(join(ROOT, file), 'utf8').split('\n').find((l) => l.includes(anchor));
      assert.ok(line, `${file} still prints ${anchor}`);
      // The element's own size is the last one set before its text (or, for a rule, the one in it).
      const before = line.slice(0, line.indexOf(anchor) + (anchor.endsWith('{') ? line.length : 0));
      const size = [...before.matchAll(/--fs-(\w+)\)/g)].pop()?.[1];
      assert.equal(size, token, `${file}: ${anchor} uses --fs-${token}`);
    }
  });

  it('puts the batch 16 stylesheet stragglers on their role sizes', () => {
    // These hid from the role rules: the MCP, Live, Chat and Webcams prefixes were treated as overlays.
    const css = (p) => readFileSync(join(ROOT, p), 'utf8');
    const rule = (text, sel) => new RegExp(`(^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(text)?.[2] ?? '';
    const main = css('src/styles/main.css');
    for (const [sel, token] of [
      ['.mcp-content-text', 'body'], // MCP tool output was 13px, off the scale
      ['.live-media-shell-title', 'body'], // a title at the 14px number size
      ['.webcam-preview-title', 'body'],
      ['.chat-options-hint', 'xs'], // a one-line hint at 11px
    ]) assert.match(rule(main, sel), new RegExp(`font-size:\\s*calc\\(var\\(--fs-${token}\\)`), `${sel} uses --fs-${token}`);
    // The scenario name is a word, not a number.
    assert.match(rule(css('src/styles/supply-chain-panel.css'), '.sc-scenario-banner .sc-scenario-name'), /font-size:\s*calc\(var\(--fs-md\)/);
  });

  it('keeps the News and Markets axis labels at a fixed size, since the chart margins are fixed', () => {
    // The chart's gutters and date spacing are sized for 10px labels; scaling the labels with the
    // text setting overlaps the dates and overflows the value gutter at 200%.
    const src = readFileSync(join(ROOT, 'src/components/NewsMarketCorrelationPanel.ts'), 'utf8');
    const labels = src.match(/<text [^`]*?>\$\{/g) ?? [];
    assert.ok(labels.length >= 2, 'finds the axis labels');
    for (const l of labels) {
      assert.match(l, /font-size:var\(--fs-xs\)/, 'axis label uses --fs-xs');
      assert.doesNotMatch(l, /wm-panel-effective-scale/, 'axis label does not scale with the text setting');
    }
  });

  it('keeps words off the number sizes in the panels fixed by this batch', () => {
    // 14px and up is for numbers. These rules once set sentences there.
    for (const sel of ['.risk-no-data-title', '.posture-loading-title', '.cp-seeding-title', '.trade-revenue-headline']) {
      const rule = RULES.find((r) => r.selector === sel);
      assert.ok(rule, `${sel} is still a reading rule`);
      assert.match(rule.size, /--fs-body/, `${sel} uses --fs-body`);
    }
  });
});
