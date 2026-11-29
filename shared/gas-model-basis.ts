export const GAS_MODEL_BASIS = {
  /** Hormuz: the route fraction is the importer's measured Qatar + UAE share of LNG imports. */
  measured: 'comtrade_lng_origin_share',
  /** Zero recorded LNG imports: the loss is zero whatever the route fraction. */
  zeroLng: 'observed_zero_lng_imports',
  /** Other chokepoints: the fixed CHOKEPOINT_LNG_EXPOSURE fraction. */
  assumed: 'assumed_route_sensitivity',
} as const;

export const MEASURED_LNG_BASIS = GAS_MODEL_BASIS.measured;
export const ZERO_LNG_BASIS = GAS_MODEL_BASIS.zeroLng;
export const ASSUMED_ROUTE_BASIS = GAS_MODEL_BASIS.assumed;

export const SUPPORTED_GAS_MODEL_BASES: ReadonlySet<string> = new Set(
  Object.values(GAS_MODEL_BASIS),
);
