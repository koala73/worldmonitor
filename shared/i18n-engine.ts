export type TranslationDictionary = Record<string, unknown>;

export interface I18nTranslateOptions {
  count?: number | string;
  defaultValue?: unknown;
  lng?: string;
  returnObjects?: boolean;
  [key: string]: unknown;
}

export interface I18nInitOptions {
  lng?: string;
  fallbackLng?: string;
  resources?: Record<string, TranslationDictionary>;
  parseMissingKeyHandler?: (key: string, defaultValue?: string) => string;
  returnNull?: boolean;
}

export interface I18nEngine {
  isInitialized: boolean;
  language: string;
  init(options?: I18nInitOptions): void;
  addResourceBundle(lng: string, resources: TranslationDictionary, deep?: boolean, overwrite?: boolean): void;
  hasResourceBundle(lng: string): boolean;
  removeResourceBundle(lng: string): void;
  getResourceBundle(lng: string): TranslationDictionary | undefined;
  changeLanguage(lng: string): void;
  t(key: string, options?: I18nTranslateOptions): string;
  tRaw(key: string, options?: I18nTranslateOptions): unknown;
}

const INTERPOLATION_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
const pluralRulesCache = new Map<string, Intl.PluralRules>();

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value: unknown): value is TranslationDictionary {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) {
    const out: TranslationDictionary = {};
    for (const key of Object.keys(value)) {
      // Never copy a key that could reach or replace a prototype.
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      out[key] = cloneValue(value[key]);
    }
    return out;
  }
  return value;
}

function mergeInto(target: TranslationDictionary, source: TranslationDictionary, overwrite: boolean): void {
  for (const key of Object.keys(source)) {
    // Never copy a key that could reach or replace a prototype.
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const incoming = source[key];
    const existing = hasOwn(target, key) ? target[key] : undefined;
    if (isPlainObject(existing) && isPlainObject(incoming)) {
      mergeInto(existing, incoming, overwrite);
    } else if (overwrite || !hasOwn(target, key)) {
      target[key] = cloneValue(incoming);
    }
  }
}

function lookupPath(root: TranslationDictionary | undefined, key: string): unknown {
  if (!root || !key) return undefined;
  if (hasOwn(root, key)) return root[key];
  const parts = key.split('.');
  let current: unknown = root;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (!isPlainObject(current) || !hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

function getPluralRules(lng: string): Intl.PluralRules {
  let rules = pluralRulesCache.get(lng);
  if (!rules) {
    try {
      rules = new Intl.PluralRules(lng);
    } catch {
      rules = pluralRulesCache.get('en') ?? new Intl.PluralRules('en');
    }
    pluralRulesCache.set(lng, rules);
  }
  return rules;
}

function lookupOptionValue(options: I18nTranslateOptions, name: string): { found: boolean; value: unknown } {
  if (hasOwn(options, name)) {
    return { found: true, value: options[name] };
  }
  if (!name.includes('.')) return { found: false, value: undefined };
  const parts = name.split('.');
  let current: unknown = options;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (!isPlainObject(current) || !hasOwn(current, part)) {
      return { found: false, value: undefined };
    }
    current = current[part];
  }
  return { found: true, value: current };
}

function interpolate(template: string, options?: I18nTranslateOptions): string {
  if (!options || !template.includes('{{')) return template;
  return template.replace(INTERPOLATION_RE, (match, name: string) => {
    const resolved = lookupOptionValue(options, name);
    if (!resolved.found) return match;
    if (resolved.value === undefined || resolved.value === null) return '';
    return String(resolved.value);
  });
}

function resolveInBundle(
  bundle: TranslationDictionary | undefined,
  lng: string,
  key: string,
  count: number | undefined,
  returnObjects: boolean,
  returnNull: boolean,
): { found: boolean; value: unknown } {
  if (!bundle) return { found: false, value: undefined };

  const accept = (value: unknown): boolean => {
    if (value === undefined) return false;
    if (value === null) return returnObjects && returnNull;
    return returnObjects || typeof value === 'string';
  };

  if (count !== undefined) {
    if (count === 0) {
      const zeroVal = lookupPath(bundle, `${key}_zero`);
      if (accept(zeroVal)) return { found: true, value: zeroVal };
    }
    const category = getPluralRules(lng).select(count);
    const catVal = lookupPath(bundle, `${key}_${category}`);
    if (accept(catVal)) return { found: true, value: catVal };
    if (category !== 'other') {
      const otherVal = lookupPath(bundle, `${key}_other`);
      if (accept(otherVal)) return { found: true, value: otherVal };
    }
  }

  const exactVal = lookupPath(bundle, key);
  if (accept(exactVal)) return { found: true, value: exactVal };
  return { found: false, value: undefined };
}

export function createI18nEngine(): I18nEngine {
  const bundles = new Map<string, TranslationDictionary>();
  let initialized = false;
  let currentLanguage = 'en';
  let fallbackLanguage = 'en';
  let returnNull = true;
  let missingKeyHandler: ((key: string, defaultValue?: string) => string) | undefined;

  function addResourceBundle(
    lng: string,
    resources: TranslationDictionary,
    deep = true,
    overwrite = true,
  ): void {
    // Registering a non-object would make hasResourceBundle() true for a
    // language with no strings, and the loader would never retry it.
    if (!isPlainObject(resources)) {
      throw new TypeError(`i18n: resource bundle for "${lng}" is not an object`);
    }
    const existing = bundles.get(lng);
    if (deep && existing) {
      mergeInto(existing, resources, overwrite);
      return;
    }
    bundles.set(lng, cloneValue(resources) as TranslationDictionary);
  }

  function tRaw(key: string, options?: I18nTranslateOptions): unknown {
    const targetLng = (typeof options?.lng === 'string' && options.lng) || currentLanguage || fallbackLanguage;
    const count = typeof options?.count === 'number' && Number.isFinite(options.count) ? options.count : undefined;
    const returnObjects = options?.returnObjects === true;

    const primary = resolveInBundle(bundles.get(targetLng), targetLng, key, count, returnObjects, returnNull);
    if (primary.found) {
      return typeof primary.value === 'string' ? interpolate(primary.value, options) : primary.value;
    }

    if (targetLng !== fallbackLanguage) {
      const fallback = resolveInBundle(bundles.get(fallbackLanguage), fallbackLanguage, key, count, returnObjects, returnNull);
      if (fallback.found) {
        return typeof fallback.value === 'string' ? interpolate(fallback.value, options) : fallback.value;
      }
    }

    if (options && hasOwn(options, 'defaultValue') && options.defaultValue !== undefined) {
      if (typeof options.defaultValue !== 'string') return options.defaultValue;
      const defaultValue = interpolate(options.defaultValue, options);
      // i18next also ran parseMissingKeyHandler(key, defaultValue) here, so a
      // strict prerender guard still sees keys rescued only by a default.
      return missingKeyHandler ? missingKeyHandler(key, defaultValue) : defaultValue;
    }

    if (missingKeyHandler) {
      return missingKeyHandler(key);
    }

    return key;
  }

  return {
    get isInitialized() {
      return initialized;
    },
    get language() {
      return currentLanguage;
    },
    set language(lng: string) {
      currentLanguage = lng;
    },
    init(options: I18nInitOptions = {}) {
      currentLanguage = options.lng || 'en';
      fallbackLanguage = options.fallbackLng || 'en';
      returnNull = options.returnNull ?? true;
      missingKeyHandler = options.parseMissingKeyHandler;
      if (options.resources) {
        for (const [lng, dict] of Object.entries(options.resources)) {
          addResourceBundle(lng, dict, true, true);
        }
      }
      initialized = true;
    },
    addResourceBundle,
    hasResourceBundle(lng: string) {
      return bundles.has(lng);
    },
    removeResourceBundle(lng: string) {
      bundles.delete(lng);
    },
    getResourceBundle(lng: string) {
      return bundles.get(lng);
    },
    changeLanguage(lng: string) {
      currentLanguage = lng;
    },
    t(key: string, options?: I18nTranslateOptions): string {
      return tRaw(key, options) as string;
    },
    tRaw,
  };
}

/**
 * Normalize the first tag whose base language is `en` or in `supported`, or
 * return null. Unsupported, empty and missing tags are skipped, so a stale
 * `?lang=xx` or stored choice falls through to the next source instead of
 * forcing English (the i18next detector chain skipped them the same way).
 */
export function pickSupportedLanguage(
  candidates: ReadonlyArray<string | null | undefined>,
  supported: ReadonlySet<string>,
  normalize: (tag: string) => string,
): string | null {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate) continue;
    const base = candidate.toLowerCase().replace(/_/g, '-').split('-')[0] || '';
    if (base === 'en' || supported.has(base)) return normalize(candidate);
  }
  return null;
}

/**
 * Resolve the first supported browser language from `navigator.languages` / `navigator.language`.
 */
export function detectNavigatorLanguage(
  supported: ReadonlySet<string>,
  normalize: (tag: string) => string,
): string {
  if (typeof navigator === 'undefined') return 'en';
  const candidates: string[] = [];
  if (Array.isArray(navigator.languages)) candidates.push(...navigator.languages);
  candidates.push(navigator.language);
  return pickSupportedLanguage(candidates, supported, normalize) ?? 'en';
}
