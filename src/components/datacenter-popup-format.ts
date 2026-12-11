import type { AIDataCenter } from '@/types';
import { getCurrentLanguageTag } from '@/services/i18n';

export const SOVEREIGN_AI_INDEX_URL = 'https://interactives.cnas.org/reports/sovereign-ai-index/';

/** Epoch AI GPU Clusters rows keep their original `dc-N` ids; Sovereign AI Index additions use `sai-`. */
export function isEpochDatacenter(dc: AIDataCenter): boolean {
  return dc.id.startsWith('dc-');
}

export function datacenterAttributionKey(dc: AIDataCenter): string {
  if (!dc.sovereignAiIndex) return 'popups.datacenter.attribution';
  return isEpochDatacenter(dc) ? 'popups.datacenter.attributionBoth' : 'popups.datacenter.attributionSovereign';
}

export function datacenterClusterAttributionKey(items: AIDataCenter[]): string {
  const epoch = items.some(isEpochDatacenter);
  const sovereign = items.some((dc) => !isEpochDatacenter(dc));
  if (epoch && sovereign) return 'popups.datacenter.attributionBoth';
  return sovereign ? 'popups.datacenter.attributionSovereign' : 'popups.datacenter.attribution';
}

/** "≥" for a stated lower bound, "≤" for an upper bound, "~" for a derived estimate. */
export function chipCountPrefix(dc: AIDataCenter): string {
  if (dc.chipCountBasis === 'minimum') return '≥';
  if (dc.chipCountBasis === 'maximum') return '≤';
  if (dc.chipCountBasis === 'estimated') return '~';
  return '';
}

/** Sub-megawatt research systems read in kW, so 0.0366 MW is "37 kW", not "0 MW". */
export function formatDatacenterPower(powerMW: number): string {
  const lang = getCurrentLanguageTag();
  if (powerMW > 0 && powerMW < 1) return `${Math.round(powerMW * 1000).toLocaleString(lang)} kW`;
  return `${powerMW.toLocaleString(lang, { maximumFractionDigits: 1 })} MW`;
}

export function formatUsdAmount(usd: number): string {
  return new Intl.NumberFormat(getCurrentLanguageTag(), { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 }).format(usd);
}
