import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { replaceRawI18nKeyPlaceholders } from '../src/utils/i18n-raw-key-healer.ts';

const I18N_SOURCE = 'src/services/i18n.ts';
const APP_SOURCE = 'src/App.ts';
const EN_LOCALE = 'src/locales/en.json';
const EN_SHELL_LOCALE = 'src/locales/en.shell.json';
const COMPONENTS_DIR = 'src/components';
// First-paint energy labels add 379 bytes to the formatted shell file, the
// dashboard tab bar's new-tab options add 413, its team button adds 61, and
// the team menu adds 492. Every panel title ships in the shell, so the
// Strategic Water Levels panel title adds 49. The "US States " scope prefix
// on the Grid Disruption Clock title adds 10 bytes. The map context menu's
// "Satellite passes here" item adds 47. The Country Brief Historical
// Intelligence Memory section title adds 75 bytes (#11244). The Strategic
// Posture tooltip, corrected to the real thresholds and the vessel cap, adds 128.
// The Pro strip's promotion variant (badge, headline, tagline, CTA) adds 381;
// it renders on first paint, so its strings ship in the shell. Naming the
// monthly price its saving is measured against adds 23. The Media Perspective
// panel title adds 45. Desktop and mobile header search placeholders add 125 (#11544).
// The "+ Add panels (N more)" footer bar label adds 54 (#11543). Extending the
// Black Friday badge to "Black Friday Extended" adds 9. The Ukraine Sirens
// panel title, tooltip, and desktop-lock feature bullets add 520 (#12363).
// Startup tab-bar Focus button labels and map control labels add 622, the
// Sanctions layer label 48, and the locked add-tab label 71 (#12730).
// Desktop measure title, hotspot/conflict legend, and World Brief heading
// add 239 (#12751). AI Insights labels, and the export, findings, framework,
// and phone category labels, add 1390 (#12765).
// Alert titles, which are stored when an alert is created, add 862 (#12766).
// The notices for code that could not be downloaded and for a refused save add
// 163: both can show before, or without, the full dictionary.
// 51: common.openFailedOther, for a failure that is not the connection, and the
// not-saved notice naming full storage as well as blocked storage.
// The map's ship-data notice, coverage gap and credits label add 196 (#11665).
const SHELL_BUDGET_BYTES = 52 * 1024 + 379 + 413 + 61 + 492 + 80 + 49 + 10 + 47 + 36 + 75 + 128 + 381 + 23 + 45 + 125 + 54 + 9 + 520 + 622 + 48 + 71 + 239 + 1390 + 862 + 163 + 51 + 196;

function tsFilesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return tsFilesUnder(path);
    return entry.isFile() && entry.name.endsWith('.ts') ? [path] : [];
  });
}

const EAGER_CHROME_FILES = [
  'src/App.ts',
  'src/app/panel-layout.ts',
  'src/settings-main.ts',
  'src/settings-window.ts',
  ...tsFilesUnder(COMPONENTS_DIR),
];

const SHELL_KEY_PREFIXES = [
  'shell.',
  'header.',
  'panels.',
  'common.',
  'connectivity.',
  'premium.',
  'auth.',
  'mcp.',
  'widgets.',
  'countryBrief.levels.',
  'countryBrief.trends.',
  'countryBrief.fallback.',
  'contextMenu.',
  'dashboardTabs.',
  'components.breakingNews.',
  'components.deckgl.views.',
  'components.map.',
  'components.panel.',
  'components.proBanner.',
  'components.settings.',
  'modals.runtimeConfig.',
  'modals.settingsWindow.',
];

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function lookup(value, path) {
  return path.split('.').reduce((current, key) => current?.[key], value);
}

function leafPaths(value, prefix = '') {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return prefix ? [prefix] : [];
  }
  return Object.keys(value).flatMap((key) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return leafPaths(value[key], path);
  });
}

function extractLiteralTranslationKeys(source) {
  return [...source.matchAll(/\bt\(\s*['`]([^'`$]+)['`]/g)]
    .map((match) => match[1])
    .filter((key) => key && !key.endsWith('.'));
}

function extractMethodBody(source, signatureRegex, label) {
  const match = signatureRegex.exec(source);
  assert.ok(match, `expected to find ${label}`);
  const from = match.index + match[0].length;
  // A signature at column 0 is a module-level function, closed at column 0.
  if (/^\S/.test(match[0])) {
    const end = source.indexOf('\n}\n', from);
    assert.notEqual(end, -1, `expected closing brace for ${label}`);
    return source.slice(match.index, end + 2);
  }
  const braceEnd = source.indexOf('\n  }\n', from);
  const arrowEnd = source.indexOf('\n  };\n', from);
  const end = [braceEnd, arrowEnd].filter((index) => index !== -1).sort((a, b) => a - b)[0] ?? -1;
  assert.notEqual(end, -1, `expected closing brace for ${label}`);
  const closingLen = source.startsWith('\n  };\n', end) ? 5 : 4;
  return source.slice(match.index, end + closingLen);
}

// Extracts literal translation keys passed to t(...), including ternary
// expressions with nested calls such as
// t(this.callbacks.hasNewTabPanels() ? 'dashboardTabs.addTabTitleSaved' : 'dashboardTabs.addTabTitle')
// and t(focusedTab ? 'focus.tabButtonTitleActive' : 'focus.tabButtonTitle').
function extractAllCallTranslationKeys(source) {
  const keys = new Set();
  for (const callMatch of source.matchAll(/\bt\(/g)) {
    let depth = 1;
    let i = callMatch.index + callMatch[0].length;
    let firstArgEnd = -1;
    let quote = null;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '\'' || ch === '"' || ch === '`') {
        quote = ch;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
      } else if (ch === ',' && depth === 1 && firstArgEnd === -1) {
        firstArgEnd = i;
      }
      i += 1;
    }
    const argEnd = firstArgEnd === -1 ? i - 1 : firstArgEnd;
    const firstArg = source.slice(callMatch.index + callMatch[0].length, argEnd);
    for (const strMatch of firstArg.matchAll(/['"`]([a-zA-Z][a-zA-Z0-9_]*\.[a-zA-Z0-9_.]+)['"`]/g)) {
      const key = strMatch[1];
      if (!key.endsWith('.')) keys.add(key);
    }
  }
  return [...keys].sort();
}

// MapDistanceControl builds keys as t(`components.deckgl.measure.${key}`) plus
// label('title')-style suffixes. The dotted-key scanner cannot see those.
function extractPrefixedLabelKeys(source) {
  const keys = new Set();
  for (const prefixMatch of source.matchAll(/t\(`([a-zA-Z][a-zA-Z0-9_.]+)\.\$\{[^}]+\}`\)/g)) {
    const prefix = prefixMatch[1];
    for (const suffixMatch of source.matchAll(/label\([^)]*['"]([a-zA-Z][a-zA-Z0-9_]*)['"]/g)) {
      keys.add(`${prefix}.${suffixMatch[1]}`);
    }
  }
  return [...keys];
}

function extractStartupTranslationKeys(source) {
  return [...new Set([
    ...extractAllCallTranslationKeys(source),
    ...extractPrefixedLabelKeys(source),
  ])].sort();
}

// `deferred` names the keys a method references but does not show on the first
// screen of www. Every other key it references must ship in the shell, so a new
// label fails here until it is added to the shell or listed as deferred.
const STARTUP_CONTROL_METHODS = [
  { file: 'src/components/PanelTabBar.ts', signature: /  constructor\s*\(/, name: 'PanelTabBar.constructor' },
  { file: 'src/components/PanelTabBar.ts', signature: /  private render\(\):\s*void\s*\{/, name: 'PanelTabBar.render' },
  { file: 'src/components/PanelTabBar.ts', signature: /  private renderTab\(/, name: 'PanelTabBar.renderTab' },
  // Called by render(); names the tab limit on a restored full workspace.
  { file: 'src/components/PanelTabBar.ts', signature: /  private applyAddLock\(/, name: 'PanelTabBar.applyAddLock' },
  { file: 'src/components/Map.ts', signature: /  private createControls\(\)/, name: 'Map.createControls' },
  { file: 'src/components/Map.ts', signature: /  private createTimeSlider\(\)/, name: 'Map.createTimeSlider' },
  { file: 'src/components/Map.ts', signature: /  private createLayerToggles\(\)/, name: 'Map.createLayerToggles' },
  // Called by createLayerToggles() for every row.
  { file: 'src/components/Map.ts', signature: /  private getLayerControlLabel\(/, name: 'Map.getLayerControlLabel' },
  { file: 'src/components/DeckGLMap.ts', signature: /  private createControls\(\)/, name: 'DeckGLMap.createControls' },
  { file: 'src/components/DeckGLMap.ts', signature: /  private createTimeSlider\(\)/, name: 'DeckGLMap.createTimeSlider' },
  { file: 'src/components/DeckGLMap.ts', signature: /  private createLayerToggles\(\)/, name: 'DeckGLMap.createLayerToggles' },
  // Desktop first-paint legend labels for default hotspots/conflicts (#12751).
  {
    file: 'src/components/DeckGLMap.ts',
    signature: / {2}private createLegend\(\):\s*void\s*\{/,
    name: 'DeckGLMap.createLegend',
    deferred: [
      'components.deckgl.layers.cyberIncidents',
      'components.deckgl.layers.no2Activity',
      'components.deckgl.legend.breakthrough',
      'components.deckgl.legend.diseaseAlert',
      'components.deckgl.legend.diseaseWarning',
      'components.deckgl.legend.diseaseWatch',
      'components.deckgl.legend.happyCountry',
      'components.deckgl.legend.instabilityScale',
      'components.deckgl.legend.pipeline',
      'components.deckgl.legend.resilienceHigh',
      'components.deckgl.legend.resilienceLow',
      'components.deckgl.legend.resilienceModerate',
      'components.deckgl.legend.resilienceVeryHigh',
      'components.deckgl.legend.resilienceVeryLow',
      'components.deckgl.tooltip.positiveEvent',
    ],
  },
  { file: 'src/components/GlobeMap.ts', signature: /  private createControls\(\)/, name: 'GlobeMap.createControls' },
  { file: 'src/components/GlobeMap.ts', signature: /  private createTimeSlider\(\)/, name: 'GlobeMap.createTimeSlider' },
  { file: 'src/components/GlobeMap.ts', signature: /  private createLayerToggles\(\)/, name: 'GlobeMap.createLayerToggles' },
  // The measure button and its unit picker are built with the desktop map; the
  // panel with the remaining labels stays hidden until the button is clicked (#12751).
  {
    file: 'src/components/map-distance-control.ts',
    signature: / {2}private readonly updateLabels = \(\): void => \{/,
    name: 'MapDistanceControl.updateLabels',
    deferred: [
      'components.deckgl.measure.exit',
      'components.deckgl.measure.exitShort',
      'components.deckgl.measure.geodesic',
      'components.deckgl.measure.note',
      'components.deckgl.measure.pointA',
    ],
  },
  // World Brief heading paints with the page on www (#12744, #12751).
  {
    file: 'src/components/InsightsPanel.ts',
    signature: / {2}private renderWorldBriefLead\(/,
    name: 'InsightsPanel.renderWorldBriefLead',
    deferred: [
      'components.insights.briefCommodity',
      'components.insights.briefEnergy',
      'components.insights.briefTech',
    ],
  },
  // The rest of AI Insights draws with the brief. The healer cannot repair a
  // label that takes a value or sits beside an icon, so those would stay wrong
  // after the full dictionary loads (#12765).
  { file: 'src/components/InsightsPanel.ts', signature: / {2}private renderBriefExtras\(/, name: 'InsightsPanel.renderBriefExtras' },
  { file: 'src/components/InsightsPanel.ts', signature: / {2}private renderFocalPoints\(/, name: 'InsightsPanel.renderFocalPoints' },
  { file: 'src/components/InsightsPanel.ts', signature: / {2}private renderConvergenceZones\(/, name: 'InsightsPanel.renderConvergenceZones' },
  { file: 'src/components/InsightsPanel.ts', signature: / {2}private renderServerStories\(/, name: 'InsightsPanel.renderServerStories' },
  { file: 'src/components/InsightsPanel.ts', signature: / {2}private renderServerStats\(/, name: 'InsightsPanel.renderServerStats' },
  { file: 'src/components/InsightsPanel.ts', signature: / {2}private renderServerInsights\(/, name: 'InsightsPanel.renderServerInsights' },
  {
    file: 'src/components/InsightsPanel.ts',
    signature: / {2}private renderProvenance\(/,
    name: 'InsightsPanel.renderProvenance',
    // A whole-attribute tooltip, which the healer repairs.
    deferred: ['components.insights.provenanceTitle'],
  },
  // Header and panel buttons that are on the first screen (#12765).
  { file: 'src/components/ExportGateControl.ts', signature: / {2}private render\(\):\s*void\s*\{/, name: 'ExportGateControl.render' },
  // Its text is inserted into the export button's label, so it must ship too.
  { file: 'src/components/ExportGateControl.ts', signature: /^export function exportGateCopy\(/m, name: 'exportGateCopy' },
  { file: 'src/components/IntelligenceGapBadge.ts', signature: / {2}public async update\(/, name: 'IntelligenceFindingsBadge.update' },
  { file: 'src/components/FrameworkSelector.ts', signature: / {2}private updateBtnTitle\(/, name: 'FrameworkSelector.updateBtnTitle' },
  { file: 'src/components/MobilePanelNav.ts', signature: / {2}constructor\(/, name: 'MobilePanelNav.constructor' },
];

// A key drawn with a numeric count exists only as its plural forms.
function dictionaryPaths(full, key) {
  if (lookup(full, key) !== undefined) return [key];
  const plurals = [`${key}_one`, `${key}_other`];
  return plurals.every((path) => lookup(full, path) !== undefined) ? plurals : [key];
}

function isShellKey(key) {
  return SHELL_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))
    || key.endsWith('.infoTooltip')
    || key.endsWith('.methodologyNote')
    || key.endsWith('.title');
}

// NOTE: eagerChromeKeys() only enforces keys whose namespace is in
// SHELL_KEY_PREFIXES (via isShellKey). It cannot catch a first-paint key in an
// un-listed namespace — keep `requiredPaths` below as the authoritative,
// explicit allow-list of first-paint strings and EXTEND IT whenever a new
// always-rendered string is added (e.g. panel placeholders, the tab bar).
function eagerChromeKeys() {
  const keys = new Set();
  for (const file of EAGER_CHROME_FILES) {
    for (const key of extractLiteralTranslationKeys(readFileSync(file, 'utf8'))) {
      if (isShellKey(key)) keys.add(key);
    }
  }
  return [...keys].sort();
}

// Minimal DOM doubles for exercising the healer without a real DOM.
class FakeText {
  constructor(value) {
    this.nodeType = 3;
    this.nodeValue = value;
    this.childNodes = [];
  }
}

class FakeElement {
  constructor(attrs = {}, children = []) {
    this.nodeType = 1;
    this.childNodes = children;
    this.attrs = { ...attrs };
  }

  getAttribute(name) {
    return this.attrs[name] ?? null;
  }

  setAttribute(name, value) {
    this.attrs[name] = value;
  }

  querySelectorAll() {
    const elements = [];
    const visit = (node) => {
      if (node.nodeType !== 1) return;
      if (['aria-label', 'title', 'placeholder'].some((attr) => node.getAttribute(attr))) {
        elements.push(node);
      }
      for (const child of node.childNodes) visit(child);
    };
    for (const child of this.childNodes) visit(child);
    return elements;
  }
}

function healViaContainer(translations, { text, attrs = {} } = {}) {
  const node = new FakeText(text ?? '');
  const child = new FakeElement(attrs, [node]);
  const root = new FakeElement({}, [child]);
  replaceRawI18nKeyPlaceholders(root, (key) => translations.get(key) ?? key);
  return { node, child };
}

describe('English i18n shell split', () => {
  it('keeps the full English dictionary out of static i18n imports', () => {
    const source = readFileSync(I18N_SOURCE, 'utf8');

    assert.doesNotMatch(
      source,
      /import\s+[^;]*['"]\.\.\/locales\/en\.json['"]/,
      'src/services/i18n.ts must not statically import the full English locale',
    );
    assert.match(
      source,
      /import\s+[^;]*['"]\.\.\/locales\/en\.shell\.json['"]/,
      'src/services/i18n.ts should statically import only the English shell locale',
    );
    assert.match(
      source,
      /!\.\.\/locales\/en\.shell\.json/,
      'the locale glob should exclude only en.shell.json so en.json remains lazy-loadable',
    );
    assert.doesNotMatch(
      source,
      /!\.\.\/locales\/en\.json/,
      'the full English locale must not be excluded from lazy locale modules',
    );
    assert.match(
      source,
      /then\(\(language\)\s*=>\s*notifyLanguageResourcesLoaded\(language\)\)/,
      'full English preload should notify translation listeners after the lazy bundle loads',
    );
    assert.match(
      source,
      /wm:i18n:resources-loaded/,
      'full English preload should expose a browser event for resource-aware UI updates',
    );

    // Producer and consumer share an exported constant rather than duplicating
    // the magic string, so a rename can't silently break the heal wiring.
    assert.match(
      source,
      /export const I18N_RESOURCES_LOADED_EVENT\s*=\s*'wm:i18n:resources-loaded'/,
      'i18n should export the resources-loaded event name as a shared constant',
    );

    const appSource = readFileSync(APP_SOURCE, 'utf8');
    assert.match(
      appSource,
      /addEventListener\(I18N_RESOURCES_LOADED_EVENT,\s*this\.handleI18nResourcesLoaded\)/,
      'App should listen for full English preload completion via the shared constant',
    );
    assert.match(
      appSource,
      /healRawI18nKeysAfterLoad\(this\.state\.container,\s*t\)/,
      'App should heal already-rendered raw i18n keys after full English loads',
    );
  });

  it('keeps first-paint English shell strings bounded and in sync with en.json', () => {
    const full = readJson(EN_LOCALE);
    const shell = readJson(EN_SHELL_LOCALE);
    const shellBytes = Buffer.byteLength(readFileSync(EN_SHELL_LOCALE, 'utf8'));

    assert.ok(
      shellBytes < SHELL_BUDGET_BYTES,
      `expected ${EN_SHELL_LOCALE} to stay below ${SHELL_BUDGET_BYTES} bytes, got ${shellBytes}`,
    );

    const requiredPaths = [
      // Stored in alert and signal objects when they are created, so the healer cannot reach them.
      'alerts',
      'components.etfFlows.netNeutral',
      'shell',
      'header',
      'panels',
      'common',
      'connectivity',
      'components.deckgl.views',
      'components.map.hideMap',
      'components.map.showMap',
      'components.panel.addPanel',
      'modals.runtimeConfig.title',
      'widgets.createInteractive',
      'widgets.proBadge',
      'countryBrief.levels',
      'countryBrief.trends',
      'countryBrief.fallback',
      // Always-rendered panel placeholders / sort controls whose namespaces are
      // NOT covered by SHELL_KEY_PREFIXES — listed explicitly so a regression
      // that drops them from the shell fails here instead of shipping raw keys.
      'components.liveNews.readyStatus',
      'components.liveNews.playLiveFeed',
      'components.newsPanel.sortBy',
      'components.newsPanel.sortNewest',
      'components.newsPanel.sortRelevance',
      'components.webcams.previewStatus',
      'components.webcams.play',
      'dashboardTabs.defaultName',
      // Body-mounted breaking-news live region is constructed during Phase 2,
      // before the full English chunk is guaranteed, and the healer does not
      // walk document.body overlays.
      'components.breakingNews.alertsRegion',
      'components.breakingNews.viewPanel',
      // Oil data can render before the full dictionary. Several labels join
      // these strings, so the raw-key healer cannot repair them afterward.
      'components.energyComplex.marketTape',
      'components.energyComplex.futures',
      'components.energyComplex.dailySpot',
      'components.energyComplex.eiaWeeklySpot',
      'components.energyComplex.weekEnding',
      'components.energyComplex.unknownPriceDate',
      'components.energyComplex.unknownQuoteSource',
      'components.energyComplex.stalePrice',
      'components.energyComplex.liveTapeSource',
      // Commodity sparkline span labels interpolate a start time, so the
      // healer cannot repair them after first paint (#10424).
      'components.deckgl.tooltip.sinceDate',
      // Startup tab-bar Focus button and map controls (#12730).
      'focus.tabButton',
      'focus.tabButtonTitle',
      'focus.tabButtonTitleActive',
      'components.deckgl.layersTitle',
      'components.deckgl.layerGuide',
      'components.deckgl.layerSearch',
      'components.deckgl.zoomIn',
      'components.deckgl.zoomOut',
      'components.deckgl.resetView',
      'components.deckgl.timeRange',
      'components.deckgl.timeAll',
      'components.deckgl.explainLayer',
      'components.deckgl.webcamEmojiMode',
      'components.deckgl.webcamIconMode',
      'components.deckgl.webcamMarker',
      'components.deckgl.webcamModeToggle',
      // Desktop measure button, hotspot/conflict legend, World Brief heading (#12751).
      'components.deckgl.measure.title',
      'components.deckgl.measure.units',
      'components.deckgl.legend.highAlert',
      'components.deckgl.legend.elevated',
      'components.deckgl.legend.monitoring',
      'components.deckgl.legend.conflict',
      'components.insights.briefWorld',
      ...eagerChromeKeys(),
    ];

    for (const path of [...new Set(requiredPaths)].sort()) {
      assert.notEqual(lookup(full, path), undefined, `${path} should exist in ${EN_LOCALE}`);
      assert.deepEqual(lookup(shell, path), lookup(full, path), `${path} should match ${EN_LOCALE}`);
    }

  });

  it('includes every startup translation key drawn by PanelTabBar and map controls in en.shell.json', () => {
    const full = readJson(EN_LOCALE);
    const shell = readJson(EN_SHELL_LOCALE);
    const discovered = new Set();

    for (const { file, signature, name, deferred = [] } of STARTUP_CONTROL_METHODS) {
      const source = readFileSync(file, 'utf8');
      const body = extractMethodBody(source, signature, name);
      const keys = extractStartupTranslationKeys(body);
      assert.ok(keys.length > 0, `expected ${name} to reference at least one translation key`);
      for (const key of keys) discovered.add(key);
      for (const key of deferred) {
        assert.ok(keys.includes(key), `${name} no longer references ${key}; remove it from its deferred list`);
      }
      for (const key of keys.filter((candidate) => !deferred.includes(candidate))) {
        for (const path of dictionaryPaths(full, key)) {
          assert.notEqual(lookup(full, path), undefined, `${path} (from ${name}) should exist in ${EN_LOCALE}`);
          assert.deepEqual(
            lookup(shell, path),
            lookup(full, path),
            `${path} (from ${name}) must ship in ${EN_SHELL_LOCALE} so startup controls never render raw keys`,
          );
        }
      }
    }

    assert.ok(discovered.has('focus.tabButton'), 'expected PanelTabBar startup scan to cover focus.tabButton');
    assert.ok(discovered.has('focus.tabButtonTitle'), 'expected PanelTabBar startup scan to cover focus.tabButtonTitle');
    assert.ok(discovered.has('focus.tabButtonTitleActive'), 'expected PanelTabBar startup scan to cover focus.tabButtonTitleActive');
    assert.ok(discovered.has('components.deckgl.layersTitle'), 'expected map control startup scan to cover components.deckgl.layersTitle');
    assert.ok(discovered.has('components.deckgl.measure.title'), 'expected measure control startup scan to cover components.deckgl.measure.title');
    assert.ok(discovered.has('components.deckgl.measure.units'), 'expected measure control startup scan to cover components.deckgl.measure.units');
    assert.ok(discovered.has('components.deckgl.legend.highAlert'), 'expected legend startup scan to cover components.deckgl.legend.highAlert');
    assert.ok(discovered.has('components.deckgl.legend.elevated'), 'expected legend startup scan to cover components.deckgl.legend.elevated');
    assert.ok(discovered.has('components.deckgl.legend.monitoring'), 'expected legend startup scan to cover components.deckgl.legend.monitoring');
    assert.ok(discovered.has('components.deckgl.legend.conflict'), 'expected legend startup scan to cover components.deckgl.legend.conflict');
    assert.ok(discovered.has('components.insights.briefWorld'), 'expected World Brief heading scan to cover components.insights.briefWorld');
  });

  it('keeps every English shell leaf byte-for-byte aligned with en.json', () => {
    const full = readJson(EN_LOCALE);
    const shell = readJson(EN_SHELL_LOCALE);

    for (const path of leafPaths(shell).sort()) {
      assert.notEqual(lookup(full, path), undefined, `${path} shell leaf should exist in ${EN_LOCALE}`);
      assert.deepEqual(
        lookup(shell, path),
        lookup(full, path),
        `${path} shell leaf should match ${EN_LOCALE} exactly`,
      );
    }
  });

  it('heals exact raw i18n placeholders without rewriting unresolved or prose-like text', () => {
    const translations = new Map([
      ['components.panel.addPanel', 'Add panel'],
      ['common.search', 'Find $& $1 $$'],
    ]);

    // Exact raw key translates when the full dictionary has it.
    assert.equal(
      healViaContainer(translations, { text: 'components.panel.addPanel' }).node.nodeValue,
      'Add panel',
    );
    // Domain/version-like prose does not match the raw-key heuristic.
    assert.equal(
      healViaContainer(translations, { text: 'domain/v1.2-like text' }).node.nodeValue,
      'domain/v1.2-like text',
    );
    // Unresolved keys (translate returns the key unchanged) stay untouched.
    assert.equal(
      healViaContainer(translations, { text: 'forecast.deepMissingKey' }).node.nodeValue,
      'forecast.deepMissingKey',
    );
    // Outer whitespace is preserved and `$` sequences are treated literally.
    assert.equal(
      healViaContainer(translations, { text: '\n  common.search  \t' }).node.nodeValue,
      '\n  Find $& $1 $$  \t',
    );
  });

  it('heals text nodes and translatable attributes inside a container', () => {
    const text = new FakeText('  components.panel.addPanel\n');
    const unresolved = new FakeText(' domain/v1.2-like text ');
    const child = new FakeElement({ 'aria-label': 'header.live', title: 'forecast.deepMissingKey' }, [
      text,
      unresolved,
    ]);
    const root = new FakeElement({}, [child]);
    const translations = new Map([
      ['components.panel.addPanel', 'Add panel'],
      ['header.live', 'Live'],
    ]);

    replaceRawI18nKeyPlaceholders(root, (key) => translations.get(key) ?? key);

    assert.equal(text.nodeValue, '  Add panel\n');
    assert.equal(unresolved.nodeValue, ' domain/v1.2-like text ');
    assert.equal(child.getAttribute('aria-label'), 'Live');
    assert.equal(child.getAttribute('title'), 'forecast.deepMissingKey');
  });
});
