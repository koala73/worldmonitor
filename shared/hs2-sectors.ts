/** Top 10 HS2 sectors seeded by scripts/seed-comtrade-bilateral-hs4.mjs. */
export const SEEDED_HS2_CODES = ['27', '84', '85', '87', '30', '72', '39', '29', '10', '62'] as const;

/** Friendly short display labels for the seeded HS2 sectors. */
export const HS2_SHORT_LABELS: Record<string, string> = {
  '27': 'Energy',
  '84': 'Machinery',
  '85': 'Electronics',
  '87': 'Vehicles',
  '30': 'Pharma',
  '72': 'Iron & Steel',
  '39': 'Plastics',
  '29': 'Chemicals',
  '10': 'Cereals',
  '62': 'Apparel',
};
