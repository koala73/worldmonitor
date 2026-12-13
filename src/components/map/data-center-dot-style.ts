import type { AIDataCenter } from '@/types';

/**
 * One size scale for every mark on the Data Centers layer, whichever map draws it. Radius grows with the
 * square root of power (IT power for the mapped sites, facility power for AI campuses), so a mark's area tracks megawatts: the ~11,600 OpenStreetMap and 451 Research
 * sites (0.1 to ~600 MW; median ~2 MW) and the AI campuses (up to ~2.8 GW) share it, so the gigawatt
 * Frontier campuses draw largest. Sites without a power figure draw at the zoom's base size.
 */

/** Power at which a mark reaches twice the base radius. */
const DOUBLE_AT_MW = 25;
/** Keeps the largest campus from covering a city at street zoom. */
export const MAX_DOT_RADIUS_PX = 32;
/** AI campuses never shrink below this, so a small cluster stays visible and clickable over the general dots. */
export const MIN_AI_DOT_RADIUS_PX = 3;

function baseRadiusPx(zoom: number): number {
  return zoom < 3 ? 1.1 : zoom < 5 ? 1.6 : zoom < 7 ? 2.6 : 4.5;
}

/** Zoom bands at which mark radii change; a layer's size attributes only need rebuilding when this does. */
export function dataCenterZoomBand(zoom: number): 0 | 1 | 2 | 3 {
  return zoom < 3 ? 0 : zoom < 5 ? 1 : zoom < 7 ? 2 : 3;
}

export function dataCenterDotRadius(itPowerMW: number | null | undefined, zoom: number): number {
  const mw = itPowerMW != null && itPowerMW > 0 ? itPowerMW : 0;
  return Math.min(MAX_DOT_RADIUS_PX, baseRadiusPx(zoom) * (1 + Math.sqrt(mw / DOUBLE_AT_MW)));
}

/**
 * Facility kW per accelerator, the median over the AI rows that report both power and an accelerator
 * count (December 2026: Blackwell 23 rows, Hopper 97, Ampere 60, TPU 18, other 76).
 */
const KW_PER_ACCELERATOR = { blackwell: 2.4, hopper: 1.42, ampere: 0.84, tpu: 0.7, other: 0.79 } as const;

function acceleratorFamily(chipType: string): keyof typeof KW_PER_ACCELERATOR {
  if (/GB[23]00|B[23]00|Blackwell/i.test(chipType)) return 'blackwell';
  if (/H100|H200|H800|H20\b|GH200/i.test(chipType)) return 'hopper';
  if (/A100|A800|V100/i.test(chipType)) return 'ampere';
  if (/TPU/i.test(chipType)) return 'tpu';
  return 'other';
}

/**
 * The power an AI campus's mark is sized by: its reported or estimated facility power, or, when the
 * source gives none, its accelerator count times the median kW per accelerator of its chip family.
 * The chip-based figure only sizes the mark; popups and tooltips never show it.
 */
export function aiDataCenterSizingMW(dc: Pick<AIDataCenter, 'powerMW' | 'chipCount' | 'chipType' | 'h100Equivalent'>): number | null {
  if (dc.powerMW != null && dc.powerMW > 0) return dc.powerMW;
  if (dc.chipCount != null && dc.chipCount > 0) return (dc.chipCount * KW_PER_ACCELERATOR[acceleratorFamily(dc.chipType)]) / 1000;
  if (dc.h100Equivalent != null && dc.h100Equivalent > 0) return (dc.h100Equivalent * KW_PER_ACCELERATOR.hopper) / 1000;
  return null;
}

export function aiDataCenterDotRadius(dc: Pick<AIDataCenter, 'powerMW' | 'chipCount' | 'chipType' | 'h100Equivalent'>, zoom: number): number {
  return Math.max(MIN_AI_DOT_RADIUS_PX, dataCenterDotRadius(aiDataCenterSizingMW(dc), zoom));
}

/**
 * Largest first, so smaller marks draw on top and stay clickable; on equal power the later-listed
 * group (pass AI campuses last) stays on top. Returns a new array.
 */
export function orderForDrawing<T>(rows: readonly T[], sizingMW: (row: T) => number | null): T[] {
  return rows
    .map((row, index) => ({ row, index, mw: sizingMW(row) ?? -1 }))
    .sort((a, b) => b.mw - a.mw || a.index - b.index)
    .map(({ row }) => row);
}
