/**
 * The names WM Analyst recognizes in a dashboard command. Panel names come
 * from the catalog (shared/dashboard-vocabulary.generated.ts); a name matches
 * only as a whole normalized phrase, so "Market Implications" can never fall
 * back to "Markets".
 */
import { DASHBOARD_PANEL_NAMES } from '../../../../shared/dashboard-vocabulary.generated';

// No catalog name comes close; the cap keeps lookups on user text cheap.
const MAX_PHRASE_LENGTH = 96;

/** Case, diacritics, apostrophes and punctuation fold away; "&" reads as "and". */
export function normalizePhrase(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/['’‘`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Names users type that no variant shows. An alias ending in "panel" matches
 * only with that word: "Open the risk panel", never "Open risk".
 */
export const CURATED_PANEL_ALIASES: Readonly<Record<string, readonly string[]>> = {
  'strategic-risk': ['strategic risk', 'risk panel'],
  forecast: ['forecast', 'forecasts', 'prediction market', 'prediction markets'],
  cii: ['cii', 'country instability index', 'instability index'],
  markets: ['market', 'markets', 'macro panel', 'finance panel'],
  commodities: ['commodity', 'commodities'],
  'macro-signals': ['macro signal', 'macro signals'],
  polymarket: ['polymarket'],
  economic: ['economic indicator', 'economic indicators'],
  deduction: ['deduction', 'reasoning panel', 'hypothesis panel'],
  'regional-intelligence': ['regional brief'],
  'investigation-war-room': ['war room', 'living investigation', 'living investigations', 'investigation panel'],
  crypto: ['crypto prices'],
  intel: ['intel panel'],
  'market-implications': ['market implications'],
};

export interface PanelIntent {
  panelId: string;
  /** The full variant's name, used for chips and the reply prompt. */
  name: string;
  /** Normalized phrases that name this panel. */
  phrases: readonly string[];
}

export interface PanelName {
  panelId: string;
  /** The catalog name the user typed, or the full variant's name for an alias. */
  name: string;
}

// "Energy Commodities (WTI, Brent, NatGas)" is also "Energy Commodities".
function displayedForms(name: string): string[] {
  const base = name.replace(/\s*\([^)]*\)\s*$/, '');
  return base && base !== name ? [name, base] : [name];
}

export const ANALYST_PANEL_INTENTS: readonly PanelIntent[] = Object.entries(DASHBOARD_PANEL_NAMES).map(
  ([panelId, names]) => ({
    panelId,
    name: names[0] ?? panelId,
    phrases: [...new Set([
      ...names.flatMap(displayedForms),
      ...(CURATED_PANEL_ALIASES[panelId] ?? []),
    ].map(normalizePhrase))],
  }),
);

const PANEL_BY_PHRASE: ReadonlyMap<string, PanelName> = (() => {
  const byPhrase = new Map<string, PanelName>();
  // Catalog names first, so an exact displayed name always labels the chip.
  for (const [panelId, names] of Object.entries(DASHBOARD_PANEL_NAMES)) {
    for (const name of names) {
      for (const form of displayedForms(name)) {
        const phrase = normalizePhrase(form);
        if (!byPhrase.has(phrase)) byPhrase.set(phrase, { panelId, name });
      }
    }
  }
  for (const intent of ANALYST_PANEL_INTENTS) {
    for (const phrase of intent.phrases) {
      if (!byPhrase.has(phrase)) byPhrase.set(phrase, { panelId: intent.panelId, name: intent.name });
    }
  }
  return byPhrase;
})();

export function lookupPanel(text: string): PanelName | undefined {
  if (text.length > MAX_PHRASE_LENGTH) return undefined;
  return PANEL_BY_PHRASE.get(normalizePhrase(text));
}
