/**
 * i18n bootstrap for the DOM-behavioral gate tests (#5634).
 *
 * `i18nEngine` is a module singleton that the app initialises in `initI18n()`.
 * Nothing initialises it under test, and an uninitialised engine echoes back
 * raw keys from `t()` — so `initTestI18n()` loads the REAL production
 * dictionary and then asserts a probe key actually resolved to non-raw copy.
 */

import { i18nEngine } from '@/services/i18n';

import en from '@/locales/en.json';
import zhHans from '@/locales/zh.json';
import zhHant from '@/locales/zh-TW.json';

/**
 * Initialise the i18n singleton with the real English dictionary.
 *
 * Deliberately NOT `initI18n()` from `@/services/i18n`: that path runs
 * navigator language detection, localStorage migration and an async
 * `import.meta.glob` preload whose timing would make copy assertions racy.
 * The dictionary here is the same file that preload ends up merging, so the
 * strings under test are the ones users see.
 */
export async function initTestI18n(): Promise<void> {
  if (!i18nEngine.isInitialized) {
    i18nEngine.init({
      lng: 'en',
      fallbackLng: 'en',
      resources: { en: en as Record<string, unknown> },
    });
  }

  // Fail loudly rather than let the suite pass on unresolved keys.
  const probe = i18nEngine.t('components.exportGate.upgradeCta');
  if (typeof probe !== 'string' || probe.length === 0 || probe === 'components.exportGate.upgradeCta') {
    throw new Error(`[dom-harness] i18n did not initialise — t() returned ${String(probe)}`);
  }
}

/** Translate through the same singleton the components use. */
export function tt(key: string, options?: Record<string, unknown>): string {
  return i18nEngine.t(key, options);
}

/**
 * Point the singleton at one of the two Chinese catalogues, switchable.
 *
 * Separate from `initTestI18n()` because the zh-TW behavioural tests are all
 * COMPARISONS between the two scripts — asserting one in isolation cannot tell
 * a working fix from a hardcoded string. Both dictionaries are registered up
 * front so the switch is synchronous from the caller's point of view.
 *
 * Verifies the language actually took, and that its dictionary resolved: a tag
 * silently collapsing `zh-TW` to `zh` is the exact bug class these tests exist
 * to catch, so it must not be able to hide inside the harness.
 */
export async function useChineseCatalogue(lng: 'zh' | 'zh-TW'): Promise<void> {
  if (!i18nEngine.isInitialized) {
    i18nEngine.init({
      lng,
      fallbackLng: 'en',
      resources: {
        zh: zhHans as Record<string, unknown>,
        'zh-TW': zhHant as Record<string, unknown>,
      },
    });
  } else {
    if (!i18nEngine.hasResourceBundle('zh')) {
      i18nEngine.addResourceBundle('zh', zhHans as Record<string, unknown>, true, true);
    }
    if (!i18nEngine.hasResourceBundle('zh-TW')) {
      i18nEngine.addResourceBundle('zh-TW', zhHant as Record<string, unknown>, true, true);
    }
    i18nEngine.changeLanguage(lng);
  }

  if (i18nEngine.language !== lng) {
    throw new Error(`[dom-harness] asked for ${lng}, i18n reports ${i18nEngine.language}`);
  }

  const probe = i18nEngine.t('preferences.display');
  if (typeof probe !== 'string' || probe.length === 0 || probe === 'preferences.display') {
    throw new Error(`[dom-harness] ${lng} dictionary did not load — t() returned ${String(probe)}`);
  }
}

/**
 * Switch the English singleton to another real catalogue, keeping English
 * loaded beside it the way the app does for a non-English user. Call
 * `restoreEnglish()` afterwards: the singleton outlives the test.
 */
export async function useCatalogue(lng: string, dictionary: Record<string, unknown>): Promise<void> {
  await initTestI18n();
  i18nEngine.addResourceBundle(lng, dictionary, true, true);
  i18nEngine.changeLanguage(lng);
  if (i18nEngine.language !== lng) {
    throw new Error(`[dom-harness] asked for ${lng}, i18n reports ${i18nEngine.language}`);
  }
}

export async function restoreEnglish(): Promise<void> {
  i18nEngine.changeLanguage('en');
}
