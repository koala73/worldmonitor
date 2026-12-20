import type { PublicToolShape } from '../types';
import { CACHE_COPY } from './_list-cache';
import { RPC_COPY } from './_list-rpc';
import { SPECIALTY_COPY } from './_list-specialty';

// Author short discovery text separately from the full reference. Never
// cut a sentence at a byte boundary or discard a field's constraints.
export const LIST_COPY: Record<string, [string, Record<string, string>?]> = {
  ...CACHE_COPY,
  ...RPC_COPY,
  ...SPECIALTY_COPY,
  describe_tool: ['Get full descriptions, input branches and output schema for one tool by name. No daily quota. Unknown names return available tools.'],
  prepare_travel_risk_assessment: ['Draft travel risk notes for 1-6 countries from dated advisories, hazards, health and security data. No traveller names or addresses. Analyst review required. Requires Pro Business, API Business or Enterprise.'],
  get_economic_data: ['', {
    country: 'ISO alpha-2, alpha-3 or name for country datasets. China macro is null outside China.',
    limit: 'Per-list cap, default 30. Use 0 for no cap.',
  }],
  search_intel_history: ['', {
    query: 'Search only. Describe the event to rank by meaning.',
    situation: 'Similar only. A sentence or two describing the situation to match.',
    country: 'Uppercase ISO alpha-2. Excludes events without a country. Incompatible with region.',
    domain: 'Filter by producing domain.',
    region: 'Timeline only. UN M49 subregion slug, mena, north-america or south-asia. Max 25 countries. Omit country and cursor.',
    cursor: 'Timeline nextCursor. Keep time and scope unchanged. Omit with region.',
  }],
  get_news_clusters: ['', {
    variant: 'Digest edition, default full. If editions is also present it must equal [variant].',
    editions: 'Editions to pool. Omit variant when selecting multiple editions.',
    languages: 'Headline languages, default English. Each is processed separately without translation.',
    category: 'Feed category from a selected edition. Only applies to headlines.',
    query: 'Clusters only. Case-insensitive headline substring applied before the limit.',
    text: 'Entities only. Omit or leave blank to extract entities from current headlines.',
    min_sources: 'Clusters only. Minimum distinct publisher families per cluster.',
  }],
};

export function applyListingCopy(entry: PublicToolShape): void {
  const copy = LIST_COPY[entry.name];
  if (!copy) return;
  if (copy[0]) entry.description = copy[0];
  for (const [key, description] of Object.entries(copy[1] ?? {})) {
    const field = entry.inputSchema.properties[key] as { description: string };
    field.description = description;
  }
}
