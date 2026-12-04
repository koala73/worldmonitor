/**
 * Panel colours are theme tokens (panel design language, batch 3).
 *
 * These panels painted with a flat-UI palette (#e74c3c, #2ecc71, #e67e22 …)
 * written into TypeScript, so they looked the same in light and dark. Every
 * colour in them is now a token, or a `color-mix()` of a token at one of the
 * three tint strengths:
 *
 * 1. No hex, rgb(), rgba(), hsl() literal, except the listed exceptions.
 * 2. Every `var(--x)` names a custom property a stylesheet defines, or one the
 *    file sets itself, or carries a fallback; a typo would render as nothing.
 * 3. SVG colours go in `style="fill:…"`, not a presentation attribute: an
 *    attribute value is a CSS value with the lowest precedence, and keeping
 *    every colour in `style` gives one place to read and override it.
 * 4. No hex-alpha suffix on an interpolated colour (`${color}22`): the colour
 *    is a `var()` now, and the suffix would make it invalid.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const ROOT = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, ROOT), 'utf8');

const FILES = [
  'src/components/AAIISentimentPanel.ts',
  'src/components/AirlineIntelPanel.ts',
  'src/components/ChokepointStripPanel.ts',
  'src/components/CorrelationPanel.ts',
  'src/components/CotPositioningPanel.ts',
  'src/components/CrossSourceSignalsPanel.ts',
  'src/components/DailyMarketBriefPanel.ts',
  'src/components/DeductionPanel.ts',
  'src/components/DiseaseOutbreaksPanel.ts',
  'src/components/EarningsCalendarPanel.ts',
  'src/components/EconomicCalendarPanel.ts',
  'src/components/EconomicPanel.ts',
  'src/components/EnergyDisruptionsPanel.ts',
  'src/components/EnergyRiskOverviewPanel.ts',
  'src/components/FaoFoodPriceIndexPanel.ts',
  'src/components/FearGreedPanel.ts',
  'src/components/ForecastPanel.ts',
  'src/components/FSIPanel.ts',
  'src/components/FuelShortagePanel.ts',
  'src/components/GoldIntelligencePanel.ts',
  'src/components/HormuzPanel.ts',
  'src/components/InternetDisruptionsPanel.ts',
  'src/components/InvestmentsPanel.ts',
  'src/components/MacroSignalsPanel.ts',
  'src/components/MarketBreadthPanel.ts',
  'src/components/MarketPanel.ts',
  'src/components/MaterialEventsPanel.ts',
  'src/components/MilitaryCorrelationPanel.ts',
  'src/components/NewsMarketCorrelationPanel.ts',
  'src/components/OilInventoriesPanel.ts',
  'src/components/PipelineStatusPanel.ts',
  'src/components/PositioningPanel.ts',
  'src/components/regional-intelligence-board-utils.ts',
  'src/components/SocialVelocityPanel.ts',
  'src/components/StockAnalysisPanel.ts',
  'src/components/StockBacktestPanel.ts',
  'src/components/StorageFacilityMapPanel.ts',
  'src/components/SupplyChainPanel.ts',
  'src/components/TechReadinessPanel.ts',
  'src/components/threat-timeline-utils.ts',
  'src/components/ThreatTimelinePanel.ts',
  'src/components/TradePolicyPanel.ts',
  'src/components/WatchlistEditor.ts',
  'src/components/WsbTickerScannerPanel.ts',
  'src/components/YieldCurvePanel.ts',
  'src/embed/panels/fear-greed.ts',
  'src/services/supply-chain/chokepoint-status-color.ts',
  'src/utils/attribution-footer.ts',
];

/** Literals kept on purpose: no token carries these hues, or the text sits on a solid fill. */
const ALLOWED = {
  'src/components/ForecastPanel.ts': { '#bc8cff': 'political and cyber category colour; no purple token' },
  'src/components/EconomicPanel.ts': { '#8e44ad': 'top step of the stress scale; no purple token' },
  'src/components/YieldCurvePanel.ts': { '#9b59b6': 'EURIBOR 6M chart series' },
  'src/components/HormuzPanel.ts': { '#1abc9c': 'chart series', '#9b59b6': 'chart series' },
  'src/components/InternetDisruptionsPanel.ts': { '#b400ff': 'DDoS protocol bar series' },
  'src/components/FaoFoodPriceIndexPanel.ts': {
    '#f5a623': 'food category chart series', '#7ed321': 'food category chart series', '#e86c6c': 'food category chart series',
    '#74c8e8': 'food category chart series', '#b57ce8': 'food category chart series', '#f0c36a': 'food category chart series',
  },
  'src/components/InvestmentsPanel.ts': { '#a78bfa': 'rumoured status dot; no purple token' },
  'src/components/MacroSignalsPanel.ts': { '#ab47bc': 'QQQ sparkline series' },
};

/** Drop comments and HTML entities (`&#9888;`), which look like hex. */
function code(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
    .replace(/&#x?[0-9a-fA-F]+;/g, '');
}

const LITERAL = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b|\b(?:rgba?|hsla?)\([^)]*\)/g;

function literals(source) {
  const text = code(source);
  return [...text.matchAll(LITERAL)]
    // An all-digit #1234 right after "(" is an issue reference such as (#5300), not a colour.
    .filter((m) => !(/^#\d{4}$/.test(m[0]) && text[m.index - 1] === '('))
    .map((m) => m[0]);
}

function definedProperties() {
  const names = new Set();
  const dir = new URL('src/styles/', ROOT);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.css'))) {
    for (const m of readFileSync(new URL(file, dir), 'utf8').matchAll(/(--[\w-]+)\s*:/g)) names.add(m[1]);
  }
  return names;
}

describe('panel colours are theme tokens', () => {
  it('recognises every hex length and leaves issue references alone', () => {
    const src = "a{color:#fff;background:#fff8;fill:#0f08;stroke:#0008;border-color:#ffffff;outline-color:#ffffff80} t('x (#5300)')";
    assert.deepEqual(literals(src), ['#fff', '#fff8', '#0f08', '#0008', '#ffffff', '#ffffff80']);
  });

  it('has no colour literal outside the listed exceptions', () => {
    const found = [];
    for (const file of FILES) {
      const allowed = ALLOWED[file] ?? {};
      for (const lit of literals(read(file))) {
        if (!(lit.toLowerCase() in allowed)) found.push(`${file}: ${lit}`);
      }
    }
    assert.deepEqual(found, []);
  });

  it('lists only exceptions that are still in use', () => {
    const stale = [];
    for (const [file, allowed] of Object.entries(ALLOWED)) {
      const used = new Set(literals(read(file)).map((l) => l.toLowerCase()));
      for (const lit of Object.keys(allowed)) if (!used.has(lit)) stale.push(`${file}: ${lit}`);
    }
    assert.deepEqual(stale, []);
  });

  it('names only custom properties that exist', () => {
    const defined = definedProperties();
    const missing = [];
    for (const file of FILES) {
      const source = code(read(file));
      // Properties the file sets itself, inline or in its injected styles.
      const own = new Set([...source.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
      // A template like var(--semantic-${tone}) resolves at runtime; check its fixed prefix exists.
      for (const m of source.matchAll(/var\((--[\w-]+)(\$\{)?([^)]*)\)?/g)) {
        const [, name, templated, rest] = m;
        if (templated) {
          if (![...defined].some((d) => d.startsWith(name))) missing.push(`${file}: ${name}\${…}`);
          continue;
        }
        if (defined.has(name) || own.has(name) || rest.trimStart().startsWith(',')) continue;
        missing.push(`${file}: ${name}`);
      }
    }
    assert.deepEqual(missing, []);
  });

  it('keeps var() and color-mix() out of SVG presentation attributes', () => {
    const found = [];
    for (const file of FILES) {
      for (const m of code(read(file)).matchAll(/\b(?:fill|stroke|stop-color)="[^"]*(?:var\(|color-mix\(|\$\{)[^"]*"/g)) {
        found.push(`${file}: ${m[0]}`);
      }
    }
    assert.deepEqual(found, []);
  });

  it('maps a severity token to its darker light-theme text variant', async () => {
    const { semanticText } = await import('../src/utils/theme-colors.ts');
    assert.equal(semanticText('var(--semantic-critical)'), 'var(--semantic-critical-text, var(--semantic-critical))');
    assert.equal(semanticText('var(--semantic-normal)'), 'var(--semantic-normal-text, var(--semantic-normal))');
    // The plain tone tokens have light-theme text variants too (--green is 3.3:1 as text on white).
    assert.equal(semanticText('var(--green)'), 'var(--green-text, var(--green))');
    assert.equal(semanticText('var(--red)'), 'var(--red-text, var(--red))');
    assert.equal(semanticText('var(--yellow)'), 'var(--yellow-text, var(--yellow))');
    // Anything else passes through: neutral tokens, text forms, series literals.
    for (const v of ['var(--text-dim)', 'var(--semantic-critical-text, var(--semantic-critical))', '#bc8cff']) {
      assert.equal(semanticText(v), v);
    }
  });

  it('colours text with the -text variant, not the fill token', () => {
    // A severity fill token (#ff4444 critical) is under 4.5:1 as text on a light panel;
    // the -text variants are darker in light theme and fall back to the fill in dark.
    const found = [];
    for (const file of FILES) {
      const source = code(read(file));
      for (const m of source.matchAll(/(?<![\w-])color:\s*(var\(--semantic-[a-z]+\))/g)) found.push(`${file}: ${m[0]}`);
      for (const m of source.matchAll(/(?<![\w-])color:\s*\$\{(?!(?:escapeHtml\()?semanticText\()([^}]{0,60})/g)) found.push(`${file}: color:\${${m[1]}`);
      // SVG <text> is coloured by fill, so the same rule applies to it.
      for (const m of source.matchAll(/<text\b[^>]*?fill:\s*(?:var\(--semantic-[a-z]+\)|\$\{(?!semanticText\()[^}]{0,60})/g)) found.push(`${file}: ${m[0].slice(-60)}`);
    }
    assert.deepEqual(found, []);
  });

  it('puts no hex-alpha suffix on an interpolated colour', () => {
    const found = [];
    for (const file of FILES) {
      for (const m of code(read(file)).matchAll(/\$\{[^}]+\}[0-9a-fA-F]{2}(?=['"`;\s)])/g)) found.push(`${file}: ${m[0]}`);
    }
    assert.deepEqual(found, []);
  });
});
