/**
 * The shape and language of one WM Analyst answer, decided from the user's own
 * question before the model sees it (#12015, #12016).
 *
 * Decided here, not by the model, for the reason `analystBriefFormat` is:
 * told "three sections, or the format the user asks for", DeepSeek V4 Flash
 * without hidden reasoning kept the three sections. On production, 2026-12-06,
 * a timeline request got no timeline in 4 of 4 runs and a table request got
 * its table after three paragraphs repeating it.
 *
 * Reads only the authenticated user's query, never feed text (#3724).
 */

export type AnalystReplyShape = 'table' | 'timeline' | 'list' | 'custom';

// Idioms that carry "table" in another sense, removed before matching.
const TABLE_IDIOM_RE = /\b(?:(?:on|off|to|at|around|across|under) the (?:(?:negotiating|bargaining|conference|same|top) )?table|(?:negotiating|bargaining|round|periodic|water|league) tables?|table (?:stakes|tennis)|turn(?:s|ed|ing)? the tables)\b/g;

const REQUEST_VERB = '(?:give|show|make|build|create|draw|produce|generate|write|draft|need|want|get|provide|prepare)';
const SMALL_COUNT = String.raw`(?:one|two|three|four|five|a|a single|\d{1,3})`;

// "in a table", "as a comparison table", "make a table of", "tabulate". Not
// "what does the comparison table in the report show", which refers to one.
const TABLE_RE = new RegExp([
  String.raw`\b(?:in|as|into|using|via) (?:a|an|one|the) (?:[\w-]+ ){0,2}table\b`,
  String.raw`\b(?:in|as) (?:table|tabular) (?:form|format)\b`,
  String.raw`\b${REQUEST_VERB}\b(?: me| us)? (?:a|an) (?:[\w-]+ ){0,3}table\b`,
  String.raw`\b(?:a|an) (?:comparison|summary|markdown) table\b|\b(?:comparison|summary|markdown) table[.!]?$`,
  String.raw`^(?:[\w-]+ ){0,2}table (?:of|for|on)\b`,
  String.raw`\btable (?:comparing|showing|with (?:columns|rows))\b`,
  String.raw`\btabulate\b|\btabular\b`,
].join('|'));

// "a timeline of", "give me a timeline", "Gaza timeline, past week". Not
// "what is the timeline for a rate cut", which asks about a schedule.
const TIMELINE_RE = new RegExp([
  String.raw`\btimeline of\b`,
  String.raw`\b${REQUEST_VERB}\b(?: me| us)? (?:a|an|the) (?:[\w-]+ ){0,3}timeline\b(?! for\b)`,
  String.raw`\b(?:as|in|into) (?:a|an) (?:[\w-]+ ){0,2}timeline\b`,
  String.raw`^(?:[\w-]+ ){0,2}timeline\b(?! for\b)`,
  String.raw`\bchronolog(?:y|ical (?:order|list|account|summary|sequence|rundown))\b`,
  String.raw`\bday[- ]by[- ]day\b|\bsequence of events\b`,
].join('|'));

// "List the top 10", "as bullet points", "top 5 risks". Not "the sanctions
// list", and not a ranking the question only refers to ("why did Iran leave
// the top 10?", "is Japan in the top 10 riskiest countries?").
const TOP_N = String.raw`top (?:\d{1,3}|three|five|ten|twenty)`;
const RANK_REFERENCE = '(?:in|into|of|from|outside|inside|within|among|leave|leaves|left|leaving|enter|enters|entered|entering|join|joins|joined|make|makes|made|reach|reaches|reached|crack|cracks|cracked) the ';
const LIST_COUNT = String.raw`(?:[2-9]|[1-9]\d|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty)`;
const NON_LIST_UNIT = String.raw`(?:sentences?|paragraphs?|words?|lines?|pages?|seconds?|minutes?|hours?|days?|weeks?|months?|years?|percent|bps|basis|dollars?|euros?|pounds?|million|billion|trillion)`;
const NON_LIST_PREFIX = String.raw`(?:(?:short|brief|quick|simple|concise|full|complete|more|extra|additional) )?${NON_LIST_UNIT}\b`;
const COUNTED_LIST_RE = new RegExp([
  String.raw`\b(?:give|show|name|tell|provide|suggest|recommend|pick|find|identify|send|share|want|need)\b(?: me| us)? (?:at least |about |around |up to )?(${LIST_COUNT}) (?!${NON_LIST_PREFIX})[a-z]`,
  String.raw`^(?:what|which|who) are (?:the )?(${LIST_COUNT}) (?!${NON_LIST_PREFIX})[a-z]`,
].join('|'));
const LIST_RE = new RegExp([
  String.raw`^(?:please )?(?:list|enumerate|rank)\b`,
  String.raw`\b(?:as|in|into) (?:a|an) (?:[\w-]+ ){0,2}(?:list|ranking)\b`,
  String.raw`\b${REQUEST_VERB}\b(?: me| us)? (?:a|an|the) (?:[\w-]+ ){0,2}(?:list|ranking) of\b`,
  String.raw`\bbullet(?:ed)? (?:list|points?)\b|\b(?:as|in|into|with|using) bullets\b|\bnumbered list\b`,
  String.raw`\bone[- ]liners?\b`,
  String.raw`(?<!\b${RANK_REFERENCE})\b${TOP_N} [a-z]`,
  String.raw`^(?:the |your )?${TOP_N}\b|\b(?:give|show|tell|name|want|need)(?: me| us)? (?:the|your|a) ${TOP_N}\b`,
  String.raw`^(?:which|what|who)\b(?: [\w-]+){0,3} (?:is|are|was|were|make up|makes up) (?:in )?the ${TOP_N}\b`,
  COUNTED_LIST_RE.source,
].join('|'));

// A document with its own structure: a memo, a briefing for a named reader,
// "with sections", "a bottom line". A bare "brief" or "summary" is the
// standard brief and stays out. "for the leadership/minister/investors/board"
// needs a document or request cue so analytical questions ("What does this
// mean for the leadership in Tehran?") keep the standard brief.
const NAMED_READER = '(?:ceo|cfo|coo|boss|board|manager|team|clients?|investors?|principal|minister|director|executives?|leadership|management|colleagues)';
const BRIEF_NOUN = '(?:brief|briefing|summary|update|note|report|readout|memo|overview|pitch|deck|takeaways)';
const DOCUMENT_RE = new RegExp([
  String.raw`\b${REQUEST_VERB}\b.{0,40}?\b(?:memo|memorandum|e-?mail|letter|press release|talking points|speech|one[- ]pager|executive summary)\b`,
  String.raw`\bfor (?:my|our) ${NAMED_READER}\b`,
  String.raw`\b(?:${BRIEF_NOUN}|${REQUEST_VERB})\b.{0,40}?\bfor the ${NAMED_READER}\b`,
  String.raw`\bwith (?:[\w-]+ ){0,2}(?:sections|headings|headers|subheadings)\b`,
  String.raw`\bbottom[- ]line\b|\bone[- ]page\b`,
].join('|'));

// A length or framing the three-section brief cannot satisfy.
const LENGTH_RE = new RegExp([
  String.raw`\bin ${SMALL_COUNT} (?:short |brief |quick )?(?:sentences?|paragraphs?|words?|lines?)\b`,
  String.raw`\b(?:one|two|three|single)[- ](?:sentence|paragraph|line|word)\b`,
  String.raw`\b(?:under|within|at most|no more than|fewer than|less than|max(?:imum)?(?: of)?) \d{1,4} words\b`,
  String.raw`\btl;?dr\b|\beli5\b|\byes or no\b`,
  String.raw`\b(?:no|without|skip the|drop the) (?:section )?(?:headers|headings|sections)\b`,
].join('|'));

function normalizeQuery(query: string): string {
  return query.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
}

/**
 * The shape the question asks for by name, or null for the standard brief.
 * A closed phrase list with request framing, so a question that only mentions
 * a table, a list or a timeline ("what is on the table in the Iran talks?",
 * "is Rosneft on the sanctions list?") keeps the brief.
 */
export function analystReplyShape(query: string): AnalystReplyShape | null {
  const text = normalizeQuery(query);
  if (!text) return null;
  if (DOCUMENT_RE.test(text)) return 'custom';
  if (TABLE_RE.test(text.replace(TABLE_IDIOM_RE, ' '))) return 'table';
  if (TIMELINE_RE.test(text)) return 'timeline';
  if (LIST_RE.test(text)) return 'list';
  if (LENGTH_RE.test(text)) return 'custom';
  return null;
}

// Placed beside the question: a model answering without hidden reasoning
// follows the nearest instruction (see CONTEXT_REMINDER in chat-analyst-prompt).
const SHAPE_NOTES: Readonly<Record<AnalystReplyShape, string>> = {
  table: 'Shape of this answer: the table the question asks for. Open with one markdown table that carries the comparison, then at most two sentences on what stands out. No section headers, and no prose that repeats the table.',
  timeline: 'Shape of this answer: a timeline. One line per event, oldest first, each line opening with its date in bold. Use only dates given above, and never spread one event across several dates. Any Historical Intelligence Memory records above are the dated events of this window, not background: list the ones about the place asked, with the articles. No section headers. If the dated events cover fewer days than the question asks for, end with one line naming the days they do cover.',
  list: 'Shape of this answer: the list the question asks for, as a markdown list (numbered when it ranks) with one item per line. Give the requested count when specified, tie each item to the live developments above, no section headers, and at most one sentence after the list.',
  custom: 'Shape of this answer: exactly what the question describes (its length, its sections, its ending). Title sections only if the question asks for sections: one short bold line each, named for its content, never a # heading and never the standard brief headers.',
};

export function analystShapeNote(shape: AnalystReplyShape | null): string {
  return shape ? SHAPE_NOTES[shape] : '';
}

const COMPANY_ENTITY_RE = /\b(?:compan(?:y|ies)|stocks?|equit(?:y|ies)|tickers?|firms?|vendors?|contractors?|suppliers?|manufacturers?|producers?|winners?|losers?|beneficiar(?:y|ies))\b/i;
const COMPANY_IMPACT_CUE_RE = /\b(?:benefit|benefiting|benefitting|gain|profit|winners?|losers?|beneficiar(?:y|ies)|exposed|exposure|positioned|hurt|vulnerable|impacted|affected|disrupted|tailwinds?|headwinds?|upside|downside)\b/i;
const COMPANY_ENUMERATE_RE = /\b(?:(?:give|name|list|suggest|recommend|pick|find|identify)\b(?: me| us)? (?:at least |about |around |up to |the |top )?(?:\d{1,2}\s+|(?:two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty)\s+)?(?:[\w-]+\s+){0,2}|which\s+(?:are\s+(?:the\s+)?)?(?:(?:top\s+)?(?:\d{1,2}|two|three|four|five|six|seven|eight|nine|ten)\s+)?(?:(?!(?:is|are|was|were|did|does|do|has|have|had|will|would|can|could|moving|driving|happening)\b)[\w-]+\s+){0,2}|what\s+are\s+(?:the\s+)?(?:(?:top\s+)?(?:\d{1,2}|two|three|four|five|six|seven|eight|nine|ten)|best|leading|biggest|largest|top|main|key)\s+(?:[\w-]+\s+){0,2})(?:compan(?:y|ies)|stocks?|firms?|vendors?|contractors?|tickers?|winners?|losers?|beneficiar(?:y|ies))\b/i;
const BENEFICIARY_CUE_RE = /\b(?:benefit|benefiting|benefitting|gain|profit|winners?|beneficiar(?:y|ies)|upside|tailwinds?|outperform)\b/i;
const DOWNSIDE_CUE_RE = /\b(?:hurt|lose|losers?|vulnerable|at risk|harmed|damaged|victims?|downside|headwinds?|underperform)\b/i;
const TICKER_REQUEST_RE = /\b(?:tickers?(?:\s+symbols?)?|stock\s+symbols?|share\s+symbols?|trading\s+symbols?)\b/i;
const BARE_SYMBOL_FOLLOWUP_RE = /^\s*(?:what(?:'s|’s| is| are)\s+(?:the(?:ir)?\s+)?)?symbols?\??\s*$/i;
const COMPANY_SYMBOL_FOLLOWUP_RE = /\bsymbols?\s+(?:for|of)\s+(?:those|these|the(?:\s+(?:listed|named|mentioned|above|earlier))?)\s+(?:compan(?:y|ies)|firms?|stocks?|names?|winners?|beneficiar(?:y|ies)|vendors?|contractors?)\b/i;

export function asksForTickers(query: string): boolean {
  return TICKER_REQUEST_RE.test(query) || BARE_SYMBOL_FOLLOWUP_RE.test(query) || COMPANY_SYMBOL_FOLLOWUP_RE.test(query);
}

/**
 * Guidance placed beside a question that asks for stock tickers (#12097).
 * Without it beside the question, VOICE_REMINDER's gap rule caused the model
 * to refuse bare "Tickers?" follow-ups even for companies it had just named in
 * the prior turn.
 */
export function analystTickerNote(query: string): string {
  if (!asksForTickers(query)) return '';
  return 'Stock tickers and exchange symbols are stable reference identifiers, not live reporting: give the ticker (and primary exchange when non-US) from stable reference knowledge for each public company explicitly named in this request and/or referenced from the surrounding conversation (defaulting bare or referential follow-ups such as "Tickers?" or "those companies" to the latest relevant answer or turn) — and mark private companies as private/unlisted. Never treat a ticker as a gap in current reporting. If you do not know the ticker of a company, or which company is meant, say so plainly and never guess a symbol. State no live price or indicator that does not appear above.';
}

/**
 * Guidance placed beside a question that asks for specific companies or stocks
 * benefiting from or exposed to live events. Without it beside the question,
 * the model without hidden reasoning either refused to name companies not in
 * the news lines, padded the list with generic categories ("US-based firms"),
 * or listed attacked victims as beneficiaries.
 */
export function analystCompanyNote(query: string): string {
  if (!COMPANY_ENTITY_RE.test(query)) return '';
  if (asksForTickers(query) && !COMPANY_IMPACT_CUE_RE.test(query)) return '';
  if (!COMPANY_IMPACT_CUE_RE.test(query) && !COMPANY_ENUMERATE_RE.test(query)) return '';
  const asksBeneficiaries = BENEFICIARY_CUE_RE.test(query) && !DOWNSIDE_CUE_RE.test(query);
  if (asksBeneficiaries) {
    return 'Name distinct, real, specific companies that directly serve or gain from the demand created by the developments above (using your sector background when they are not named above, and including each public company\'s stock ticker in parentheses) — never repeat the same company under two names, never generic categories (such as "US-based firms" or "vendors"), never victims, malware families, companies exiting the sector, or companies mentioned only for layoffs, setbacks, or unrelated news, and never default to unrelated tickers from the market quotes. Tie each company to a concrete live development above, never say "not named in context", and invent no share prices, revenues, or contracts.';
  }
  return 'Name distinct, real, specific companies directly affected by or exposed to the developments above (using your sector background when they are not named above, and including each public company\'s stock ticker in parentheses) — never repeat the same company under two names, never generic categories (such as "US-based firms" or "vendors"), and never default to unrelated big-tech or index tickers from the market quotes unless the question is about that sector. Tie each company to a concrete live development above, never say "not named in context", and invent no share prices, revenues, or contracts.';
}

// ── Reply language ───────────────────────────────────────────────────────────

type ScriptId = 'arabic' | 'hebrew' | 'cyrillic' | 'japanese' | 'korean' | 'chinese' | 'devanagari' | 'thai' | 'greek';

// Letters only: Arabic-Indic digits are Script=Arabic too, and "GDP ١٢٣" is
// an English sentence.
const letters = (script: string): RegExp => new RegExp(String.raw`(?=\p{L})[${script}]`, 'gu');
const KANA_RE = letters(String.raw`\p{Script=Hiragana}\p{Script=Katakana}`);
const HAN_RE = letters(String.raw`\p{Script=Han}`);
const SCRIPT_LETTERS: readonly [ScriptId, RegExp][] = [
  ['arabic', letters(String.raw`\p{Script=Arabic}`)],
  ['hebrew', letters(String.raw`\p{Script=Hebrew}`)],
  ['cyrillic', letters(String.raw`\p{Script=Cyrillic}`)],
  ['korean', letters(String.raw`\p{Script=Hangul}`)],
  ['devanagari', letters(String.raw`\p{Script=Devanagari}`)],
  ['thai', letters(String.raw`\p{Script=Thai}`)],
  ['greek', letters(String.raw`\p{Script=Greek}`)],
];
const LETTER_RE = /\p{L}/gu;
const CJK_CLASS = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]`;
const CJK_CHAR_RE = new RegExp(CJK_CLASS, 'u');
const CJK_RUN_RE = new RegExp(`${CJK_CLASS}{2,}`, 'u');

// How the note names the language. A script shared by several languages
// (Arabic, Persian and Urdu; Russian and Ukrainian) is named as a script and
// the model is told to keep the question's language.
const SCRIPT_NAMES: Readonly<Record<ScriptId, string>> = {
  arabic: 'Arabic script',
  hebrew: 'Hebrew',
  cyrillic: 'Cyrillic script',
  japanese: 'Japanese',
  korean: 'Korean',
  chinese: 'Chinese characters',
  devanagari: 'Devanagari script',
  thai: 'Thai',
  greek: 'Greek',
};

const count = (text: string, re: RegExp): number => text.match(re)?.length ?? 0;

function scriptCounts(text: string): { total: number; counts: Map<ScriptId, number> } {
  const counts = new Map<ScriptId, number>();
  for (const [id, re] of SCRIPT_LETTERS) counts.set(id, count(text, re));
  const kana = count(text, KANA_RE);
  const han = count(text, HAN_RE);
  // Kanji read as Japanese only beside kana. Han alone is counted apart: it
  // is Chinese, or Japanese written without kana ("日本経済概況").
  counts.set('japanese', kana > 0 ? kana + han : 0);
  counts.set('chinese', kana > 0 ? 0 : han);
  return { total: count(text, LETTER_RE), counts };
}

/** The non-Latin script most of the text's letters are in, or null (Latin or mixed). */
function dominantScript(text: string): ScriptId | null {
  const { total, counts } = scriptCounts(text);
  for (const [id, n] of counts) if (n > 0 && n * 2 > total) return id;
  return null;
}

// Function words of the Latin-script languages the dashboard ships in, which
// script cannot tell apart from English. One set per language, so stray words
// from two languages do not add up. Left out on purpose: single unaccented
// letters, English words ("die", "was", "come", "per", "son", "most", "care")
// and name particles ("la", "le", "de", "el", "van", "von").
const LATIN_FUNCTION_WORDS: readonly ReadonlySet<string>[] = [
  /* French */ 'est quelle quel quels quelles pourquoi comment aujourd dans avec une sont où qui que sur au aux il ils elle ce cette entre depuis quoi pas à',
  /* Spanish */ 'qué que cuál cual cuáles cómo como está esta están hoy por para una con es en sobre según entre más dónde cuándo quién hay tiene tienen puede pueden hace hacen fueron será serán sido siendo sigue siguen pasa ocurre sucede pero porque también ahora desde hasta hacia durante aunque mientras cuando donde quien quienes cuánto cuántos cuánta cuántas todos toda todas otro otra otros otras este estos estas ese esa esos esas muy unos unas algún alguna algunos algunas ningún ninguna mucho muchos mucha muchas poco pocos',
  /* German */ 'ist wie warum und heute nicht für über sind wird der ein eine auch welche gibt zum zur wer wann auf sich das oder nach gegen zwischen',
  /* Portuguese */ 'qual quais como está estão hoje por para uma com não são é em sobre que entre há mais onde quando quem ao você tem têm pode podem faz fazem foi foram será serão sido vai vão acontece acontecendo ocorre mas porque também agora desde até durante embora enquanto quanto quantos quanta quantas tudo todos toda todas outro outra outros outras este esta estes estas esse essa esses essas muito muitos muita muitas pouco poucos ainda já só uns umas algum alguma alguns algumas nenhum nenhuma qualquer pelo pela pelos pelas aos às num numa nesse nessa neste nesta desse dessa deste desta',
  /* Italian */ 'è qual quale quali perché oggi della dello nel nella sono che con una gli cosa sta tra più dove quando anche sul sulla vanno stanno hanno può possono fanno erano sarà saranno stato stata stati succede succedendo accade accadendo però ancora adesso dopo senza verso contro durante mentre quanto quanti quanta quante tutto tutti tutta tutte altro altra altri altre questo questa questi queste quello quella quelli quelle molto molti molta molte poco pochi così già sempre cui fra degli delle dallo dalla dagli dalle nei negli nelle allo alla agli alle sullo sui sugli sulle',
  /* Dutch */ 'wat hoe waarom vandaag het een zijn voor niet wordt ook naar welke bij aan deze dit',
  /* Swedish */ 'vad hur varför idag är och det för inte som på ett har kan vilka vilken',
  /* Polish */ 'jest jak dlaczego dzisiaj dziś czy się nie jaka jaki jakie są oraz dla przez',
  /* Czech */ 'je jak proč dnes se není jaká jaký jaké jsou že',
  /* Croatian */ 'je kako zašto danas se nije što su koja koji kakva',
  /* Hungarian */ 'miért hogyan és egy az nem hogy milyen mikor hol lesz',
  /* Romanian */ 'este cum astăzi azi și în sunt pentru cu nu din despre unde când',
  /* Turkish */ 'nedir neden nasıl bugün ve için bir bu ile hangi nerede',
  /* Vietnamese */ 'là gì của và không những các đang thế nào',
  /* Swahili */ 'nini kwa hali gani katika kuhusu vipi kwanini nchi nchini ikoje leo',
].map((words) => new Set(words.split(' ')));

const ENGLISH_WORDS: ReadonlySet<string> = new Set(
  'the is are was were what why how who when where which will would does do did has have of to in on for and with about from this that there it its can could should at by as be been an or not'.split(' '),
);

// Accented Spanish, Portuguese, and Italian function words that never appear as
// lowercase English words or common place/party names (excluding "são", "à", "más").
const UNAMBIGUOUS_ACCENTED_WORDS: ReadonlySet<string> = new Set(
  'está están estão não é há você qué cuál cuáles cómo dónde cuándo quién según también cuánto cuántos cuánta cuántas será serán têm até vão já só è perché più può però così già sarà'.split(' '),
);

// English function words that are also high-frequency Portuguese or Italian
// prepositions/articles ("do" = PT de+o, "in" = IT in, "as" = PT plural article).
const ROMANCE_ENGLISH_HOMOGRAPHS: ReadonlySet<string> = new Set(['do', 'in', 'as']);

const ITALIAN_INTERROGATIVE_RE =
  /(?:^\s*[Cc]ome|\bcome)\s+(?:va|vanno|sta|stanno|mai|funziona)\b|(?:^\s*[Dd]ove|\bdove)\s+(?:va|vanno|sta|stanno)\b/;

// Lowercase post-apostrophe requirement keeps capitalized names ("L'Oréal", "L'Aquila")
// out, and omitting "d'" keeps English loanwords ("coup d'état", "raison d'être") out.
const ROMANCE_ELISION_RE = /(?:^|[\s¿¡])(?:[Ll]|[Dd]ell|[Nn]ell|[Aa]ll|[Ss]ull|[Uu]n)['’][aeiouàèéìòùáéíóúâêîôû][a-zà-öø-ÿ]+/;
const QUOTED_SEGMENT_RE = /"[^"]*"|“[^”]*”|«[^»]*»/g;

/**
 * True for a Latin-script question in one of the languages above. Either an
 * unambiguous Romance cue fires (unquoted inverted Spanish punctuation, an
 * accented function word, an Italian interrogative, or a lowercase Romance
 * elision alongside a language function word) with no contradicting English
 * words, or at least two of one language's function words appear and no fewer
 * than English ones ("is" and "in" are Dutch and German too). A capitalised
 * word past the first is a name or an acronym and does not count, so "What did
 * von der Leyen say to Der Spiegel?" and "AU price EST" stay English. The
 * language is not named to the model: Spanish typed without accents scores as
 * Portuguese too.
 */
function isOtherLatinLanguage(text: string): boolean {
  const unquoted = text.replace(QUOTED_SEGMENT_RE, ' ');
  const analysisText = /\p{L}/u.test(unquoted) ? unquoted : text;
  const tokens = analysisText.match(/\p{L}+/gu) ?? [];
  const typedInCase = /\p{Ll}/u.test(analysisText);
  const words = new Set(
    tokens.filter((token, i) => i === 0 || !typedInCase || token === token.toLowerCase()).map((token) => token.toLowerCase()),
  );
  const hits = (set: ReadonlySet<string>): number => [...words].filter((word) => set.has(word)).length;
  const englishMatches = [...words].filter((word) => ENGLISH_WORDS.has(word));
  const english = englishMatches.length;

  if (/[¿¡]/.test(analysisText) && english === 0) return true;

  const onlyRomanceHomographEnglish = english === 0 || (english === 1 && ROMANCE_ENGLISH_HOMOGRAPHS.has(englishMatches[0]!));
  if (onlyRomanceHomographEnglish) {
    if (hits(UNAMBIGUOUS_ACCENTED_WORDS) >= 1) return true;
    if (ITALIAN_INTERROGATIVE_RE.test(typedInCase ? analysisText : analysisText.toLowerCase())) return true;
    if (ROMANCE_ELISION_RE.test(analysisText) && LATIN_FUNCTION_WORDS.some((set) => hits(set) >= 1)) return true;
  }

  return LATIN_FUNCTION_WORDS.some((set) => {
    const n = hits(set);
    return n >= 2 && n >= english;
  });
}

/** True when the server can tell the question is not in English. */
export function isNonEnglishQuestion(query: string): boolean {
  return dominantScript(query) !== null || isOtherLatinLanguage(query);
}

/**
 * The language line placed beside the question. Always present, so the reply
 * language does not depend on the model noticing: on production, 2026-12-06,
 * an Arabic question was answered in English in 2 of 6 runs.
 */
export function analystLanguageNote(query: string): string {
  const script = dominantScript(query);
  if (script) {
    return `The question is written in ${SCRIPT_NAMES[script]}. Write the whole answer in the question's language, section headers included. Keep English only for names that have no translation.`;
  }
  return isOtherLatinLanguage(query)
    ? "The question is not in English. Write the whole answer in the question's language, section headers included. Keep English only for names that have no translation."
    : 'Write the whole answer in the language of the question. If that is not English, translate every section header into it too.';
}

const COUNT_WORDS: Readonly<Record<string, number>> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fifteen: 15, twenty: 20,
};
const TOP_COUNT_RE = /\btop (\d{1,3}|three|five|ten|twenty)\b/;
const LIST_FORM_COUNT_RE = new RegExp([
  String.raw`^(?:please )?(?:list|enumerate|rank) (?:the )?(?:top )?(${LIST_COUNT}) (?!${NON_LIST_PREFIX})[a-z]`,
  String.raw`\b(?:list|ranking) of (?:the )?(?:top )?(${LIST_COUNT}) (?!${NON_LIST_PREFIX})[a-z]`,
].join('|'));

function parseListCount(token: string | undefined): number {
  if (!token) return 0;
  return COUNT_WORDS[token] ?? (Number.parseInt(token, 10) || 0);
}

function requestedListCount(query: string): number {
  if (analystReplyShape(query) !== 'list') return 0;
  const text = normalizeQuery(query);
  const counted = COUNTED_LIST_RE.exec(text);
  const listForm = LIST_FORM_COUNT_RE.exec(text);
  const top = TOP_COUNT_RE.exec(text);
  return Math.max(
    parseListCount(counted?.[1] ?? counted?.[2]),
    parseListCount(listForm?.[1] ?? listForm?.[2]),
    parseListCount(top?.[1]),
  );
}

/** A timeline by name, whatever shape the answer takes ("a timeline of Sudan this week, in a table"). */
export function asksForTimeline(query: string): boolean {
  return TIMELINE_RE.test(normalizeQuery(query));
}

function asksForDocument(query: string): boolean {
  return DOCUMENT_RE.test(normalizeQuery(query));
}

/**
 * Output token budget passed to the LLM stream for one answer. The prompt's
 * 350-word (250-word non-English) budget governs normal length; on the
 * OpenRouter path this value acts as the output ceiling. A 600-token cap
 * sheared off ~60% of English answers mid-sentence once markdown headers,
 * figures, and inline citations were counted (Axiom 2026-12-09..10), and a
 * 900-token cap left little headroom for non-English scripts, 5-to-10-item
 * lists, or requested documents. Hidden reasoning stays off for OpenRouter in
 * api/chat-analyst.ts, so the larger ceiling adds headroom there without
 * spending reasoning tokens (Anthropic fallback adds its own thinking headroom
 * in server/_shared/llm-anthropic.ts).
 */
export function analystMaxTokens(query: string): number {
  return isNonEnglishQuestion(query) || requestedListCount(query) >= 5 || asksForDocument(query) ? 1400 : 1000;
}

/** What the question itself asks of the reply: a shape by name, a language other than English. */
export interface AnalystReplyStyle {
  shape?: AnalystReplyShape | null;
  nonEnglish?: boolean;
}

export function analystReplyStyle(query: string): AnalystReplyStyle {
  return { shape: analystReplyShape(query), nonEnglish: isNonEnglishQuestion(query) };
}

export type AnalystLanguageDrift = 'script-mismatch' | 'stray-cjk';

const DRIFT_MIN_LETTERS = 40;
// Below a plain majority: an Arabic answer still carries Latin names, tickers
// and units.
const DRIFT_MIN_SHARE = 0.4;

/**
 * A finished answer whose language does not follow the question's (#12016):
 * its letters are mostly in another script, or it carries a run of Chinese,
 * Japanese or Korean characters the question did not use ("Track the RSF's
 * 下一步 moves"). Report-only: streamed text cannot be retracted, so the route
 * sends this to Sentry to measure the rate instead of rewriting the answer.
 */
export function findLanguageDrift(question: string, answer: string): AnalystLanguageDrift | null {
  const { total, counts } = scriptCounts(answer);
  // Too few letters to judge a share on.
  if (total >= DRIFT_MIN_LETTERS) {
    const asked = dominantScript(question);
    const inScript = (id: ScriptId): number => counts.get(id) ?? 0;
    // A question in Chinese characters alone may be Japanese: kana in the
    // answer is not drift.
    const answered = asked === 'chinese' ? inScript('chinese') + inScript('japanese') : asked ? inScript(asked) : 0;
    const mismatch = asked ? answered < DRIFT_MIN_SHARE * total : dominantScript(answer) !== null;
    if (mismatch) return 'script-mismatch';
  }
  // Checked whatever the script and length of the answer: an Arabic answer or
  // a one-line answer can carry the same leak. A question that uses any of
  // these characters itself is exempt, down to a one-character "왜?".
  if (!CJK_CHAR_RE.test(question) && CJK_RUN_RE.test(answer)) return 'stray-cjk';
  return null;
}
