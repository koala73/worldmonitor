export interface PanelNaturalFootprint {
  rowSpan?: number;
  className?: 'panel-wide';
}

export const PANEL_NATURAL_FOOTPRINTS: Readonly<Record<string, PanelNaturalFootprint>> = {
  cii: { rowSpan: 2 },
  'chat-analyst': { rowSpan: 2 },
  'china-corridors': { rowSpan: 2, className: 'panel-wide' },
  'china-activity-nowcast': { rowSpan: 2, className: 'panel-wide' },
  'consumer-prices': { rowSpan: 2 },
  displacement: { rowSpan: 2 },
  economic: { rowSpan: 2 },
  'fao-food-price-index': { rowSpan: 3 },
  'global-procurement': { rowSpan: 2 },
  'energy-complex': { rowSpan: 2 },
  'energy-crisis': { rowSpan: 2 },
  'energy-disruptions': { rowSpan: 2 },
  'grid-disruption-clock': { rowSpan: 2, className: 'panel-wide' },
  'fuel-shortages': { rowSpan: 2 },
  fx: { rowSpan: 2 },
  'gdelt-intel': { rowSpan: 2 },
  'internet-disruptions': { rowSpan: 2 },
  'live-news': { className: 'panel-wide' },
  'live-webcams': { className: 'panel-wide' },
  'media-perspective': { rowSpan: 2 },
  'news-market-correlation': { rowSpan: 2, className: 'panel-wide' },
  'oil-inventories': { rowSpan: 2 },
  'pipeline-status': { rowSpan: 2 },
  'sanctions-pressure': { rowSpan: 2 },
  'security-advisories': { rowSpan: 2 },
  'storage-facility-map': { rowSpan: 2 },
  'strategic-posture': { rowSpan: 2 },
  'supply-chain': { rowSpan: 2 },
  'telegram-intel': { rowSpan: 2 },
  'x-intel': { rowSpan: 2 },
  'threat-timeline': { rowSpan: 2 },
  'trade-policy': { rowSpan: 2 },
  'ucdp-events': { rowSpan: 2 },
  'windy-webcams': { className: 'panel-wide' },
};

export const DYNAMIC_PANEL_NATURAL_FOOTPRINTS: Readonly<Record<string, PanelNaturalFootprint>> = {
  'cw-': { rowSpan: 2 },
  'mcp-': { rowSpan: 2 },
};

export function getPanelNaturalFootprint(panelId: string): PanelNaturalFootprint | undefined {
  const exact = PANEL_NATURAL_FOOTPRINTS[panelId];
  if (exact) return exact;
  for (const [prefix, footprint] of Object.entries(DYNAMIC_PANEL_NATURAL_FOOTPRINTS)) {
    if (panelId.startsWith(prefix)) return footprint;
  }
  return undefined;
}
