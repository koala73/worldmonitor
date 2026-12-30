import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';

import { getPanelNaturalFootprint } from '../src/config/panel-footprints.ts';
import { VARIANT_DEFAULTS } from '../src/config/panels.ts';
import { SITE_VARIANTS } from '../shared/site-variants.ts';

// #4580 item (a): the inline boot skeleton in index.html must reserve the same
// above-the-fold footprint as the first hydrated dashboard frame, or the
// skeleton->app swap shoves #panelsGrid/#main and generates field CLS. The most
// severe offender was the mobile map: the real `.map-section` goes full-viewport
// on mobile (calc(100dvh - 48px), ~796-976px) while the skeleton reserved a flat
// 50vh (~422-512px) — a 374-464px under-reservation depending on device.
//
// The runtime warner (warnOnBootShellFootprintDrift in src/app/panel-layout.ts)
// catches this at boot, but only in DEV and only when someone is watching the
// console. This test encodes the same parity contract statically so CI catches
// drift: it treats main.css `.map-section` as the source of truth and asserts the
// index.html skeleton mirrors it. If the real mobile map dimensions change, this
// test fails until the skeleton is updated to match (and vice versa).

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const html = readFileSync(join(root, 'index.html'), 'utf-8');
const css = readFileSync(join(root, 'src', 'styles', 'main.css'), 'utf-8');
const utils = readFileSync(join(root, 'src', 'utils', 'breakpoints.ts'), 'utf-8');
const panelLayout = readFileSync(join(root, 'src', 'app', 'panel-layout.ts'), 'utf-8');

/** Collapse whitespace and drop `!important` so declarations compare structurally. */
const norm = (v) => v.replace(/!important/g, '').trim().replace(/\s+/g, ' ');

/**
 * Every value declared for `prop` inside a rule body, in source order.
 * The leading boundary (start | `;` | `{` | whitespace) prevents `height`
 * from also matching inside `min-height` / `max-height`.
 */
function declarations(block, prop) {
  // Terminate with a lookahead (not a consuming match) so the separating `;`
  // stays available as the leading boundary for the next declaration.
  const re = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+?)\\s*(?=;|$)`, 'g');
  return [...block.matchAll(re)].map((m) => norm(m[1]));
}

/** First rule body matching `selectorRe` (optionally required to contain `must`). */
function ruleBody(source, selectorRe, must) {
  const re = new RegExp(`${selectorRe}\\s*\\{([^}]*)\\}`, 'g');
  for (const m of source.matchAll(re)) {
    if (!must || m[1].includes(must)) return m[1];
  }
  return null;
}

function mobileBreakpoint() {
  const bp = utils.match(/MOBILE_BREAKPOINT_PX\s*=\s*(\d+)/);
  assert.ok(bp, 'Expected MOBILE_BREAKPOINT_PX in src/utils/breakpoints.ts');
  return bp[1];
}

function matchingBraceIndex(source, openBraceIndex) {
  let depth = 0;
  for (let i = openBraceIndex; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function maxWidthMediaBlocks(source) {
  const blocks = [];
  const re = /@media\s*\(max-width:\s*(\d+)px\)\s*\{/g;
  for (const m of source.matchAll(re)) {
    const openBrace = source.indexOf('{', m.index);
    const closeBrace = matchingBraceIndex(source, openBrace);
    assert.notEqual(closeBrace, -1, `Expected @media (max-width:${m[1]}px) block to close`);
    blocks.push({
      breakpoint: m[1],
      body: source.slice(openBrace + 1, closeBrace),
    });
  }
  return blocks;
}

function mediaRule(source, selectorRe, must) {
  for (const block of maxWidthMediaBlocks(source)) {
    const body = ruleBody(block.body, selectorRe, must);
    if (body) return { breakpoint: block.breakpoint, body };
  }
  return null;
}

function mediaRuleAtBreakpoint(source, breakpoint, selectorRe, must) {
  for (const block of maxWidthMediaBlocks(source)) {
    if (block.breakpoint !== breakpoint) continue;
    const body = ruleBody(block.body, selectorRe, must);
    if (body) return body;
  }
  return null;
}

function classMethodBody(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `Expected ${signature} in panel-layout.ts`);
  const openBrace = source.indexOf('{', start);
  const closeBrace = matchingBraceIndex(source, openBrace);
  assert.notEqual(closeBrace, -1, `Expected ${signature} to close`);
  return source.slice(openBrace + 1, closeBrace);
}

function runPrepaintBootScript(mapCollapsed) {
  const script = html.match(/<script data-wm-prepaint>([\s\S]*?)<\/script>/);
  assert.ok(script, 'Expected the explicitly marked inline pre-paint boot script in index.html');

  const classes = new Set();
  const storage = new Map([['mobile-map-collapsed', String(mapCollapsed)]]);
  const window = {};
  window.self = window;
  window.top = window;

  runInNewContext(script[1], {
    document: {
      documentElement: {
        dataset: {},
        classList: {
          add: (name) => classes.add(name),
          remove: (name) => classes.delete(name),
        },
        removeAttribute: () => {},
      },
    },
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      removeItem: (key) => storage.delete(key),
    },
    location: { hostname: 'www.worldmonitor.app' },
    window,
  });

  return classes;
}

function runMapPreferencePrepaintScript({ storageThrows = false } = {}) {
  const script = html.match(/<script data-wm-map-prepaint>([\s\S]*?)<\/script>/);
  assert.ok(script, 'Expected the isolated mobile map pre-paint script in index.html');
  const classes = new Set();
  runInNewContext(script[1], {
    document: {
      documentElement: {
        classList: {
          add: (name) => classes.add(name),
          remove: (name) => classes.delete(name),
        },
      },
    },
    localStorage: {
      getItem: () => {
        if (storageThrows) throw new Error('storage blocked');
        return null;
      },
    },
  });
  return classes;
}

describe('#4580 boot skeleton <-> app footprint parity', () => {
  it('mobile skeleton map reserves the same height as the real .map-section', () => {
    // Source of truth: the full-viewport mobile map rule in main.css.
    const realMap = mediaRule(css, '\\.map-section', '100dvh');
    assert.ok(realMap, 'Expected a mobile .map-section rule using 100dvh in main.css');
    // The skeleton mirror (the only .skeleton-map rule carrying 100dvh).
    const skelMap = mediaRule(html, '\\.skeleton-map', '100dvh');
    assert.ok(
      skelMap,
      'index.html .skeleton-map must mirror the real mobile map height (calc(100dvh - 48px ...)). ' +
        'It currently does not reserve a 100dvh height — the skeleton->app swap will shove #panelsGrid on mobile.',
    );

    assert.equal(
      skelMap.breakpoint,
      realMap.breakpoint,
      'skeleton .skeleton-map and real .map-section must live under the same mobile breakpoint',
    );

    for (const prop of ['height', 'min-height', 'max-height']) {
      assert.deepEqual(
        declarations(skelMap.body, prop),
        declarations(realMap.body, prop),
        `skeleton .skeleton-map "${prop}" must match real .map-section "${prop}" (#4580 mobile CLS parity)`,
      );
    }
  });

  it('collapsed mobile skeleton map mirrors the stored collapsed-map footprint', () => {
    const realCollapsedMap = mediaRule(css, '\\.main-content \\.map-section\\.collapsed', 'height: auto');
    assert.ok(
      realCollapsedMap,
      'Expected the mobile .map-section.collapsed rule to define the collapsed map footprint in main.css',
    );

    const collapsedSkeletonMap = mediaRule(html, 'html\\.wm-map-collapsed \\.skeleton-map', 'height:auto');
    assert.ok(
      collapsedSkeletonMap,
      'index.html must override the mobile skeleton footprint when mobile-map-collapsed is stored before paint',
    );
    assert.equal(
      collapsedSkeletonMap.breakpoint,
      realCollapsedMap.breakpoint,
      'collapsed skeleton and real map must use the same mobile breakpoint',
    );

    for (const prop of ['height', 'min-height', 'max-height']) {
      assert.deepEqual(
        declarations(collapsedSkeletonMap.body, prop),
        declarations(realCollapsedMap.body, prop),
        `collapsed skeleton .skeleton-map "${prop}" must match real .map-section.collapsed`,
      );
    }

    const collapsedSkeletonBody = mediaRule(html, 'html\\.wm-map-collapsed \\.skeleton-map-body', 'display:none');
    assert.ok(
      collapsedSkeletonBody,
      'collapsed skeleton must hide the loading card so it cannot contribute intrinsic height',
    );
    assert.deepEqual(declarations(collapsedSkeletonBody.body, 'display'), ['none']);

    assert.ok(
      runPrepaintBootScript(true).has('wm-map-collapsed'),
      'the inline pre-paint script must stamp the matching html class for a persisted collapsed map',
    );
    assert.ok(
      !runPrepaintBootScript(false).has('wm-map-collapsed'),
      'the inline pre-paint script must leave the expanded-map cohort unchanged',
    );
    // Blocked storage falls back to the first-visit default, the expanded map,
    // which isMobileMapCollapsedPreferred() also returns, so nothing snaps on boot.
    assert.ok(
      !runMapPreferencePrepaintScript({ storageThrows: true }).has('wm-map-collapsed'),
      'blocked storage must keep the map-first default on the first paint',
    );

    const mobileMapToggle = classMethodBody(panelLayout, 'private setupMobileMapToggle()');
    assert.match(
      mobileMapToggle,
      /document\.documentElement\.classList\.remove\('wm-map-collapsed'\)/,
      'hydration must clear the boot-only html class after the skeleton is replaced',
    );
  });

  it('mobile skeleton header height matches the real .header height', () => {
    const breakpoint = mobileBreakpoint();
    const baseHeader = ruleBody(css, '(?:^|\\n)\\.header');
    assert.ok(baseHeader, 'Expected a base .header rule in main.css');
    const mobileHeader = mediaRuleAtBreakpoint(css, breakpoint, '\\.header');
    const effectiveRealHeader =
      mobileHeader && declarations(mobileHeader, 'height').length > 0 ? mobileHeader : baseHeader;
    const skelHeaderMobile = mediaRuleAtBreakpoint(html, breakpoint, '\\.skeleton-header');
    assert.ok(
      skelHeaderMobile,
      `Expected a .skeleton-header rule inside the @media (max-width:${breakpoint}px) skeleton block`,
    );
    assert.deepEqual(
      declarations(skelHeaderMobile, 'height'),
      declarations(effectiveRealHeader, 'height'),
      'skeleton mobile header height must match the real .header height (#4580 header parity)',
    );
  });

  it('renderLayout mounts the mobile chip nav in the shell frame, before createPanels yields', () => {
    const body = classMethodBody(panelLayout, 'async renderLayout()');
    const createPanels = body.indexOf('await this.createPanels()');
    const navSetup = body.indexOf('this.setupMobilePanelNav()');
    assert.notEqual(createPanels, -1, 'Expected renderLayout to await createPanels()');
    assert.notEqual(navSetup, -1, 'Expected renderLayout to call setupMobilePanelNav()');
    // createPanels() yields to the event loop, so a nav mounted after it paints one frame with
    // #panelsGrid 49px too high and then shifts it down (field CLS ~0.03 on the 32% phone map).
    assert.ok(
      navSetup < createPanels,
      'setupMobilePanelNav() must run before `await this.createPanels()` so the nav is in the first hydrated frame',
    );
  });

  it('skeleton mobile breakpoint matches the app mobile breakpoint (MOBILE_BREAKPOINT_PX)', () => {
    const breakpoint = mobileBreakpoint();
    const realMap = mediaRule(css, '\\.map-section', '100dvh');
    assert.ok(realMap, 'Expected a mobile .map-section rule using 100dvh in main.css');

    // main.css switches the map to full-viewport at exactly this breakpoint...
    assert.equal(
      realMap.breakpoint,
      breakpoint,
      `main.css .map-section should gate mobile rules at MOBILE_BREAKPOINT_PX (${breakpoint}px)`,
    );
    // ...so the skeleton mobile block must use the SAME breakpoint. A 767/768 seam
    // fully de-syncs the skeleton on iPad portrait (exactly 768px CSS width): the app
    // renders the 100dvh map while the skeleton stays on the desktop 50vh map.
    assert.ok(
      mediaRuleAtBreakpoint(html, breakpoint, '\\.skeleton-header'),
      `The skeleton mobile block must gate at MOBILE_BREAKPOINT_PX (${breakpoint}px), not a 1px-off seam`,
    );
  });

  it('wide skeleton mirrors the split map/panels layout of the app', () => {
    // At 1440px and up the app lays the map beside the panels. A stacked
    // skeleton (full-width map over the panels) moved both at the swap.
    const wideBlock = (source, label) => {
      const start = source.indexOf('@media (min-width:1440px)') !== -1
        ? source.indexOf('@media (min-width:1440px)')
        : source.indexOf('@media (min-width: 1440px)');
      assert.notEqual(start, -1, `Expected a min-width:1440px block in ${label}`);
      const open = source.indexOf('{', start);
      return source.slice(open + 1, matchingBraceIndex(source, open));
    };
    const appTracks = declarations(ruleBody(wideBlock(css, 'main.css'), '\\.main-content'), 'grid-template-columns')[0];
    const skeletonTracks = declarations(ruleBody(wideBlock(html, 'index.html'), '\\.skeleton-main'), 'grid-template-columns')[0];
    assert.ok(appTracks && skeletonTracks, 'Expected split track lists in both main.css and the skeleton');
    assert.equal(
      skeletonTracks.replace('--wm-skeleton-map-col', '--map-col-width'),
      appTracks.replace(/,\s+/g, ','),
      'The skeleton split must use the same track list as .main-content at 1440px',
    );

    // A saved map width reaches the skeleton before first paint.
    const script = html.match(/<script data-wm-map-prepaint>([\s\S]*?)<\/script>/);
    const prepaint = (stored) => {
      const props = new Map();
      const classes = new Set();
      runInNewContext(script[1], {
        document: {
          documentElement: {
            classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
            style: { setProperty: (name, value) => props.set(name, value) },
          },
        },
        localStorage: { getItem: (key) => stored[key] ?? null },
      });
      return { width: props.get('--wm-skeleton-map-col'), classes };
    };
    const splitLayout = readFileSync(join(root, 'src', 'app', 'split-layout.ts'), 'utf-8');
    const bound = (name) => splitLayout.match(new RegExp(`${name} = (\\d+)`))[1];
    assert.equal(prepaint({ 'map-col-width': '45%' }).width, '45%');
    assert.equal(prepaint({ 'map-col-width': '2%' }).width, `${bound('MAP_COL_MIN_PERCENT')}%`);
    assert.equal(prepaint({ 'map-col-width': '99%' }).width, `${bound('MAP_COL_MAX_PERCENT')}%`);
    assert.equal(prepaint({}).width, undefined);

    // Both columns sit in row 1, as in the app. Without an explicit row, a
    // right-side map (column 3, first in the DOM) pushes the panels to row 2.
    for (const sel of ['\\.skeleton-map', '\\.skeleton-grid']) {
      assert.deepEqual(declarations(ruleBody(wideBlock(html, 'index.html'), sel), 'grid-row'), ['1'], `${sel} needs grid-row:1`);
    }

    // A saved right-side map is mirrored too.
    assert.ok(prepaint({ 'map-side': 'right' }).classes.has('wm-map-right'));
    assert.ok(!prepaint({ 'map-side': 'left' }).classes.has('wm-map-right'));
    const appRight = declarations(ruleBody(wideBlock(css, 'main.css'), '\\.main-content\\.map-right:not\\(\\.map-hidden\\)'), 'grid-template-columns')[0];
    const skeletonRight = declarations(ruleBody(wideBlock(html, 'index.html'), 'html\\.wm-map-right \\.skeleton-main'), 'grid-template-columns')[0];
    assert.equal(skeletonRight.replace('--wm-skeleton-map-col', '--map-col-width'), appRight.replace(/,\s+/g, ','));
  });

  it('wide skeleton gives the first panel the same column span as the real first panel, per variant', () => {
    // Two columns for a one-column panel pushed the World Brief from beside the
    // first panel to below it, off the bottom of short windows, until the swap.
    const start = html.indexOf('@media (min-width:1440px)');
    const wide = html.slice(start, matchingBraceIndex(html, html.indexOf('{', start)) + 1);
    const base = ruleBody(html.slice(0, start), '\\.skeleton-panel:first-child');
    assert.deepEqual(declarations(base, 'grid-column'), ['span 2']);

    // jsdom: happy-dom matches :is(:not([attr])) even when the attribute is set.
    const { document } = new JSDOM('<section class="skeleton-panel"></section><section class="skeleton-panel"></section>').window;
    const first = document.querySelector('.skeleton-panel');
    const oneColumnRules = [...wide.matchAll(/([^{}]*\.skeleton-panel:first-child)\{([^}]*)\}/g)]
      .filter(([, , body]) => declarations(body, 'grid-column')[0] === 'auto')
      .map(([, selector]) => selector.replace(/\/\*[\s\S]*?\*\//g, '').trim());

    // The order a first visit shows: firstRunPanelOrder() moves Live News to
    // the front everywhere except full and happy. The map is not in the grid.
    assert.match(
      classMethodBody(panelLayout, 'private firstRunPanelOrder(defaultOrder: string[])'),
      /SITE_VARIANT !== 'happy' && SITE_VARIANT !== 'full'[\s\S]*allOrder\.unshift\('live-news'\)/,
    );
    const firstPanel = (variant) => {
      const order = VARIANT_DEFAULTS[variant].filter((key) => key !== 'map');
      const liveNewsFirst = variant !== 'full' && variant !== 'happy' && order.includes('live-news');
      return liveNewsFirst ? 'live-news' : order[0];
    };

    // www reaches first paint without the attribute; the prepaint script sets
    // "full" only from a variant stored on localhost or desktop.
    for (const [attribute, variant] of [[null, 'full'], ...SITE_VARIANTS.map((v) => [v, v])]) {
      if (attribute === null) document.documentElement.removeAttribute('data-variant');
      else document.documentElement.setAttribute('data-variant', attribute);
      const panel = firstPanel(variant);
      assert.equal(
        oneColumnRules.some((selector) => first.matches(selector)) ? 1 : 2,
        getPanelNaturalFootprint(panel)?.className === 'panel-wide' ? 2 : 1,
        `data-variant=${attribute}: the first skeleton panel must be as wide as ${panel}`,
      );
    }
  });

  it('mobile skeleton reserves the analyst strip and chip nav above the panels', () => {
    const breakpoint = mobileBreakpoint();
    const grid = mediaRuleAtBreakpoint(html, breakpoint, '\\.skeleton-grid');
    assert.ok(grid, 'Expected a mobile .skeleton-grid rule');
    assert.deepEqual(declarations(grid, 'margin-top'), ['94px']);
  });

  it('collapsed cohort: #mapSection is CREATED with .collapsed when the pref is set (#5159)', () => {
    // The pre-paint html.wm-map-collapsed critical CSS can only cover the boot
    // SKELETON: main.css sets the expanded mobile .map-section height with
    // !important inside a cascade layer, and for !important declarations
    // LAYERED beats UNLAYERED — the inverse of the normal-declaration rule the
    // critical CSS relies on. So the REAL section must be born collapsed: the
    // renderLayout template seeds .collapsed from the same localStorage key the
    // toggle persists. Without this, #mapSection paints expanded (~796px) and
    // snaps up 698px when setupMobileMapToggle runs (~150ms later; CLS 0.617,
    // reproduced 3/3 for the mobile-map-collapsed cohort).
    assert.match(
      panelLayout,
      /const mapStartsCollapsed = this\.ctx\.isMobile && PanelLayoutManager\.isMobileMapCollapsedPreferred\(\);/,
      'renderLayout must read the collapse pref (via the guarded helper) before building the shell template',
    );
    // #5205 review P1: this read runs BEFORE the shell installs — a bare
    // localStorage access throws under blocked storage (SecurityError) and
    // would strand users on the boot skeleton. The helper must route through
    // the try/catch-guarded loadFromStorage with the map-first default, the
    // same default the pre-paint script uses when storage throws.
    assert.match(
      panelLayout,
      /private static isMobileMapCollapsedPreferred\(\): boolean \{\s*return loadFromStorage<boolean>\('mobile-map-collapsed', false\) === true;/,
      'the collapse-pref read must use guarded loadFromStorage, defaulting to the expanded map',
    );
    assert.doesNotMatch(
      panelLayout,
      /localStorage\.getItem\('mobile-map-collapsed'\)/,
      'no bare localStorage read of the collapse pref may remain (boot-critical path)',
    );
    assert.match(
      panelLayout,
      /<div class="map-section\$\{mapStartsCollapsed \? ' collapsed' : ''\}" id="mapSection">/,
      '#mapSection must be created with .collapsed for the collapsed cohort — adding it later shifts #panelsGrid',
    );
    // The critical CSS must keep the do-not-retry note so nobody re-attempts an
    // unlayered !important pre-paint override of the layered expanded height.
    assert.match(
      html,
      /do NOT try to pre-paint-collapse the REAL \.map-section/,
      'index.html must document why the real section is not styled from critical CSS (#5159 layered-!important inversion)',
    );
  });
});
