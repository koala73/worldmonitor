import {
  createI18nEngine,
  detectNavigatorLanguage,
  pickSupportedLanguage,
  type I18nTranslateOptions,
  type TranslationDictionary,
} from '../../shared/i18n-engine';
import { landingByPath } from '../../shared/indexable-landing-locales';
import en from './locales/en.json';
import { throwOnMissingStaticTranslation } from './static-i18n-guard';
import { isTraditionalChineseTag, resolveEffectiveWelcomeContentLanguage } from './welcome-language';

// The dashboard's languages in src/services/i18n.ts order, then the languages
// only this root ships. `id` exists for the prerendered /id/ homepage; the
// dashboard has no Indonesian dictionary (tests/pro-locale-registry.test.mjs).
const SUPPORTED_LANGUAGES = ['en', 'bg', 'cs', 'fr', 'de', 'el', 'es', 'hr', 'hu', 'it', 'pl', 'pt', 'nl', 'sv', 'ru', 'uk', 'ar', 'fa', 'zh', 'zh-TW', 'ja', 'ko', 'ro', 'tr', 'th', 'vi', 'hi', 'sw', 'id'] as const;
type SupportedLanguage = typeof SUPPORTED_LANGUAGES[number];
const SUPPORTED_SET = new Set<SupportedLanguage>(SUPPORTED_LANGUAGES);
const loadedLanguages = new Set<SupportedLanguage>(['en']);

export const i18nEngine = createI18nEngine();

const RTL_LANGUAGES = new Set(['ar', 'fa']);

const localeModules = import.meta.glob<TranslationDictionary>(
  ['./locales/*.json', '!./locales/en.json'],
  { import: 'default' },
);

function normalize(lng: string): SupportedLanguage {
  // isTraditionalChineseTag comes from welcome-language so this root has one
  // copy of the rule, not two that can drift; the resolution has to run before
  // the region suffix is stripped or zh-TW/zh-HK/zh-Hant collapse onto `zh`.
  if (isTraditionalChineseTag(lng)) return 'zh-TW';
  const base = (lng || 'en').toLowerCase().split('-')[0] || 'en';
  return SUPPORTED_SET.has(base as SupportedLanguage) ? base as SupportedLanguage : 'en';
}

async function ensureLoaded(lng: string): Promise<SupportedLanguage> {
  const n = normalize(lng);
  if (loadedLanguages.has(n)) return n;
  const loader = localeModules[`./locales/${n}.json`];
  const translation = loader ? await loader() : en as TranslationDictionary;
  i18nEngine.addResourceBundle(n, translation, true, true);
  loadedLanguages.add(n);
  return n;
}

// IETF BCP 47 region codes for og:locale (so social-card renderers pick the
// right preview language). Falls back to ${lang}_${LANG.toUpperCase()} for
// anything not in this map.
//
// Mirror of ogLocaleMap in src/App.ts. The two packages have separate Vite
// roots and bundlers and can't share an import — keep the tables aligned by
// hand when adding a locale here OR there. `id` is the one entry with no
// counterpart there: it is a language only this root ships.
const OG_LOCALE: Record<string, string> = {
  en: 'en_US', bg: 'bg_BG', cs: 'cs_CZ', fr: 'fr_FR', de: 'de_DE', el: 'el_GR',
  es: 'es_ES', hr: 'hr_HR', hu: 'hu_HU', it: 'it_IT', pl: 'pl_PL', pt: 'pt_BR',
  nl: 'nl_NL', sv: 'sv_SE', ru: 'ru_RU', uk: 'uk_UA', ar: 'ar_SA', fa: 'fa_IR', zh: 'zh_CN',
  'zh-TW': 'zh_TW',
  ja: 'ja_JP', ko: 'ko_KR', ro: 'ro_RO', tr: 'tr_TR', th: 'th_TH', vi: 'vi_VN',
  hi: 'hi_IN', sw: 'sw_TZ', id: 'id_ID',
};

function applyMetaTags(prefix = 'meta', contentLanguage = currentLanguageBase()): void {
  const title = i18nEngine.t(`${prefix}.title`);
  const desc = i18nEngine.t(`${prefix}.description`);
  const ogTitle = i18nEngine.t(`${prefix}.ogTitle`);
  const ogDesc = i18nEngine.t(`${prefix}.ogDescription`);

  document.title = title;
  const set = (sel: string, val: string) => {
    const el = document.querySelector(sel);
    if (el) el.setAttribute('content', val);
  };
  set('meta[name="description"]', desc);
  set('meta[property="og:title"]', ogTitle);
  set('meta[property="og:description"]', ogDesc);
  set(
    'meta[property="og:locale"]',
    OG_LOCALE[contentLanguage] || `${contentLanguage}_${contentLanguage.toUpperCase()}`,
  );
  set('meta[name="twitter:title"]', ogTitle);
  set('meta[name="twitter:description"]', ogDesc);
}

/**
 * Path-prefixed landings (`/es/`) pin the document language so prerendered
 * Spanish HTML hydrates as Spanish even when the browser is English. Query
 * string and navigator stay the detection path on `/` and `/pro`.
 */
export function pinnedWelcomeContentLanguage(): SupportedLanguage | null {
  if (typeof window === 'undefined' || typeof window.location === 'undefined') return null;
  const landing = landingByPath(window.location.pathname);
  if (!landing || landing.isDefault) return null;
  return SUPPORTED_SET.has(landing.id as SupportedLanguage)
    ? landing.id as SupportedLanguage
    : null;
}

function languageOverride(): string | null {
  if (typeof window === 'undefined' || typeof window.location === 'undefined') return null;
  const queryLang = new URLSearchParams(window.location.search).get('lang')?.trim();
  return pickSupportedLanguage([queryLang], SUPPORTED_SET, normalize);
}

/** Carry only the supported language override into a fresh internal link. */
export function withLanguageOverride(path: string): string {
  const lang = languageOverride();
  if (!lang) return path;
  const url = new URL(path, window.location.origin);
  url.searchParams.set('lang', lang);
  return url.pathname + url.search + url.hash;
}

function detectBrowserLanguage(): SupportedLanguage {
  return (languageOverride() ?? detectNavigatorLanguage(SUPPORTED_SET, normalize)) as SupportedLanguage;
}

// Marketing site has no language switcher — querystring (`?lang=fr`) is the
// only manual override on `/` and `/pro`. Detection order on those URLs is
// querystring → navigator. Indexable landings (`/es/` and siblings) pin from
// the path first so crawlers and direct visits keep the prerendered locale.
// We intentionally drop the legacy `localStorage` step + auto-cache: a stale
// `i18nextLng=en` stamp from any earlier visit would otherwise pin a French
// browser to English forever and silently bury the localized copy we ship.
//
// CONSEQUENCE: the `?lang=` querystring is EPHEMERAL application state — it
// does not persist across in-page navigations that strip the search string.
// Shareable/bookmarkable locale URLs on `/` therefore need to retain `?lang=XX`,
// but they remain base-canonical and are not advertised as indexable hreflang
// documents. Path-prefixed landings are the indexable equivalents.
export async function initI18n(options?: { metaPrefix?: string }): Promise<void> {
  const metaPrefix = options?.metaPrefix ?? 'meta';
  if (i18nEngine.isInitialized) return;
  // One-time migration: drop the legacy `i18nextLng` auto-cache so users
  // whose browser is e.g. French but who got pinned to `en` on any past
  // visit get auto-recovered to navigator-driven detection.
  try { localStorage.removeItem('i18nextLng'); } catch { /* private mode */ }
  const pinned = metaPrefix === 'welcome.meta' ? pinnedWelcomeContentLanguage() : null;
  const initialLang = pinned ?? detectBrowserLanguage();
  i18nEngine.init({
    resources: { en: en as TranslationDictionary },
    lng: initialLang,
    fallbackLng: 'en',
  });
  const detected = await ensureLoaded(i18nEngine.language || 'en');
  if (detected !== 'en') i18nEngine.changeLanguage(detected);
  const base = normalize(i18nEngine.language || detected);
  const contentLanguage = metaPrefix === 'welcome.meta'
    ? effectiveWelcomeContentLanguage()
    : base;
  if (metaPrefix === 'welcome.meta' && contentLanguage !== base) {
    // Keep the translation engine aligned with the content we are about to
    // hydrate. Leaving the engine on an untranslated locale would render through
    // per-key fallbacks and can diverge from the English SSR tree.
    i18nEngine.changeLanguage(contentLanguage);
  }
  document.documentElement.setAttribute(
    'lang',
    contentLanguage === 'zh' ? 'zh-CN' : contentLanguage,
  );
  if (RTL_LANGUAGES.has(contentLanguage)) {
    document.documentElement.setAttribute('dir', 'rtl');
  } else {
    document.documentElement.removeAttribute('dir');
  }
  applyMetaTags(metaPrefix, contentLanguage);
}

export async function initStaticI18n(localeId = 'en'): Promise<void> {
  if (!i18nEngine.isInitialized) {
    i18nEngine.init({
      resources: { en: en as TranslationDictionary },
      lng: 'en',
      fallbackLng: 'en',
      parseMissingKeyHandler: throwOnMissingStaticTranslation,
    });
  }
  const loaded = await ensureLoaded(localeId);
  if (currentLanguageBase() !== loaded) {
    i18nEngine.changeLanguage(loaded);
  }
}

export function currentLanguageBase(): string {
  // normalize(), not a raw split: resource bundles are registered under the
  // normalized code, so stripping the region would look up a `zh` bundle that
  // a Traditional-Chinese reader never loaded.
  return normalize(i18nEngine.language || 'en');
}

/**
 * The welcome SSR is English until a locale ships genuinely translated
 * `welcome.*` resources. Missing namespaces and copies identical to English
 * therefore keep English document metadata and hydrate the truthful SSR.
 */
export function effectiveWelcomeContentLanguage(): string {
  const pinned = pinnedWelcomeContentLanguage();
  if (pinned) return pinned;
  const currentLanguage = currentLanguageBase();
  const resources = i18nEngine.getResourceBundle(currentLanguage);
  return resolveEffectiveWelcomeContentLanguage(
    currentLanguage,
    (en as TranslationDictionary).welcome,
    resources,
  );
}

export function t(key: string, options?: I18nTranslateOptions): string {
  return i18nEngine.t(key, options);
}

/**
 * Look up a translation that's expected to be an array (e.g. localized
 * pricing tier feature lists). Returns null when the key resolves to a
 * non-array (typical when the locale hasn't translated this entry yet) so
 * callers can fall back to their English source-of-truth without leaking
 * the raw key as a string.
 */
export function tArray(key: string): string[] | null {
  const value: unknown = i18nEngine.tRaw(key, { returnObjects: true, defaultValue: null });
  return Array.isArray(value) && value.every((v): v is string => typeof v === 'string') ? value : null;
}
