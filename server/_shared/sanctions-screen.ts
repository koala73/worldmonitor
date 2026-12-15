export interface SanctionsIndexRecord {
  id: string;
  name: string;
  et: string;
  cc: string[];
  pr: string[];
  al?: string[];
  ids?: string[];
  sl?: string[];
  // Not listed itself (sl is empty): ids of the listed parties it is under.
  lp?: string[];
}

export interface SanctionsScreenMatch extends SanctionsIndexRecord {
  score: number;
  matched_on: 'name' | 'alias' | 'identifier';
  matched_text: string;
}

const LEGAL_SUFFIX = /(?:\s|^)(?:llc|ltd|limited|inc|incorporated|corp|corporation|co|company|plc|gmbh|ag|sa|sarl|ooo|ao)$/u;

export function normalizeSanctionsName(value: string): string {
  let name = value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/\b(?:[a-z]\.){2,}/g, word => word.replace(/\./g, ''))
    .replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  while (LEGAL_SUFFIX.test(name)) name = name.replace(LEGAL_SUFFIX, '').trim();
  return name;
}

export function sanctionsIndexRecords(raw: unknown): SanctionsIndexRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((row): row is SanctionsIndexRecord => row !== null && typeof row === 'object'
    && ['id', 'name', 'et'].every(key => typeof row[key] === 'string')
    && ['cc', 'pr'].every(key => Array.isArray(row[key]) && row[key].every((v: unknown) => typeof v === 'string'))
    && ['al', 'ids', 'sl', 'lp'].every(key => row[key] === undefined
      || Array.isArray(row[key]) && row[key].every((v: unknown) => typeof v === 'string')));
}

function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const radius = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const aMatched = new Array<boolean>(a.length).fill(false);
  const bMatched = new Array<boolean>(b.length).fill(false);
  let matches = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - radius); j < Math.min(b.length, i + radius + 1); j++) {
      if (bMatched[j] || a[i] !== b[j]) continue;
      aMatched[i] = bMatched[j] = true;
      matches++;
      break;
    }
  }
  if (!matches) return 0;
  const aSequence = a.split('').filter((_, i) => aMatched[i]);
  const bSequence = b.split('').filter((_, i) => bMatched[i]);
  const transpositions = aSequence.filter((c, i) => c !== bSequence[i]).length / 2;
  const jaro = (matches / a.length + matches / b.length + (matches - transpositions) / matches) / 3;
  let prefix = 0;
  while (prefix < Math.min(4, a.length, b.length) && a[prefix] === b[prefix]) prefix++;
  return jaro > 0.7 ? jaro + prefix * 0.1 * (1 - jaro) : jaro;
}

function tokenSetScore(a: string, b: string): number {
  if (!a || !b) return 0;
  const left = new Set(a.split(' '));
  const right = new Set(b.split(' '));
  const rightTokens = [...right];
  if (![...left].every(token => rightTokens.some(candidate => jaroWinkler(token, candidate) >= 0.8))) return 0;
  const shared = [...left].filter(token => right.has(token)).sort();
  const joined = (tokens: string[]) => tokens.join(' ');
  const leftText = joined([...shared, ...[...left].filter(token => !right.has(token)).sort()]);
  const rightText = joined([...shared, ...[...right].filter(token => !left.has(token)).sort()]);
  const common = joined(shared);
  return Math.round(100 * Math.max(jaroWinkler(leftText, rightText),
    common ? jaroWinkler(common, leftText) : 0, common ? jaroWinkler(common, rightText) : 0));
}

// Registry ids on the US restricted-party rows: id prefix and value shape.
const REGISTRY_IDS: ReadonlyArray<readonly [string, RegExp]> = [
  ['lei', /^[A-Z0-9]{18}\d{2}$/],
  ['uei', /^[A-Z0-9]{12}$/],
  ['ein', /^\d{9}$/],
  ['cik', /^\d{1,10}$/],
];

// A type prefix, a separator and one token: `LEI 5493…`, `cik:1577552`, `EIN-123456789`.
const PREFIXED_ID = /^(lei|uei|ein|cik)(?:\s*[:-]\s*|\s+)([a-z0-9-]+)$/i;

/** Ids `raw` can be: of `type` only, or of every type whose shape it fits. */
function registryIds(raw: string, type?: string): string[] {
  const value = raw.replace(/-/g, '').toUpperCase();
  const ids: string[] = [];
  for (const [prefix, shape] of REGISTRY_IDS) {
    if ((type ?? prefix) !== prefix || !shape.test(value)) continue;
    // SEC zero-pads CIKs to ten digits; the index keeps the bare number.
    ids.push(`${prefix}:${prefix === 'cik' ? value.replace(/^0+(?=\d)/, '') : value}`);
  }
  return ids;
}

/**
 * Index ids a query names. A prefixed query is read only as its own type and is
 * an identifier lookup, even when a token with a digit fits no id; a bare value
 * is read as every type whose shape it fits.
 */
function registryIdentifiers(query: string): { ids: string[]; prefixed: boolean } {
  const typed = PREFIXED_ID.exec(query);
  if (typed?.[1] && typed[2]) {
    const ids = registryIds(typed[2], typed[1].toLowerCase());
    // A token that fits its type (an all-letter UEI) or has a digit is an id; `Lei Jun` is a name.
    if (ids.length || /\d/.test(typed[2])) return { ids, prefixed: true };
  }
  return { ids: registryIds(query), prefixed: false };
}

export function screenSanctions(raw: unknown, query: string, minScore = 70): SanctionsScreenMatch[] {
  const imo = /^(?:imo[\s:-]*)?(\d{7})$/i.exec(query.trim());
  const registry = registryIdentifiers(query.trim());
  const identifiers = new Set(registry.ids);
  if (imo) identifiers.add(`imo:${imo[1]}`);
  const needle = normalizeSanctionsName(query);
  if (!needle) return [];
  // An IMO number, a prefixed registry id and a one-character query (a one-digit
  // CIK) match identifiers only; a bare registry-shaped value can also be a name token.
  const identifierOnly = Boolean(imo) || registry.prefixed || query.trim().length < 2;
  const matches: SanctionsScreenMatch[] = [];
  for (const entry of sanctionsIndexRecords(raw)) {
    const id = (entry.ids ?? []).find(value => identifiers.has(value));
    if (id) {
      matches.push({ ...entry, score: 100, matched_on: 'identifier', matched_text: id });
      continue;
    }
    if (identifierOnly) continue;
    let score = tokenSetScore(needle, normalizeSanctionsName(entry.name));
    let exact = needle === normalizeSanctionsName(entry.name);
    let matched_on: SanctionsScreenMatch['matched_on'] = 'name';
    let matched_text = entry.name;
    for (const alias of entry.al ?? []) {
      const normalized = normalizeSanctionsName(alias);
      const aliasScore = tokenSetScore(needle, normalized);
      if (aliasScore > score || aliasScore === score && normalized === needle && !exact) {
        score = aliasScore;
        exact = normalized === needle;
        matched_on = 'alias';
        matched_text = alias;
      }
    }
    if (score >= minScore) matches.push({ ...entry, score, matched_on, matched_text });
  }
  return matches.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
