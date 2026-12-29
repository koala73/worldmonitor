// Re-exported so tests import one module. The registry file lives outside
// scripts/, server/, api/, and src/ so its competitor URLs are not data-source hosts.
export {
  COMPARISON_PRICING_FILES,
  COMPETITOR_PRICING,
  STALE_PRICING_PATTERNS,
  WORLD_MONITOR_PRICING_SOURCE,
  WORLD_MONITOR_PRICING_URL,
  competitorFor,
  currencyAmounts,
  isCatalogAmount,
  isWorldMonitorProduct,
  matrixPricingViolations,
  prosePricingViolations,
} from '../data/comparison-pricing-registry.mjs';
