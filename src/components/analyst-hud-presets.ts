import type { AnalystEntryAngle } from '@/services/analytics';

export interface AnalystBriefPreset {
  readonly angle: AnalystEntryAngle;
  readonly label: string;
  readonly query: string;
}

const VARIANT_PRESETS: Readonly<Record<string, readonly AnalystBriefPreset[]>> = {
  full: [
    {
      angle: 'situation',
      label: 'Situation',
      query: "Summarize today's geopolitical situation",
    },
    {
      angle: 'risks',
      label: 'Risks',
      query: 'Highest risk countries and instability hotspots',
    },
    {
      angle: 'markets',
      label: 'Markets',
      query: 'Key market moves, macro signals, and commodity moves today',
    },
  ],
  finance: [
    {
      angle: 'markets',
      label: 'Markets',
      query: 'Key market moves, macro signals, and commodity moves today',
    },
    {
      angle: 'macro',
      label: 'Macro',
      query: 'Summarize macro stress, yields, central bank policy, and FX moves today',
    },
    {
      angle: 'risks',
      label: 'Risks',
      query: 'Top geopolitical and systemic risks impacting markets right now',
    },
  ],
  energy: [
    {
      angle: 'energy',
      label: 'Supply',
      query: 'Summarize global energy disruptions, oil and gas prices, and chokepoint status',
    },
    {
      angle: 'risks',
      label: 'Chokepoints',
      query: 'Key pipeline, Strait of Hormuz, and strategic storage risks today',
    },
    {
      angle: 'markets',
      label: 'Prices',
      query: 'Energy commodity moves and supply-demand signals today',
    },
  ],
  commodity: [
    {
      angle: 'markets',
      label: 'Metals & Ag',
      query: 'Key metals, energy, and agriculture commodity moves today',
    },
    {
      angle: 'energy',
      label: 'Supply',
      query: 'Active supply chain bottlenecks and chokepoint risks today',
    },
    {
      angle: 'macro',
      label: 'Macro',
      query: 'Macro and currency drivers behind commodity prices today',
    },
  ],
  tech: [
    {
      angle: 'tech',
      label: 'Tech Signals',
      query: 'Summarize top AI, semiconductor, cyber, and tech sector signals today',
    },
    {
      angle: 'markets',
      label: 'Markets',
      query: 'Key tech market moves and macro catalysts today',
    },
    {
      angle: 'risks',
      label: 'Risks',
      query: 'Top geopolitical and supply-chain risks affecting technology today',
    },
  ],
  happy: [
    {
      angle: 'positive',
      label: 'Breakthroughs',
      query: "Summarize today's top constructive global developments and breakthroughs",
    },
    {
      angle: 'situation',
      label: 'Global',
      query: "Summarize today's global situation",
    },
    {
      angle: 'markets',
      label: 'Progress',
      query: 'Key global economic and renewable energy progress today',
    },
  ],
};

const VARIANT_STRIP_SUMMARIES: Readonly<Record<string, string>> = {
  full: 'Synthesize today\u2019s situation & risks\u2026',
  finance: 'Synthesize live market & macro moves\u2026',
  energy: 'Synthesize energy supply & chokepoints\u2026',
  commodity: 'Synthesize commodities & supply signals\u2026',
  tech: 'Synthesize AI, cyber & tech signals\u2026',
  happy: 'Synthesize today\u2019s global breakthroughs\u2026',
};

export function getAnalystBriefPresets(variant: string): readonly AnalystBriefPreset[] {
  return VARIANT_PRESETS[variant] ?? VARIANT_PRESETS.full!;
}

export function getAnalystStripSummary(variant: string): string {
  return VARIANT_STRIP_SUMMARIES[variant] ?? VARIANT_STRIP_SUMMARIES.full!;
}

/**
 * Count enabled intelligence panels feeding the current dashboard view,
 * excluding map chrome and WM Analyst itself. Always returns at least 1.
 */
export function countActiveAnalystSources(
  panelSettings: Readonly<Record<string, { enabled?: boolean } | undefined>>,
): number {
  let count = 0;
  for (const [key, config] of Object.entries(panelSettings)) {
    if (key === 'map' || key === 'chat-analyst') continue;
    if (config?.enabled) count += 1;
  }
  return Math.max(1, count);
}
