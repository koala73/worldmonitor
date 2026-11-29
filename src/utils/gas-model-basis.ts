export {
  ASSUMED_ROUTE_BASIS,
  MEASURED_LNG_BASIS,
  SUPPORTED_GAS_MODEL_BASES,
  ZERO_LNG_BASIS,
} from '../../shared/gas-model-basis';

/** "2025-02 to 2026-01" for a monthly window, "2025 annual" for a calendar year. */
export function lngWindowLabel(b: { basis: string; fromMonth: string; toMonth: string }): string {
  if (b.basis === 'comtrade_annual') return `${b.fromMonth.slice(0, 4)} annual`;
  return b.fromMonth === b.toMonth ? b.fromMonth : `${b.fromMonth} to ${b.toMonth}`;
}

/** A share as a one-decimal percent, with "<0.1" for small nonzero values. */
export function lngSharePct(share: number): string {
  const v = share * 100;
  return v > 0 && v < 0.1 ? '<0.1' : v.toFixed(1);
}
