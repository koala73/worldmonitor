import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import { createPropertyExpression, latest } from '@maplibre/maplibre-gl-style-spec';

async function loadMapLocale(defaultLang = 'en') {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const sourcePath = resolve(__dirname, '..', 'src', 'utils', 'map-locale.ts');
  const source = readFileSync(sourcePath, 'utf-8');
  const importLine = "import { getCurrentLanguageTag } from '@/services/i18n';";
  const patched = source.replace(importLine, `const getCurrentLanguageTag = () => '${defaultLang}';`);
  // A silent no-match would leave the '@/services/i18n' alias in a data: URL
  // import, which fails to resolve — but say which line moved rather than
  // making the next reader work that back from a module-resolution error.
  if (patched === source) {
    throw new Error(`[map-locale test] stub target not found in map-locale.ts: ${importLine}`);
  }
  const transformed = transformSync(patched, {
    loader: 'ts',
    format: 'esm',
    target: 'es2020',
  });
  const dataUrl = `data:text/javascript;base64,${Buffer.from(transformed.code).toString('base64')}`;
  return import(dataUrl);
}

const enMod = await loadMapLocale('en');
const arMod = await loadMapLocale('ar');
const trMod = await loadMapLocale('tr');

const {
  getLocalizedNameExpression,
  isLocalizableTextField,
  localizeMapLabels,
} = enMod;

const CATALOGUE = [
  'en', 'bg', 'cs', 'fr', 'de', 'el', 'es', 'hr', 'hu', 'it', 'pl', 'pt', 'nl', 'sv', 'ru', 'uk',
  'ar', 'fa', 'zh', 'zh-TW', 'ja', 'ko', 'ro', 'tr', 'th', 'hi', 'vi', 'sw',
];

/** The label MapLibre draws for this feature, evaluated by the style spec's own expression engine. */
function label(lang: string, properties: Record<string, string>): string {
  const compiled = createPropertyExpression(
    getLocalizedNameExpression(lang),
    'layers[0].layout.text-field',
    latest.layout_symbol['text-field'],
  );
  if (compiled.result !== 'success') {
    throw new Error(`lang=${lang}: ${compiled.value.map((e: { message: string }) => e.message).join('; ')}`);
  }
  const formatted = compiled.value.evaluate({ zoom: 5 }, { type: 1, properties, geometry: [] });
  return formatted.sections.map((s: { text: string }) => s.text).join('');
}

// Property fixtures in the shape of decoded tiles. Protomaps features carry
// `script` for non-Latin local names; OpenFreeMap and CARTO features carry none.
const TEHRAN = { name: 'تهران', 'name:en': 'Tehran', script: 'Arabic' };
const HIROSHIMA = { name: '広島市', 'name:en': 'Hiroshima', script: 'Han' };
const AGRA_PROTOMAPS = { name: 'Agra', 'name:hi': 'आगरा', 'name:en': 'Agra' };
const BEIJING_OPENFREEMAP = { name: '北京市', 'name:en': 'Beijing' };

describe('basemap label for each reader', () => {
  it('compiles for every catalogue language', () => {
    for (const lang of CATALOGUE) {
      assert.doesNotThrow(() => label(lang, TEHRAN), `lang=${lang}`);
    }
  });

  it('shows a Persian reader the local Persian name', () => {
    assert.equal(label('fa', TEHRAN), 'تهران');
  });

  it('shows a Japanese reader the local kanji name', () => {
    assert.equal(label('ja', HIROSHIMA), '広島市');
  });

  it('prefers the reader’s field over the native name', () => {
    assert.equal(label('ja', { name: 'Москва', 'name:ja': 'モスクワ', 'name:en': 'Moscow', script: 'Cyrillic' }), 'モスクワ');
  });

  it('shows a Korean reader a Hangul local name but not a Han one', () => {
    assert.equal(label('ko', { name: '부산', 'name:en': 'Busan', script: 'Hangul' }), '부산');
    assert.equal(label('ko', HIROSHIMA), 'Hiroshima');
  });

  it('shows a Thai reader the Thai local name where the archive has no name:th', () => {
    assert.equal(label('th', { name: 'กรุงเทพมหานคร', 'name:en': 'Bangkok', script: 'Thai' }), 'กรุงเทพมหานคร');
  });

  it('shows a Hindi reader name:hi, and a Devanagari local name where it is missing', () => {
    assert.equal(label('hi', AGRA_PROTOMAPS), 'आगरा');
    assert.equal(label('hi', { name: 'धनगढी', 'name:en': 'Dhangadhi', script: 'Devanagari' }), 'धनगढी');
    assert.equal(label('hi', { name: 'Lucknow', 'name:en': 'Lucknow' }), 'Lucknow');
  });

  it('keeps Latin-script readers on their own field, then English, for non-Latin places', () => {
    assert.equal(label('fr', BEIJING_OPENFREEMAP), 'Beijing');
    assert.equal(label('fr', { ...BEIJING_OPENFREEMAP, script: 'Han' }), 'Beijing');
    assert.equal(label('fr', { ...BEIJING_OPENFREEMAP, 'name:fr': 'Pékin' }), 'Pékin');
  });

  it('reads English, not the local name, on sources without a script property', () => {
    for (const lang of ['ja', 'ko', 'zh', 'fa', 'hi']) {
      assert.equal(label(lang, BEIJING_OPENFREEMAP), 'Beijing', `lang=${lang}`);
    }
  });

  it('reads name:vi for Vietnamese', () => {
    assert.equal(label('vi', { name: 'กรุงเทพมหานคร', 'name:vi': 'Băng Cốc', 'name:en': 'Bangkok', script: 'Thai' }), 'Băng Cốc');
  });

  it('reads English, then the local name, for English and for languages with no row', () => {
    assert.deepEqual(getLocalizedNameExpression('en'), ['coalesce', ['get', 'name:en'], ['get', 'name']]);
    for (const lang of ['en', 'sw', 'xx', '']) {
      assert.equal(label(lang, TEHRAN), 'Tehran', `lang=${lang}`);
      assert.equal(label(lang, { name: 'Wakanda' }), 'Wakanda', `lang=${lang}`);
    }
  });

  it('uses the active language when none is passed', () => {
    assert.deepEqual(enMod.getLocalizedNameExpression(), getLocalizedNameExpression('en'));
    assert.deepEqual(arMod.getLocalizedNameExpression(), getLocalizedNameExpression('ar'));
  });
});

describe('Chinese labels', () => {
  // Protomaps — the default basemap — has name:zh-Hans and name:zh-Hant and
  // no name:zh; CARTO has name:zh only.
  const TAIPEI_PROTOMAPS = { name: '臺北市', 'name:zh-Hant': '臺北市', 'name:zh-Hans': '台北市', 'name:en': 'Taipei', script: 'Han' };
  const TAIPEI_CARTO = { name: '臺北市', 'name:zh': '台北市', 'name:en': 'Taipei' };

  it('gives each script its own field on Protomaps', () => {
    assert.equal(label('zh-TW', TAIPEI_PROTOMAPS), '臺北市');
    assert.equal(label('zh', TAIPEI_PROTOMAPS), '台北市');
  });

  it('falls to name:zh, ahead of English, on CARTO', () => {
    assert.equal(label('zh-TW', TAIPEI_CARTO), '台北市');
    assert.equal(label('zh', TAIPEI_CARTO), '台北市');
  });
});

describe('Protomaps field names', () => {
  // The Chinese rows are only correct while the default basemap spells the
  // fields this way. @protomaps/basemaps ships that list, so the assertion
  // reads the source of truth rather than a copy of it: if upstream renames or
  // drops a script variant, this reds instead of the labels silently going
  // English.
  it('declares zh-Hant and zh-Hans as separate languages', async () => {
    const { language_script_pairs } = await import('@protomaps/basemaps');
    const langs = new Set(language_script_pairs.map((p: { lang: string }) => p.lang));

    assert.ok(langs.has('zh-Hant'), 'Protomaps no longer declares zh-Hant');
    assert.ok(langs.has('zh-Hans'), 'Protomaps no longer declares zh-Hans');
    assert.ok(!langs.has('zh'), 'Protomaps now declares a plain zh — the second hop can be reconsidered');
  });
});

// ── isLocalizableTextField ──────────────────────────────────────────

describe('isLocalizableTextField', () => {
  describe('string tokens', () => {
    it('accepts standard name tokens', () => {
      assert.equal(isLocalizableTextField('{name_en}'), true);
      assert.equal(isLocalizableTextField('{name}'), true);
      assert.equal(isLocalizableTextField('{name:latin}'), true);
      assert.equal(isLocalizableTextField('{name:en}'), true);
      assert.equal(isLocalizableTextField('{name_int}'), true);
    });

    it('rejects non-name string tokens', () => {
      assert.equal(isLocalizableTextField('{housenumber}'), false);
      assert.equal(isLocalizableTextField('{ref}'), false);
      assert.equal(isLocalizableTextField('{class}'), false);
      assert.equal(isLocalizableTextField('{route}'), false);
    });

    it('accepts mixed tokens containing a name field', () => {
      // Rare but possible: "{name}\n{name:en}" bilingual labels
      assert.equal(isLocalizableTextField('{name}\n{name:en}'), true);
    });
  });

  describe('falsy / non-object values', () => {
    it('rejects null', () => assert.equal(isLocalizableTextField(null), false));
    it('rejects undefined', () => assert.equal(isLocalizableTextField(undefined), false));
    it('rejects empty string', () => assert.equal(isLocalizableTextField(''), false));
    it('rejects false', () => assert.equal(isLocalizableTextField(false), false));
    it('rejects zero', () => assert.equal(isLocalizableTextField(0), false));
  });

  describe('expression arrays', () => {
    it('accepts expression referencing name_en', () => {
      assert.equal(isLocalizableTextField(['get', 'name_en']), true);
    });

    it('accepts already-localized coalesce expression', () => {
      // After localizeMapLabels runs, text-fields become this
      assert.equal(
        isLocalizableTextField(['coalesce', ['get', 'name:fr'], ['get', 'name:en'], ['get', 'name']]),
        true,
      );
    });

    it('rejects expression without name references', () => {
      assert.equal(isLocalizableTextField(['get', 'ref']), false);
      assert.equal(isLocalizableTextField(['coalesce', ['get', 'class']]), false);
    });
  });

  describe('stop objects', () => {
    it('accepts stop objects with name tokens', () => {
      assert.equal(
        isLocalizableTextField({ stops: [[8, '{name_en}'], [13, '{name}']] }),
        true,
      );
    });

    it('rejects stop objects without name tokens', () => {
      assert.equal(
        isLocalizableTextField({ stops: [[8, '{ref}'], [13, '{class}']] }),
        false,
      );
    });
  });

  describe('format expressions', () => {
    it('accepts MapLibre format expressions containing name', () => {
      // Some styles use: ["format", ["get","name"], {}, "\n", {}, ["get","name:en"], {"font-scale":0.8}]
      const formatExpr = ['format', ['get', 'name'], {}, '\n', {}, ['get', 'name:en'], { 'font-scale': 0.8 }];
      assert.equal(isLocalizableTextField(formatExpr), true);
    });
  });
});

// ── localizeMapLabels ───────────────────────────────────────────────

/** A MapLibre map stand-in that records every layout write. */
function createMockMap(
  layers: Array<{ id: string; type: string }>,
  textFields: Map<string, unknown>,
  opts?: { getThrows?: Set<string>; setThrows?: Set<string> },
) {
  const setCalls: Array<{ id: string; prop: string; value: unknown }> = [];
  return {
    setCalls,
    map: {
      getStyle: () => ({ layers }),
      getLayoutProperty: (layerId: string) => {
        if (opts?.getThrows?.has(layerId)) throw new Error('layer removed');
        return textFields.get(layerId);
      },
      setLayoutProperty: (layerId: string, prop: string, value: unknown) => {
        if (opts?.setThrows?.has(layerId)) throw new Error('cannot set');
        setCalls.push({ id: layerId, prop, value });
      },
    },
  };
}

describe('localizeMapLabels', () => {
  const ENGLISH = ['coalesce', ['get', 'name:en'], ['get', 'name']];

  it('rewrites only localizable symbol text-field properties', () => {
    const layers = [
      { id: 'waterway_label', type: 'symbol' },
      { id: 'place_city', type: 'symbol' },
      { id: 'housenumber', type: 'symbol' },
      { id: 'landcover', type: 'fill' },
      { id: 'removed_during_pass', type: 'symbol' },
      { id: 'set_fails', type: 'symbol' },
    ];

    const textFields = new Map<string, unknown>([
      ['waterway_label', '{name_en}'],
      ['place_city', { stops: [[8, '{name_en}'], [13, '{name}']] }],
      ['housenumber', '{housenumber}'],
      ['set_fails', '{name}'],
    ]);

    const { map, setCalls } = createMockMap(layers, textFields, {
      getThrows: new Set(['removed_during_pass']),
      setThrows: new Set(['set_fails']),
    });

    localizeMapLabels(map);

    assert.deepEqual(
      setCalls,
      [
        { id: 'waterway_label', prop: 'text-field', value: ENGLISH },
        { id: 'place_city', prop: 'text-field', value: ENGLISH },
      ],
    );
  });

  it('drops the uppercase transform on localized layers for Turkish', () => {
    const layers = [
      { id: 'places_country', type: 'symbol' },
      { id: 'housenumber', type: 'symbol' },
    ];
    const textFields = new Map<string, unknown>([
      ['places_country', ['get', 'name']],
      ['housenumber', '{housenumber}'],
    ]);
    const { map, setCalls } = createMockMap(layers, textFields);

    trMod.localizeMapLabels(map);

    assert.deepEqual(
      setCalls.map(({ id, prop, value }) => (prop === 'text-transform' ? { id, prop, value } : { id, prop })),
      [
        { id: 'places_country', prop: 'text-field' },
        { id: 'places_country', prop: 'text-transform', value: 'none' },
      ],
    );
  });

  it('leaves the text transform alone for other languages', () => {
    const layers = [{ id: 'places_country', type: 'symbol' }];
    const textFields = new Map<string, unknown>([['places_country', ['get', 'name']]]);
    for (const mod of [enMod, arMod]) {
      const { map, setCalls } = createMockMap(layers, textFields);
      mod.localizeMapLabels(map);
      assert.deepEqual(setCalls.map((c) => c.prop), ['text-field']);
    }
  });

  it('writes the active language’s expression', () => {
    const layers = [{ id: 'place_country', type: 'symbol' }];
    const textFields = new Map<string, unknown>([['place_country', '{name_en}']]);
    const { map, setCalls } = createMockMap(layers, textFields);

    arMod.localizeMapLabels(map);

    assert.deepEqual(setCalls, [{ id: 'place_country', prop: 'text-field', value: getLocalizedNameExpression('ar') }]);
  });

  it('is safe when style is missing', () => {
    assert.doesNotThrow(() => localizeMapLabels({ getStyle: () => null }));
    assert.doesNotThrow(() => localizeMapLabels({}));
  });

  it('is safe when map is null or undefined', () => {
    assert.doesNotThrow(() => localizeMapLabels(null));
    assert.doesNotThrow(() => localizeMapLabels(undefined));
  });

  it('skips fill/line/circle layers entirely', () => {
    const layers = [
      { id: 'water', type: 'fill' },
      { id: 'roads', type: 'line' },
      { id: 'points', type: 'circle' },
    ];
    const { map, setCalls } = createMockMap(layers, new Map());
    localizeMapLabels(map);
    assert.equal(setCalls.length, 0);
  });

  it('is idempotent — a second pass over its own output writes the same value', () => {
    const layers = [{ id: 'place_city', type: 'symbol' }];
    const textFields = new Map<string, unknown>([['place_city', '{name_en}']]);
    const { map, setCalls } = createMockMap(layers, textFields);

    arMod.localizeMapLabels(map);
    textFields.set('place_city', setCalls[0]!.value);
    arMod.localizeMapLabels(map);

    assert.equal(setCalls.length, 2);
    assert.deepEqual(setCalls[0]!.value, setCalls[1]!.value);
  });
});

// ── Regression: real CARTO CDN dark-matter layer patterns ───────────

describe('CARTO dark-matter style compatibility', () => {
  // Exact text-field patterns from the live CARTO CDN style
  const CARTO_LAYERS: Array<{ id: string; type: string; tf: unknown; shouldLocalize: boolean }> = [
    { id: 'waterway_label', type: 'symbol', tf: '{name_en}', shouldLocalize: true },
    { id: 'watername_ocean', type: 'symbol', tf: '{name}', shouldLocalize: true },
    { id: 'watername_sea', type: 'symbol', tf: '{name}', shouldLocalize: true },
    { id: 'watername_lake', type: 'symbol', tf: { stops: [[8, '{name_en}'], [13, '{name}']] }, shouldLocalize: true },
    { id: 'place_hamlet', type: 'symbol', tf: { stops: [[8, '{name_en}'], [14, '{name}']] }, shouldLocalize: true },
    { id: 'place_country_1', type: 'symbol', tf: '{name_en}', shouldLocalize: true },
    { id: 'place_capital_dot_z7', type: 'symbol', tf: '{name_en}', shouldLocalize: true },
    { id: 'poi_stadium', type: 'symbol', tf: '{name}', shouldLocalize: true },
    { id: 'poi_park', type: 'symbol', tf: '{name}', shouldLocalize: true },
    { id: 'roadname_minor', type: 'symbol', tf: '{name}', shouldLocalize: true },
    { id: 'roadname_major', type: 'symbol', tf: '{name}', shouldLocalize: true },
    { id: 'housenumber', type: 'symbol', tf: '{housenumber}', shouldLocalize: false },
  ];

  for (const { id, tf, shouldLocalize } of CARTO_LAYERS) {
    it(`${shouldLocalize ? 'localizes' : 'skips'} "${id}" (text-field: ${JSON.stringify(tf).slice(0, 40)})`, () => {
      assert.equal(isLocalizableTextField(tf), shouldLocalize);
    });
  }

  it('localizes all expected layers and skips housenumber in full mock', () => {
    const layers = CARTO_LAYERS.map((l) => ({ id: l.id, type: l.type }));
    const textFields = new Map<string, unknown>(CARTO_LAYERS.map((l) => [l.id, l.tf]));
    const { map, setCalls } = createMockMap(layers, textFields);

    localizeMapLabels(map);

    const localizedIds = new Set(setCalls.map((c) => c.id));
    for (const layer of CARTO_LAYERS) {
      if (layer.shouldLocalize) {
        assert.ok(localizedIds.has(layer.id), `expected "${layer.id}" to be localized`);
      } else {
        assert.ok(!localizedIds.has(layer.id), `expected "${layer.id}" to NOT be localized`);
      }
    }
  });
});

// ── RTL text: built into MapLibre 6, no plugin ─────────────────────
//
// MapLibre 6 shapes Arabic and reorders bidirectional text itself (bidi-js is
// bundled into its worker) and deprecates `setRTLTextPlugin`. Keeping the call
// after the #8209 upgrade did worse than nothing: MapLibre 6's worker loads a
// non-`.mjs` plugin URL with `globalThis.eval`, which the dashboard CSP has no
// `'unsafe-eval'` for, so every RTL-bearing tile rejected with `call to eval()
// blocked by CSP` (WORLDMONITOR-12T: 354 Firefox events in the first six hours
// after deploy; Chromium's `unsafe-eval … Content Security Policy` wording was
// silently dropped by `ignoreErrors`) and the self-hosted plugin replaced the
// built-in shaping with nothing at all.

describe('RTL text plugin', () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));

  it('DeckGLMap does not register the deprecated RTL plugin (WORLDMONITOR-12T)', () => {
    const source = readFileSync(resolve(__dirname, '..', 'src', 'components', 'DeckGLMap.ts'), 'utf-8');
    assert.ok(!/\.setRTLTextPlugin\(|\.getRTLTextPluginStatus\(|mapbox-gl-rtl-text/.test(source),
      'DeckGLMap.ts still references the RTL plugin — MapLibre 6 evals a non-.mjs plugin in its worker, which the CSP blocks');
  });
});
