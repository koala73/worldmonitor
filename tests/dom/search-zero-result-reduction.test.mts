import { describe, expect, it } from 'vitest';
import { querySearchIndex } from '@/components/search-engine';
import { getAllCommands } from '@/config/commands';

function runFirstLoadSearch(rawInput: string) {
  return querySearchIndex({
    rawInput,
    scope: 'all',
    sources: [],
    commands: getAllCommands(),
    isMobile: false,
    flightPrefixEnabled: false,
    isPanelCommandVisible: () => true,
    isLayerCommandExecutable: () => true,
    isCommandVisible: () => true,
    isResultVisible: () => true,
    resolveCommandLabel: (cmd) => cmd.label,
    resolveCommandCategoryLabel: (cmd) => cmd.category,
  });
}

describe('first-load zero-result query reduction (#11544)', () => {
  it('matches common topic synonyms and multi-word queries synchronously before deferred data loads', () => {
    const queries = [
      'oil',
      'oil prices',
      'crude',
      'brent',
      'gold',
      'gold price',
      'ukraine',
      'ukraine brief',
      'news',
      'breaking news',
      'stocks',
      'stock market',
      'flights',
      'flight radar',
      'shipping',
      'shipping lane',
      'crypto',
      'war',
    ];

    for (const q of queries) {
      const result = runFirstLoadSearch(q);
      expect(result.commandMatches.length, `expected first-load command matches for "${q}"`).toBeGreaterThan(0);
    }
  });

  it('matches country aliases and diacritic-free spellings synchronously', () => {
    const cases: Array<[string, string]> = [
      ['palestine', 'PS'],
      ['gaza', 'PS'],
      ['turkiye', 'TR'],
      ['turkey', 'TR'],
      ['uk', 'GB'],
      ['england', 'GB'],
      ['britain', 'GB'],
      ['holland', 'NL'],
      ['czech republic', 'CZ'],
      ['drc', 'CD'],
      ['ksa', 'SA'],
      ['uae', 'AE'],
      ['burma', 'MM'],
      ["cote d'ivoire", 'CI'],
    ];

    for (const [query, expectedCode] of cases) {
      const result = runFirstLoadSearch(query);
      expect(
        result.commandMatches.some(
          (m) => m.command.id === `country:${expectedCode}` || m.command.id === `country-map:${expectedCode}`,
        ),
        `expected "${query}" to match country ${expectedCode}, got: ${result.commandMatches.map((m) => m.command.id).join(', ')}`,
      ).toBe(true);
    }
  });

  it('matches multi-word entity queries across title, subtitle, and searchText (and strips diacritics)', () => {
    const result = querySearchIndex({
      rawInput: 'natanz nuclear',
      scope: 'all',
      sources: [{
        type: 'nuclear',
        items: [{
          id: 'natanz',
          title: 'Natanz',
          subtitle: 'enrichment nuclear facility',
          searchText: 'iran',
          data: {},
        }],
      }],
      commands: [],
      isMobile: false,
      flightPrefixEnabled: false,
      isPanelCommandVisible: () => true,
      isLayerCommandExecutable: () => true,
      isCommandVisible: () => true,
      isResultVisible: () => true,
      resolveCommandLabel: (cmd) => cmd.label,
      resolveCommandCategoryLabel: (cmd) => cmd.category,
    });

    expect(result.entityMatches).toHaveLength(1);
    expect(result.entityMatches[0]?.result.id).toBe('natanz');

    const diacriticResult = querySearchIndex({
      rawInput: 'sao paulo',
      scope: 'all',
      sources: [{
        type: 'financialcenter',
        items: [{
          id: 'sp',
          title: 'São Paulo',
          subtitle: 'Brazil financial center',
          data: {},
        }],
      }],
      commands: [],
      isMobile: false,
      flightPrefixEnabled: false,
      isPanelCommandVisible: () => true,
      isLayerCommandExecutable: () => true,
      isCommandVisible: () => true,
      isResultVisible: () => true,
      resolveCommandLabel: (cmd) => cmd.label,
      resolveCommandCategoryLabel: (cmd) => cmd.category,
    });

    expect(diacriticResult.entityMatches).toHaveLength(1);
    expect(diacriticResult.entityMatches[0]?.result.id).toBe('sp');
  });
});
