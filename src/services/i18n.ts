import {
  createI18nEngine,
  detectNavigatorLanguage,
  pickSupportedLanguage,
  type I18nTranslateOptions,
  type TranslationDictionary,
} from '../../shared/i18n-engine';

import { enqueueSentryCall } from '@/bootstrap/sentry-defer';
import { resolveLanguageTag } from '@/shared/language-tags';
import { EXPLICIT_LOCALE_KEY, readQueryLanguage, stripQueryLanguage } from '@/utils/i18n-url';
import { LatestRequestGuard } from '@/utils/latest-request-guard';

// Keep only first-paint English strings in the entry chunk. The full English
// dictionary is loaded through localeModules so it can split like other locales.
import enShellTranslation from '../locales/en.shell.json';

// Explicit-choice localStorage key. Written ONLY when the user manually picks
// a language via Settings → Language. Auto-detected navigator results never
// write to localStorage so they cannot override the user's actual browser
// locale on future visits. Anyone whose browser is French now sees French
// automatically; the moment they pick another language explicitly, that choice
// persists here.

const SUPPORTED_LANGUAGES = ['en', 'bg', 'cs', 'fr', 'de', 'el', 'es', 'hr', 'hu', 'it', 'pl', 'pt', 'nl', 'sv', 'ru', 'uk', 'ar', 'fa', 'zh', 'zh-TW', 'ja', 'ko', 'ro', 'tr', 'th', 'vi', 'hi', 'sw'] as const;
type SupportedLanguage = typeof SUPPORTED_LANGUAGES[number];

// Window event fired once the full (non-shell) dictionary for the active
// language has been merged into i18nEngine. The App listens for it to heal any
// raw-key placeholders rendered during the shell-only first-paint window.
// Shared constant so producer (here) and consumer (App.ts) can't drift.
export const I18N_RESOURCES_LOADED_EVENT = 'wm:i18n:resources-loaded';
export interface I18nResourcesLoadedDetail {
  language: SupportedLanguage;
}

const I18N_ENGINE_KEY = Symbol.for('worldmonitor.i18nEngine');
const globalI18nStore = globalThis as Record<symbol, ReturnType<typeof createI18nEngine> | undefined>;
export const i18nEngine = (globalI18nStore[I18N_ENGINE_KEY] ??= createI18nEngine());

const SUPPORTED_LANGUAGE_SET = new Set<SupportedLanguage>(SUPPORTED_LANGUAGES);
const loadedLanguages = new Set<SupportedLanguage>();
const languageChangeGuard = new LatestRequestGuard();

// Lazy-load only the locale that's actually needed — all others stay out of the bundle.
const localeModules = import.meta.glob<TranslationDictionary>(
  ['../locales/*.json', '!../locales/en.shell.json'],
  { import: 'default' },
);

const RTL_LANGUAGES = new Set(['ar', 'fa']);

function normalizeLanguage(lng: string): SupportedLanguage {
  return resolveLanguageTag(lng, SUPPORTED_LANGUAGE_SET) as SupportedLanguage;
}

function applyDocumentDirection(lang: string): void {
  const base = lang.split('-')[0] || lang;
  const isTraditionalChinese = normalizeLanguage(lang) === 'zh-TW';
  const documentLang = isTraditionalChinese ? 'zh-TW' : base === 'zh' ? 'zh-CN' : base;
  document.documentElement.setAttribute('lang', documentLang);
  if (RTL_LANGUAGES.has(base)) {
    document.documentElement.setAttribute('dir', 'rtl');
  } else {
    document.documentElement.removeAttribute('dir');
  }
}

async function ensureLanguageLoaded(lng: string): Promise<SupportedLanguage> {
  const normalized = normalizeLanguage(lng);
  if (loadedLanguages.has(normalized) && i18nEngine.hasResourceBundle(normalized)) {
    return normalized;
  }

  let translation: TranslationDictionary;
  const loader = localeModules[`../locales/${normalized}.json`];
  if (!loader) {
    console.warn(`No locale file for "${normalized}", falling back to English`);
    const englishLoader = localeModules['../locales/en.json'];
    if (englishLoader) {
      translation = await englishLoader();
    } else {
      // Last-resort fallback: install the shell-only subset under this code.
      // This is a degraded bundle (first-paint keys only); log it so the
      // permanent partial state isn't silently indistinguishable from success.
      console.warn(`Full English locale unavailable; installing shell-only bundle for "${normalized}"`);
      translation = enShellTranslation as TranslationDictionary;
    }
  } else {
    translation = await loader();
  }

  i18nEngine.addResourceBundle(normalized, translation, true, true);
  loadedLanguages.add(normalized);
  return normalized;
}

function notifyLanguageResourcesLoaded(language: SupportedLanguage): void {
  if (normalizeLanguage(i18nEngine.language || 'en') !== language) return;

  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<I18nResourcesLoadedDetail>(I18N_RESOURCES_LOADED_EVENT, { detail: { language } }),
    );
  }
}

const ENGLISH_PRELOAD_MAX_ATTEMPTS = 3;
const ENGLISH_PRELOAD_BASE_DELAY_MS = 2000;

async function preloadEnglishTranslation(attempt = 0): Promise<void> {
  if (loadedLanguages.has('en')) return;
  return ensureLanguageLoaded('en')
    .then((language) => notifyLanguageResourcesLoaded(language))
    .catch((error) => {
      // English now lives in its own lazy chunk. If that chunk fails, the eager
      // shell still renders first paint, but non-shell English keys stay raw for
      // the rest of the session — for the majority (English) cohort. Retry with
      // bounded backoff, then once more when connectivity returns, and surface
      // the failure to Sentry so the degraded state isn't silent.
      console.warn(`Failed to preload full English locale (attempt ${attempt + 1})`, error);
      enqueueSentryCall((s) => s.captureException(error, {
        tags: { module: 'i18n', locale: 'en', action: 'preloadEnglishTranslation' },
        level: 'warning',
      }));

      if (loadedLanguages.has('en')) return;
      if (attempt + 1 < ENGLISH_PRELOAD_MAX_ATTEMPTS) {
        const delayMs = ENGLISH_PRELOAD_BASE_DELAY_MS * 2 ** attempt;
        setTimeout(() => preloadEnglishTranslation(attempt + 1), delayMs);
      } else if (typeof window !== 'undefined') {
        window.addEventListener('online', () => preloadEnglishTranslation(0), { once: true });
      }
    });
}

function detectInitialLanguage(): SupportedLanguage {
  // Detection order:
  // 1. wmQuery: shareable application-language URLs such as /dashboard?lang=fa.
  //    These remain base-canonical and are not advertised as separately
  //    indexable hreflang documents.
  // 2. wmExplicit: reads ONLY the explicit-choice key (`wm-locale-explicit`).
  //    Returns undefined when unset so detection falls through to navigator.
  // 3. navigator: browser preference list.
  // A source holding an unsupported tag is skipped, not resolved to English.
  const queryLang = typeof window !== 'undefined' && typeof window.location !== 'undefined'
    ? readQueryLanguage(window.location.href)
    : undefined;
  let explicit: string | null = null;
  try {
    explicit = localStorage.getItem(EXPLICIT_LOCALE_KEY);
  } catch { /* private mode */ }
  const preferred = pickSupportedLanguage([queryLang, explicit], SUPPORTED_LANGUAGE_SET, normalizeLanguage);
  return (preferred ?? detectNavigatorLanguage(SUPPORTED_LANGUAGE_SET, normalizeLanguage)) as SupportedLanguage;
}

// Initialize i18n
export async function initI18n({ waitForFullTranslation = false }: { waitForFullTranslation?: boolean } = {}): Promise<void> {
  if (i18nEngine.isInitialized) {
    const currentLanguage = normalizeLanguage(i18nEngine.language || 'en');
    await ensureLanguageLoaded(currentLanguage);
    applyDocumentDirection(i18nEngine.language || currentLanguage);
    return;
  }

  // One-time migration: i18next-browser-languagedetector previously cached
  // every detection result here, so users whose browser is now French but
  // who landed on `en` at any point in the past stayed stuck on English.
  // Drop the legacy auto-cache once. The new explicit-choice key
  // (`wm-locale-explicit`) is preserved untouched.
  try { localStorage.removeItem('i18nextLng'); } catch { /* private mode */ }

  const detectedLanguage = detectInitialLanguage();
  i18nEngine.init({
    lng: detectedLanguage,
    fallbackLng: 'en',
    resources: {
      en: enShellTranslation as TranslationDictionary,
    },
  });

  if (detectedLanguage === 'en') {
    if (waitForFullTranslation) await preloadEnglishTranslation();
    else void preloadEnglishTranslation();
  } else {
    await Promise.all([
      ensureLanguageLoaded(detectedLanguage),
      ensureLanguageLoaded('en'),
    ]);
    i18nEngine.changeLanguage(detectedLanguage);
  }

  applyDocumentDirection(i18nEngine.language || detectedLanguage);
}

// Helper to translate
export function t(key: string, options?: I18nTranslateOptions): string {
  return i18nEngine.t(key, options);
}

// Helper to change language. Persists to the explicit-choice key so the
// detector picks it up on next load instead of falling through to navigator.
//
// To revert to navigator-based auto-detection later (e.g. a future
// "Use browser language" option in Settings → Language), call
// `localStorage.removeItem(EXPLICIT_LOCALE_KEY)` and reload — the next
// initI18n() will fall through `wmExplicit` and detect from navigator.
// We deliberately don't ship that helper now since no UI consumes it.
export async function changeLanguage(lng: string): Promise<boolean> {
  const request = languageChangeGuard.begin();
  const normalized = await ensureLanguageLoaded(lng);
  if (!languageChangeGuard.isCurrent(request)) return false;

  i18nEngine.changeLanguage(normalized);
  if (!languageChangeGuard.isCurrent(request)) return false;

  try { localStorage.setItem(EXPLICIT_LOCALE_KEY, normalized); } catch { /* private mode */ }
  applyDocumentDirection(normalized);
  // Drop any `?lang=` from the URL before reloading. `wmQuery` is first in
  // detection order, so a stale query param would out-rank the explicit choice
  // we just persisted and silently revert the language on this very reload.
  try {
    const stripped = stripQueryLanguage(window.location.href);
    if (stripped !== window.location.href) {
      window.history.replaceState(window.history.state, '', stripped);
    }
  } catch { /* history unavailable */ }
  window.location.reload(); // Simple reload to update all components for now
  return true;
}

// Helper to get current language (normalized to short code)
export function getCurrentLanguage(): string {
  const lang = i18nEngine.language || 'en';
  return lang.split('-')[0]!;
}

/**
 * The active language as a full catalogue tag — `zh-TW`, never collapsed to `zh`.
 *
 * `getCurrentLanguage()` strips the region because most callers want the FEED
 * language, where Traditional and Simplified readers want the same thing: both
 * read the same Chinese-language sources. Use this accessor instead where the
 * caller is sensitive to the SCRIPT — which entry the language picker marks as
 * selected, and how dates and numbers format, differ between the two even though
 * the feeds do not.
 */
export function getCurrentLanguageTag(): string {
  return normalizeLanguage(i18nEngine.language || 'en');
}

export function getLocale(): string {
  // Script-sensitive: zh-TW formats dates, numbers and relative times differently
  // from zh-CN. Tags that are already full BCP-47 locales fall through the map
  // unchanged — it exists only to expand bare base codes.
  const lang = getCurrentLanguageTag();
  const map: Record<string, string> = { en: 'en-US', bg: 'bg-BG', cs: 'cs-CZ', el: 'el-GR', fa: 'fa-IR', zh: 'zh-CN', pt: 'pt-BR', ja: 'ja-JP', ko: 'ko-KR', ro: 'ro-RO', tr: 'tr-TR', th: 'th-TH', vi: 'vi-VN', hi: 'hi-IN' };
  return map[lang] || lang;
}

export const LANGUAGES = [
  { code: 'en', label: 'English', flag: '🇬🇧' },
  { code: 'bg', label: 'Български', flag: '🇧🇬' },
  { code: 'ar', label: 'العربية', flag: '🇸🇦' },
  { code: 'fa', label: 'فارسی', flag: '🇮🇷' },
  { code: 'cs', label: 'Čeština', flag: '🇨🇿' },
  { code: 'zh', label: '简体中文', flag: '🇨🇳' },
  { code: 'zh-TW', label: '繁體中文', flag: '🇹🇼' },
  { code: 'fr', label: 'Français', flag: '🇫🇷' },
  { code: 'de', label: 'Deutsch', flag: '🇩🇪' },
  { code: 'el', label: 'Ελληνικά', flag: '🇬🇷' },
  { code: 'es', label: 'Español', flag: '🇪🇸' },
  { code: 'hr', label: 'Hrvatski', flag: '🇭🇷' },
  { code: 'hu', label: 'Magyar', flag: '🇭🇺' },
  { code: 'it', label: 'Italiano', flag: '🇮🇹' },
  { code: 'pl', label: 'Polski', flag: '🇵🇱' },
  { code: 'pt', label: 'Português', flag: '🇵🇹' },
  { code: 'nl', label: 'Nederlands', flag: '🇳🇱' },
  { code: 'sv', label: 'Svenska', flag: '🇸🇪' },
  { code: 'ru', label: 'Русский', flag: '🇷🇺' },
  { code: 'uk', label: 'Українська', flag: '🇺🇦' },
  { code: 'ja', label: '日本語', flag: '🇯🇵' },
  { code: 'ko', label: '한국어', flag: '🇰🇷' },
  { code: 'ro', label: 'Română', flag: '🇷🇴' },
  { code: 'th', label: 'ไทย', flag: '🇹🇭' },
  { code: 'tr', label: 'Türkçe', flag: '🇹🇷' },
  { code: 'vi', label: 'Tiếng Việt', flag: '🇻🇳' },
  { code: 'hi', label: 'हिन्दी', flag: '🇮🇳' },
  { code: 'sw', label: 'Kiswahili', flag: '🇹🇿' },
];
