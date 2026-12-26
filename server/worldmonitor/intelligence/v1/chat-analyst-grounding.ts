import { displayNameForIso2 } from '../../../_shared/country-normalize';
import { resolveGeoScope } from './chat-analyst-geo-scope';
import { LIVE_CONTEXT_CLOSE, LIVE_CONTEXT_OPEN } from './chat-analyst-prompt';

/**
 * Figure grounding for the streaming chat analyst: prices, instability
 * scores and forecast probabilities.
 *
 * On 2026-10-27 the analyst answered "Why is Brent up today?" with an "$80"
 * Brent level while the dashboard's Brent tile read $109.76. The quote was
 * missing from the prompt (chat-analyst-context.ts now includes the quotes a
 * question names), and nothing checked the answer against the context. This
 * module is the second half: a price the answer states must appear in the live
 * context, or the answer carries a visible caveat naming it.
 *
 * Why not the brief pipeline's validator (validateNoHallucinatedFacts in
 * shared/brief-llm-core.js)? It reads every count, year and percentage as a
 * fact and requires an exact match, which is right for a two-sentence brief
 * whose sentence can be dropped, and wrong for a streamed answer that
 * legitimately rounds "-0.88%" to "down nearly 1%". The streamed tokens also
 * cannot be retracted, so the check appends a caveat before the terminal event
 * rather than rewriting prose mid-stream.
 */

export interface PriceFigure {
  /** The amount as written, e.g. "$80", "€94.7", "USD 101.3". */
  text: string;
  /** The numeric value, scaled when a suffix such as "bn" is attached. */
  value: number;
  /** Decimal places the author wrote, which sets the rounding tolerance. */
  decimals: number;
  /** Normalised currency: "$", "US$" and "USD" are all USD. */
  currency: string;
}

// A currency marker, optional space, an amount with optional thousands
// separators and decimals, then an optional magnitude suffix. The marker is
// what makes the figure a price claim: bare numbers are counts, years and
// percentages, which this check deliberately leaves alone. The markers are
// the ones the Market Data block renders (chat-analyst-context.ts,
// quoteCurrencySign); a marker that starts with a letter must open a word, so
// "Caesar 80" is not a riyal price.
const PRICE_RE = /(\bUS\$|\bHK\$|\bC\$|\bCN¥|\bUSD|\bCHF|\bSAR|\bAED|[$€£¥₹₩])\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:\s?(k|m|mn|bn|b|tn|t|thousand|million|billion|trillion)\b)?/gi;

// The same amount in another currency is a different price (#9780 review):
// "£110.89" is not grounded by "$110.89". The yen and yuan share a sign, so
// "¥" and "CN¥" are one class.
const CURRENCY_OF_MARKER: Record<string, string> = {
  '$': 'USD', 'us$': 'USD', 'usd': 'USD',
  'hk$': 'HKD',
  'c$': 'CAD',
  '€': 'EUR',
  '£': 'GBP',
  '¥': 'JPY/CNY', 'cn¥': 'JPY/CNY',
  '₹': 'INR',
  '₩': 'KRW',
  chf: 'CHF',
  sar: 'SAR',
  aed: 'AED',
};

const SUFFIX_SCALE: Record<string, number> = {
  k: 1e3, thousand: 1e3,
  m: 1e6, mn: 1e6, million: 1e6,
  b: 1e9, bn: 1e9, billion: 1e9,
  t: 1e12, tn: 1e12, trillion: 1e12,
};

/** Relative tolerance: "$111" or "near $4,050" against a quote of 110.89 / 4056 is the same figure. */
const RELATIVE_TOLERANCE = 0.025;

export function extractPriceFigures(text: string): PriceFigure[] {
  const figures: PriceFigure[] = [];
  if (typeof text !== 'string' || text.length === 0) return figures;
  for (const match of text.matchAll(PRICE_RE)) {
    const [raw, marker, whole, fraction, suffix] = match;
    const after = text[match.index! + raw.length];
    // "$80%" is not a price; neither is a figure glued to a following word.
    if (after === '%' || (after !== undefined && /[\p{L}\p{N}]/u.test(after) && !suffix)) continue;
    const base = Number(`${whole!.replace(/,/g, '')}${fraction ? `.${fraction}` : ''}`);
    if (!Number.isFinite(base)) continue;
    const scale = suffix ? SUFFIX_SCALE[suffix.toLowerCase()] ?? 1 : 1;
    figures.push({
      text: raw.trim(),
      value: base * scale,
      decimals: scale === 1 && fraction ? fraction.length : 0,
      currency: CURRENCY_OF_MARKER[marker!.toLowerCase()] ?? marker!.toUpperCase(),
    });
  }
  return figures;
}

function isSupported(figure: PriceFigure, ground: PriceFigure[]): boolean {
  const halfUnit = 0.5 * 10 ** -figure.decimals;
  return ground.some((g) => {
    if (g.currency !== figure.currency) return false;
    const tolerance = Math.max(RELATIVE_TOLERANCE * Math.abs(g.value), halfUnit);
    return Math.abs(figure.value - g.value) <= tolerance;
  });
}

/**
 * The price figures in `answer` that no figure in `groundText` supports, as
 * written and in order of first appearance. `groundText` is the user-turn
 * text: the live-context block plus the question(s), so a figure the user
 * introduced is never flagged back at them.
 */
export function findUnsupportedPrices(answer: string, groundText: string): string[] {
  const stated = extractPriceFigures(answer);
  if (stated.length === 0) return [];
  const ground = extractPriceFigures(groundText);
  const unsupported: string[] = [];
  for (const figure of stated) {
    if (isSupported(figure, ground)) continue;
    if (!unsupported.includes(figure.text)) unsupported.push(figure.text);
  }
  return unsupported;
}

// ── Instability scores and probabilities (#12023) ───────────────────────────
//
// Production, 2026-12-06: "Japan faces a moderate risk score of 60.0" (the
// block listed Japan at 23.0) in 7 of 8 runs, and "a Top Risk Countries score
// for Sudan of 85.0" (Sudan is not scored; 85 was Ukraine's). Neither carries a
// currency sign, so the price check above passed both. These checks hold a
// score to its country's row and a probability to the forecast and
// prediction-market lines. Both favour precision: a caveat on a correct answer
// costs more than a missed figure, so a claim is checked only when its
// country, or its probability wording, is unambiguous.
//
// Not caught: a probability that exists in the block but sits on another
// event's line, such as Israel's 93% conflict forecast in Iran's table row.
// The value matches, and pairing a table cell with an event title is beyond
// what text matching can do reliably.

/** A listed country: its instability score, or null when it is marked "not scored". */
interface ScoreRow { name: string; score: number | null }

interface GroundFacts {
  /** ISO2 → the Top Risk Countries / Countries in the question row. */
  scores: Map<string, ScoreRow>;
  /** Percentages on forecast and prediction-market lines, and in the user's own text. */
  probabilities: number[];
}

const PERCENT_RE = /(\d{1,3}(?:\.\d+)?)\s?%/g;
const SCORE_ROW_RE = /^- (.+?): (not scored|\d+(?:\.\d+)?)\b/;

function singleCountry(text: string): string | null {
  const { countries } = resolveGeoScope(text);
  return countries.length === 1 ? countries[0]!.code : null;
}

function readGroundFacts(groundText: string): GroundFacts {
  const scores = new Map<string, ScoreRow>();
  const probabilities: number[] = [];
  let inContext = false;
  let section = '';
  for (const line of groundText.split('\n')) {
    if (line === LIVE_CONTEXT_OPEN) { inContext = true; section = ''; continue; }
    if (line === LIVE_CONTEXT_CLOSE) { inContext = false; continue; }
    if (inContext && line.startsWith('## ')) section = line.slice(3);
    if (!inContext || /^(?:(?:Active Forecasts|Prediction Markets):|Active Living Investigations\b)/.test(section)) {
      for (const m of line.matchAll(PERCENT_RE)) probabilities.push(Number(m[1]));
    }
    if (!inContext || !section.startsWith('Top Risk Countries:')) continue;
    const row = SCORE_ROW_RE.exec(line);
    if (!row) continue;
    const code = singleCountry(row[1]!);
    if (!code) continue;
    // Only the listed score: a driver ("security 15"), a movement ("-2") or
    // "24h" on the same row is not the country's score (#12034 review).
    scores.set(code, { name: row[1]!, score: row[2] === 'not scored' ? null : Number(row[2]) });
  }
  return { scores, probabilities };
}

/** Matches when the written figure rounds to `actual` at the precision it was written. */
function roundsTo(written: string, actual: number): boolean {
  const decimals = written.split('.')[1]?.length ?? 0;
  return Math.abs(Number(written) - actual) <= 0.5 * 10 ** -decimals + 1e-9;
}

function plainText(answer: string): string {
  // Bold markers and citation markers carry no figures, and "**73.0**" must
  // read as 73.0.
  return answer.replace(/\*\*|__/g, '').replace(/\[\d+\]/g, '');
}

function sentencesOf(text: string): string[] {
  return text.split(/\n+|(?<=[.!?])\s+(?=["“([A-Z])/u).filter((s) => s.trim().length > 0);
}

// "risk score of 60.0", "instability score is 73", "Top Risk Countries" score
// for Sudan of 85.0", "(risk score 73.0)". Between the word and the figure only
// filler and capitalised words (a country name) may stand, so "score drivers:
// unrest 49" and "score rose 2.3 points" are not read as a score. Case
// sensitive on purpose: with the i flag, [A-Z] would admit any word.
// Each filler step takes one separator or one whole word, at most 40 steps:
// a "+" run inside the repeated group let 25 spaces before a non-match take
// 142ms, doubling per space (Strix, #12034 review).
const SCORE_CLAIM_RE = new RegExp(
  String.raw`\b(?:[Ii]nstability|[Rr]isk|CII|[Rr]isk [Cc]ountries["”]?)\s+(?:[Ii]ndex\s+)?[Ss]cor(?:e|es|ed)\b`
  + String.raw`((?:[\s:(=,—–"'“”-]|(?:of|is|at|was|now|currently|stands|standing|sits|sitting|reads|reading|a|an|the|for|its|their|to|has|had|with|around|about|near|nearly|roughly|approximately|just|only)\b|[A-Z][\w'’.]*(?![\w'’.])){0,40}?)`
  // A signed figure is the score's movement: "instability score (-8)".
  + String.raw`(?<![-+−])(\d{1,3}(?:\.\d+)?)(?![\d.]*\d|\s*%|\s*-?\s*(?:points?|pts)\b|[a-z])`,
  'g',
);

/** The one country the claim is about: the last clause before the figure that names one, else the clause after it. */
function scoreClaimCountry(sentence: string, figureAt: number, figureEnd: number): string | null {
  const before = sentence.slice(0, figureAt).split(/[,;(]/);
  for (let i = before.length - 1; i >= 0; i -= 1) {
    const { countries } = resolveGeoScope(before[i]!);
    if (countries.length === 1) return countries[0]!.code;
    if (countries.length > 1) return null;
  }
  const after = sentence.slice(figureEnd).split(/[,;)]/)[0] ?? '';
  return singleCountry(after);
}

function checkScore(code: string, written: string, facts: GroundFacts): string | null {
  const row = facts.scores.get(code);
  if (row && row.score !== null && roundsTo(written, row.score)) return null;
  return `${row?.name ?? displayNameForIso2(code) ?? code} score ${written}`;
}

interface MarkdownTable { header: string[]; rows: string[][] }

function cellsOf(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

function splitTables(text: string): { prose: string; tables: MarkdownTable[] } {
  const prose: string[] = [];
  const tables: MarkdownTable[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim().startsWith('|') && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? '')) {
      const table: MarkdownTable = { header: cellsOf(line), rows: [] };
      i += 2;
      while (i < lines.length && lines[i]!.trim().startsWith('|')) table.rows.push(cellsOf(lines[i++]!));
      i -= 1;
      tables.push(table);
    } else {
      prose.push(line);
    }
  }
  return { prose: prose.join('\n'), tables };
}

const SCORE_BREAKDOWN_PROSE_RE = /\b(?:points?|pts|breakdown|baseline|drivers?|components?|contributions?|boosts?|floors?)\b/i;
// Keep `points`/`pts` out of table header/row exclusion so total-score columns like
// "Instability score (points)" stay checked while breakdown labels ("Baseline", "Drivers") skip.
const SCORE_BREAKDOWN_CELL_RE = /\b(?:breakdown|baseline|drivers?|components?|contributions?|boosts?|floors?|unrest|conflict|security|information)\b/i;
const SCORE_BREAKDOWN_COL_HEADER_RE = /\b(?:component|factor|breakdown|category|metric|driver|part|type|item)s?\b/i;
const SCORE_COUNTRY_COL_HEADER_RE = /\b(?:country|countries|nation|nations|territory|territories)\b/i;

function findUnsupportedScoresIn(prose: string, tables: MarkdownTable[], facts: GroundFacts): string[] {
  const out: string[] = [];
  for (const sentence of sentencesOf(prose)) {
    for (const m of sentence.matchAll(SCORE_CLAIM_RE)) {
      if (SCORE_BREAKDOWN_PROSE_RE.test(m[1] ?? '')) continue;
      const written = m[2]!;
      const figureAt = m.index! + m[0].length - written.length;
      const code = scoreClaimCountry(sentence, figureAt, figureAt + written.length);
      const miss = code ? checkScore(code, written, facts) : null;
      if (miss && !out.includes(miss)) out.push(miss);
    }
  }
  for (const table of tables) {
    const col = table.header.findIndex((h) => /score|instability|\bcii\b/i.test(h) && !/forecast|probab|%|change|trend|movement|driver|breakdown|baseline|component|contribution|boost|floor/i.test(h));
    if (col < 0) continue;
    const countryCols = table.header
      .map((h, i) => (i !== col && SCORE_COUNTRY_COL_HEADER_RE.test(h) ? i : -1))
      .filter((i) => i >= 0);
    const countryCol = countryCols.length === 1 ? countryCols[0]! : -1;
    for (const row of table.rows) {
      // Use an explicit Country column when present so a risk description column
      // before Country ("| Score | Main risk | Country |") cannot hijack the row.
      // Without a dedicated Country column, skip rows that name more than one
      // country across their non-score cells. Inspect every non-score cell so a
      // separate Component column ("Ukraine | Baseline | 20") is still detected
      // as a breakdown row.
      let code: string | null = null;
      let ambiguous = false;
      let isBreakdownRow = false;
      const seenCodes = new Set<string>();
      const countryCells: string[] = [];
      for (let i = 0; i < row.length; i += 1) {
        if (i === col) continue;
        const cell = row[i] ?? '';
        if (SCORE_BREAKDOWN_COL_HEADER_RE.test(table.header[i] ?? '') && SCORE_BREAKDOWN_CELL_RE.test(cell)) {
          isBreakdownRow = true;
        }
        if (countryCol >= 0) {
          if (i === countryCol) {
            code = singleCountry(cell);
            if (code && SCORE_BREAKDOWN_CELL_RE.test(cell)) isBreakdownRow = true;
          }
        } else {
          const countries = resolveGeoScope(cell).countries;
          if (countries.length > 1) {
            ambiguous = true;
          } else if (countries.length === 1) {
            seenCodes.add(countries[0]!.code);
            countryCells.push(cell);
          }
        }
      }
      if (countryCol < 0) {
        if (ambiguous || seenCodes.size !== 1) continue;
        code = [...seenCodes][0]!;
        if (SCORE_BREAKDOWN_CELL_RE.test(countryCells[0]!)) {
          isBreakdownRow = true;
        }
      }
      if (isBreakdownRow) continue;
      // The whole number, then the % check: "85%" must not back off to "8".
      const written = /^\D{0,3}?(\d{1,3}(?:\.\d+)?)(?!\d|\.\d|\s*%)/.exec(row[col] ?? '')?.[1];
      const miss = code && written ? checkScore(code, written, facts) : null;
      if (miss && !out.includes(miss)) out.push(miss);
    }
  }
  return out;
}

const PROBABILITY_WORD = '(?:probability|probabilities|chance|chances|odds|likelihood)';
// "60% probability", "an 85% implied chance", "probability of 60%", "odds at
// 85%", "the forecast … stands at 60%", "priced at 85%". The figure must be
// tied to the probability word, so "Brent fell 1.4% as ceasefire odds rose"
// and "a 60% probability of a 10-15% spike" check only the 60.
// A forecast of growth, inflation or a rate is a magnitude, not a
// probability: see ECONOMIC_FORECAST_RE.
const FORECAST_CLAIM_RE = /\bforecasts?\b[^.%\d\n]{0,90}?\b(?:at|of|is|to|:)\s+(\d{1,3}(?:\.\d+)?)\s?%/gi;
const PROBABILITY_CLAIM_RES: readonly RegExp[] = [
  new RegExp(String.raw`(?<![\d.-])(\d{1,3}(?:\.\d+)?)\s?%\s+(?:(?:implied|forecast|market[- ]implied|estimated)\s+)?${PROBABILITY_WORD}\b`, 'gi'),
  new RegExp(String.raw`\b${PROBABILITY_WORD}\s+(?:(?:of|at|is|to|near|around|now|stands\s+at|sits\s+at)\s+|:\s*|[—–-]\s*)(\d{1,3}(?:\.\d+)?)\s?%`, 'gi'),
  // "the probability of a Hormuz closure is 45%": a copula, not "to" or "of",
  // so "a 70% chance of a cut to 3.5%" does not read the rate as a probability.
  new RegExp(String.raw`\b${PROBABILITY_WORD}\b[^.%\d\n]{0,80}?\b(?:is|was|stands\s+at|sits\s+at|now\s+at)\s+(?:about\s+|around\s+|roughly\s+|near\s+)?(\d{1,3}(?:\.\d+)?)\s?%`, 'gi'),
  FORECAST_CLAIM_RE,
  /\bpriced\s+(?:at|in)\s+(?:an?\s+)?(\d{1,3}(?:\.\d+)?)\s?%/gi,
];

// The prompt asks for "(analyst estimate)" on a figure the block does not
// state; a figure so labelled is the analyst's own and is not checked.
const OWN_ESTIMATE_RE = /\b(?:analyst|my|our)\s+(?:estimate|judge?ment|assessment)\b|\b(?:I|we)\s+estimate\b/i;

// "The GDP growth forecast is 2%", "the IMF forecast is 3% growth": the
// forecast pattern read these as probabilities (#12034 review).
const ECONOMIC_FORECAST_RE = /\b(?:growth|GDP|inflation|CPI|PPI|unemployment|jobless|interest|rates?|yields?|deficit|surplus|output|earnings|revenue|EPS|margins?|demand|production|exports?|imports?|sales)\b/i;
// "The forecast for a rate cut is 45%" is an event's probability, not a rate.
const FORECAST_EVENT_RE = /\b(?:cuts?|hikes?|holds?|raises?|default|recession|downgrade|upgrade)\b/i;

const PROBABILITY_HEADER_RE = /probab|chance|odds|likelihood/i;
// "Probability change" and "Change in odds" hold a movement, not a
// probability. "Probability of regime change" names an event: it is checked.
const MOVEMENT_HEADER_RE = /\b(?:probab\w*|chances?|odds|likelihood)\s+(?:changes?|moves?|movement|delta|shift|trend)\b|^\s*(?:changes?|moves?|movement|delta|shift|trend)\b|\bvs\b|Δ/i;

// What a forecast match is about: its subject (the clause up to the figure)
// and its object, the noun phrase right after the figure, optionally opened by
// "for" or "of", which stops at the next preposition or conjunction.
// "the IMF forecast is 3% annual GDP growth" / "is 3% for GDP growth": the
// object is the growth. "the forecast for a Hormuz closure is 45% with oil
// production disrupted": the object is empty, so the closure is checked.
// "3% growth in a recession": the object is "growth"; the recession is not
// what is forecast.
const PHRASE_BREAK_WORD = '(?:after|as|while|because|but|and|or|which|that|when|since|following|despite|amid|before|if|though|although|given|due|with|without|in|on|at|for|of|to|by|from|into|under|over|during|than|per|this|next)';
const FORECAST_OBJECT_RE = new RegExp(String.raw`^(?:\s+(?:for|of)\b)?(?:\s+(?!${PHRASE_BREAK_WORD}\b)[\p{L}\d'’-]+){0,4}`, 'iu');
function isEconomicForecast(text: string, m: RegExpMatchArray): boolean {
  const start = Math.max(0, text.lastIndexOf(',', m.index!), text.lastIndexOf(';', m.index!));
  const end = m.index! + m[0].length;
  const about = text.slice(start, end) + (FORECAST_OBJECT_RE.exec(text.slice(end))?.[0] ?? '');
  // "the forecast for a rate cut is 45%", "45% for a Fed rate cut": an event.
  return ECONOMIC_FORECAST_RE.test(about) && !FORECAST_EVENT_RE.test(about);
}

function checkProbability(written: string, facts: GroundFacts, out: string[]): void {
  if (facts.probabilities.some((p) => roundsTo(written, p))) return;
  const miss = `${written}% probability`;
  if (!out.includes(miss)) out.push(miss);
}

function findUnsupportedProbabilitiesIn(prose: string, tables: MarkdownTable[], facts: GroundFacts): string[] {
  const out: string[] = [];
  // A row labelled as an estimate in any cell is exempt in both table passes.
  const checkedRows = tables.map((t) => ({ ...t, rows: t.rows.filter((row) => !row.some((cell) => OWN_ESTIMATE_RE.test(cell))) }));
  const texts = [
    ...sentencesOf(prose),
    // A cell is checked like prose for probability wording ("45% chance").
    ...checkedRows.flatMap((t) => t.rows.flatMap((row) => row)),
  ];
  for (const text of texts) {
    if (OWN_ESTIMATE_RE.test(text)) continue;
    for (const re of PROBABILITY_CLAIM_RES) {
      for (const m of text.matchAll(re)) {
        if (re === FORECAST_CLAIM_RE && isEconomicForecast(text, m)) continue;
        checkProbability(m[1]!, facts, out);
      }
    }
  }
  // A bare percentage in a Probability / Chance / Odds column is one too.
  for (const table of checkedRows) {
    const cols = table.header.flatMap((h, i) => (PROBABILITY_HEADER_RE.test(h) && !MOVEMENT_HEADER_RE.test(h) ? [i] : []));
    for (const row of table.rows) {
      for (const col of cols) {
        const written = /^\D{0,3}?(\d{1,3}(?:\.\d+)?)\s?%$/.exec((row[col] ?? '').trim())?.[1];
        if (written) checkProbability(written, facts, out);
      }
    }
  }
  return out;
}

// ── News after the close given as a cause of that session's move (#12035) ──
//
// On Sunday 2026-12-06 the S&P quote read "-1.47%, Fri 4 Dec close", every
// news line was tagged "after the last US close", and the prompt said such a
// line cannot explain a move marked with that close. Answers still gave the
// weekend's events as causes of Friday's fall: "subsequent headlines ... may
// have contributed to the risk-off sentiment that materialized in Friday's
// session". Tagging the brief's summary sentence too did not lower the rate
// (3/12 → 3/12 on a replay of that prompt); a prompt sentence forbidding the
// hedged cause did (3/12 → 0/12). The check below only reports what remains:
// it reads the tagged lines from the ground text and finds an answer sentence
// that ties one of those events to the closed session's move. It appends no
// caveat, because with the prompt sentence in place nearly every hit sat on a
// correct answer about what may move the next session.

const AFTER_CLOSE_TAG = 'after the last US close';
// "- Title (4h ago, after the last US close)" or "[2] Title (Source, Dec 6, after the last US close)".
const AFTER_CLOSE_LINE_RE = /^(?:-|\[\d+\])\s+(.+?)\s+\([^()]*after the last US close\)\s*$/;
const CLOSE_NOTE_RE = /The last US close was ([A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}) \d{2}:\d{2} UTC/;

// Words that name no particular event: function words, news furniture,
// publisher names, instrument names and the analysis vocabulary every market
// answer uses. A sentence names an event when it shares two other words with
// that event's line.
const EVENT_STOPWORDS = new Set([
  'about', 'after', 'again', 'against', 'amid', 'also', 'among', 'article', 'been', 'before', 'being', 'breaking',
  'comment', 'could', 'data', 'detail', 'during', 'from', 'have', 'into', 'just', 'last', 'late', 'latest', 'live',
  'more', 'most', 'near', 'news', 'over', 'report', 'says', 'said', 'since', 'some', 'than', 'that', 'their', 'them',
  'then', 'there', 'these', 'they', 'this', 'those', 'through', 'today', 'under', 'update', 'very', 'warn', 'were',
  'what', 'when', 'where', 'which', 'while', 'will', 'with', 'would', 'year', 'week', 'reuters', 'bloomberg',
  'associated', 'press', 'global', 'time', 'post', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday',
  'saturday', 'sunday', 'market', 'stock', 'share', 'price', 'trade', 'trading', 'brent', 'crude', 'texas',
  'intermediate', 'gold', 'silver', 'copper', 'natural', 'energy', 'equities', 'index', 'nasdaq', 'futures',
  'risk', 'geopolitical', 'tension', 'escalation', 'escalating', 'sentiment', 'investor', 'signal', 'short', 'long',
  'pressure', 'close', 'session',
].map((w) => eventWord(w)));

// Places every Middle East or Ukraine answer names. Two shared words must
// include one that is not a place: "Iran" and "Israel" name no one event.
const PLACE_WORDS = new Set([
  'iran', 'iranian', 'israel', 'israeli', 'ukraine', 'ukrainian', 'russia', 'russian', 'china', 'chinese', 'gaza',
  'lebanon', 'lebanese', 'syria', 'yemen', 'europe', 'european', 'middle', 'east', 'america', 'american', 'united',
  'state', 'washington', 'moscow', 'kyiv', 'tehran',
].map((w) => eventWord(w)));

// Words most conflict headlines share: "military" and "strike" alone tie a
// Gaza strike to a Ukrainian one.
const GENERIC_EVENT_WORDS = new Set([
  'military', 'strike', 'attack', 'kill', 'war', 'latest', 'live', 'force', 'troop', 'army', 'deadly', 'official',
  'update', 'report', 'conflict', 'crisis',
].map((w) => eventWord(w)));

function namesEvent(event: PostCloseEvent, words: Set<string>): boolean {
  const shared = [...event.words].filter((w) => words.has(w));
  return shared.length >= 2 && shared.some((w) => !PLACE_WORDS.has(w) && !GENERIC_EVENT_WORDS.has(w));
}

function eventWord(raw: string): string {
  return raw.replace(/(?:ing|ed|es|s)$/u, '').replace(/e$/u, '');
}

function eventWords(text: string): Set<string> {
  const words = new Set<string>();
  const lower = text.toLowerCase().replace(/['’]s\b/gu, '');
  for (const raw of lower.match(/[\p{L}\d][\p{L}\d-]*/gu) ?? []) {
    // A bare number ("6" from "Dec 6" and from "$1.6 billion") names nothing.
    if (!/\p{L}/u.test(raw) || (raw.length < 4 && !/\d/.test(raw))) continue;
    const word = eventWord(raw);
    if (!EVENT_STOPWORDS.has(word)) words.add(word);
  }
  return words;
}

interface PostCloseEvent { title: string; words: Set<string> }

const MAX_POST_CLOSE_TITLE_CHARS = 512;

/**
 * Strip trailing publisher segments (" - Reuters", " | BBC News") in a single
 * right-to-left scan so a long feed title never causes regex backtracking.
 */
function stripPublisherSuffix(rawTitle: string): string {
  let end = rawTitle.length;
  while (end > 0) {
    let sep = -1;
    for (let i = end - 1; i >= 0; i -= 1) {
      const ch = rawTitle[i];
      if (ch === '-' || ch === '|') {
        sep = i;
        break;
      }
    }
    if (sep <= 0) break;
    let afterSep = sep + 1;
    while (afterSep < end && /\s/u.test(rawTitle[afterSep]!)) afterSep += 1;
    if (afterSep === sep + 1 || afterSep >= end) break;
    const tailLen = end - afterSep;
    if (tailLen < 1 || tailLen > 40) break;
    let beforeSep = sep;
    while (beforeSep > 0 && /\s/u.test(rawTitle[beforeSep - 1]!)) beforeSep -= 1;
    if (beforeSep === sep) break;
    end = beforeSep;
  }
  return rawTitle.slice(0, Math.min(end, MAX_POST_CLOSE_TITLE_CHARS));
}

/** The news lines `groundText` tags as published after the last US close, with the summary sentences that cite them. */
function readPostCloseEvents(groundText: string): PostCloseEvent[] {
  const events: PostCloseEvent[] = [];
  const topEvents: Array<PostCloseEvent | null> = [];
  const topEventsByCitation = new Map<number, PostCloseEvent | null>();
  let inTopEvents = false;
  for (const line of groundText.split('\n')) {
    if (line === 'Top Events:') { inTopEvents = true; continue; }
    if (inTopEvents && !/^(?:-|\[\d+\])\s/.test(line)) inTopEvents = false;
    const m = AFTER_CLOSE_LINE_RE.exec(line);
    // A publisher after " - " or " | " names no event.
    const title = m ? stripPublisherSuffix(m[1]!) : '';
    const event = m ? { title, words: eventWords(title) } : null;
    if (inTopEvents) {
      topEvents.push(event);
      const citeNum = /^\[(\d{1,2})\]\s/.exec(line)?.[1];
      if (citeNum) topEventsByCitation.set(Number(citeNum), event);
    }
    if (event) events.push(event);
  }
  // The brief's summary paraphrases its top events, citing each as "(n)" or
  // "[n]" when Top Events carry citation numbers. The answer tends to copy the
  // paraphrase, so a summary sentence citing a tagged event is matched too.
  const summary = /## Current Situation\n([^\n]*)/.exec(groundText)?.[1] ?? '';
  for (const sentence of summary.split(/(?<=[.!?])\s+/u)) {
    const cited = [...sentence.matchAll(/\((\d{1,2})\)|\[(\d{1,2})\]/g)]
      .map((c) => (c[1] ? topEvents[Number(c[1]) - 1] : topEventsByCitation.get(Number(c[2]))))
      .find(Boolean);
    if (cited) events.push({ title: cited.title, words: eventWords(sentence.replace(/\(\d{1,2}\)|\[\d{1,2}\]/g, '')) });
  }
  return events;
}

// Marks what follows as later than the close, or as bearing on the next session.
const AFTER_CLOSE_MARKER_RE = /\b(?:after|since)\s+(?:the\s+|that\s+|friday['’]?s?\s+|fri\s+\d{1,2}\s+\w+\s+)?(?:last\s+)?(?:us\s+|u\.s\.\s+)?(?:market\s+)?close\b|\bpost-close\b|\bsince\s+(?:the\s+|friday)|\b(?:over|during)\s+the\s+weekend\b|\b(?<!ahead of the |before the )weekend['’]?s?\b|\b(?:next|coming|upcoming)\s+(?:trading\s+)?session\b|\b(?:when|once|as)\s+(?:markets?|trading|the\s+market)\s+(?:re)?opens?\b|\breopens?\b|\bresum(?:e|es|ption)\b|\bmonday\b|\bcannot\b|\bcan\s?not\b|\b(?:could|did|do|does)\s+not\b|\bnot\s+(?:the\s+|a\s+)?(?:cause|driver|reason|explanation)\b|\blater\s+(?:news|headlines?|developments?|reports?|events?)\b|\bsubsequent\b/i;

// Says outright that something contributed to the closed session's move, even
// beside an after-close marker: "post-close headlines ... may have contributed
// to the risk-off sentiment that materialized in Friday's session".
const CONTRIBUTED_RE = /\b(?:may|might|could|would|likely|probably)\s+(?:also\s+)?have\s+(?:been\s+)?(?:contribut|weigh|driv|fed|fuel|add|help|play|trigger|spark|spook|caus|pressur|push|shap)\w*|\bcontributed\s+to\b|\bcatalysts?\s+(?:for|of|behind)\s+(?:the\s+|friday['’]?s?\s+|that\s+)?(?:sell-?off|decline|drop|fall|move|slide|losses)\b/i;

// Denies the link: "cannot have contributed to Friday's move", "without a
// known catalyst for Friday's decline".
const DENIES_CAUSE_RE = /\b(?:cannot|can['’]?t|could\s+not|couldn['’]t|did\s+not|didn['’]t|does\s+not|doesn['’]t|not|no|without)\s+(?:\w+\s+){0,2}?(?:have\s+)?(?:a\s+|any\s+)?(?:known\s+|clear\s+|specific\s+)?(?:contribut|weigh|driv|caus|explain|account|catalyst)/i;

// Ties what it names to a move: "the decline reflects ...", "catalysts include
// ...", "against a backdrop of ...". Read as a cause only when nothing in the
// sentence marks it as later than the close.
const TIES_TO_MOVE_RE = /\b(?:drove|driven\s+by|driving\s+the|reflects?|reflected|amid|backdrop|(?:factors?|catalysts?|drivers?)\s+(?:include|included|were|are|behind)|weighed|punished|compounded|compounding|sparked|triggered|caused|tied\s+to|led\s+to|behind\s+the)\b/i;

// The cause stands after these cues ("the decline reflects X", "Asian markets
// move amid X") and before the rest ("X weighed on equities"). Only an event
// named on the cause side is blamed: "Asia moves to defend stocks amid the
// rout" blames the rout, not the Asian news.
const CAUSE_AFTER_CUE_RE = /\b(?:driven\s+by|reflects?|reflected|amid|backdrop|(?:factors?|catalysts?|drivers?)\s+(?:include|included|were|are|behind)|compounded\s+by|tied\s+to|behind\s+the)\b/gi;
const CAUSE_BEFORE_CUE_RE = /\b(?:drove|driving\s+the|weighed|punished|compounded(?!\s+by)|compounding|sparked|triggered|caused|led\s+to)\b/gi;

function causeSide(sentence: string): string {
  const parts: string[] = [];
  for (const m of sentence.matchAll(CAUSE_AFTER_CUE_RE)) parts.push(sentence.slice(m.index + m[0].length));
  for (const m of sentence.matchAll(CAUSE_BEFORE_CUE_RE)) parts.push(sentence.slice(0, m.index));
  return parts.join(' ');
}

const WEEKDAYS: Record<string, string> = { Mon: 'monday', Tue: 'tuesday', Wed: 'wednesday', Thu: 'thursday', Fri: 'friday', Sat: 'saturday', Sun: 'sunday' };

// The closed session's move: its day, that session, or a past move. A cause
// counts only beside it (#12035: "names a tagged post-close event alongside
// the closed session's move"); "what may move markets this week" is not it.
function closedMoveRe(closeDay: string): RegExp {
  const [dow, day, mon] = closeDay.split(' ');
  const weekday = WEEKDAYS[dow!] ?? 'friday';
  return new RegExp(
    `\\b(?:${weekday}|${dow}\\b|${day}\\s+${mon}\\w*|${mon}\\w*\\s+${day}\\b|(?:that|last|prior|previous|the)\\s+session|fell|dropped|declined|slid|sank|tumbled|plunged|closed\\s+(?:down|lower|up|higher)|ended\\s+(?:down|lower|up|higher)|sell-?off|decline|rout|losses)\\b`,
    'i',
  );
}

/**
 * The tagged post-close news lines that `answer` gives as a cause of the
 * closed session's move, as their titles. Empty while a session is open: the
 * ground text then carries no close note and no tag.
 *
 * Within a paragraph, a sentence that names no event still frames the next
 * one: "The Friday decline reflects escalating geopolitical threats. The
 * Israeli military killed ..." gives the killing as a cause, while "News after
 * Friday's close may move Monday's open. Key developments include ..." does
 * not.
 */
export function findPostCloseCauses(answer: string, groundText: string): string[] {
  const close = CLOSE_NOTE_RE.exec(groundText);
  if (!groundText.includes(AFTER_CLOSE_TAG) || !close) return [];
  const events = readPostCloseEvents(groundText);
  if (events.length === 0) return [];
  const closedMove = closedMoveRe(close[1]!);
  const anaphora = /^(?:these|those|such|all\s+(?:these|those))\s+(?:events|developments|headlines|factors|shocks)\b/i;
  const named = (text: string) => { const words = eventWords(text); return events.filter((e) => namesEvent(e, words)); };
  const blamed = new Set<string>();
  for (const paragraph of plainText(answer).split(/\n\s*\n/u)) {
    let frame: 'cause' | 'later' | null = null;
    let moveSeen = false;
    let previous: PostCloseEvent[] = [];
    for (const sentence of sentencesOf(paragraph)) {
      // A tie counts only when it is to the closed session's move: "the Friday
      // decline reflects X", not "X is weighing on Gulf markets" in an answer
      // that names Friday's fall elsewhere.
      const moveHere = closedMove.test(sentence);
      moveSeen ||= moveHere;
      const later = AFTER_CLOSE_MARKER_RE.test(sentence);
      const contributed = moveSeen && CONTRIBUTED_RE.test(sentence) && !DENIES_CAUSE_RE.test(sentence);
      const ties = TIES_TO_MOVE_RE.test(sentence);
      const tiesToMove = ties && !later && moveHere;
      const all = named(sentence);
      let blames = contributed || (frame === 'cause' && !later && !ties) ? all : tiesToMove ? named(causeSide(sentence)) : [];
      // "These events ... drove profit-taking" points back at the sentence before.
      if (all.length === 0 && (contributed || tiesToMove || (frame === 'cause' && !later)) && anaphora.test(sentence.trim())) blames = previous;
      for (const e of blames) blamed.add(e.title);
      previous = all;
      if (contributed || tiesToMove) frame = 'cause';
      else if (later) frame = 'later';
      else if (ties) frame = null;
    }
  }
  return [...blamed];
}

export interface UnsupportedFigures {
  /** Currency amounts, as written. */
  prices: string[];
  /** "Japan score 60.0": a country's instability score its row does not carry. */
  scores: string[];
  /** "70% probability": a probability no forecast or prediction-market line carries. */
  probabilities: string[];
  /** Titles of news lines tagged after the last US close that the answer gives as a cause of that session's move (#12035). */
  postCloseCauses: string[];
}

/** Every figure in `answer` that `groundText` does not support, by kind. */
export function findUnsupportedFigures(answer: string, groundText: string): UnsupportedFigures {
  const prices = findUnsupportedPrices(answer, groundText);
  const postCloseCauses = findPostCloseCauses(answer, groundText);
  const text = plainText(answer);
  if (!/\d/.test(text)) return { prices, scores: [], probabilities: [], postCloseCauses };
  const facts = readGroundFacts(groundText);
  const { prose, tables } = splitTables(text);
  return {
    prices,
    scores: findUnsupportedScoresIn(prose, tables, facts),
    probabilities: findUnsupportedProbabilitiesIn(prose, tables, facts),
    postCloseCauses,
  };
}

function allFigures(f: UnsupportedFigures): string[] {
  return [...f.prices, ...f.scores, ...f.probabilities];
}

/** The caveat appended to an answer, as a markdown paragraph of its own. */
export function formatPriceCaveat(unsupported: string[]): string {
  const plural = unsupported.length > 1;
  return `\n\n*Not in the live data: ${unsupported.join(', ')} — treat ${plural ? 'them' : 'it'} as unverified.*`;
}

/**
 * Pass the analyst's SSE stream through unchanged, accumulating the answer;
 * when the terminal `done` event arrives, check the stated figures against
 * `groundText` and, if any is unsupported, emit a caveat delta ahead of it.
 * Streams that end on an error or without `done` are forwarded byte for byte:
 * the client already renders those as failures.
 *
 * Pull-based rather than a TransformStream so that a client cancel reaches
 * the source synchronously, the way api/chat-analyst.ts's quota wrapper
 * already propagates it. This sits outermost, after that wrapper: the quota
 * decision keeps reading the raw provider stream, and only the bytes headed
 * to the client are inspected here.
 */
export function withPriceGrounding(
  stream: ReadableStream<Uint8Array>,
  groundText: string,
  onUnsupported?: (figures: UnsupportedFigures, answer: string) => void,
  /** Called once with the finished answer (caveat included), before the terminal event is forwarded. */
  onAnswer?: (answer: string) => void,
): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let buffered = '';
  let answer = '';
  let innerReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let cancelled = false;

  // `terminated` is false only for an unframed tail at end of stream, which is
  // forwarded byte for byte but still inspected (#9780 review).
  const forwardLine = (line: string, controller: ReadableStreamDefaultController<Uint8Array>, terminated = true) => {
    if (line.startsWith('data: ')) {
      let event: { delta?: unknown; done?: unknown; deltaCount?: unknown } | null = null;
      try {
        event = JSON.parse(line.slice(6)) as { delta?: unknown; done?: unknown };
      } catch {
        event = null;
      }
      if (event && typeof event.delta === 'string') {
        answer += event.delta;
      } else if (event && event.done === true) {
        const figures = findUnsupportedFigures(answer, groundText);
        const unsupported = allFigures(figures);
        // Post-close news given as a cause is reported, never captioned (#12035):
        // once the prompt rule stopped it, nearly every caveat would have sat
        // on a correct answer.
        if (unsupported.length > 0 || figures.postCloseCauses.length > 0) onUnsupported?.(figures, answer);
        if (unsupported.length > 0) {
          const caveat = formatPriceCaveat(unsupported);
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ delta: caveat })}\n\n`));
          answer += caveat;
          if (typeof event.deltaCount === 'number' && Number.isSafeInteger(event.deltaCount) && event.deltaCount >= 0) {
            line = `data: ${JSON.stringify({ ...event, deltaCount: event.deltaCount + 1 })}`;
          }
        }
        // After the caveat: the reporter reads the answer the panel shows.
        onAnswer?.(answer);
      }
    }
    controller.enqueue(enc.encode(terminated ? `${line}\n` : line));
  };

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      innerReader = stream.getReader();
      try {
        while (true) {
          const { done, value } = await innerReader.read();
          if (done || cancelled) break;
          buffered += dec.decode(value, { stream: true });
          const lines = buffered.split('\n');
          buffered = lines.pop() ?? '';
          for (const line of lines) forwardLine(line, controller);
        }
        if (cancelled) return;
        buffered += dec.decode();
        if (buffered) forwardLine(buffered, controller, false);
        controller.close();
      } catch (err) {
        if (!cancelled) controller.error(err);
      }
    },
    cancel(reason) {
      cancelled = true;
      return innerReader?.cancel(reason) ?? Promise.resolve();
    },
  });
}
