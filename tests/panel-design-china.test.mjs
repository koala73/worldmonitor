/**
 * The China panels follow the panel design language (batch 6).
 *
 * China Logistics Corridors and China Activity Nowcast were built after the
 * earlier batches and kept their own shapes: 13 and 15px headings, 4px picker
 * cards with a white selected bar, status labels 18px tall in bold, condition
 * and contribution cards boxed and also barred in a tone colour, a 3px summary
 * bar, a white official-release bar, a filled box nested in the summary, three
 * different card fills, and a Comtrade caption with no rule that rendered at
 * the body size. Now:
 *
 * 1. Sizes and weights are tokens; no literal pixel size or numeric weight.
 * 2. Corners are --radius-sm; no left bar wider than 1px; tone sits on text and
 *    badges, not on card edges.
 * 3. Cards share one fill (--overlay-subtle); the selected corridor uses the
 *    quiet active fill (--overlay-medium) of .panel-filter.
 * 4. Status labels are .wm-badge, and every class the panels emit has a rule.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const css = read('src/styles/panels.css');
const start = css.indexOf('   China Intelligence Panels');
const end = css.indexOf('@media (max-width: 900px) {\n  .china-corridor-compare');
const china = css.slice(start, end);
const corridorTs = read('src/components/ChinaCorridorPanel.ts');
const nowcastTs = read('src/components/china-activity-nowcast-view.ts');

/** Rules in the China block as [selector, declarations]. */
const rules = [...china.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map((m) => [m[1].trim().replace(/\s+/g, ' '), m[2]]);

describe('China panels design language', () => {
  it('finds the China block', () => {
    assert.ok(start > 0 && end > start, 'the China section markers moved');
    assert.ok(rules.length > 30);
  });

  it('uses type tokens only', () => {
    const offenders = rules.flatMap(([sel, body]) => [
      ...[...body.matchAll(/font-size:\s*([^;]+)/g)].filter((m) => /\d+(\.\d+)?px/.test(m[1])).map((m) => `${sel} font-size: ${m[1]}`),
      ...[...body.matchAll(/font-weight:\s*([^;]+)/g)].filter((m) => /^\d/.test(m[1].trim())).map((m) => `${sel} font-weight: ${m[1]}`),
    ]);
    assert.deepEqual(offenders, []);
  });

  it('keeps corners square and tone off card edges', () => {
    const offenders = rules.flatMap(([sel, body]) => {
      const out = [];
      for (const m of body.matchAll(/border-radius:\s*([^;]+)/g)) if (m[1].trim() !== 'var(--radius-sm)') out.push(`${sel} border-radius: ${m[1]}`);
      for (const m of body.matchAll(/border-left(?:-width)?:\s*(\d+)px/g)) {
        // The renderer hint and the missing-data note are callouts, not cards.
        if (Number(m[1]) > 1 && !/renderer-hint|china-corridor-missing/.test(sel)) out.push(`${sel} border-left ${m[1]}px`);
      }
      if (/border-left-color/.test(body)) out.push(`${sel} tone on the card edge`);
      if (/box-shadow/.test(body)) out.push(`${sel} box-shadow`);
      return out;
    });
    assert.deepEqual(offenders, []);
  });

  it('gives cards one fill and the selected corridor the quiet active fill', () => {
    const fills = new Set(rules.flatMap(([, body]) => [...body.matchAll(/background(?:-color)?:\s*([^;]+)/g)].map((m) => m[1].trim()))
      .filter((v) => !/color-mix|transparent/.test(v)));
    assert.deepEqual([...fills].sort(), ['var(--overlay-medium)', 'var(--overlay-subtle)']);
    const selected = rules.find(([sel]) => sel === '.china-corridor-compare button[aria-selected="true"]');
    assert.match(selected?.[1] ?? '', /background:\s*var\(--overlay-medium\)/);
  });

  it('renders status labels as badges', () => {
    assert.match(corridorTs, /class="wm-badge wm-badge--\$\{AVAILABILITY_TONES\[availability\]\} china-corridor-status/);
    assert.doesNotMatch(corridorTs, /<span class="china-corridor-status/);
    assert.match(nowcastTs, /<span class="wm-badge wm-badge--neutral">\$\{escapeHtml\(response\.confidence\.level\)\}/);
  });

  it('styles every class the panels emit', () => {
    const emitted = new Set([...`${corridorTs}\n${nowcastTs}`.matchAll(/class="([^"$]*)/g)]
      .flatMap((m) => m[1].split(/\s+/)).filter((c) => /^china-(corridor|nowcast)-/.test(c) && !/--$/.test(c)));
    // A hook on a shared primitive (.panel-filter) needs no rule of its own.
    const HOOKS = new Set(['china-corridor-filter']);
    const missing = [...emitted].filter((c) => !HOOKS.has(c) && !new RegExp(`\\.${c}(?![\\w-])`).test(css));
    assert.deepEqual(missing, []);
  });
});

describe('China nowcast state tone', () => {
  it('outranks the plain summary heading colour', () => {
    const plain = rules.findIndex(([sel]) => sel === '.china-nowcast-summary h3');
    assert.ok(plain >= 0);
    for (const [sel] of rules.filter(([s]) => /china-nowcast-summary--\w+ h3/.test(s))) {
      // Equal specificity would lose to the later plain rule; each tone rule names the base class too.
      for (const part of sel.split(',')) assert.match(part.trim(), /^\.china-nowcast-summary\.china-nowcast-summary--\w+ h3$/);
    }
  });
});
