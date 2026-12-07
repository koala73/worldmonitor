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

function findUnsupportedScoresIn(prose: string, tables: MarkdownTable[], facts: GroundFacts): string[] {
  const out: string[] = [];
  for (const sentence of sentencesOf(prose)) {
    for (const m of sentence.matchAll(SCORE_CLAIM_RE)) {
      const written = m[2]!;
      const figureAt = m.index! + m[0].length - written.length;
      const code = scoreClaimCountry(sentence, figureAt, figureAt + written.length);
      const miss = code ? checkScore(code, written, facts) : null;
      if (miss && !out.includes(miss)) out.push(miss);
    }
  }
  for (const table of tables) {
    const col = table.header.findIndex((h) => /score|instability|\bcii\b/i.test(h) && !/forecast|probab|%|change|trend|movement|driver/i.test(h));
    if (col < 0) continue;
    for (const row of table.rows) {
      // The country is the first other cell that names exactly one, wherever
      // the columns stand ("Instability Score | Country").
      let code: string | null = null;
      for (let i = 0; i < row.length && !code; i += 1) if (i !== col) code = singleCountry(row[i] ?? '');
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

export interface UnsupportedFigures {
  /** Currency amounts, as written. */
  prices: string[];
  /** "Japan score 60.0": a country's instability score its row does not carry. */
  scores: string[];
  /** "70% probability": a probability no forecast or prediction-market line carries. */
  probabilities: string[];
}

/** Every figure in `answer` that `groundText` does not support, by kind. */
export function findUnsupportedFigures(answer: string, groundText: string): UnsupportedFigures {
  const prices = findUnsupportedPrices(answer, groundText);
  const text = plainText(answer);
  if (!/\d/.test(text)) return { prices, scores: [], probabilities: [] };
  const facts = readGroundFacts(groundText);
  const { prose, tables } = splitTables(text);
  return {
    prices,
    scores: findUnsupportedScoresIn(prose, tables, facts),
    probabilities: findUnsupportedProbabilitiesIn(prose, tables, facts),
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
      let event: { delta?: unknown; done?: unknown } | null = null;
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
        if (unsupported.length > 0) {
          onUnsupported?.(figures, answer);
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ delta: formatPriceCaveat(unsupported) })}\n\n`));
        }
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
