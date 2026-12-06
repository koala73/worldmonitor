import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { buildActionEvents } from '../server/worldmonitor/intelligence/v1/chat-analyst-actions.ts';
import { buildAnalystMessages } from '../server/worldmonitor/intelligence/v1/chat-analyst-prompt.ts';
import type { AnalystContext } from '../server/worldmonitor/intelligence/v1/chat-analyst-context.ts';
import {
  ANALYST_PANEL_INTENTS,
  CURATED_PANEL_ALIASES,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-vocabulary.ts';
import { ALL_PANELS, getEffectivePanelConfig, resolvePanelDisplayName } from '../src/config/panels.ts';
import { LAYER_REGISTRY, resolveLayerLabel } from '../src/config/map-layer-definitions.ts';
import { SITE_VARIANTS } from '../src/config/variant.ts';

// Expectations come from the live catalogs, not from the analyst's own
// vocabulary, so a panel or layer added to src/config without reaching the
// analyst fails here.

const EN_LOCALE = JSON.parse(readFileSync(new URL('../src/locales/en.json', import.meta.url), 'utf8')) as Record<string, unknown>;

function translateEnglish(key: string): string {
  const value = key.split('.').reduce<unknown>(
    (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
    EN_LOCALE,
  );
  return typeof value === 'string' ? value : key;
}

// A panel's header, Settings row and search entry show its English display
// name, which differs from its config name for some panels ("Foreign exchange
// rates" for FX Rates). Both name the panel.
const PANEL_NAMES: ReadonlyArray<readonly [string, string]> = [
  ...new Map(
    Object.keys(ALL_PANELS).flatMap((id) =>
      SITE_VARIANTS.flatMap((variant) => {
        const configName = getEffectivePanelConfig(id, variant).name.trim();
        return [
          [resolvePanelDisplayName(id, variant, translateEnglish, configName).trim(), id] as const,
          [configName, id] as const,
        ];
      })),
  ),
];

const wordCount = (name: string): number => name.split(/[^\p{L}\p{N}]+/u).filter(Boolean).length;
const ONE_WORD_PANEL_NAMES = PANEL_NAMES.filter(([name]) => wordCount(name) === 1);
const LONGER_PANEL_NAMES = PANEL_NAMES.filter(([name]) => wordCount(name) > 1);

// The English UI shows the locale label, which may differ from the registry
// fallback label for some layers.
const LAYER_LABELS: ReadonlyArray<readonly [string, string]> = Object.values(LAYER_REGISTRY).flatMap((def) =>
  [...new Set([def.fallbackLabel, resolveLayerLabel(def, translateEnglish)])].map((label) => [label, def.key] as const));

const COUNTRIES: ReadonlyArray<readonly [string, string]> = [
  ['Ukraine', 'UA'], ['Iran', 'IR'], ['Taiwan', 'TW'], ['Germany', 'DE'], ['Brazil', 'BR'],
  ['Saudi Arabia', 'SA'], ['South Korea', 'KR'], ['North Korea', 'KP'], ['Nigeria', 'NG'], ['India', 'IN'],
  ['Japan', 'JP'], ['China', 'CN'], ['Israel', 'IL'], ['Venezuela', 'VE'], ['Türkiye', 'TR'],
  ['Turkey', 'TR'], ['United Kingdom', 'GB'], ['Egypt', 'EG'], ['Australia', 'AU'], ['Mexico', 'MX'],
  ['Bosnia and Herzegovina', 'BA'], ["Côte d'Ivoire", 'CI'], ['Chad', 'TD'], ['Iraq', 'IQ'], ['Poland', 'PL'],
];

function summarize(query: string): string[] {
  return buildActionEvents(query).map((action) => {
    switch (action.type) {
      case 'open_panel':
      case 'enable_panel':
        return `${action.type}:${action.panelId}`;
      case 'set_view':
        return `set_view:${action.view}`;
      case 'focus_country':
        return `focus_country:${action.iso2}`;
      case 'set_layers':
        return `set_layers:${Object.entries(action.layers).map(([key, on]) => `${key}=${on}`).join(',')}`;
      case 'open_settings':
        return `open_settings:${action.section ?? ''}`;
      default:
        return action.type;
    }
  });
}

function mismatches(cases: ReadonlyArray<readonly [string, readonly string[]]>): string[] {
  return cases.flatMap(([query, expected]) => {
    const actual = summarize(query);
    return JSON.stringify(actual) === JSON.stringify(expected)
      ? []
      : [`${JSON.stringify(query)} -> ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`];
  });
}

type Template = readonly [label: string, build: (name: string) => string];

function expectEach(
  names: ReadonlyArray<readonly [string, string]>,
  template: Template,
  expected: (target: string) => readonly string[],
): void {
  const [, build] = template;
  const cases = names.map(([name, target]) => [build(name), expected(target)] as const);
  assert.deepEqual(mismatches(cases), []);
}

describe('WM Analyst dashboard commands — every displayed panel name', () => {
  it('covers the whole catalog', () => {
    assert.ok(PANEL_NAMES.length >= 200, `expected the full multi-variant catalog, got ${PANEL_NAMES.length} names`);
  });

  const OPEN: Template[] = [
    ['Open <name>', (n) => `Open ${n}`],
    ['Open the <name> panel', (n) => `Open the ${n} panel`],
    ['Pull up <name>', (n) => `Pull up ${n}`],
    ['Can you open the <name> panel?', (n) => `Can you open the ${n} panel?`],
    ['Please bring up <name>', (n) => `Please bring up ${n}`],
    ['Show me the <name> panel', (n) => `Show me the ${n} panel`],
  ];
  for (const template of OPEN) {
    it(`opens the named panel: ${template[0]}`, () => {
      expectEach(PANEL_NAMES, template, (id) => [`open_panel:${id}`]);
    });
  }

  // "Open markets. What do they mean for trade?" is analysis, so a one-word
  // name beside a question needs the word "panel".
  const WITH_QUESTION: Template[] = [
    ['Open <name>. What changed today?', (n) => `Open ${n}. What changed today?`],
    ['What changed today? Open <name>.', (n) => `What changed today? Open ${n}.`],
  ];
  for (const template of WITH_QUESTION) {
    it(`opens a longer name beside a question: ${template[0]}`, () => {
      assert.ok(LONGER_PANEL_NAMES.length > 150);
      expectEach(LONGER_PANEL_NAMES, template, (id) => [`open_panel:${id}`]);
    });
    it(`takes no action on a one-word name beside a question: ${template[0]}`, () => {
      assert.ok(ONE_WORD_PANEL_NAMES.length > 10);
      expectEach(ONE_WORD_PANEL_NAMES, template, () => []);
    });
  }

  it('opens a one-word name beside a question when the command says "panel"', () => {
    expectEach(ONE_WORD_PANEL_NAMES, ['', (n) => `Open the ${n} panel. What changed today?`], (id) => [`open_panel:${id}`]);
  });

  it('opens a panel by the English name its header shows', () => {
    assert.deepEqual(mismatches([
      ['Open Global Situation', ['open_panel:map']],
      ['Open Foreign exchange rates', ['open_panel:fx']],
      ['Open the Food prices panel', ['open_panel:fao-food-price-index']],
      ['Pull up Armed Conflict Events', ['open_panel:ucdp-events']],
      ['Open FX Rates', ['open_panel:fx']],
    ]), []);
  });

  const ENABLE: Template[] = [
    ['Add the <name> panel', (n) => `Add the ${n} panel`],
    ['Enable <name>', (n) => `Enable ${n}`],
    ['Add <name> to my dashboard', (n) => `Add ${n} to my dashboard`],
  ];
  for (const template of ENABLE) {
    it(`offers to enable the named panel: ${template[0]}`, () => {
      expectEach(PANEL_NAMES, template, (id) => [`enable_panel:${id}`]);
    });
  }

  const MENTIONS: Template[] = [
    ['What does <name> show for Iran?', (n) => `What does ${n} show for Iran?`],
    ['Show me <name> disruptions in Asia', (n) => `Show me ${n} disruptions in Asia`],
    ['How did <name> change this week?', (n) => `How did ${n} change this week?`],
    ['Summarize <name> for Europe', (n) => `Summarize ${n} for Europe`],
    ['Focus on <name>: how did it react?', (n) => `Focus on ${n}: how did it react?`],
    ['Why does <name> matter for oil prices?', (n) => `Why does ${n} matter for oil prices?`],
    ['<name> outlook for next week', (n) => `${n} outlook for next week`],
    ['Show me how <name> reacted to the rate cut', (n) => `Show me how ${n} reacted to the rate cut`],
    ['Explain what <name> means for shipping', (n) => `Explain what ${n} means for shipping`],
    ['Is there an open question about <name>?', (n) => `Is there an open question about ${n}?`],
    ['Show <name> reacting to the news', (n) => `Show ${n} reacting to the news`],
    ['Open <name>: what does it mean for trade?', (n) => `Open ${n}: what does it mean for trade?`],
    ['Open questions about <name> remain', (n) => `Open questions about ${n} remain`],
    ['Add <name> to the list of risks', (n) => `Add ${n} to the list of risks`],
    ['Add <name> and Asia to the comparison', (n) => `Add ${n} and Asia to the comparison`],
    ['Focus on <name> for a moment', (n) => `Focus on ${n} for a moment`],
    ['How do I open <name>?', (n) => `How do I open ${n}?`],
  ];
  for (const template of MENTIONS) {
    it(`takes no action when analysis mentions a panel name: ${template[0]}`, () => {
      expectEach(PANEL_NAMES, template, () => []);
    });
  }
});

describe('WM Analyst panel vocabulary', () => {
  it('names every catalog panel and maps each phrase to one panel', () => {
    assert.deepEqual(
      ANALYST_PANEL_INTENTS.map((intent) => intent.panelId).sort(),
      Object.keys(ALL_PANELS).sort(),
    );
    const owners = new Map<string, string[]>();
    for (const intent of ANALYST_PANEL_INTENTS) {
      for (const phrase of intent.phrases) owners.set(phrase, [...(owners.get(phrase) ?? []), intent.panelId]);
    }
    assert.deepEqual([...owners].filter(([, ids]) => ids.length > 1), []);
  });

  it('points every curated alias at a catalog panel', () => {
    for (const panelId of Object.keys(CURATED_PANEL_ALIASES)) {
      assert.ok(Object.prototype.hasOwnProperty.call(ALL_PANELS, panelId), `alias target ${panelId} is not in ALL_PANELS`);
    }
  });
});

describe('WM Analyst dashboard commands — every map layer label', () => {
  it('covers the whole registry, including English UI labels', () => {
    assert.ok(LAYER_LABELS.length > Object.keys(LAYER_REGISTRY).length);
  });

  const ON: Template[] = [
    ['Turn on the <label> layer', (n) => `Turn on the ${n} layer`],
    ['Show the <label> layer', (n) => `Show the ${n} layer`],
    ['Show <label> on the map', (n) => `Show ${n} on the map`],
    ['Enable the <label> overlay', (n) => `Enable the ${n} overlay`],
    ['Turn on the <label> layer. What changed?', (n) => `Turn on the ${n} layer. What changed?`],
    ['Can you add <label> to the map?', (n) => `Can you add ${n} to the map?`],
  ];
  for (const template of ON) {
    it(`turns the named layer on: ${template[0]}`, () => {
      expectEach(LAYER_LABELS, template, (key) => [`set_layers:${key}=true`]);
    });
  }

  const OFF: Template[] = [
    ['Hide the <label> layer', (n) => `Hide the ${n} layer`],
    ['Turn off <label> on the map', (n) => `Turn off ${n} on the map`],
    ['Can you hide the <label> layer?', (n) => `Can you hide the ${n} layer?`],
    ['Remove <label> from the map', (n) => `Remove ${n} from the map`],
  ];
  for (const template of OFF) {
    it(`turns the named layer off: ${template[0]}`, () => {
      expectEach(LAYER_LABELS, template, (key) => [`set_layers:${key}=false`]);
    });
  }

  const MENTIONS: Template[] = [
    ['What do <label> show about Iran?', (n) => `What do ${n} show about Iran?`],
    ['Show me <label> news in Europe', (n) => `Show me ${n} news in Europe`],
    ['How are <label> affecting markets?', (n) => `How are ${n} affecting markets?`],
    ['Turn to <label> for context on the war', (n) => `Turn to ${n} for context on the war`],
    ['Hide nothing: explain <label> risk', (n) => `Hide nothing: explain ${n} risk`],
    // No direction: the server cannot see whether the layer is on.
    ['Toggle the <label> layer', (n) => `Toggle the ${n} layer`],
    ["Don't show the <label> layer", (n) => `Don't show the ${n} layer`],
    ['What does the <label> layer show?', (n) => `What does the ${n} layer show?`],
    ['Why is the <label> layer empty?', (n) => `Why is the ${n} layer empty?`],
  ];
  for (const template of MENTIONS) {
    it(`takes no action when analysis mentions a layer label: ${template[0]}`, () => {
      expectEach(LAYER_LABELS, template, () => []);
    });
  }
});

describe('WM Analyst dashboard commands — country focus inside a map command', () => {
  const FOCUS: Template[] = [
    ['Zoom the map to <country>', (n) => `Zoom the map to ${n}`],
    ['Focus the map on <country>', (n) => `Focus the map on ${n}`],
    ['Center the map on <country>', (n) => `Center the map on ${n}`],
    ['Show <country> on the map', (n) => `Show ${n} on the map`],
    ['Can you fly the globe to <country>?', (n) => `Can you fly the globe to ${n}?`],
    ['Pan the map to <country>, then summarize the risks', (n) => `Pan the map to ${n}, then summarize the risks`],
    ['Zoom the map to <country>. What changed there?', (n) => `Zoom the map to ${n}. What changed there?`],
  ];
  for (const template of FOCUS) {
    it(`focuses the named country: ${template[0]}`, () => {
      expectEach(COUNTRIES, template, (iso2) => [`focus_country:${iso2}`]);
    });
  }

  const MENTIONS: Template[] = [
    ['Zoom in on what <country> wants from the talks', (n) => `Zoom in on what ${n} wants from the talks`],
    ['Focus on <country>: what changed?', (n) => `Focus on ${n}: what changed?`],
    ['What does the map of <country> alliances show?', (n) => `What does the map of ${n} alliances show?`],
    ["Show me <country>'s view on trade", (n) => `Show me ${n}'s view on trade`],
    ['Using the map, explain why airlines avoid <country>', (n) => `Using the map, explain why airlines avoid ${n}`],
    ['Focus on <country>', (n) => `Focus on ${n}`],
    ['Go to <country>', (n) => `Go to ${n}`],
  ];
  for (const template of MENTIONS) {
    it(`takes no action without a map command: ${template[0]}`, () => {
      expectEach(COUNTRIES, template, () => []);
    });
  }

  it('keeps the U.S. on the Americas view and region words as a fallback', () => {
    assert.deepEqual(mismatches([
      ['Zoom the map to the United States', ['set_view:america']],
      ['Zoom the map to the U.S.', ['set_view:america']],
      ['Zoom the map to US', ['set_view:america']],
      ['Show the United States on the map', ['set_view:america']],
      ['Center the U.S. map', ['set_view:america']],
      ['Zoom the map to Korea', ['set_view:asia']],
      ['Zoom the map to the Taiwan Strait', ['set_view:asia']],
      ['Zoom the map to the Gulf of Mexico', ['set_view:america']],
      ['Zoom the map from Ukraine to Poland', ['focus_country:PL']],
      ['Zoom the map to the United Kingdom', ['focus_country:GB']],
      ['Zoom the map to the UK', ['focus_country:GB']],
    ]), []);
  });

  it('reaches a country by the label its chip shows and by long names', () => {
    assert.deepEqual(mismatches([
      ['Zoom the map to St. Kitts & Nevis', ['focus_country:KN']],
      ['Zoom the map to Vatican City', ['focus_country:VA']],
      ['Show Bosnia & Herzegovina on the map', ['focus_country:BA']],
      ['Show the Democratic Republic of the Congo on the map', ['focus_country:CD']],
      ['Show Saint Vincent and the Grenadines on the map', ['focus_country:VC']],
    ]), []);
  });

  it('never reads a short word as a country code', () => {
    assert.deepEqual(mismatches([
      ['Zoom the map to it', []],
      ['Zoom the map to me', []],
      ['Center the map on us', []],
      ["Zoom the map to Peru's coast", []],
    ]), []);
  });
});

describe('WM Analyst dashboard commands — precedence and adversarial phrasing', () => {
  it('opens the most specific name, never a shorter name it starts with', () => {
    assert.deepEqual(mismatches([
      ['Open Market Implications', ['open_panel:market-implications']],
      ['Open Commodity News', ['open_panel:commodity-news']],
      ['Open Markets News', ['open_panel:markets-news']],
      ['Open Crypto News', ['open_panel:crypto-news']],
      ['Open Crypto Sectors', ['open_panel:crypto-heatmap']],
      ['Open Market Breadth', ['open_panel:market-breadth']],
      ['Open Market Analysis', ['open_panel:analysis']],
      ['Open Market Regime', ['open_panel:macro-signals']],
      ['Open Markets', ['open_panel:markets']],
    ]), []);
  });

  it('normalizes punctuation in names', () => {
    assert.deepEqual(mismatches([
      ['Open IPOs, Earnings and M&A', ['open_panel:ipo']],
      ['open ipos earnings & m&a', ['open_panel:ipo']],
      ['Open Energy Commodities', ['open_panel:energy-complex']],
      ['Open Energy Commodities (WTI, Brent, NatGas)', ['open_panel:energy-complex']],
      ['Open Today’s Hero', ['open_panel:spotlight']],
      ['Open News <-> Markets', ['open_panel:news-market-correlation']],
      ['Turn on the Navigation Interference layer', ['set_layers:gpsJamming=true']],
      ['Turn on the GPS Jamming layer', ['set_layers:gpsJamming=true']],
      ['Open Asia Pacific', ['open_panel:asia']],
    ]), []);
  });

  it('keeps the curated aliases', () => {
    assert.deepEqual(mismatches([
      ['Open the risk panel', ['open_panel:strategic-risk']],
      ['Open the Strategic Risk panel', ['open_panel:strategic-risk']],
      ['Open the war room', ['open_panel:investigation-war-room']],
      ['Show me prediction markets', ['open_panel:forecast']],
      ['Open the macro panel', ['open_panel:markets']],
      ['Open the reasoning panel', ['open_panel:deduction']],
      ['Open the Macro Signals panel', ['open_panel:macro-signals']],
      ['Open the Economic Indicators panel', ['open_panel:economic']],
      ['Open the regional brief', ['open_panel:regional-intelligence']],
      ['Open the intel panel', ['open_panel:intel']],
      ['Open Polymarket', ['open_panel:polymarket']],
      ['Add the crypto prices to my dashboard', ['enable_panel:crypto']],
      ['Open Oil & Gas Complex', ['open_panel:energy-complex']],
      ['Open the oil and gas complex panel', ['open_panel:energy-complex']],
    ]), []);
  });

  it('chains commands in one message and lets the map command own the map panel', () => {
    assert.deepEqual(mismatches([
      ['Open the Markets panel and zoom the map to Asia', ['open_panel:markets', 'set_view:asia']],
      ['Zoom the map to Asia and open the Markets panel', ['open_panel:markets', 'set_view:asia']],
      ['Show me the global map', ['set_view:global']],
      ['Open Global Map', ['open_panel:map']],
      // "Focus on" a map panel's name is not a map move; the map noun still is.
      ['Focus on Global Map', []],
      ['Focus on the map of Europe', ['set_view:eu']],
      ['Focus on world map', ['set_view:global']],
      ['Focus the Global Map on Europe', ['set_view:eu']],
      ['Zoom the Global Map to Europe', ['set_view:eu']],
      ['Show me the AI Regulation Dashboard', ['open_panel:ai-regulation']],
      ['Turn on Fires', ['enable_panel:satellite-fires']],
      ['Open Fires', ['open_panel:satellite-fires']],
      ['Zoom the map to Ukraine and turn on the Fires layer', ['focus_country:UA', 'set_layers:fires=true']],
      ['Turn on the Fires layer and zoom the map to Europe', ['set_view:eu', 'set_layers:fires=true']],
      ['Show the Fires layer on the map and zoom to Ukraine', ['focus_country:UA', 'set_layers:fires=true']],
      // No "map" or "globe": the layer command alone does not license a move.
      ['Turn on the Fires layer and zoom to Ukraine', ['set_layers:fires=true']],
    ]), []);
  });

  it('runs both commands of a chain across every separator, in either order', () => {
    const SEPARATORS = [' and ', ', and ', ', then ', ' then ', '; ', ', ', ' — ', ' – ', ' - '];
    const PAIRS: ReadonlyArray<readonly [string, string, string[]]> = [
      ['Zoom the map to Ukraine', 'Turn on the Fires layer', ['focus_country:UA', 'set_layers:fires=true']],
      ['Zoom the map to Europe', 'Hide the Fires layer', ['set_view:eu', 'set_layers:fires=false']],
      ['Open the Markets panel', 'Zoom the map to Ukraine', ['open_panel:markets', 'focus_country:UA']],
      ['Open Markets', 'Pan the map to Saudi Arabia', ['open_panel:markets', 'focus_country:SA']],
      ['Open Market Implications', 'Turn on the Fires layer', ['open_panel:market-implications', 'set_layers:fires=true']],
    ];
    const lowerFirst = (text: string): string => text[0]!.toLowerCase() + text.slice(1);
    assert.deepEqual(mismatches(SEPARATORS.flatMap((separator) =>
      PAIRS.flatMap(([first, second, expected]): Array<[string, string[]]> => [
        [`${first}${separator}${lowerFirst(second)}`, expected],
        [`${second}${separator}${lowerFirst(first)}`, expected],
      ]))), []);
  });

  it('splits a chain only where a whole command follows the separator', () => {
    assert.deepEqual(mismatches([
      ['Open markets, open borders', []],
      ['Open markets — open borders — are under pressure', []],
      ['Zoom the map to Ukraine — Russia border', []],
      ['Zoom the map to Guinea-Bissau', ['focus_country:GW']],
      ['Zoom the map to Ukraine — what changed?', ['focus_country:UA']],
      ['Open Markets, open Commodities', ['open_panel:markets']],
      // A map verb continues a chain when a direction or the map follows it.
      ['Open markets, Zoom shares, and free trade are under pressure', []],
      ['Open markets and Zoom shares are under pressure', []],
      ['Open markets, pan am flights, and free trade are under pressure', []],
      ['Open Markets and zoom to Ukraine', ['open_panel:markets']],
      ['Open Markets, then zoom in', ['open_panel:markets']],
      ['Open Markets and zoom', ['open_panel:markets']],
      ['Open Markets and pan left', ['open_panel:markets']],
      ['Open Markets and zoom way out', ['open_panel:markets']],
    ]), []);
  });

  it('takes a map destination from a panel command only beside a movement clause', () => {
    assert.deepEqual(mismatches([
      ['Open the Europe panel and zoom the map', ['open_panel:europe', 'set_view:eu']],
      ['Go to Europe and show it on the map', ['open_panel:europe', 'set_view:eu']],
      ['Open the Europe panel and tell me if I should zoom the map to Ukraine', ['open_panel:europe']],
      ['Open Europe and tell me if I should zoom the map to Ukraine', ['open_panel:europe']],
      ['Open Europe panel and tell me if I should zoom the map to Ukraine?', ['open_panel:europe']],
      ['Open the Europe panel and tell me if I should zoom the map to Ukraine?', ['open_panel:europe']],
      ['Open Europe panel. Should I zoom the map to Ukraine?', ['open_panel:europe']],
      // Without a panel command the first region named is still the destination.
      ['Quickly zoom the map to Europe', ['set_view:eu']],
      ['I think we should pan the globe to Asia', ['set_view:asia']],
    ]), []);
  });

  it('reads the same leading words before a map move as before any other command', () => {
    const LEADS = ['Please', 'Just', 'Also', 'Now', 'So', 'Then', 'Also please', 'Can you', 'Could you please', 'I want to', "I'd like to", "Let's"];
    assert.deepEqual(mismatches(LEADS.flatMap((lead): Array<[string, string[]]> => [
      [`${lead} zoom the map to Ukraine`, ['focus_country:UA']],
      [`Turn on the Fires layer and ${lead.toLowerCase()} zoom the map to Ukraine`, ['focus_country:UA', 'set_layers:fires=true']],
      [`Open the Markets panel — ${lead.toLowerCase()} pan the map to Chile`, ['open_panel:markets', 'focus_country:CL']],
    ])), []);
  });

  it('keeps the map move of a chain that opens with a panel or layer command and ends in a question mark', () => {
    assert.deepEqual(mismatches([
      ['Hide the Fires layer and zoom the map to Ukraine?', ['focus_country:UA', 'set_layers:fires=false']],
      ['Show the Fires layer and zoom the map to Ukraine?', ['focus_country:UA', 'set_layers:fires=true']],
      ['Can you hide the Fires layer and zoom the map to Ukraine?', ['focus_country:UA', 'set_layers:fires=false']],
      ['Open Markets and zoom the map to Ukraine?', ['open_panel:markets', 'focus_country:UA']],
      ['Hide the Fires layer and zoom the map to Ukraine. Why is it burning?', ['focus_country:UA', 'set_layers:fires=false']],
      // A chained command settles that "Open Markets" is a command, not a noun phrase.
      ['Open Markets and zoom the map to Ukraine. Why is it burning?', ['open_panel:markets', 'focus_country:UA']],
      ['Open markets and open borders. What do they mean for trade?', []],
      ['How do I hide the Fires layer and zoom the map to Ukraine?', []],
      ['Should I hide the Fires layer and zoom the map to Ukraine?', []],
      ['Open markets. What does the map of Europe show?', []],
      ['Open Markets. How do I open settings?', []],
      ['What changed in Ukraine? Zoom the map to Ukraine.', []],
      ['Hide the Fires layer. Should I zoom the map to Europe?', ['set_layers:fires=false']],
    ]), []);
  });

  it('opens a bare panel name when a request for analysis follows it', () => {
    assert.deepEqual(mismatches([
      ['Open Markets, then tell me what moved', ['open_panel:markets']],
      ['Open Markets and tell me what moved', ['open_panel:markets']],
      ['Open Market Implications and summarize the risks', ['open_panel:market-implications']],
      ['Pull up Commodity News then explain the copper move', ['open_panel:commodity-news']],
      ['Add Market Breadth and tell me what it says', ['enable_panel:market-breadth']],
      ['Open Markets and show me the biggest movers', ['open_panel:markets']],
      ['Open Markets and Commodities', []],
      ['Open Markets and show restraint is the message from the Fed', []],
    ]), []);
  });

  it('leaves "show <region>" alone because it could mean the map or the panel', () => {
    assert.deepEqual(mismatches([
      ['Show Europe', []],
      ['Show me Africa', []],
      ['Show Asia-Pacific', []],
      ['Show me the Europe', []],
      ['Display the Middle East', []],
      ['Show the Asia-Pacific', []],
      ['Open Europe', ['open_panel:europe']],
      ['Open the Europe', ['open_panel:europe']],
      ['Show the Europe panel', ['open_panel:europe']],
      ['Show Europe on the map', ['set_view:eu']],
      ['Show me Markets', ['open_panel:markets']],
    ]), []);
  });

  it('reads "over to" as one movement preposition', () => {
    assert.deepEqual(mismatches([
      ['Pan the map over to Japan', ['focus_country:JP']],
      ['Move the map over to Europe', ['set_view:eu']],
      ['Pan the map over Japan', ['focus_country:JP']],
    ]), []);
  });

  it('reads a layer name as a layer even when it names a place', () => {
    assert.deepEqual(mismatches([
      ['Show Middle East Strikes on the map', ['set_layers:iranAttacks=true']],
      ['Show World Happiness on the map', ['set_layers:happiness=true']],
      ['Show Canada Roads on the map', ['set_layers:canadaRoads=true']],
      ['Show Gulf Cooperation Council Investments on the map', ['set_layers:gulfInvestments=true']],
      ['Show the Fires layer', ['set_layers:fires=true']],
    ]), []);
  });

  it('sets several layers in one message', () => {
    assert.deepEqual(mismatches([
      ['Turn on the Fires and Aviation layers', ['set_layers:fires=true,flights=true']],
      ['Turn on Fires, Aviation and Protests on the map', ['set_layers:fires=true,flights=true,protests=true']],
      ['Turn on the Fires layer and hide the Aviation layer', ['set_layers:fires=true,flights=false']],
      ['Show the Fires layer and the Aviation layer', ['set_layers:fires=true,flights=true']],
      ['Turn on the Fires layer and turn off the Fires layer', []],
    ]), []);
  });

  it('sets at most ten layers and declines a longer list instead of truncating it', () => {
    const labels = LAYER_LABELS.filter(([, key], index, all) => all.findIndex(([, other]) => other === key) === index);
    const ten = labels.slice(0, 10);
    const eleven = labels.slice(0, 11);
    assert.deepEqual(
      summarize(`Turn on the ${ten.map(([label]) => label).join(', ')} layers`),
      [`set_layers:${ten.map(([, key]) => `${key}=true`).join(',')}`],
    );
    assert.deepEqual(summarize(`Turn on the ${eleven.map(([label]) => label).join(', ')} layers`), []);
  });

  it('takes no action on sentences that only resemble commands', () => {
    assert.deepEqual(mismatches([
      ['Open markets and free trade are under pressure', []],
      ['Open markets, closed borders: what does that mean?', []],
      ['Add Europe and Asia to the comparison', []],
      ['Show me Europe and its debt problem', []],
      ['How do I open the Markets panel and add Crypto?', []],
      ['Restore markets confidence', []],
      ['Go to war over Taiwan', []],
      ['Show the Fires layer for Ukraine', []],
      ['Turn on the Fires layer in Ukraine', []],
    ]), []);
  });
});

// A request for analysis after a command is for the reply, whatever it asks.
// "Open Markets and explain how to read it" asks how to read the panel, not
// how to open it, so the panel still opens.
describe('WM Analyst dashboard commands — a request for analysis after the command', () => {
  const TAILS = [
    ' and explain how to read it.',
    ', then tell me how to interpret it',
    ' and show me what moved',
    ' then show me why it matters?',
    ', and then explain what it means',
  ];
  for (const tail of TAILS) {
    it(`opens the named panel: Open the <name> panel${tail}`, () => {
      expectEach(PANEL_NAMES, ['', (n) => `Open the ${n} panel${tail}`], (id) => [`open_panel:${id}`]);
    });
    it(`opens a longer bare name: Pull up <name>${tail}`, () => {
      expectEach(LONGER_PANEL_NAMES, ['', (n) => `Pull up ${n}${tail}`], (id) => [`open_panel:${id}`]);
    });
    it(`turns the named layer on: Turn on the <label> layer${tail}`, () => {
      expectEach(LAYER_LABELS, ['', (n) => `Turn on the ${n} layer${tail}`], (key) => [`set_layers:${key}=true`]);
    });
    it(`turns the named layer off: Hide the <label> layer${tail}`, () => {
      expectEach(LAYER_LABELS, ['', (n) => `Hide the ${n} layer${tail}`], (key) => [`set_layers:${key}=false`]);
    });
    it(`focuses the named country: Zoom the map to <country>${tail}`, () => {
      expectEach(COUNTRIES, ['', (n) => `Zoom the map to ${n}${tail}`], (iso2) => [`focus_country:${iso2}`]);
    });
  }

  it('runs settings, investigation, polite and chained commands the same way', () => {
    const breadth = summarize('Open Market Breadth');
    const ukraine = summarize('Zoom the map to Ukraine');
    const conflict = summarize('Turn on the Conflict Zones layer');
    assert.deepEqual([breadth.length, ukraine.length, conflict.length], [1, 1, 1]);
    assert.deepEqual(mismatches([
      ['Open notification settings and explain how to set up alerts', ['open_settings:notifications']],
      ['Open investigation inv_abc123 and explain how to read it', ['open_investigation']],
      ['Can you open Market Breadth and explain how to read it?', breadth],
      ['Open Market Breadth and explain how to read it. Zoom the map to Ukraine.', [...breadth, ...ukraine]],
      ['Zoom the map to Ukraine, then turn on the Conflict Zones layer and explain what it shows', [...ukraine, ...conflict]],
    ]), []);
  });

  // "Explain how to open settings and zoom the map" asks how to do both, so
  // nothing after the request is a command, however it is joined.
  it('ends the command at the request, whatever the request goes on to name', () => {
    const markets = ['open_panel:markets'];
    assert.deepEqual(mismatches([
      ['Open Markets and explain how to open settings and zoom the map to Ukraine', markets],
      ['Open Markets and explain how to read it and zoom the map to Ukraine', markets],
      ['Open Markets and explain how to read it, then zoom the map to Ukraine', markets],
      ['Open Markets and explain how to hide the Fires layer and turn on the Conflict Zones layer', markets],
      ['Open Markets and show me how to open settings and pin inv_abc123', markets],
      ['Open Markets, then show me how to open settings and zoom the map to Ukraine', markets],
      ['Open Markets and explain how to read it; then hide the Fires layer', markets],
    ]), []);
  });

  it('reads the layers before a request that ends on the map', () => {
    const fires = summarize('Hide the Fires layer');
    const both = summarize('Turn on the Conflict Zones and Fires layers');
    assert.deepEqual([fires.length, both.length], [1, 1]);
    assert.deepEqual(mismatches([
      ['Hide the Fires layer, then tell me what changed on the map.', fires],
      ['Hide the Fires layer on the map, then tell me what changed on the map', fires],
      ['Turn on the Conflict Zones and Fires layers on the map and explain what they show on the map', both],
      ['Hide the Fires and Ukraine layers, then tell me what changed on the map', []],
    ]), []);
  });

  it('leaves a question in its own sentence to the reply', () => {
    const breadth = summarize('Open Market Breadth');
    assert.deepEqual(breadth.length, 1);
    assert.deepEqual(mismatches([
      ['Open the Market Breadth panel and explain how to read it. How do I open notification settings?', breadth],
      ['Open the Market Breadth panel. How do I open notification settings?', breadth],
      ['Open the Markets panel. How do I open investigation inv_abc123?', ['open_panel:markets']],
      ['Open the Markets panel. Did anyone pin inv_abc123?', ['open_panel:markets']],
      ['Open the Markets panel. Can you open notification settings?', ['open_panel:markets', 'open_settings:notifications']],
      ['Open the Markets panel. Then open investigation inv_abc123', ['open_investigation', 'open_panel:markets']],
      ['Open the Markets panel. How do I cancel my subscription?', ['open_panel:markets', 'open_billing']],
    ]), []);
  });

  it('runs a command when the how-to request is its own sentence', () => {
    const ukraine = summarize('Zoom the map to Ukraine');
    const fires = summarize('Hide the Fires layer');
    assert.deepEqual([ukraine.length, fires.length], [1, 1]);
    assert.deepEqual(mismatches([
      ['Open notification settings. How to set up alerts?', ['open_settings:notifications']],
      ['Open notification settings. Show me how to set up alerts.', ['open_settings:notifications']],
      ['Open investigation inv_abc123. Show me how to read it.', ['open_investigation']],
      ['Zoom the map to Ukraine. Show me how to read the layers.', ukraine],
      ['Hide the Fires layer. Show me how to read the map.', fires],
      ['Open the Markets panel. Show me how to read it.', ['open_panel:markets']],
      ['Open the Markets panel. Show me how to open notification settings.', ['open_panel:markets']],
      ['Open the Markets panel. Can you show me how to open notification settings?', ['open_panel:markets']],
      ['Open the Markets panel. Show me how to pin inv_abc123', ['open_panel:markets']],
      ['Open the Markets panel. Show me how to zoom the map to Asia.', ['open_panel:markets']],
      ['Show me how to open notification settings.', []],
      ['How to pin inv_abc123?', []],
    ]), []);
    // A message that opens with a how-to question stays a question for the
    // settings, investigation and map builders, as it was before.
    assert.deepEqual(mismatches([
      ['Show me how to open notification settings. Then zoom the map to Ukraine.', []],
      ['Show me how to open notification settings. Open display settings.', []],
      ['Show me how to read the map. I need to know whether I should zoom the map to Asia.', []],
      ['Show me how to read it. Open investigation inv_abc123', []],
    ]), []);
  });

  it('opens the settings section its own command names', () => {
    const account = summarize('Open account settings');
    assert.deepEqual(account.length, 1);
    assert.deepEqual(mismatches([
      ['Open account settings and turn on the display layer', account],
      ['Turn on notifications and open display settings', ['open_settings:display']],
      ['Open notification settings and show the theme', ['open_settings:notifications']],
      ['Open account settings and explain how to change the theme.', account],
      ['Open display settings', ['open_settings:display']],
      ['Open settings for dark mode', ['open_settings:display']],
      ['Go to settings and change the theme', ['open_settings:display']],
    ]), []);
  });

  it('pins or opens the investigation its own command names', () => {
    const investigation = (query: string) =>
      buildActionEvents(query).flatMap((action) =>
        action.type === 'pin_investigation' || action.type === 'open_investigation'
          ? [`${action.type}:${action.investigationId}`]
          : []);
    assert.deepEqual(
      [
        'Open investigation inv_abc123 and pin inv_def456',
        'Open investigation inv_abc123 and pin inv_def456 and explain how to read them',
        'Pin inv_def456 and open inv_abc123',
        'Pin the investigation and open inv_abc123',
        'Open my investigation inv_abc123. Is inv_def456 related?',
      ].map(investigation),
      [
        ['pin_investigation:inv_def456'],
        ['pin_investigation:inv_def456'],
        ['pin_investigation:inv_def456'],
        ['pin_investigation:inv_abc123'],
        ['open_investigation:inv_abc123'],
      ],
    );
  });

  it('keeps the request away from the settings, map and chart matchers', () => {
    assert.deepEqual(mismatches([
      ['Open Markets and explain how to open settings', ['open_panel:markets']],
      ['Open Markets and show me how to open settings', ['open_panel:markets']],
      ['Open Markets and show me how to zoom the map to Asia', ['open_panel:markets']],
      ['Open Markets and tell me how to chart oil prices', ['open_panel:markets']],
      ['Zoom the map to Ukraine and show me where the fighting is', ['focus_country:UA']],
    ]), []);
  });

  it('still offers what the request itself asks of billing or a chart', () => {
    assert.deepEqual(mismatches([
      ['Open Markets and tell me how to cancel my subscription', ['open_panel:markets', 'open_billing']],
      ['Open Markets and show me a chart of oil prices', ['open_panel:markets', 'suggest-widget']],
      ['Open notification settings and tell me how to cancel my subscription', ['open_settings:notifications', 'open_billing']],
      ['Go to settings, then tell me how to cancel my subscription', [...summarize('Go to settings'), 'open_billing']],
    ]), []);
  });

  // The billing chip leads to Account settings, so one of the two is enough.
  it('offers no billing chip beside an Account settings command', () => {
    assert.deepEqual(mismatches([
      ['Open account settings and tell me how to cancel my subscription', ['open_settings:account']],
      ['Open billing settings and explain how to cancel my subscription', ['open_settings:account']],
      ['Open account settings. Show me how to cancel my subscription.', ['open_settings:account']],
      ['Open account settings. How do I cancel my subscription?', ['open_settings:account']],
    ]), []);
  });

  it('runs an investigation command that ends in a question mark', () => {
    const cases: Array<[string, string[]]> = [];
    for (const name of ['inv_abc123', 'investigation inv_abc123', 'the investigation inv_abc123', 'my investigation inv_abc123']) {
      for (const tail of ['', '?', ' and tell me what changed?', ', then explain what it means?']) {
        for (const verb of ['Open', 'Pull up', 'Bring up', 'Go to', 'Show', 'Show me', 'Focus on']) {
          cases.push([`${verb} ${name}${tail}`, ['open_investigation']]);
        }
        for (const verb of ['Pin', 'Save']) cases.push([`${verb} ${name}${tail}`, ['pin_investigation']]);
      }
    }
    assert.deepEqual(mismatches(cases), []);
    assert.deepEqual(mismatches([
      ['Is investigation inv_abc123 still open?', []],
      ['What does investigation inv_abc123 show?', []],
      ['Did anyone open investigation inv_abc123?', []],
      ['Open investigation into what changed?', []],
    ]), []);
  });

  it('offers the chart a chart request asks for before a how-to request', () => {
    assert.deepEqual(mismatches([
      ['Show me a chart of oil prices and explain how to read it', ['suggest-widget']],
      ['Show me a chart of oil prices, then tell me how to interpret it', ['suggest-widget']],
      ['Can you show me a graph of gold prices and show me how to read it?', ['suggest-widget']],
      ['Show me a chart of oil prices. Show me how to read it.', ['suggest-widget']],
      ['Open Markets and explain how to read it. Show me a chart of oil prices.', ['open_panel:markets', 'suggest-widget']],
      ['Chart oil prices and explain how to read it', ['suggest-widget']],
      ['Give me a visualization of gas prices and explain how to read it', ['suggest-widget']],
      ['Make a chart of oil prices, then tell me how to interpret it', ['suggest-widget']],
      ['Create a graph of gold prices and show me how to read it', ['suggest-widget']],
      ['Build a dashboard and explain how to open settings', ['suggest-widget']],
      ['Make a chart of oil prices and explain how to open settings and zoom the map to Japan', ['suggest-widget']],
      ['Give me a chart of Brent, then explain how to pin inv_abc123', ['suggest-widget']],
      // Only the whole message shows that this one is about a price chart.
      ['Chart Brent. Show me how to plot price trends.', ['suggest-widget']],
      ['Show me how to chart oil prices', []],
      ['Show me how to read this. Show me a chart of oil prices.', []],
      ['Open Markets. Show me how to chart oil prices.', ['open_panel:markets']],
      ['Open Markets and explain how to read it and show me a chart of oil prices', ['open_panel:markets']],
    ]), []);
  });

  it('still reads a how-to about the command itself as a question', () => {
    assert.deepEqual(mismatches([
      ['Show me how to open Markets and explain why', []],
      ['Could you show me how to open the Forecasts panel?', []],
      ['Can you show me how to open notification settings?', []],
      ['Tell me about Iran and explain how to open the Markets panel', []],
      ['How to open the Markets panel?', []],
      ['Where can I open Market Breadth?', []],
      ['Open borders and explain how to price the risk', []],
      ['Open Markets and show restraint is the message from the Fed', []],
    ]), []);
  });

  // The request is cut only from a sentence that opens with a command. Cut from
  // these, the words before it would reach the settings, investigation and map
  // matchers.
  it('leaves a sentence that does not open with a command whole', () => {
    assert.deepEqual(mismatches([
      ['I wonder if you could open settings and explain how to use them', []],
      ['I would open notification settings and explain how to set alerts', []],
      ['Maybe pin inv_abc123 and explain how to read it', []],
      ['We should open investigation inv_abc123 and tell me how to share it', []],
      ['Traders zoom the map to Asia and explain how to read it', []],
    ]), []);
  });
});

// The settings, investigation and map builders search more of the message than
// one clause. A change that lets a new kind of message through their question
// gates can make them act on a part that is not a command. Each part below
// names its own panel, section, layer, country, investigation or chart, so an action
// that no command part asks for is visible.
describe('WM Analyst dashboard commands — only a command part produces an action', () => {
  function targets(query: string): string[] {
    return buildActionEvents(query).flatMap((action) => {
      switch (action.type) {
        case 'open_panel': return [`panel:${action.panelId}`];
        case 'open_settings': return [`settings:${action.section ?? ''}`];
        case 'set_layers': return Object.entries(action.layers).map(([key, on]) => `layer:${key}=${on}`);
        case 'focus_country': return [`country:${action.iso2}`];
        case 'set_view': return [`view:${action.view}`];
        case 'open_investigation': return [`open:${action.investigationId}`];
        case 'pin_investigation': return [`pin:${action.investigationId}`];
        default: return [action.type];
      }
    });
  }

  const COMMANDS = [
    'Open the Markets panel', 'Open display settings', 'Open investigation inv_abc123', 'Pin inv_def456',
    'Zoom the map to Ukraine', 'Hide the Fires layer', 'Turn on the Conflict Zones layer', 'Can you open the Market Breadth panel',
  ];
  // Some how-to requests name two steps: both belong to the question.
  const HOW_TOS = [
    'explain how to open account settings and zoom the map to Japan', 'show me how to pin inv_zzz999 and hide the Military Bases layer',
    'tell me how to zoom the map to Egypt', 'explain how to open the Forecasts panel', 'show me how to hide the Pipelines layer',
    'show me what moved in Brazil', 'show me why inv_yyy888 matters', 'show me how to chart gold prices',
  ];
  const PLAIN_REQUESTS = ['tell me what changed in my notifications', 'explain what it means', 'summarize the outlook for Germany'];
  const QUESTIONS = [
    'How do I open sources settings?', 'Did anyone pin inv_qqq111?', 'What is happening in Taiwan?', 'How do I open the Crypto panel?',
    'Show me how to open map settings.', 'How to zoom the map to Egypt?', 'Where can I hide the Pipelines layer?',
  ];
  // What the parts above name, as commands. If one stops resolving, the part
  // that names it can no longer show a leak.
  const NAMED_ELSEWHERE = [
    'Open account settings', 'Open sources settings', 'Open map settings', 'Open notification settings', 'Pin inv_zzz999',
    'Open the Forecasts panel', 'Open the Crypto panel', 'Hide the Military Bases layer', 'Hide the Pipelines layer',
    'Zoom the map to Japan', 'Zoom the map to Egypt', 'Zoom the map to Brazil', 'Zoom the map to Germany', 'Zoom the map to Taiwan',
    'Chart gold prices',
  ];
  const lower = (text: string) => text.replace(/^[A-Z]/, (letter) => letter.toLowerCase());
  const upper = (text: string) => text.replace(/^[a-z]/, (letter) => letter.toUpperCase());
  const asSentence = (howTo: string) => upper(howTo.replace(/^(?:explain|tell me)/, 'show me'));

  it('uses parts that are commands, and parts that are not', () => {
    assert.deepEqual([...COMMANDS, ...NAMED_ELSEWHERE].filter((command) => targets(command).length !== 1), []);
    assert.deepEqual([...HOW_TOS, ...PLAIN_REQUESTS, ...QUESTIONS].filter((part) => targets(upper(part)).length > 0), []);
  });

  it('emits no action that a command part does not ask for', () => {
    const messages: Array<{ query: string; commands: string[] }> = [];
    for (const first of COMMANDS) {
      for (const second of COMMANDS) {
        if (first === second) continue;
        const commands = [first, second];
        for (const howTo of HOW_TOS) {
          messages.push(
            { query: `${first} and ${howTo} and ${lower(second)}`, commands },
            { query: `${first} and ${howTo}, then ${lower(second)}`, commands },
            { query: `${first}, then ${lower(second)} and ${howTo}`, commands },
            { query: `${first} and ${howTo}. ${second}.`, commands },
            { query: `${asSentence(howTo)}. ${first}, then ${lower(second)}`, commands },
          );
        }
        for (const request of PLAIN_REQUESTS) {
          messages.push({ query: `${first} and ${request} and ${lower(second)}`, commands });
        }
        for (const question of QUESTIONS) {
          messages.push(
            { query: `${first}. ${question} ${second}.`, commands },
            { query: `${question} ${first}, then ${lower(second)}`, commands },
          );
        }
      }
      for (const howTo of HOW_TOS) {
        for (const question of QUESTIONS) {
          messages.push(
            { query: `${first} and ${howTo}. ${question}`, commands: [first] },
            { query: `${question} ${first} and ${howTo}`, commands: [first] },
            { query: `${first}. ${asSentence(howTo)}. ${question}`, commands: [first] },
          );
        }
      }
    }
    const unasked = messages.flatMap(({ query, commands }) => {
      const asked = new Set(commands.flatMap(targets));
      const extra = targets(query).filter((target) => !asked.has(target));
      return extra.length ? [`"${query}" emits ${extra.join(', ')}, which no command in it asks for`] : [];
    });
    assert.deepEqual(unasked.slice(0, 10), []);
    assert.equal(unasked.length, 0);
  });
});

describe('WM Analyst dashboard commands — chip labels and the reply prompt', () => {
  function baseCtx(): AnalystContext {
    return {
      timestamp: 'Tue, 01 Dec 2026 04:00:00 GMT',
      worldBrief: '',
      riskScores: '',
      marketImplications: '',
      forecasts: '',
      marketData: '',
      macroSignals: '',
      predictionMarkets: '',
      countryBrief: '',
      liveHeadlines: '',
      relevantArticles: '',
      energyExposure: '',
      coalSpotPrice: '',
      gasSpotTtf: '',
      activeSources: ['Brief'],
      degraded: false,
    };
  }

  it('labels chips from the catalog, not from the user text', () => {
    const [panel] = buildActionEvents('open market breadth');
    assert.equal(panel?.label, 'Open Market Breadth');
    const [country] = buildActionEvents('zoom the map to saudi arabia');
    assert.equal(country?.type, 'focus_country');
    assert.match(country?.label ?? '', /Saudi Arabia/);
    const [layers] = buildActionEvents('turn on the fires and aviation layers');
    assert.equal(layers?.type, 'set_layers');
    assert.match(layers?.label ?? '', /Fires/);
    assert.match(layers?.label ?? '', /Aviation/);
  });

  it('names a newly reachable panel in the reply prompt', () => {
    const query = 'Open Market Breadth';
    const system = buildAnalystMessages({
      context: baseCtx(),
      domainFocus: 'all',
      history: [],
      query,
      actions: buildActionEvents(query),
    })[0]?.content ?? '';
    assert.match(system, /the Market Breadth panel/);
  });

  it('names the country instead of its raw ISO code in the reply prompt for focus_country (#11951)', () => {
    for (const [query, expectedName, iso2] of [
      ['Zoom the map to Brazil', 'Brazil', 'BR'],
      ['Focus the map on Canada', 'Canada', 'CA'],
    ] as const) {
      const actions = buildActionEvents(query);
      assert.equal(actions[0]?.type, 'focus_country');
      const system = buildAnalystMessages({
        context: baseCtx(),
        domainFocus: 'all',
        history: [],
        query,
        actions,
      })[0]?.content ?? '';
      assert.match(system, new RegExp(`Focus the dashboard map on ${expectedName}\\b`));
      assert.doesNotMatch(system, new RegExp(`country\\s+${iso2}\\b`),
        `reply prompt must not leak raw ISO code "${iso2}"`);
    }
  });

  it('falls back gracefully when focus_country carries an unrecognized ISO code (#11951)', () => {
    const system = buildAnalystMessages({
      context: baseCtx(),
      domainFocus: 'all',
      history: [],
      query: 'Focus the map',
      actions: [{ type: 'focus_country', iso2: 'XX' }],
    })[0]?.content ?? '';
    assert.match(system, /Focus the dashboard map on the requested country\b/);
    assert.doesNotMatch(system, /\bXX\b/);
  });
});
