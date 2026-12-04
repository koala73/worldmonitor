/**
 * The WeChat Pay option on the /pro pricing card (owner decision 2026-12-04).
 *
 * Dodo offers WeChat Pay only on one-time checkouts and every plan here is a
 * subscription, so the option sells a one-time pass instead (30 days of Pro,
 * no auto-renew; convex/config/productCatalog.ts `pro_pass_30d`). Shown only to
 * visitors who look like they are in mainland China, so nobody else is pulled
 * off the auto-renewing subscription.
 *
 * Pure and React-free so the visibility rule is unit-testable.
 */

import passProducts from '../../../shared/pass-products.generated.json';

// IANA zones for mainland China. A browser behind a VPN keeps its system time
// zone, so this catches buyers whose IP looks foreign; the language check
// catches the rest.
const CHINA_TIME_ZONES = new Set([
  'Asia/Shanghai',
  'Asia/Chongqing',
  'Asia/Chungking',
  'Asia/Harbin',
  'Asia/Urumqi',
  'Asia/Kashgar',
  'PRC',
]);

// Simplified Chinese as used in mainland China. Taiwan, Hong Kong and Macau
// (zh-TW, zh-HK, zh-MO, zh-Hant) use other wallets and are left out.
const MAINLAND_CHINESE = /^zh(-hans)?(-cn)?$/i;

export interface VisitorLocale {
  timeZone?: string;
  languages: readonly string[];
}

export function isMainlandChinaVisitor(locale: VisitorLocale): boolean {
  if (locale.timeZone && CHINA_TIME_ZONES.has(locale.timeZone)) return true;
  const first = locale.languages[0];
  return typeof first === 'string' && MAINLAND_CHINESE.test(first);
}

export function currentVisitorLocale(): VisitorLocale {
  let timeZone: string | undefined;
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    timeZone = undefined;
  }
  const languages = typeof navigator === 'undefined'
    ? []
    : navigator.languages?.length ? navigator.languages : [navigator.language];
  return { timeZone, languages };
}

/** The pass product a tier's WeChat Pay button sells, or null when there is none. */
export function weChatPassProductId(
  tierKey: string,
  passes: ReadonlyArray<{ tierGroup: string; dodoProductId: string }> = passProducts.passes,
): string | null {
  return passes.find((pass) => pass.tierGroup === tierKey)?.dodoProductId ?? null;
}
