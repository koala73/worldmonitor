/**
 * The dashboard language as a formatting locale.
 *
 * Kept out of `@/services/i18n` because that module uses `import.meta.glob`,
 * which only Vite resolves. Formatters that Node tests import directly use this
 * file; everything else imports `getLocale` from `@/services/i18n`.
 */

/** Where `@/services/i18n` keeps the shared engine. */
export const I18N_ENGINE_KEY = Symbol.for('worldmonitor.i18nEngine');

/** Regions for bare language codes. Full tags such as `zh-TW` pass through. */
const FORMAT_LOCALES: Record<string, string> = { en: 'en-US', bg: 'bg-BG', cs: 'cs-CZ', el: 'el-GR', fa: 'fa-IR', zh: 'zh-CN', pt: 'pt-BR', ja: 'ja-JP', ko: 'ko-KR', ro: 'ro-RO', tr: 'tr-TR', th: 'th-TH', vi: 'vi-VN', hi: 'hi-IN' };

/**
 * Script-sensitive: zh-TW formats dates, numbers and relative times differently
 * from zh-CN. English until i18n has loaded.
 */
export function getLocale(): string {
  const engine = (globalThis as Record<symbol, { language?: string } | undefined>)[I18N_ENGINE_KEY];
  const language = engine?.language || 'en';
  return FORMAT_LOCALES[language] ?? language;
}
