/**
 * Regression guard for the accessibility fixes in issue #4373:
 *   - aria-required-children: the "+" add button must NOT be a child of the
 *     role="tablist" element (PanelTabBar).
 *   - color-contrast: footer copyright, DEFCON badge, and live/webcam "active"
 *     pills must clear WCAG AA 4.5:1.
 *   - select-name: #regionSelect and .cascade-select must carry aria-labels.
 *   - bypass: a <main> landmark and a skip link must exist.
 *   - target-size: map time-range buttons and the layer-help "?" button must
 *     present a >=48x48 hit area.
 *
 * These are source-invariant assertions (the components render via
 * createElement / inline HTML strings with no DOM in the Node test runner,
 * the same shape as notifications-settings-ui-invariants.test.mjs) plus real
 * WCAG contrast math computed from the actual source values, so the contrast
 * guards fail if someone regresses a color rather than just a string.
 *
 * Run: node --test tests/a11y-issue-4373-invariants.test.mjs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (...p) => readFileSync(resolve(__dirname, '..', ...p), 'utf-8');

// panels.css holds the shared primitives (.panel-filter--live for the Live
// News and Webcams active pills); main.css @imports it.
const css = read('src', 'styles', 'main.css') + '\n' + read('src', 'styles', 'panels.css');
const tabBar = read('src', 'components', 'PanelTabBar.ts');
const pizzint = read('src', 'components', 'PizzIntIndicator.ts');
const panelLayout = read('src', 'app', 'panel-layout.ts');
const cascadePanel = read('src', 'components', 'CascadePanel.ts');
const deckglMap = read('src', 'components', 'DeckGLMap.ts');

// --- WCAG contrast helpers -------------------------------------------------

function hexToRgb(hex) {
  const m = hex.replace('#', '').trim();
  const full = m.length === 3 ? m.split('').map((c) => c + c).join('') : m;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a, b) {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

// Extract a `--token: #value;` from the :root block of main.css.
function cssToken(name) {
  const m = css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{3,8})`));
  assert.ok(m, `--${name} token must be defined in main.css`);
  return m[1];
}

// Self-check the contrast math against the issue's reported figures.
describe('WCAG contrast helper sanity', () => {
  it('reproduces the issue figures (within rounding)', () => {
    assert.ok(Math.abs(contrastRatio('#5a5a5a', '#141414') - 2.67) < 0.1);
    assert.ok(Math.abs(contrastRatio('#ffffff', '#2d8a6e') - 4.22) < 0.1);
    assert.ok(Math.abs(contrastRatio('#ffffff', '#ff4444') - 3.41) < 0.1);
  });
});

// --- 1. tablist child role (aria-required-children) ------------------------

describe('PanelTabBar — add button is not a tablist child', () => {
  it('role="tablist" lives on the inner tablist element, not the bar', () => {
    assert.match(tabBar, /tablistEl\.setAttribute\('role',\s*'tablist'\)/);
    assert.doesNotMatch(
      tabBar,
      /this\.element\.setAttribute\('role',\s*'tablist'\)/,
      'the bar (this.element) must not be the tablist — the add button is its child',
    );
  });

  it('the add button is a sibling of the tablist in the bar', () => {
    // render() appends tabs to the tablist and re-parents [tablist, addBtn, …]
    // onto the bar, so the tablist owns only role="tab" children. Trailing
    // siblings (the tab-cap live region) are fine — what must never happen is
    // the add button landing inside the tablist.
    assert.match(tabBar, /this\.tablistEl\.appendChild\(this\.renderTab\(/);
    assert.match(tabBar, /this\.element\.replaceChildren\(this\.tablistEl,\s*addBtn\s*[,)]/);
  });
});

// --- 2. select-name --------------------------------------------------------

describe('select-name — #regionSelect is labelled', () => {
  it('regionSelect carries an aria-label', () => {
    const line = panelLayout
      .split('\n')
      .find((l) => l.includes('id="regionSelect"'));
    assert.ok(line, '#regionSelect must exist');
    assert.match(line, /aria-label=/, '#regionSelect must have an aria-label');
  });

  it('cascade-select carries an aria-label', () => {
    const line = cascadePanel
      .split('\n')
      .find((l) => /class="[^"]*\bcascade-select\b/.test(l));
    assert.ok(line, '.cascade-select must exist');
    assert.match(line, /aria-label=/, '.cascade-select must have an aria-label');
  });
});

// --- 3. bypass: <main> landmark + skip link --------------------------------

describe('bypass — landmark and skip link', () => {
  it('renders a <main id="main"> landmark wrapping the dashboard content', () => {
    assert.match(panelLayout, /<main id="main"[^>]*class="main-content/);
    assert.match(panelLayout, /<\/main>/);
  });

  it('renders a skip link targeting #main as the first focusable element', () => {
    assert.match(panelLayout, /<a href="#main" class="skip-link">/);
    const skipIdx = panelLayout.indexOf('class="skip-link"');
    const headerIdx = panelLayout.indexOf('class="header"');
    assert.ok(skipIdx > 0 && headerIdx > 0 && skipIdx < headerIdx,
      'skip link must appear before the header in source order');
  });

  it('defines visually-hidden-until-focus skip-link CSS', () => {
    assert.match(css, /\.skip-link\s*\{[^}]*position:\s*fixed/);
    assert.match(css, /\.skip-link:focus[^{]*\{[^}]*transform:\s*translateY\(0\)/);
  });

  it('wires a skip-link click handler that focuses <main> (native fragment focus is unreliable)', () => {
    const handlerIdx = panelLayout.indexOf("querySelector('.skip-link')?.addEventListener('click'");
    assert.ok(handlerIdx > 0, 'skip-link click handler must be wired in renderLayout');
    // The handler must move focus to #main.
    const after = panelLayout.slice(handlerIdx, handlerIdx + 320);
    assert.match(after, /getElementById\('main'\)/);
    assert.match(after, /\.focus\(\)/);
  });
});

// --- 4. footer copyright contrast ------------------------------------------

describe('color-contrast — footer copyright', () => {
  it('.site-footer-copy no longer fades --text-dim below AA', () => {
    const block = css.match(/\.site-footer-copy\s*\{([^}]*)\}/);
    assert.ok(block, '.site-footer-copy rule must exist');
    const body = block[1].replace(/\/\*[\s\S]*?\*\//g, ''); // drop comments
    assert.doesNotMatch(body, /opacity:/,
      'the opacity fade dropped contrast to 2.67:1 — it must be gone');
    const fg = cssToken('text-dim');
    const bg = cssToken('surface');
    assert.ok(contrastRatio(fg, bg) >= 4.5,
      `footer copy ${fg} on ${bg} must clear 4.5:1`);
  });

  it('.site-footer-copy also clears AA in light theme', () => {
    // cssToken() returns the first (dark/:root) value, so the light theme is
    // unguarded otherwise — and #6b6b6b on #fff is only ~4.84:1, close enough
    // that a token tweak could silently regress it.
    const lightBlock = [...css.matchAll(/\[data-theme="light"\][^{]*\{([^}]*)\}/g)]
      .map((m) => m[1])
      .find((b) => /--text-dim:/.test(b) && /--surface:/.test(b));
    assert.ok(lightBlock, 'light theme token block must define --text-dim and --surface');
    const lightToken = (name) => {
      const m = lightBlock.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{3,8})`));
      assert.ok(m, `light theme --${name} must be a hex value`);
      return m[1];
    };
    const fg = lightToken('text-dim');
    const bg = lightToken('surface');
    assert.ok(contrastRatio(fg, bg) >= 4.5,
      `light-theme footer copy ${fg} on ${bg} must clear 4.5:1`);
  });
});

// --- 5. DEFCON badge contrast ----------------------------------------------

describe('color-contrast — DEFCON badge', () => {
  it('badge text is black, which clears AA on every DEFCON hue', () => {
    assert.match(pizzint, /defconEl\.style\.color\s*=\s*'#000'/);
    assert.doesNotMatch(pizzint, /defconEl\.style\.color\s*=\s*[^\n]*'#fff'/,
      'white text failed on DEFCON 4 (blue) and 5 (green)');
    const colors = pizzint.match(/DEFCON_COLORS[^}]*}/)[0];
    for (const hex of colors.match(/#[0-9a-fA-F]{6}/g)) {
      assert.ok(contrastRatio('#000000', hex) >= 4.5,
        `black on DEFCON color ${hex} must clear 4.5:1`);
    }
  });
});

// --- 6. live / webcam "active" pill contrast -------------------------------

describe('color-contrast — live/webcam active pills', () => {
  it('--red-strong clears AA with white text', () => {
    const red = cssToken('red-strong');
    assert.ok(contrastRatio('#ffffff', red) >= 4.5,
      `white on ${red} must clear 4.5:1`);
  });

  it('the known active/critical pills use --red-strong, not the failing --red', () => {
    for (const sel of [
      // Live News channel and Webcams region/view buttons share this modifier.
      '.panel-filter--live.active',
      '.webcam-feed-btn.active',
      // .focal-point-urgency.critical left this list in design-language batch 6:
      // it is a tinted badge now (tone text on a --tint fill), not white on red.
      // hover state: the base rule sets white text, this swaps to a red bg
      '.webcam-preview-play:hover',
    ]) {
      const block = css.match(
        new RegExp(`${sel.replace(/[.]/g, '\\.')}\\s*\\{([^}]*)\\}`),
      );
      assert.ok(block, `${sel} rule must exist`);
      assert.match(block[1], /background:\s*var\(--red-strong\)/,
        `${sel} must use --red-strong`);
    }
  });

  it('Live News and Webcams buttons carry the red-strong live modifier', () => {
    const live = read('src', 'components', 'LiveNewsPanel.ts');
    const cams = read('src', 'components', 'LiveWebcamsPanel.ts');
    assert.match(live, /live-channel-btn panel-filter panel-filter--live/);
    for (const cls of ['webcam-region-btn', 'webcam-view-btn']) {
      assert.match(cams, new RegExp(`${cls} panel-filter panel-filter--live`));
    }
  });

  it('NO rule pairs white text with the failing 3.4:1 var(--red) background', () => {
    // Comprehensive sweep: any rule whose own body sets both a white-ish
    // foreground and `background: var(--red)` is a 3.41:1 color-contrast fail.
    // Every such pill must move to --red-strong (≈5:1).
    const offenders = [];
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const body = m[2].replace(/\/\*[\s\S]*?\*\//g, '');
      const whiteText =
        /color:\s*(white|#fff(f{0,3})?)\b/i.test(body) ||
        /color:\s*rgb\(\s*255\s*,\s*255\s*,\s*255\s*\)/i.test(body);
      const redBg = /background(-color)?:\s*var\(--red\)\s*;/.test(body);
      if (whiteText && redBg) offenders.push(m[1].trim().slice(0, 60));
    }
    assert.deepEqual(offenders, [],
      `white-on-var(--red) (3.41:1) rules must use --red-strong: ${offenders.join(' | ')}`);
  });
});

// --- 7. tap target sizes ----------------------------------------------------

describe('target-size — small map controls', () => {
  it('time-range buttons present a >=48px hit area', () => {
    const block = css.match(/\.deckgl-time-slider \.time-btn\s*\{([^}]*)\}/);
    assert.ok(block, '.deckgl-time-slider .time-btn rule must exist');
    assert.match(block[1], /min-height:\s*48px/);
    assert.match(block[1], /min-width:\s*48px/);
  });

  it('layer-help circle paints behind the "i" glyph, not over it', () => {
    // The visible circle is an absolutely positioned ::before with an opaque
    // background. Positioned boxes paint above in-flow text, so without a
    // negative z-index inside an isolated button the glyph is hidden and the
    // button renders as an empty circle.
    const btn = css.match(/\.layer-help-btn\s*\{([^}]*)\}/);
    assert.ok(btn, '.layer-help-btn rule must exist');
    assert.match(btn[1], /isolation:\s*isolate/);
    const circle = css.match(/\.layer-help-btn::before\s*\{([^}]*)\}/);
    assert.ok(circle, '.layer-help-btn::before rule must exist');
    assert.match(circle[1], /z-index:\s*-1/);
    const deckglLine = deckglMap.split('\n').find((l) => l.includes('class="layer-help-btn"'));
    assert.match(deckglLine, />i<\/button>/, 'DeckGL layer guide button shows an "i" glyph');
  });

  it('layer-help button is 48x48', () => {
    const block = css.match(/\.layer-help-btn\s*\{([^}]*)\}/);
    assert.ok(block, '.layer-help-btn rule must exist');
    assert.match(block[1], /width:\s*48px/);
    assert.match(block[1], /height:\s*48px/);
    const line = deckglMap
      .split('\n')
      .find((l) => l.includes('class="layer-help-btn"'));
    assert.ok(line, 'DeckGL layer help button must exist');
    assert.ok(line.includes('aria-label='),
      'DeckGL layer help button must expose an accessible name');
  });
});

// settings-main.ts boots the desktop settings window on import (module-level
// `void initSettingsWindow()` behind the Tauri bridge and local sidecar), so
// the traffic-log table has no runtime harness; its markup is checked here.
describe('settings traffic-log headers are scoped (#7023)', () => {
  it('diag-table thead headers include scope="col"', () => {
    assert.match(
      read('src', 'settings-main.ts'),
      /<table class="diag-table"><thead><tr>(?:<th scope="col">[^<]*<\/th>){5}<\/tr><\/thead>/,
    );
  });
});

describe('focal-point critical badge contrast (design-language batch 6)', () => {
  // The critical badge is tone text on a --tint fill, and in Focal Points it sits
  // inside a .focal-point.critical card, whose own fill (a red tint until batch 8, the
  // neutral --overlay-subtle since) changes that background. Composite both over
  // --surface and check the dark-theme text the badge draws there.
  const rgb = (hex) => hexToRgb(hex);
  const over = (top, alpha, under) => top.map((c, i) => c * alpha + under[i] * (1 - alpha));
  const lum = (c) => {
    const [r, g, b] = c.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const rule = (sel) => {
    const all = [...css.matchAll(new RegExp(`(?:^|\\n|\\})\\s*${sel.replace(/[.]/g, '\\.')}\\s*\\{([^}]*)\\}`, 'g'))];
    return all.length ? all[all.length - 1][1] : null;
  };
  /** A badge colour as written, resolved for the dark theme (where --*-text is `initial`). */
  const resolve = (value, critical) => {
    const v = value.trim().replace(/^var\(--semantic-critical-text,\s*([\s\S]*)\)$/, '$1').trim();
    if (v === 'var(--semantic-critical)') return critical;
    const mix = /^color-mix\(in srgb, var\(--semantic-critical\) (\d+)%, white\)$/.exec(v);
    if (mix) return over(critical, Number(mix[1]) / 100, [255, 255, 255]);
    throw new Error(`unresolved badge colour: ${value}`);
  };

  it('clears 4.5:1 inside a critical focal point', () => {
    const critical = rgb(cssToken('semantic-critical'));
    const tint = Number(/--tint:\s*(\d+)%/.exec(css)[1]) / 100;
    // The critical card's own fill, else the base card's; a var() is read from the dark :root.
    const fill = [rule('.focal-point.critical'), rule('.focal-point')]
      .map((body) => body && /(?:^|;)\s*background:\s*([^;]+);/.exec(body)?.[1].trim())
      .find(Boolean);
    assert.ok(fill, '.focal-point sets a background');
    const token = /^var\(--([\w-]+)\)$/.exec(fill);
    const value = token ? new RegExp(`--${token[1]}:\\s*([^;]+);`).exec(css)?.[1] : fill;
    const card = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(value?.trim() ?? '');
    assert.ok(card, `focal-point fill resolves to rgba (got ${fill})`);
    const behind = over(card.slice(1, 4).map(Number), Number(card[4]), rgb(cssToken('surface')));
    const bg = over(critical, tint, behind);
    const own = rule('.focal-point.critical .focal-point-urgency.critical') ?? rule('.focal-point-urgency.critical');
    const text = resolve(/(?:^|;)\s*color:\s*([^;]+);/.exec(own)[1], critical);
    const r = ratio(text, bg);
    assert.ok(r >= 4.5, `critical badge text is ${r.toFixed(2)}:1 on its focal-point background`);
  });

  it('clears 4.5:1 for the supply-chain projected score on an expanded card', () => {
    // The projected score is a critical badge tone inside .trade-restriction-card.expanded,
    // whose --overlay-medium fill lightens the background under the badge's --tint.
    const critical = rgb(cssToken('semantic-critical'));
    const tint = Number(/--tint:\s*(\d+)%/.exec(css)[1]) / 100;
    const expanded = /background:\s*var\(--([\w-]+)\)/.exec(rule('.trade-restriction-card.expanded'))?.[1];
    const card = /rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/.exec(new RegExp(`--${expanded}:\\s*([^;]+);`).exec(css)?.[1] ?? '');
    assert.ok(card, `.trade-restriction-card.expanded fill resolves to rgba (got ${expanded})`);
    const bg = over(critical, tint, over(card.slice(1, 4).map(Number), Number(card[4]), rgb(cssToken('surface'))));
    const style = /class="trade-badge trade-badge--projected" style="([^"]*)"/.exec(read('src', 'components', 'SupplyChainPanel.ts'))?.[1];
    assert.ok(style, 'SupplyChainPanel renders the projected score badge');
    const text = resolve(/(?:^|;)\s*color:\s*([^;]+);/.exec(style)[1], critical);
    const r = ratio(text, bg);
    assert.ok(r >= 4.5, `projected score text is ${r.toFixed(2)}:1 on an expanded restriction card`);
  });

  it('clears 4.5:1 for critical badges on --overlay-subtle rows', () => {
    // Cross-source signals, correlation cards and chokepoint chips fill with --overlay-subtle
    // (batch 8); a critical badge's --tint sits on top of that.
    const critical = rgb(cssToken('semantic-critical'));
    const tint = Number(/--tint:\s*(\d+)%/.exec(css)[1]) / 100;
    const subtle = /rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/.exec(/--overlay-subtle:\s*([^;]+);/.exec(css)[1]);
    const bg = over(critical, tint, over(subtle.slice(1, 4).map(Number), Number(subtle[4]), rgb(cssToken('surface'))));
    const badges = [
      ['CrossSourceSignalsPanel.ts', /CROSS_SOURCE_SIGNAL_SEVERITY_CRITICAL: '[^']*?color:([^;']+);/],
      ['ChokepointStripPanel.ts', /\.cp-chip-warn \{[^}]*?color:([^;]+);/],
      ['CorrelationPanel.ts', /critical: scoreBadgeTone\('semantic-critical', '([^']+)'\)/],
    ];
    for (const [file, re] of badges) {
      const value = re.exec(read('src', 'components', file))?.[1];
      assert.ok(value, `${file} sets a critical badge colour`);
      const r = ratio(resolve(value.startsWith('var(') ? value : `var(--semantic-critical-text, ${value})`, critical), bg);
      assert.ok(r >= 4.5, `${file} critical badge text is ${r.toFixed(2)}:1 on a subtle row`);
    }
  });
});

describe('text on overlay fills (design-language batch 11)', () => {
  // A rule that fills with an --overlay-* token and sets a text token draws that text
  // on the overlay composited over --surface. In the dark theme the overlays lighten
  // the surface, so a dim text token can drop under 4.5:1.
  const sheets = ['main.css', 'panels.css', 'supply-chain-panel.css'].map((f) => read('src', 'styles', f)).join('\n');
  // Dark tokens: the :root blocks before the first light-theme block.
  const darkRoot = css.slice(0, css.indexOf('[data-theme="light"] {'));
  /** A dark token's value, following `var(--alias)` chains such as --text-primary: var(--text). */
  const token = (name) => {
    const v = new RegExp(`--${name}:\\s*([^;]+);`).exec(darkRoot)?.[1].trim();
    const alias = /^var\(--([\w-]+)\)$/.exec(v ?? '');
    return alias ? token(alias[1]) : v;
  };
  const rgbaOf = (v) => /rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/.exec(v);
  const lum = (c) => 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]);
  const ch = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

  it('clears 4.5:1 wherever text tokens sit on an overlay fill', () => {
    const surface = hexToRgb(token('surface'));
    const failures = [];
    for (const m of sheets.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      const fill = /(?:^|;)\s*background(?:-color)?:\s*var\(--(overlay-[\w-]+)\)\s*(?:;|$)/.exec(m[2])?.[1];
      const text = /(?:^|;)\s*color:\s*var\(--(text-[\w-]+)\)\s*(?:;|$)/.exec(m[2])?.[1];
      if (!fill || !text || /\[data-theme|:root/.test(m[1])) continue;
      const o = rgbaOf(token(fill));
      const bg = o.slice(1, 4).map(Number).map((c, i) => c * Number(o[4]) + surface[i] * (1 - Number(o[4])));
      const r = ratio(hexToRgb(token(text)), bg);
      if (!(r >= 4.5)) failures.push(`${m[1].trim()}: --${text} on --${fill} is ${r.toFixed(2)}:1`);
    }
    assert.deepEqual(failures, []);
  });
});

describe('tone text on its own tint (design-language batch 11)', () => {
  // A tone badge draws `var(--x-text, <dark colour>)` on a tint of a tone token. Composite the
  // tint over what sits under it and check the dark theme, where every --*-text is `initial`
  // and the fallback shows. Most badges sit on the panel (--surface); posture chips sit in the
  // .posture-compact row, so they are checked on --overlay-light over --surface (the darker case).
  const sheets = ['main.css', 'panels.css', 'supply-chain-panel.css'].map((f) => read('src', 'styles', f)).join('\n');
  // Dark tokens: the :root blocks before the first light-theme block.
  const darkRoot = css.slice(0, css.indexOf('[data-theme="light"] {'));
  /** A dark token's value, following `var(--alias)` chains such as --text-primary: var(--text). */
  const token = (name) => {
    const v = new RegExp(`--${name}:\\s*([^;]+);`).exec(darkRoot)?.[1].trim();
    const alias = /^var\(--([\w-]+)\)$/.exec(v ?? '');
    return alias ? token(alias[1]) : v;
  };
  const ch = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  const lum = (c) => 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]);
  const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  const over = (top, alpha, under) => top.map((c, i) => c * alpha + under[i] * (1 - alpha));
  const pct = (name) => Number(/([\d.]+)%/.exec(token(name))[1]) / 100;
  /** A text colour in the dark theme: `var(--x-text, y)` shows y; `color-mix(in srgb, var(--t) N%, white)` lightens. */
  const darkText = (v) => {
    v = v.trim();
    const textVar = /^var\(--[\w-]+-text,\s*([\s\S]+)\)$/.exec(v);
    if (textVar) return darkText(textVar[1]);
    const plain = /^var\(--([\w-]+)\)$/.exec(v);
    if (plain) return hexToRgb(token(plain[1]));
    const mix = /^color-mix\(in srgb, var\(--([\w-]+)\) (\d+)%, white\)$/.exec(v);
    if (mix) return over(hexToRgb(token(mix[1])), Number(mix[2]) / 100, [255, 255, 255]);
    return null;
  };
  const FAMILY = /\.(?:posture-|cp-|ecp-|sc-|trade-|radiation-|sanctions-pill|insight-badge|conviction-|gb-|fao-|signal-chip|health-label|badge-bull|badge-bear)/;

  it('clears 4.5:1 for tinted tone badges on the panel and in rows', () => {
    const light = /rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/.exec(token('overlay-light'));
    const surface = hexToRgb(token('surface'));
    const row = over(light.slice(1, 4).map(Number), Number(light[4]), surface);
    const ON_ROW = /\.posture-chip/;
    const failures = [];
    for (const m of sheets.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      if (!FAMILY.test(m[1])) continue;
      const fill = /(?:^|;)\s*background:\s*color-mix\(in srgb, var\(--([\w-]+)\) var\(--(tint(?:-weak)?)\), transparent\)/.exec(m[2]);
      const colour = /(?:^|;)\s*color:\s*([^;]+)/.exec(m[2])?.[1];
      if (!fill || !colour) continue;
      const text = darkText(colour);
      if (!text) continue;
      const bg = over(hexToRgb(token(fill[1])), pct(fill[2]), ON_ROW.test(m[1]) ? row : surface);
      const r = ratio(text, bg);
      if (!(r >= 4.5)) failures.push(`${m[1].trim()}: ${r.toFixed(2)}:1`);
    }
    assert.deepEqual(failures, []);
  });
});
