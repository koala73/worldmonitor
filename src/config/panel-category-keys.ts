/**
 * Canonical settings panel category keys. Kept in a dependency-free leaf so
 * WebMCP schemas and other light consumers do not pull in the full panel
 * catalog (`src/config/panels.ts`). `PANEL_CATEGORY_MAP` is keyed by
 * `PanelCategoryKey`, so TypeScript keeps the two in lockstep.
 */
export const PANEL_CATEGORY_KEYS = [
  'core',
  'intelligence',
  'correlation',
  'regionalNews',
  'marketsFinance',
  'topical',
  'dataTracking',
  'techAi',
  'startupsVc',
  'securityPolicy',
  'techMarkets',
  'finMarkets',
  'fixedIncomeFx',
  'finCommodities',
  'cryptoDigital',
  'centralBanksEcon',
  'dealsInstitutional',
  'gulfMena',
  'commodityPrices',
  'miningIndustry',
  'commodityEcon',
  'happyNews',
  'happyPlanet',
] as const;

export type PanelCategoryKey = (typeof PANEL_CATEGORY_KEYS)[number];
