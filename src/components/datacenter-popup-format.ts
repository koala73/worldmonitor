import type { AIDataCenter } from '@/types';
import { getCurrentLanguageTag } from '@/services/i18n';

export const SOVEREIGN_AI_INDEX_URL = 'https://interactives.cnas.org/reports/sovereign-ai-index/';

export const EPOCH_GPU_CLUSTERS_URL = 'https://epoch.ai/data/gpu-clusters';
export const EPOCH_FRONTIER_DATA_CENTERS_URL = 'https://epoch.ai/data/ai-data-centers';

/** Epoch AI GPU Clusters rows keep their original `dc-N` ids; Sovereign AI Index additions use `sai-`. */
export function isEpochDatacenter(dc: AIDataCenter): boolean {
  return dc.id.startsWith('dc-');
}

/** Campuses from Epoch AI's Frontier Data Centers dataset use `edc-` ids. */
export function isEpochFrontierDatacenter(dc: AIDataCenter): boolean {
  return dc.id.startsWith('edc-');
}

/** A row comes from one Epoch dataset at most (its id prefix says which); the CNAS index may list it too. */
export function datacenterAttributionKey(dc: AIDataCenter): string {
  const sovereign = dc.sovereignAiIndex === true;
  if (isEpochFrontierDatacenter(dc)) return sovereign ? 'popups.datacenter.attributionFrontierSovereign' : 'popups.datacenter.attributionFrontier';
  if (isEpochDatacenter(dc) && sovereign) return 'popups.datacenter.attributionBoth';
  return sovereign ? 'popups.datacenter.attributionSovereign' : 'popups.datacenter.attribution';
}

/** The SVG map draws only large sites, so its overlay stays within the marker budget (#7112). */
const MIN_SVG_DATACENTER_ACCELERATORS = 10_000;

/**
 * Whether the SVG map draws this row: a reported chip count decides; a row without one (an Epoch
 * Frontier campus) uses its H100-equivalent figure. Rows with neither stay off the SVG map.
 */
export function drawsOnSvgMap(dc: AIDataCenter): boolean {
  return (dc.chipCount ?? dc.h100Equivalent ?? 0) >= MIN_SVG_DATACENTER_ACCELERATORS;
}

/** "≥" for a stated lower bound, "≤" for an upper bound, "~" for a derived estimate. */
export function chipCountPrefix(dc: AIDataCenter): string {
  if (dc.chipCountBasis === 'minimum') return '≥';
  if (dc.chipCountBasis === 'maximum') return '≤';
  if (dc.chipCountBasis === 'estimated') return '~';
  return '';
}

/**
 * A compact chip count (12K, 1.9M) whose rounding respects its qualifier: a lower bound rounds down and an
 * upper bound rounds up, so "≥" and "≤" never claim more than the data says. Exact and estimated counts round.
 */
export function formatCompactChips(n: number, prefix = ''): string {
  const step = prefix === '≥' ? Math.floor : prefix === '≤' ? Math.ceil : Math.round;
  if (n >= 1_000_000) return `${prefix}${(step(n / 100_000) / 10).toFixed(1)}M`;
  if (n >= 1000) return `${prefix}${step(n / 1000)}K`;
  return `${prefix}${n}`;
}

/**
 * Sub-megawatt research systems read in kW, so 0.0366 MW is "37 kW", not "0 MW". The summary rounds;
 * `precise` keeps the stored figure for the expanded details.
 */
export function formatDatacenterPower(powerMW: number, { precise = false }: { precise?: boolean } = {}): string {
  const lang = getCurrentLanguageTag();
  if (powerMW > 0 && powerMW < 1) {
    return `${(powerMW * 1000).toLocaleString(lang, { maximumFractionDigits: precise ? 3 : 0 })} kW`;
  }
  return `${powerMW.toLocaleString(lang, { maximumFractionDigits: precise ? 6 : 1 })} MW`;
}

let cachedUsdTag = '';
let cachedUsdFmt: Intl.NumberFormat | null = null;

export function formatUsdAmount(usd: number): string {
  const tag = getCurrentLanguageTag();
  if (tag !== cachedUsdTag || !cachedUsdFmt) {
    cachedUsdTag = tag;
    cachedUsdFmt = new Intl.NumberFormat(tag, { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 });
  }
  return cachedUsdFmt.format(usd);
}
