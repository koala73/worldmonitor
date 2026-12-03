import type { ExpressionSpecification } from 'maplibre-gl';
import { getCurrentLanguageTag } from '@/services/i18n';

type TileScript = 'Arabic' | 'Cyrillic' | 'Devanagari' | 'Greek' | 'Han' | 'Hangul' | 'Mixed-Japanese' | 'Thai';

interface LabelLanguage {
  /** Localized tile fields, most specific first. */
  fields: readonly string[];
  /** Show the feature's own `name` when its `script` is one of these. */
  nativeScripts?: readonly TileScript[];
  /** Drop the provider's uppercase transform: MapLibre uppercases in the browser's locale, not the reader's. */
  keepCase?: true;
}

/**
 * Label rules per catalogue language. A language with no row reads English.
 *
 * Chinese is the only language where the three tile sources this app can load
 * disagree on the field name. Measured against the live sources on 2026-08-14
 * (`vector_layers[].fields` of each TileJSON, and a z10 tile decoded for
 * Taipei, Beijing and Hong Kong):
 *
 *   Protomaps (the default basemap)  name:zh-Hans, name:zh-Hant — no `name:zh`
 *   OpenFreeMap (the fallback style) all three
 *   CARTO                            name:zh only
 *
 * So both scripts list their script-tagged field first and `name:zh` second.
 *
 * `nativeScripts` matches the Protomaps `script` property, which names the
 * script of the feature's local `name`. Latin names carry no `script`, and
 * OpenFreeMap and CARTO features carry none at all, so the native name is only
 * ever chosen on an explicit non-Latin match and the fallback providers read
 * the localized field, then English.
 *
 * Hindi reads `name:hi`, not the pre-shaped `pgf:` fields only Protomaps
 * carries: MapLibre 6.10 draws Devanagari grapheme clusters with the browser's
 * text engine, which shaped them correctly on Protomaps and OpenFreeMap in
 * Chrome and WebKit. CARTO's glyph server lacks most Devanagari letters, so
 * Hindi labels there lose characters.
 */
const LABEL_LANGUAGES: Record<string, LabelLanguage> = {
  bg: { fields: ['name:bg'], nativeScripts: ['Cyrillic'] },
  cs: { fields: ['name:cs'] },
  fr: { fields: ['name:fr'] },
  de: { fields: ['name:de'] },
  el: { fields: ['name:el'], nativeScripts: ['Greek'], keepCase: true },
  es: { fields: ['name:es'] },
  hr: { fields: ['name:hr'] },
  hu: { fields: ['name:hu'] },
  it: { fields: ['name:it'] },
  pl: { fields: ['name:pl'] },
  pt: { fields: ['name:pt'] },
  nl: { fields: ['name:nl'] },
  sv: { fields: ['name:sv'] },
  ru: { fields: ['name:ru'], nativeScripts: ['Cyrillic'] },
  uk: { fields: ['name:uk'], nativeScripts: ['Cyrillic'] },
  ar: { fields: ['name:ar'], nativeScripts: ['Arabic'] },
  fa: { fields: ['name:fa'], nativeScripts: ['Arabic'] },
  zh: { fields: ['name:zh-Hans', 'name:zh'], nativeScripts: ['Han'] },
  'zh-TW': { fields: ['name:zh-Hant', 'name:zh'], nativeScripts: ['Han'] },
  ja: { fields: ['name:ja'], nativeScripts: ['Han', 'Mixed-Japanese'] },
  ko: { fields: ['name:ko'], nativeScripts: ['Hangul'] },
  ro: { fields: ['name:ro'] },
  tr: { fields: ['name:tr'], keepCase: true },
  th: { fields: ['name:th'], nativeScripts: ['Thai'] },
  hi: { fields: ['name:hi'], nativeScripts: ['Devanagari'] },
  vi: { fields: ['name:vi'] },
};

const ENGLISH: LabelLanguage = { fields: [] };

const ENGLISH_FIELDS: ExpressionSpecification[] = [['get', 'name:en'], ['get', 'name']];

interface MapStyleLayer {
  id: string;
  type?: string;
}

interface MapStyle {
  layers?: MapStyleLayer[];
}

interface LocalizableMap {
  getStyle?: () => MapStyle | null | undefined;
  getLayoutProperty?: (layerId: string, property: 'text-field') => unknown;
  setLayoutProperty?: (layerId: string, property: 'text-field' | 'text-transform', value: ExpressionSpecification | 'none') => void;
}

/**
 * Reads the full tag rather than the stripped code: the table is keyed by
 * catalogue language, and `zh-TW` collapsed to `zh` can only ever find the
 * Simplified row.
 */
function getLabelLanguage(lang?: string): LabelLanguage {
  return LABEL_LANGUAGES[lang ?? getCurrentLanguageTag()] ?? ENGLISH;
}

/**
 * The reader's fields, then the native name for a script they read, then
 * English. The native branch ends in English rather than null because a null
 * branch does not type-check as a `formatted` text-field.
 */
export function getLocalizedNameExpression(lang?: string): ExpressionSpecification {
  const { fields, nativeScripts } = getLabelLanguage(lang);
  const fallback: ExpressionSpecification[] = nativeScripts
    ? [['case', ['in', ['get', 'script'], ['literal', [...nativeScripts]]], ['get', 'name'], ['coalesce', ...ENGLISH_FIELDS]]]
    : ENGLISH_FIELDS;

  return ['coalesce', ...fields.map((field): ExpressionSpecification => ['get', field]), ...fallback];
}

export function isLocalizableTextField(textField: unknown): boolean {
  if (!textField) return false;

  if (typeof textField === 'string') {
    return /\{name[^}]*\}/.test(textField);
  }

  if (typeof textField === 'object') {
    const s = JSON.stringify(textField);
    const hasName =
      s.includes('"name"') ||
      s.includes('"name:') ||
      s.includes('"name_en"') ||
      s.includes('"name_int"') ||
      s.includes('{name');
    return hasName;
  }

  return false;
}

export function localizeMapLabels(map: LocalizableMap | null | undefined): void {
  if (!map) return;

  const style = map?.getStyle?.();
  if (!style?.layers) return;

  const expr = getLocalizedNameExpression();
  const { keepCase } = getLabelLanguage();

  for (const layer of style.layers) {
    if (layer.type !== 'symbol') continue;

    let textField: unknown;
    try {
      textField = map.getLayoutProperty?.(layer.id, 'text-field');
    } catch {
      continue;
    }

    if (!isLocalizableTextField(textField)) continue;

    try {
      map.setLayoutProperty?.(layer.id, 'text-field', expr);
      if (keepCase) map.setLayoutProperty?.(layer.id, 'text-transform', 'none');
    } catch {}
  }
}
