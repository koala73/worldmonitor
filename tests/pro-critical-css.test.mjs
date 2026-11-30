import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crawlerDocumentSnapshot } from './_lib/crawler-visible-html.mjs';
import { guardProBuiltOutput, shouldSkipProBuiltOutput } from './_lib/pro-built-output.mjs';
import { nonDefaultLandingLocales } from '../shared/indexable-landing-locales.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const PRO_PAGES = [
  { relPath: 'public/pro/index.html', label: '/pro' },
  { relPath: 'public/pro/welcome.html', label: '/' },
  ...nonDefaultLandingLocales().map((locale) => ({
    relPath: `public/${locale.pathSegment}/index.html`,
    label: locale.canonicalPath,
  })),
];

function src(relPath) {
  return readFileSync(resolve(repoRoot, relPath), 'utf8');
}

function builtSrc(relPath) {
  const absPath = resolve(repoRoot, relPath);
  assert.ok(
    existsSync(absPath),
    `${relPath} must exist before running built-output CSS assertions. Run npm run build:pro first.`,
  );
  return readFileSync(absPath, 'utf8');
}

function tagAttributes(tag) {
  const attrs = new Map();
  for (const match of tag.matchAll(/\s([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    attrs.set(match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

function stripNoscript(html) {
  return html.replace(/<noscript\b[\s\S]*?<\/noscript>/gi, '');
}

function linkTags(html) {
  return [...html.matchAll(/<link\b[^>]*>/gi)].map((match) => match[0]);
}

function stylesheetLinkTags(html) {
  return linkTags(html).filter((tag) => {
    const attrs = tagAttributes(tag);
    const rels = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
    return attrs.get('href')?.endsWith('.css') && rels.includes('stylesheet');
  });
}

function renderBlockingStylesheetHrefs(html) {
  const hrefs = [];
  for (const tag of stylesheetLinkTags(stripNoscript(html))) {
    const attrs = tagAttributes(tag);
    const rawMedia = attrs.get('media');
    const media = rawMedia === undefined ? 'all' : rawMedia.trim().toLowerCase();
    if (media === 'all' || media === 'screen') hrefs.push(attrs.get('href'));
  }
  return hrefs;
}

function deferredStylePreloadTags(html) {
  return linkTags(stripNoscript(html)).filter((tag) => {
    const attrs = tagAttributes(tag);
    return attrs.get('rel') === 'preload' &&
      attrs.get('as') === 'style' &&
      attrs.has('data-wm-deferred-style') &&
      attrs.get('href')?.endsWith('.css');
  });
}

function noscriptStylesheetTags(html) {
  const tags = [];
  for (const block of html.matchAll(/<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi)) {
    tags.push(...stylesheetLinkTags(block[1]));
  }
  return tags;
}

function inlineStyleTags(html) {
  return [...html.matchAll(/<style\b[^>]*>[\s\S]*?<\/style>/gi)].map((match) => match[0]);
}

/**
 * Body of the first `@layer <name> {…}` block, brace-balanced. A non-greedy
 * `[\s\S]*?}` stops at the first nested rule's closing brace, which silently
 * returns an empty-looking block and makes the assertion below unfalsifiable.
 */
function layerBlock(css, name) {
  const open = css.indexOf(`@layer ${name}{`);
  if (open === -1) return null;
  const start = css.indexOf('{', open);
  let depth = 0;
  for (let i = start; i < css.length; i++) {
    if (css[i] === '{') depth += 1;
    if (css[i] === '}' && --depth === 0) {
      return { body: css.slice(start + 1, i), whole: css.slice(open, i + 1) };
    }
  }
  return null;
}

function hasBareAnchorColorRule(css) {
  return /(?:^|[;{}])\s*a\s*\{[^}]*\bcolor\s*:/.test(css);
}

/** The inline critical CSS, stripped of its <style> wrapper. */
function criticalStyleText(html) {
  const firstPreload = deferredStylePreloadTags(html)[0];
  return inlineStyleTags(html)
    .filter((tag) => html.indexOf(tag) < html.indexOf(firstPreload))
    .map((tag) => tag.replace(/^<style\b[^>]*>/i, '').replace(/<\/style>$/i, ''))
    .join('\n');
}

describe('pro critical CSS parser', () => {
  it('detects stylesheet links regardless of attribute order', () => {
    assert.deepEqual(
      stylesheetLinkTags(`
        <link rel="stylesheet" href="/assets/main.css">
        <link href="/assets/settings.css" rel="preload stylesheet">
        <link href="/assets/ignored.css" rel="preload">
      `).map((tag) => tagAttributes(tag).get('href')),
      ['/assets/main.css', '/assets/settings.css'],
    );
  });

  it('ignores noscript fallbacks when classifying render-blocking styles', () => {
    assert.deepEqual(
      renderBlockingStylesheetHrefs(`
        <link rel="stylesheet" href="/assets/main.css">
        <link rel="stylesheet" media="screen" href="/assets/screen.css">
        <link rel="preload" as="style" href="/assets/deferred.css" data-wm-deferred-style>
        <noscript><link rel="stylesheet" href="/assets/nojs.css"></noscript>
      `),
      ['/assets/main.css', '/assets/screen.css'],
    );
  });

  it('detects spaced bare-anchor colour rules left outside the base layer', () => {
    for (const css of [
      '@layer base{a{color:inherit}}a { color: inherit }',
      '@layer base{a{color:inherit}}@media(min-width:640px){a { color: inherit }}',
    ]) {
      const base = layerBlock(css, 'base');
      assert.ok(base);
      assert.equal(hasBareAnchorColorRule(css.replace(base.whole, '')), true);
    }
  });
});

describe('pro critical CSS source contract', () => {
  it('applies the shared critical CSS transform to every pro-test page', () => {
    const prerender = src('pro-test/prerender.mjs');
    assert.doesNotMatch(prerender, /seo-prerender/);
    assert.match(prerender, /inlineCriticalCss\(indexHtml, 'index\.html'\)/);
    assert.match(prerender, /inlineCriticalCss\(welcomeBase, 'welcome\.html', heroImagePreloadTags\(englishWelcome\.html\)\)/);
    assert.match(prerender, /localizeWelcomeDocument\(injected, page\.locale, page\.copy\)/);
    assert.doesNotMatch(prerender, /file === 'welcome\.html'/);
  });

  // The inline `main .hidden`/`nav[data-wm-nav] .hidden` rules are unlayered and
  // beat Tailwind's layered `md:block`, so every `hidden <bp>:<display>` element
  // needs its own reveal in the matching @media block, or it is hidden at every
  // width. The dev server has no critical CSS, so only a built page shows it:
  // the Black Friday strip on /pro shipped invisible that way.
  it('re-shows every hidden <bp>:<display> class pro-test renders, in its region', () => {
    const missing = missingCriticalCssReveals();
    assert.deepEqual(missing, [], `critical CSS lacks these reveals:\n${missing.join('\n')}`);
  });
});

const BREAKPOINT_MIN_WIDTH = { sm: 640, md: 768, lg: 1024, xl: 1280, '2xl': 1536 };
const NAV_SCOPE = 'nav[data-wm-nav]';

/** Every string literal in the critical CSS arrays of pro-test/prerender.mjs, joined. */
function criticalCssSource() {
  const prerender = src('pro-test/prerender.mjs');
  const start = prerender.indexOf('const CRITICAL_CSS = [');
  const end = prerender.indexOf('const PAGE_CRITICAL_CSS');
  assert.ok(start !== -1 && end > start, 'pro-test/prerender.mjs critical CSS arrays not found');
  const code = prerender.slice(start, end).split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  return [...code.matchAll(/'((?:[^'\\\n]|\\.)*)'/g)].map((m) => m[1].replace(/\\\\/g, '\\')).join('');
}

/** The body of each `@media (min-width:Npx){...}` block, keyed by N. */
function mediaBlocks(css) {
  const blocks = new Map();
  for (const m of css.matchAll(/@media \(min-width:(\d+)px\)\{/g)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const bodyStart = i;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') depth -= 1;
      i += 1;
    }
    const width = Number(m[1]);
    blocks.set(width, (blocks.get(width) ?? '') + css.slice(bodyStart, i - 1));
  }
  return blocks;
}

function proTestSources(dir = resolve(repoRoot, 'pro-test/src'), out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = resolve(dir, entry.name);
    if (entry.isDirectory()) proTestSources(abs, out);
    else if (entry.name.endsWith('.tsx')) out.push(abs);
  }
  return out;
}

/** Each `hidden <bp>:<display>` literal in pro-test/src, with the region it renders in. */
function missingCriticalCssReveals() {
  const blocks = mediaBlocks(criticalCssSource());
  const missing = [];
  for (const file of proTestSources()) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1/g)) {
      const tokens = m[2].split(/\s+/);
      if (!tokens.includes('hidden')) continue;
      const before = text.slice(0, m.index);
      const inNav = before.lastIndexOf('<nav') > before.lastIndexOf('</nav>');
      const scope = inNav ? NAV_SCOPE : 'main';
      for (const token of tokens) {
        const reveal = token.match(/^(sm|md|lg|xl|2xl):(block|flex|inline|inline-flex|inline-block|grid)$/);
        if (!reveal) continue;
        const rule = `${scope} [class~="${token}"]{display:${reveal[2]}}`;
        const block = blocks.get(BREAKPOINT_MIN_WIDTH[reveal[1]]) ?? '';
        if (!block.includes(rule)) {
          const line = before.split('\n').length;
          missing.push(`${file.slice(repoRoot.length + 1)}:${line} needs ${rule} in @media (min-width:${BREAKPOINT_MIN_WIDTH[reveal[1]]}px)`);
        }
      }
    }
  }
  return missing;
}

// public/pro/ is built by `npm run build:pro`, not committed (#6898): skip when the
// checkout has not built it, fail when WM_EXPECT_BUILT_OUTPUT=1 says CI did.
describe('pro built HTML critical CSS contract', { skip: shouldSkipProBuiltOutput() }, () => {
  guardProBuiltOutput();

  for (const { relPath, label } of PRO_PAGES) {
    it(`${label} inlines critical CSS before the deferred stylesheet preload`, () => {
      const html = builtSrc(relPath);
      const preloads = deferredStylePreloadTags(html);
      assert.equal(preloads.length, 1, `${relPath} should include exactly one deferred stylesheet preload`);
      assert.equal(tagAttributes(preloads[0]).get('nonce'), 'wm-static-bootstrap');

      const firstPreloadIndex = html.indexOf(preloads[0]);
      const previousStyles = inlineStyleTags(html).filter((tag) => html.indexOf(tag) < firstPreloadIndex);
      assert.ok(previousStyles.length > 0, `${relPath} should inline critical CSS before the deferred preload`);
      const criticalCss = previousStyles.join('\n');
      assert.match(criticalCss, /#root,#root>div/);
      assert.doesNotMatch(criticalCss, /html\.js #seo-prerender/);
    });

    it(`${label} has no render-blocking stylesheet outside noscript`, () => {
      const html = builtSrc(relPath);
      assert.deepEqual(renderBlockingStylesheetHrefs(html), []);
    });

    it(`${label} keeps the full stylesheet reachable for JS and no-JS clients`, () => {
      const html = builtSrc(relPath);
      const [preload] = deferredStylePreloadTags(html);
      const href = tagAttributes(preload).get('href');
      const fallbackTags = noscriptStylesheetTags(html).filter((tag) => tagAttributes(tag).get('href') === href);

      assert.equal(fallbackTags.length, 1, `${href} should have exactly one noscript stylesheet fallback`);
      assert.match(html, /querySelectorAll\('link\[data-wm-deferred-style\]'\)/);
      assert.match(html, /\.rel='stylesheet'/);
      // The activation must recover the full sheet when the preload fails or is
      // ignored -- not only on `load` -- else JS users can be stranded on
      // critical CSS only. Require the error + timeout fallback arms.
      assert.match(html, /addEventListener\('load'/);
      assert.match(html, /addEventListener\('error'/);
      assert.match(html, /setTimeout\(/);
    });

    it(`${label} re-shows responsive nav/hero reveals so unlayered .hidden can't hide them at all widths`, () => {
      // Regression guard for #4603: the inline critical CSS is UNLAYERED and beats
      // the @layer-wrapped Tailwind sheet, so `nav[data-wm-nav] .hidden{display:none}`
      // / `main .hidden{display:none}` permanently hide `hidden lg:flex` desktop nav,
      // `hidden md:flex` /pro nav, `hidden md:block` tablet nav, and `hidden sm:block`
      // unless each breakpoint reveal is ALSO inlined here. The `md:flex` row shipped
      // without its reveal and was display:none at every width until #6983.
      //
      // The nav selectors carry the `[data-wm-nav]` header marker: unscoped, they
      // reached every nav landmark on the page, and the legal footer row added in
      // #6982 pinned itself over the header (see deploy-config.test.mjs).
      const html = builtSrc(relPath);
      const criticalCss = inlineStyleTags(html)
        .filter((tag) => html.indexOf(tag) < html.indexOf(deferredStylePreloadTags(html)[0]))
        .join('\n');

      const nav = 'nav[data-wm-nav]';
      const navHideIdx = criticalCss.indexOf(`${nav} .hidden{display:none}`);
      const mainHideIdx = criticalCss.indexOf('main .hidden{display:none}');
      const sm640Idx = criticalCss.indexOf('@media (min-width:640px){');
      const md768Idx = criticalCss.indexOf('@media (min-width:768px){');
      const lg1024Idx = criticalCss.indexOf('@media (min-width:1024px){');
      const tabletNavRevealIdx = criticalCss.indexOf(`${nav} [class~="md:block"]{display:block}`);
      const proNavRevealIdx = criticalCss.indexOf(`${nav} [class~="md:flex"]{display:flex}`);
      const desktopNavRevealIdx = criticalCss.indexOf(`${nav} [class~="lg:flex"]{display:flex}`);
      const tabletNavHideIdx = criticalCss.indexOf(`${nav} [class~="lg:hidden"]{display:none}`);
      const smBlockRevealIdx = criticalCss.indexOf('main [class~="sm:block"]{display:block}');

      assert.notEqual(navHideIdx, -1, `${relPath} critical CSS should hide plain .hidden nav elements`);
      assert.notEqual(mainHideIdx, -1, `${relPath} critical CSS should hide plain .hidden main elements`);
      assert.notEqual(tabletNavRevealIdx, -1, `${relPath} critical CSS must re-show hidden md:block tablet nav at >=768px`);
      assert.notEqual(proNavRevealIdx, -1, `${relPath} critical CSS must re-show the hidden md:flex /pro nav row at >=768px`);
      assert.notEqual(desktopNavRevealIdx, -1, `${relPath} critical CSS must re-show hidden lg:flex desktop nav at >=1024px`);
      assert.notEqual(tabletNavHideIdx, -1, `${relPath} critical CSS must hide lg:hidden tablet nav at >=1024px`);
      assert.notEqual(smBlockRevealIdx, -1, `${relPath} critical CSS must re-show hidden sm:block at >=640px`);
      // Equal-specificity rules: each reveal must come AFTER its unlayered hide to win the cascade.
      assert.ok(tabletNavRevealIdx > navHideIdx, `${relPath} nav md:block reveal must follow ${nav} .hidden to win the cascade`);
      assert.ok(proNavRevealIdx > navHideIdx, `${relPath} nav md:flex reveal must follow ${nav} .hidden to win the cascade`);
      assert.ok(desktopNavRevealIdx > navHideIdx, `${relPath} nav lg:flex reveal must follow ${nav} .hidden to win the cascade`);
      assert.ok(smBlockRevealIdx > mainHideIdx, `${relPath} main sm:block reveal must follow main .hidden to win the cascade`);
      // Tablet nav appears in the 768–1023px band; the desktop row replaces it at 1024px.
      assert.ok(md768Idx !== -1 && tabletNavRevealIdx > md768Idx && tabletNavRevealIdx < lg1024Idx, `${relPath} nav md:block reveal must be inside the min-width:768px media block`);
      assert.ok(proNavRevealIdx > md768Idx && proNavRevealIdx < lg1024Idx, `${relPath} nav md:flex reveal must be inside the min-width:768px media block`);
      assert.ok(lg1024Idx !== -1 && desktopNavRevealIdx > lg1024Idx, `${relPath} nav lg:flex reveal must be inside the min-width:1024px media block`);
      assert.ok(tabletNavHideIdx > lg1024Idx, `${relPath} nav lg:hidden hide must be inside the min-width:1024px media block`);
      // The sm:block reveal must sit inside the >=640px block (between the 640 and 768 media opens).
      assert.ok(sm640Idx !== -1 && smBlockRevealIdx > sm640Idx && smBlockRevealIdx < md768Idx, `${relPath} sm:block reveal must be inside the min-width:640px media block`);
    });
  }

  it('/pro seeds crawlable pricing copy in #root without a hidden SEO sibling', () => {
    const html = builtSrc('public/pro/index.html');
    const root = crawlerDocumentSnapshot(html).visibleRootMarkup;
    assert.equal([...root.matchAll(/<h1\b/g)].length, 1);
    assert.equal([...stripNoscript(html).matchAll(/<h1\b/g)].length, 1);
    assert.match(root, /How much does World Monitor Pro cost\?/);
    assert.match(root, /\$39\.99/);
    assert.match(html, /World Monitor Pro/);
    assert.doesNotMatch(html, /id="seo-prerender"/);
    assert.doesNotMatch(html, /html\.js #seo-prerender/);
  });

  // The React hero used to be the first thing on /pro to paint at its final
  // size, so its mount emitted the page's LCP entry 1.8-2.4s after FCP. The
  // prerender now ships that hero first, inside the same page structure the
  // crawlable copy lives in (e2e/pro-hero-lcp.spec.ts proves the LCP effect).
  it('/pro prerenders the hero first, with one <h1> and one <main> around the crawlable copy', () => {
    const html = stripNoscript(builtSrc('public/pro/index.html'));
    const root = crawlerDocumentSnapshot(html).visibleRootMarkup;

    const headings = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g)];
    assert.equal(headings.length, 1, 'exactly one <h1>');
    assert.match(
      headings[0][1],
      /^<span class="sr-only">World Monitor Pro — The Geopolitical AI Layer <\/span>.*Noise.*Signal/,
      'the hero <h1> must lead with the curated title, visually hidden, before the visible hero words',
    );
    assert.equal([...root.matchAll(/<main\b/g)].length, 1, 'exactly one <main>');
    assert.equal([...html.matchAll(/<main\b/g)].length, 1, 'exactly one <main> in the page');

    const mainOpen = root.indexOf('<main>');
    const hero = root.indexOf('<section data-wm-hero="pro" class="pt-28');
    const overview = root.indexOf('<section id="pro-overview"');
    const mainClose = root.indexOf('</main>');
    assert.ok(
      mainOpen !== -1 && mainOpen < hero && hero < overview && overview < mainClose,
      'the hero section must precede the curated overview, both inside <main>',
    );
    assert.ok(root.indexOf('<nav data-wm-nav="primary"') < mainOpen, 'the nav precedes <main>');
    assert.doesNotMatch(root, /\/pro\/src\/|\/@fs\//, 'no dev-server asset URL may ship');
  });

  it('/ and /pro ship the same shared critical CSS, then only their own hero mirrors', () => {
    const proCritical = criticalStyleText(builtSrc('public/pro/index.html'));
    const welcomeCritical = criticalStyleText(builtSrc('public/pro/welcome.html'));
    // The welcome hero block opens with its section rule (prerender.mjs
    // WELCOME_HERO_CRITICAL_CSS); everything before it is the shared block.
    const welcomeHeroAt = welcomeCritical.indexOf('main>section[data-wm-hero]{');
    assert.ok(welcomeHeroAt > 0, '/ must ship its own hero mirrors after the shared block');
    const shared = welcomeCritical.slice(0, welcomeHeroAt);
    assert.ok(proCritical.startsWith(shared), '/pro must ship the shared block unchanged, then its own');
    const proOnly = proCritical.slice(shared.length);
    const welcomeOnly = welcomeCritical.slice(shared.length);
    assert.match(proOnly, /\.sr-only\{/, '/pro must mirror the hero h1 sr-only lead');
    assert.match(proOnly, /main>section\[data-wm-hero=pro\]>div:first-child\{/, '/pro keeps its hero wash geometry');
    assert.ok(!welcomeCritical.includes(proOnly), 'the /pro block must not reach /');
    assert.ok(!proCritical.includes(welcomeOnly), 'the / hero block must not reach /pro');
    // A blanket `main p` rule is unlayered, so it would override every
    // paragraph's own margin and max-width on / for the life of the page.
    assert.doesNotMatch(welcomeCritical, /(^|[}])main p\{/, '/ must not ship a blanket main p rule');
    // Same on /pro: the hero mirrors must stay in the hero, or they restyle the
    // pricing strip and card notes (a 24px margin and 42rem cap on each p).
    assert.doesNotMatch(proCritical, /(^|[{}])main (p|h1)\{/, '/pro must not ship a blanket main p or main h1 rule');
  });

  it('/ welcome ships its real, user-visible SSR app without a hidden sibling', () => {
    const html = builtSrc('public/pro/welcome.html');
    assert.match(html, /data-wm-prerendered="welcome"/);
    assert.doesNotMatch(html, /id="seo-prerender"/);
    assert.doesNotMatch(html, /html\.js #seo-prerender/);
    assert.match(html, /<h1\b/);
    assert.match(html, /fetchPriority="high"/);
  });

  // The reset's `a{color:inherit}` used to sit unlayered, and unlayered CSS
  // outranks every @layer. Tailwind v4 emits utilities into @layer utilities,
  // so `text-wm-bg` lost to the reset on every anchor and the nav's "Upgrade
  // to Pro" CTA painted #f3f4f6 on #4ade80 — 1.58:1 where 4.5:1 is required.
  describe('critical-CSS reset loses to Tailwind utilities (cascade layers)', () => {
    for (const { relPath, label } of PRO_PAGES) {
      it(`${label} declares the Tailwind layer order before any rule`, () => {
        const critical = criticalStyleText(builtSrc(relPath));
        const order = critical.match(/@layer\s+([a-z,\s]+);/);
        assert.ok(order, 'critical CSS must declare a cascade-layer order');
        assert.deepEqual(
          order[1].split(',').map((name) => name.trim()),
          ['properties', 'theme', 'base', 'components', 'utilities'],
          'layer order must match the order Tailwind emits in the external sheet',
        );
        assert.ok(
          order.index < critical.indexOf('{'),
          'the layer statement must precede every rule so later @layer blocks slot into it',
        );
      });

      it(`${label} keeps the anchor reset inside @layer base`, () => {
        const critical = criticalStyleText(builtSrc(relPath));
        const base = layerBlock(critical, 'base');
        assert.ok(base, 'critical CSS must ship an @layer base block');
        assert.match(base.body, /a\{color:inherit/, 'the anchor reset belongs in @layer base');
        // Outside the base block there must be no unlayered bare-`a` colour
        // rule left to outrank the utilities again.
        assert.equal(
          hasBareAnchorColorRule(critical.replace(base.whole, '')),
          false,
          'no unlayered bare-anchor colour rule may survive',
        );
      });

      it(`${label} mirrors text-wm-bg for the nav, not just main`, () => {
        const critical = criticalStyleText(builtSrc(relPath));
        assert.match(
          critical,
          /nav\[data-wm-nav\][^{]*\[class~=text-wm-bg\]\{color:#050505\}/,
          'the nav CTA needs the dark-on-green colour during the pre-stylesheet window',
        );
      });
    }
  });
});
