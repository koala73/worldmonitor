/**
 * Single canonical keyword threat classifier shared by the browser, country
 * coverage RPC, and server news digest pre-classifier.
 *
 * `src/services/threat-classifier.ts` keeps the browser runtime-only halves
 * (CSS colors, i18n labels, batched LLM classifier) and re-exports
 * `classifyByKeyword` from here. `server/worldmonitor/news/v1/_classifier.ts`
 * is a thin re-export exposing `classifyByKeywordDetailed` (preserving the
 * `'keyword-historical-downgrade'` source tag for `enrichWithAiCache`) and
 * `hasHistoricalMarker`.
 *
 * Nothing here reads the DOM, `window`, or any browser global, so both client
 * and server bundles import it as-is.
 */

/** Mirrors `ThreatLevel` in src/types — see the assertion in src/services/threat-classifier.ts. */
export type ThreatLevel = 'critical' | 'high' | 'medium' | 'low' | 'info';

/** Mirrors `EventCategory` in src/types — see the assertion in src/services/threat-classifier.ts. */
export type EventCategory =
  | 'conflict' | 'protest' | 'disaster' | 'diplomatic' | 'economic'
  | 'terrorism' | 'cyber' | 'health' | 'environmental' | 'military'
  | 'crime' | 'infrastructure' | 'tech' | 'general';

/** Mirrors `ThreatClassification` in src/types — see the assertion in src/services/threat-classifier.ts. */
export interface ThreatClassification {
  level: ThreatLevel;
  category: EventCategory;
  confidence: number;
  source: 'keyword' | 'ml' | 'llm';
}

/**
 * Detailed keyword classification used by the server digest pre-classifier.
 * `'keyword-historical-downgrade'` lets `enrichWithAiCache` and telemetry
 * distinguish a retrospective downgrade (confidence 0.85) from a plain no-match
 * `info` (confidence 0.3).
 */
export interface KeywordClassificationResult {
  level: ThreatLevel;
  category: EventCategory;
  confidence: number;
  source: 'keyword' | 'keyword-historical-downgrade';
}

type KeywordMap = Record<string, EventCategory>;

// Unambiguous catastrophic event terms (confidence 0.9). In the server digest,
// `enrichWithAiCache` skips LLM cache overrides at confidence >= 0.9 so a stale
// or wrong cache entry cannot demote an unambiguous current crisis.
const CRITICAL_KEYWORDS: KeywordMap = {
  'nuclear strike': 'military',
  'nuclear attack': 'military',
  'nuclear war': 'military',
  'invasion': 'conflict',
  'declaration of war': 'conflict',
  'declares war': 'conflict',
  'declared war': 'conflict',
  'all-out war': 'conflict',
  'full-scale war': 'conflict',
  'martial law': 'military',
  'coup': 'military',
  'coup attempt': 'military',
  'genocide': 'conflict',
  'ethnic cleansing': 'conflict',
  'chemical attack': 'terrorism',
  'biological attack': 'terrorism',
  'dirty bomb': 'terrorism',
  'mass casualty': 'conflict',
  'pandemic declared': 'health',
  'health emergency': 'health',
  'nato article 5': 'military',
  'evacuation order': 'disaster',
  'meltdown': 'disaster',
  'nuclear meltdown': 'disaster',
};

// Contextual conflict/strike phrases (confidence 0.85). Immediately rated
// `critical` for pre-classifier sorting and pre-LLM display, while staying
// below the 0.9 LLM-skip threshold so `enrichWithAiCache` can downgrade
// secondary market/explainer headlines (e.g. "Buy Gold Now Or Wait? What The
// Latest Iran Strikes Could Mean For Your Wallet") once the LLM classifies them.
const CONTEXTUAL_CRITICAL_KEYWORDS: KeywordMap = {
  'massive strikes': 'military',
  'military strikes': 'military',
  'retaliatory strikes': 'military',
  'launches strikes': 'military',
  'launch attacks on iran': 'military',
  'launch attack on iran': 'military',
  'attacks on iran': 'military',
  'strikes on iran': 'military',
  'strikes iran': 'military',
  'bombs iran': 'military',
  'attacks iran': 'military',
  'attack on iran': 'military',
  'attack iran': 'military',
  'attacked iran': 'military',
  'attack against iran': 'military',
  'bombing iran': 'military',
  'bombed iran': 'military',
  'war with iran': 'conflict',
  'war on iran': 'conflict',
  'war against iran': 'conflict',
  'iran retaliates': 'military',
  'iran strikes': 'military',
  'iran launches': 'military',
  'iran attacks': 'military',
  'major combat operations': 'military',
};

const HIGH_KEYWORDS: KeywordMap = {
  'war': 'conflict',
  'armed conflict': 'conflict',
  'airstrike': 'conflict',
  'airstrikes': 'conflict',
  'air strike': 'conflict',
  'air strikes': 'conflict',
  'drone strike': 'conflict',
  'drone strikes': 'conflict',
  'strikes': 'conflict',
  'missile': 'military',
  'missile launch': 'military',
  'missiles fired': 'military',
  'troops deployed': 'military',
  'military escalation': 'military',
  'military operation': 'military',
  'ground offensive': 'military',
  'bombing': 'conflict',
  'bombardment': 'conflict',
  'shelling': 'conflict',
  'casualties': 'conflict',
  'killed in': 'conflict',
  'hostage': 'terrorism',
  'terrorist': 'terrorism',
  'terror attack': 'terrorism',
  'assassination': 'crime',
  'cyber attack': 'cyber',
  'ransomware': 'cyber',
  'data breach': 'cyber',
  'sanctions': 'economic',
  'embargo': 'economic',
  'earthquake': 'disaster',
  'tsunami': 'disaster',
  'hurricane': 'disaster',
  'typhoon': 'disaster',
  'strike on': 'conflict',
  'strikes on': 'conflict',
  'attack on': 'conflict',
  'attack against': 'conflict',
  'attacks on': 'conflict',
  'launched attack': 'conflict',
  'launched attacks': 'conflict',
  'launches attack': 'conflict',
  'launches attacks': 'conflict',
  'explosions': 'conflict',
  'military operations': 'military',
  'combat operations': 'military',
  'retaliatory strike': 'military',
  'retaliatory attack': 'military',
  'retaliatory attacks': 'military',
  'preemptive strike': 'military',
  'preemptive attack': 'military',
  'preventive attack': 'military',
  'preventative attack': 'military',
  'military offensive': 'military',
  'ballistic missile': 'military',
  'cruise missile': 'military',
  'air defense intercepted': 'military',
  'forces struck': 'conflict',
};

const MEDIUM_KEYWORDS: KeywordMap = {
  'protest': 'protest',
  'protests': 'protest',
  'riot': 'protest',
  'riots': 'protest',
  'unrest': 'protest',
  'demonstration': 'protest',
  'strike action': 'protest',
  'military exercise': 'military',
  'naval exercise': 'military',
  'arms deal': 'military',
  'weapons sale': 'military',
  'diplomatic crisis': 'diplomatic',
  'ambassador recalled': 'diplomatic',
  'expel diplomats': 'diplomatic',
  'ceasefire': 'diplomatic',
  'trade war': 'economic',
  'tariff': 'economic',
  'recession': 'economic',
  'inflation': 'economic',
  'market crash': 'economic',
  'flood': 'disaster',
  'flooding': 'disaster',
  'wildfire': 'disaster',
  'volcano': 'disaster',
  'eruption': 'disaster',
  'outbreak': 'health',
  'epidemic': 'health',
  'infection spread': 'health',
  'oil spill': 'environmental',
  'pipeline explosion': 'infrastructure',
  'blackout': 'infrastructure',
  'power outage': 'infrastructure',
  'internet outage': 'infrastructure',
  'derailment': 'infrastructure',
};

const LOW_KEYWORDS: KeywordMap = {
  'election': 'diplomatic',
  'vote': 'diplomatic',
  'referendum': 'diplomatic',
  'summit': 'diplomatic',
  'treaty': 'diplomatic',
  'agreement': 'diplomatic',
  'negotiation': 'diplomatic',
  'talks': 'diplomatic',
  'peacekeeping': 'diplomatic',
  'humanitarian aid': 'diplomatic',
  'peace treaty': 'diplomatic',
  'climate change': 'environmental',
  'warmest year': 'environmental',
  'emissions': 'environmental',
  'pollution': 'environmental',
  'deforestation': 'environmental',
  'drought': 'environmental',
  'vaccine': 'health',
  'vaccination': 'health',
  'disease': 'health',
  'virus': 'health',
  'public health': 'health',
  'covid': 'health',
  'interest rate': 'economic',
  'gdp': 'economic',
  'unemployment': 'economic',
  'regulation': 'economic',
};

const TECH_HIGH_KEYWORDS: KeywordMap = {
  'major outage': 'infrastructure',
  'service down': 'infrastructure',
  'global outage': 'infrastructure',
  'zero-day': 'cyber',
  'critical vulnerability': 'cyber',
  'supply chain attack': 'cyber',
  'mass layoff': 'economic',
};

const TECH_MEDIUM_KEYWORDS: KeywordMap = {
  'outage': 'infrastructure',
  'breach': 'cyber',
  'hack': 'cyber',
  'vulnerability': 'cyber',
  'layoff': 'economic',
  'layoffs': 'economic',
  'antitrust': 'economic',
  'monopoly': 'economic',
  'ban': 'economic',
  'shutdown': 'infrastructure',
};

const TECH_LOW_KEYWORDS: KeywordMap = {
  'ipo': 'economic',
  'funding': 'economic',
  'acquisition': 'economic',
  'merger': 'economic',
  'launch': 'tech',
  'release': 'tech',
  'update': 'tech',
  'partnership': 'economic',
  'startup': 'tech',
  'ai model': 'tech',
  'open source': 'tech',
};

// "Coup" in a non-political domain (a "transfer coup", "boardroom coup",
// "coup de grâce") is never a seizure of power. A political label (a
// "progressive coup") is ambiguous, so it keeps its coup match whenever the
// headline carries seizure-of-power context.
const NON_POLITICAL_COUP_RE = /\b(?:boardroom|corporate|shareholder|marketing|pr|publicity|media|transfer|signing|recruiting|diplomatic|budget|fiscal|cultural)\s+coup\b|\bcoup\s+de\s+(?:gr[aâ]ce|th[eé][aâ]tre|ma[iî]tre|foudre)\b/g;
const POLITICAL_COUP_RE = /\b(?:progressive|conservative|liberal|leftist|populist|socialist|maga|woke|legislative|parliamentary)\s+coup\b/g;
const COUP_SEIZURE_CONTEXT_RE = /\b(?:soldiers?|troops|army|military|junta|armed forces|generals?|officers|putsch\w*|seiz\w*|stag(?:e|es|ed|ing)|foil\w*|attempt\w*|plot\w*|overthrow\w*|ousted|martial law|d['’]?[eé]tat)\b/;

export function withoutMetaphoricalCoup(titleLower: string): string {
  const text = titleLower.replace(NON_POLITICAL_COUP_RE, ' ');
  return COUP_SEIZURE_CONTEXT_RE.test(text) ? text : text.replace(POLITICAL_COUP_RE, ' ');
}

// Phrases that contain a threat keyword but name no invasion, coup, genocide,
// kinetic explosion, or military strike. Each list is closed: a phrase not
// listed keeps its rating, and blanking only the idiom preserves any other
// threat keyword in the same headline (e.g. "Data explosions complicate
// recovery after cyber attack" still matches "cyber attack", and "US strikes
// deal with allies after missile attack" still matches "missile").
const FRENCH_COUP_IDIOMS = [
  'de sifflet', 'de pied', 'de poing', 'de main', 'de pouce', 'de cœur', 'de coeur',
  'de fil', 'de tête', 'de tete', 'de chance', 'de génie', 'de genie', 'de maître',
  'de maitre', 'de grâce', 'de grace', 'de théâtre', 'de theatre', 'de foudre',
  'de projecteur', 'de gueule', 'de frein', 'de massue', 'de chapeau', 'de balai',
  'de boost', 'de filet', 'de soleil', 'de chaud', 'de froid', 'de pub',
  "d['’]\\s*envoi", "d['’]\\s*œil", "d['’]\\s*oeil", "d['’]\\s*éclat", "d['’]\\s*eclat",
  "d['’]\\s*arrêt", "d['’]\\s*arret", "d['’]\\s*essai", "d['’]\\s*accélérateur",
].map((idiom) => idiom.replace(/ /g, '\\s+'));
// "Der Coup der Galeristen": a heist by someone. "Der Coup in Niger" is not matched.
const GERMAN_ARTICLE_COUP_RE = /\b(?:der|den|dem|des|ein|einen|einem|eines)\s+coup\s+(?:der|des)\b/g;
// German and French seizure words, alongside the English COUP_SEIZURE_CONTEXT_RE.
const COUP_SEIZURE_CONTEXT_DE_FR_RE = /(?:soldat|militär|militaer|militaire|armee|armée|junta|junte|regierung|präsident|praesident|président|putsch|stürz|sturz|staatsstreich|machtergreifung|offizier|generäl|generael|obrist|oberst|renvers|destitu|rebelle|insurg|putschist|\b(?:prend|prends|prennent|prendre|prenant|pris|prise|prises)\s+(?:le\s+|du\s+|de\s+)?pouvoir|(?:die|der)\s+macht\b)/;
const FRENCH_COUP_IDIOM_RE = new RegExp(`\\bcoup\\s+(?:${FRENCH_COUP_IDIOMS.join('|')})(?!\\p{L})`, 'gu');
// Unambiguous occupational / labor-action strike phrases (never military targets).
const OCCUPATIONAL_STRIKES_SOURCE =
  '\\b(?:labor|labour|union|workers?|transit|subway|metro|bus|airline|pilots?|flight\\s+attendants?|dockworkers?|postal|mail|teachers?|nurses?|doctors?|writers?|actors?|hollywood|miners?|farmers?|civil\\s+service|public\\s+sector|general|hunger)\\s+strikes\\b';
const OCCUPATIONAL_STRIKES_RE = new RegExp(OCCUPATIONAL_STRIKES_SOURCE);

const NON_THREAT_IDIOM_RES: readonly RegExp[] = [
  /\b(?:home|house)[- ]invasions?\b/g,
  /\b(?:migranten|massen|flüchtlings|fluechtlings|ausländer|auslaender|asyl|einwanderer|touristen)invasion(?:en)?\b/gu,
  /\b(?:19\d\d|200\d|201\d)\s+genocide\b/g,
  /\bgenocide\s+(?:memorial|museum|remembrance|commemoration|anniversary)\b/g,
  /\b(?:population|data|flavor|flavour|taste|color|colour|cambrian|cost|price|debt|growth|startup|content)\s+explosions\b/g,
  // Blank only the verb so "ceasefire" still carries diplomatic weight.
  /\bstrikes(?=\s+(?:(?:an?|the|new|major|landmark|historic|trade|nuclear|peace|ceasefire|arms|energy|diesel|oil|gas|defense|defence|security|tariff|minerals?|preliminary|tentative)\s+){0,3}(?:deals?|agreements?|partnerships?)\b(?!\s+(?:(?:an?|the|another|heavy|major|severe|fresh|new|serious|devastating|crushing|decisive|fatal|lethal)\s+){0,2}(?:blows?|damage|setbacks?|losses?)\b))/g,
  new RegExp(OCCUPATIONAL_STRIKES_SOURCE, 'g'),
];

// Ambiguous infrastructure/facility nouns ("port strikes", "rail strikes",
// "hospital strikes", "factory strikes") frequently describe military targets
// ("Russia steps up port strikes in Ukraine", "Russian rail strikes kill 12 in
// Ukraine") and are only blanked when explicit labor/travel-disruption cues
// apply to the same clause (or remain outside stripped occupational phrases)
// and no combat context is present in that clause.
const AMBIGUOUS_FACILITY_STRIKES_RE = /\b(?:port|dock|rail|railway|hospital|factory|auto)\s+strikes\b/g;
// Travel cues in another clause still describe labor disruption ("... as
// passengers face delays") unless the travelers are fleeing combat
// ("... as passengers flee").
const FLEEING_TRAVEL_CUE_RE = /\b(?:flee|flees|fleeing|fled)\b/;
const LABOR_OR_TRAVEL_STRIKE_CONTEXT_RE =
  /\b(?:unions?|walkouts?|pickets?|wages?|pay|contracts?|bargaining|labor|labour|syndicates?|travel|commuters?|passengers?)\b/;
const MILITARY_COMBAT_CONTEXT_RE =
  /\b(?:kills?|dead|wounds?|injures?|bombs?|bombardment|missiles?|rockets?|drones?|artillery|shelling|airstrikes?|warplanes?|jets?|troops?|forces?|military|army|navy|idf|pentagon|nato|hamas|hezbollah|houthis?)\b/;
const STRIKE_CLAUSE_SPLIT_RE = /(\b(?:as|while)\b|[;:])/;

// Natural hazards and cyber incidents using the verb "strikes" (e.g. "Typhoon
// strikes Taiwan", "Cyclone strikes China", "Ransomware strikes hospitals in
// China", "Cyberattack strikes Russia") should keep their hazard/cyber noun
// and never match the generic armed-conflict "strikes" keyword or compound
// geopolitical escalation.
const NON_CONFLICT_HAZARD_STRIKES_RE =
  /\b(earthquake|quake|tsunami|hurricane|typhoon|cyclone|tornado|storm|blizzard|lightning|flood|flooding|wildfire|ransomware|cyber\s*attack|cyberattack|malware)\s+strikes\b/g;

// "artillery fire" is a weapon noun, not a breaking verb; it must not clear
// the historical-phrase live-event gate ("Ukraine marks anniversary ... with
// artillery fire"). Live reports ("exchange artillery fire", "fresh artillery
// fire reported") keep their live cue.
const NON_BREAKING_FIRE_NOUN_RE = /\b(?:artillery|mortar|rocket|shell)\s+fire\b/gi;
const LIVE_FIRE_CUE_RE =
  /\b(?:exchange[sd]?|exchanging|came?\s+under|comes?\s+under|reported|reports?|fresh|new|resume[sd]?|renew(?:s|ed)?|intensif(?:y|ies|ied)|continuous|sustained|heavy)\b/i;
// A cyber attack on Iran is not a kinetic attack on Iran: drop the target
// before matching the contextual "attack on iran" patterns so "cyber attack"
// still carries cyber weight.
const CYBER_ATTACK_ON_IRAN_RE = /\bcyber[\s-]*attack\s+(?:on|against)\s+iran\b/g;

/**
 * Lowercased title with metaphorical coups and the non-threat idioms above
 * blanked, for keyword matching.
 */
export function withoutNonThreatIdioms(titleLower: string): string {
  let text = withoutMetaphoricalCoup(titleLower)
    .replace(NON_CONFLICT_HAZARD_STRIKES_RE, '$1')
    .replace(CYBER_ATTACK_ON_IRAN_RE, 'cyber attack');
  let afterIdioms = text;
  for (const re of NON_THREAT_IDIOM_RES) afterIdioms = afterIdioms.replace(re, ' ');

  if (AMBIGUOUS_FACILITY_STRIKES_RE.test(afterIdioms)) {
    AMBIGUOUS_FACILITY_STRIKES_RE.lastIndex = 0;
    const hasGlobalResidualLaborContext =
      !FLEEING_TRAVEL_CUE_RE.test(afterIdioms) && LABOR_OR_TRAVEL_STRIKE_CONTEXT_RE.test(afterIdioms);
    const parts = text.split(STRIKE_CLAUSE_SPLIT_RE);
    for (let i = 0; i < parts.length; i += 2) {
      const rawClause = parts[i] ?? '';
      let cleanedClause = rawClause;
      for (const re of NON_THREAT_IDIOM_RES) cleanedClause = cleanedClause.replace(re, ' ');
      const clauseHasLocalLaborCue =
        LABOR_OR_TRAVEL_STRIKE_CONTEXT_RE.test(rawClause) || OCCUPATIONAL_STRIKES_RE.test(rawClause);
      const clauseHasCombatCue = MILITARY_COMBAT_CONTEXT_RE.test(cleanedClause);
      if (!clauseHasCombatCue && (clauseHasLocalLaborCue || hasGlobalResidualLaborContext)) {
        cleanedClause = cleanedClause.replace(AMBIGUOUS_FACILITY_STRIKES_RE, ' ');
      }
      parts[i] = cleanedClause;
    }
    text = parts.join('');
  } else {
    AMBIGUOUS_FACILITY_STRIKES_RE.lastIndex = 0;
    text = afterIdioms;
  }

  if (!COUP_SEIZURE_CONTEXT_RE.test(text) && !COUP_SEIZURE_CONTEXT_DE_FR_RE.test(text)) {
    text = text.replace(FRENCH_COUP_IDIOM_RE, ' ').replace(GERMAN_ARTICLE_COUP_RE, ' ');
  }
  return text;
}

const EXCLUSIONS = [
  'protein', 'couples', 'relationship', 'dating', 'diet', 'fitness',
  'recipe', 'cooking', 'shopping', 'fashion', 'celebrity', 'movie',
  'tv show', 'sports', 'game', 'concert', 'festival', 'wedding',
  'vacation', 'travel tips', 'life hack', 'self-care', 'wellness',
];

// Whole-word match with an optional plural, so "sports" does not fire inside
// "transports" or "dating" inside "consolidating".
const EXCLUSION_RE = new RegExp(
  `\\b(?:${EXCLUSIONS.map(ex => ex.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/y$/, '(?:y|ie)')).join('|')})(?:e?s)?\\b`,
);

const SHORT_KEYWORDS = new Set([
  'war', 'coup', 'ban', 'vote', 'riot', 'riots', 'hack', 'talks', 'ipo', 'gdp',
  'virus', 'disease', 'flood', 'strikes',
]);

const TRAILING_BOUNDARY_KEYWORDS = new Set([
  'attack iran', 'attacked iran', 'attack on iran', 'attack against iran',
  'attacks on iran', 'launch attacks on iran', 'launch attack on iran',
  'bombing iran', 'bombed iran', 'strikes iran', 'attacks iran',
  'bombs iran', 'war on iran', 'war with iran', 'war against iran',
  'iran retaliates', 'iran strikes', 'iran attacks',
  'declares war', 'declared war',
]);

const keywordRegexCache = new Map<string, RegExp>([
  // A launch needs a military object. Civilian launches alone are not attacks.
  ['iran launches', /\biran launches\s+(?:[\w,-]+\s+){0,5}(?:missiles?|drones?|rockets?|attacks?|strikes?|airstrikes?|offensive|assault|barrage|salvo)\b/],
  // Ignore accident casualties without masking separate attack keywords.
  // Ignore accident casualties and natural-hazard deaths so the hazard
  // keyword later in the cascade keeps the disaster category.
  ['killed in', /\bkilled in\b(?!\s+(?:(?:a|an|the|fatal|deadly|road|traffic|car|bus|truck|train|plane|helicopter|multi-vehicle)\s+){0,4}(?:crash|accident|collision)\b)(?!\s+(?:a|an|the|deadly|massive|powerful)\s+(?:earthquake|quake|tsunami|hurricane|typhoon|flood|flooding|wildfire|storm|cyclone)\b)(?!\s+(?:earthquake|quake|tsunami|hurricane|typhoon|flood|flooding|wildfire|storm|cyclone)\b)/],
]);

function getKeywordRegex(kw: string): RegExp {
  let re = keywordRegexCache.get(kw);
  if (!re) {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (SHORT_KEYWORDS.has(kw)) {
      re = new RegExp(`\\b${escaped}\\b`);
    } else if (TRAILING_BOUNDARY_KEYWORDS.has(kw)) {
      re = new RegExp(`${escaped}(?![\\w-])`);
    } else {
      re = new RegExp(escaped);
    }
    keywordRegexCache.set(kw, re);
  }
  return re;
}

function matchKeywords(
  titleLower: string,
  keywords: KeywordMap
): { keyword: string; category: EventCategory } | null {
  for (const [kw, cat] of Object.entries(keywords)) {
    if (getKeywordRegex(kw).test(titleLower)) {
      return { keyword: kw, category: cat };
    }
  }
  return null;
}

// Compound escalation: HIGH military/conflict + critical geopolitical target → CRITICAL
// Handles headlines like "strikes by US and Israel on Iran" where words aren't adjacent
const ESCALATION_ACTIONS = /\b(attack|attacks|attacked|strike|strikes|struck|bomb|bombs|bombed|bombing|shell|shelled|shelling|missile|missiles|intercept|intercepted|retaliates|retaliating|retaliation|killed|casualties|offensive|invaded|invades)\b/;
const ESCALATION_TARGETS = /\b(iran|tehran|isfahan|tabriz|russia|moscow|china|beijing|taiwan|taipei|north korea|pyongyang|nato|us base|us forces|american forces|us military)\b/;

function shouldEscalateToCritical(lower: string, matchCat: EventCategory): boolean {
  if (matchCat !== 'conflict' && matchCat !== 'military') return false;
  return ESCALATION_ACTIONS.test(lower) && ESCALATION_TARGETS.test(lower);
}

/**
 * Headline-shape patterns that flip a CRITICAL/HIGH keyword classification
 * into a historical retrospective (e.g. "Science history: Chernobyl nuclear
 * power plant melts down — April 26, 1986", "CBS News Radio flashback: D-Day,
 * Invasion of Normandy in 1944").
 *
 * Bare "Today in" / "This day in" are deliberately excluded because they have
 * legitimate current-event uses ("Today in Ukraine: Russian missile strikes
 * Kyiv"). Brand-prefix flashback/throwback requires Title-Case prefix words
 * and an editorial-slot colon so sentence comparisons ("Markets See Flashback
 * To 2008 Crisis") stay untouched.
 */
const HISTORICAL_ANCHORED_PREFIX_RE =
  /^(?:science history|throwback|flashback|in memoriam|remembering|commemorat(?:ing|ion)|(?:the\s+)?(?:\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth|tenth|twentieth)\s+anniversary\s+of)\b\s*:?/i;
// Explicit retrospective article framing with a colon (e.g. "Iraq invasion
// retrospective: how the US begins the offensive").
const HISTORICAL_RETROSPECTIVE_SLOT_RE = /\bretrospective\s*:/i;
// No `i` flag — Title-Case enforcement on the brand prefix is load-bearing.
const HISTORICAL_BRAND_PREFIX_RE =
  /^(?:[A-Z][\w'&-]*\s+){1,4}(?:[Tt]hrowback|[Ff]lashback)(?:\s+[A-Za-z]+)?\s*:/;
const HISTORICAL_PREFIX_WITH_YEAR_RE = /^on this day in\s+(?:19|20)\d{2}\b/i;
const THIS_DAY_IN_HISTORY_RE = /^this day in history\b/i;
const HISTORICAL_PHRASE_RE =
  /\b(?:\d+\s+(?:years?|decades?|months?)\s+(?:ago|after|later)|anniversary|in memoriam|remembering|remembered|commemorat(?:e|es|ed|ion)|retrospective)\b/i;
const FULL_DATE_RE =
  /\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2},?\s+((?:19|20)\d{2})\b/i;
const ISO_DATE_RE = /\b((?:19|20)\d{2})-\d{1,2}-\d{1,2}\b/;

// Determiner + gerund ("the shelling of Kyiv remembered...", "anniversary of
// the killing...") is a noun phrase rather than a finite verb; live resumption
// ("Russia resumes the/its/this shelling of Kyiv on invasion anniversary") is
// recognized explicitly by LIVE_RESUMPTION_RE using the same determiner list
// before gerund nouns are stripped.
const GERUND_DETERMINERS = 'the|an?|this|that|these|those|his|her|its|their';
const GERUND_NOUN_RE = new RegExp(
  `\\b(?:${GERUND_DETERMINERS})\\s+(?:killing|wounding|injuring|firing|launching|hitting|seizing|closing|shelling|bombarding|pounding|destroying|storming|invading)\\b`,
  'gi',
);
const LIVE_RESUMPTION_RE = new RegExp(
  `\\b(?:resumes?|renews?|restarts?|begins?|starts?|continues?|intensif(?:y|ies)|escalates?|widens?|expands?|steps?\\s+up)\\s+(?:(?:${GERUND_DETERMINERS})\\s+)?(?:shelling|bombing|bombardment|pounding|killing|firing|strikes?|attacks?|airstrikes?|offensive)\\b`,
  'i',
);
// Present-tense / active-participle breaking verbs only (mirrors
// shared/non-event-alert.js LIVE_EVENT_CONTEXT_RE, omitting nouns like "coup"
// or "attacks" that appear in pure retrospectives such as "Remembering 9/11
// attacks"). Past-tense verbs ("Remembering the victims killed in the 2005
// London bombings") describe the historical event itself and stay suppressed.
const LIVE_EVENT_VERB_RE =
  /\b(?:kills?|killing|wounds?|wounding|injures?|injuring|fires?|firing|launch(?:es|ing)?|hits?|hitting|seizes?|seizing|closes?|closing|shells?|shelling|bombards?|bombarding|pounds?|pounding|destroys?|destroying|storms?|storming|invades?|invading)\b/i;
// Match the verb in any headline case, but require a capitalized target
// (e.g. "Russian missile strikes Kyiv on invasion anniversary", "Russia bombs
// Kyiv on invasion anniversary", "Russia attacks Kyiv on war anniversary",
// "Russian airstrike on Kyiv on invasion anniversary").
const LIVE_ATTACK_TARGET_RE =
  /\b(?:([A-Z][\w'’-]*)\s+)?(?:strikes|bombs|attacks|airstrikes?\s+on|drone\s+strikes?\s+on|missile\s+strikes?\s+on)\s+(?!(?:on|in|of|remembered|commemorated|that|which|killing|wounding|injuring)\b)([a-z])/gi;
// A capitalized actor directly before the verb ("Russia strikes power
// plants...") marks an active attack even when its object is lowercase; a
// noun compound ("missile strikes Putin ordered") does not. The actor must
// open the headline or the leading clause ("On anniversary, Russia strikes
// ...") and must not be an adjective or weapon modifier.
const NON_ACTOR_BEFORE_ATTACK_RE =
  /^(?:The|A|An|This|That|These|Those|His|Her|Its|Their|Of|In|On|At|For|With|Amid|After|Before|During|Remembering|Commemorating|Anniversary|Retrospective|Flashback|Throwback|Nuclear|Missile|Drone|Artillery|Rocket|Air|Cyber|\d+(?:st|nd|rd|th))$/;
const ADJECTIVAL_ACTOR_RE = /(?:ian|ean|ese|ish|ic|al|ern)$/;
const RELATIVE_PRONOUN_RE = /^(?:who|whom|whose)$/i;

function isPastRetrospectiveYear(year: number, nowMs: number): boolean {
  const currentYear = new Date(nowMs).getUTCFullYear();
  return year < currentYear - 1;
}

/**
 * Returns true if the title looks like a historical retrospective.
 * Used by keyword classification to downgrade CRITICAL/HIGH matches in
 * backward-looking headlines, and by `enrichWithAiCache` / incident
 * classification as a defense-in-depth guard.
 *
 * Explicit editorial-slot prefixes ("Science history:", "Flashback:", "On this
 * day in 1986", "Remembering...", "... retrospective:") and past full dates
 * (>= 2 years old) always suppress. Loose contextual phrases ("anniversary",
 * "3 years after") yield to present-tense breaking verbs, live resumption, and
 * active target attacks ("Russian missile strikes Kyiv on invasion anniversary")
 * so live attacks wrapped in anniversary framing are never hidden from digests
 * or timelines.
 */
export function hasHistoricalMarker(title: string, nowMs: number = Date.now()): boolean {
  if (HISTORICAL_ANCHORED_PREFIX_RE.test(title)) return true;
  if (HISTORICAL_RETROSPECTIVE_SLOT_RE.test(title)) return true;
  if (HISTORICAL_BRAND_PREFIX_RE.test(title)) return true;
  if (HISTORICAL_PREFIX_WITH_YEAR_RE.test(title)) return true;
  if (THIS_DAY_IN_HISTORY_RE.test(title)) return true;

  const fullDateMatch = title.match(FULL_DATE_RE);
  if (fullDateMatch && isPastRetrospectiveYear(parseInt(fullDateMatch[1]!, 10), nowMs)) {
    return true;
  }

  const isoDateMatch = title.match(ISO_DATE_RE);
  if (isoDateMatch && isPastRetrospectiveYear(parseInt(isoDateMatch[1]!, 10), nowMs)) {
    return true;
  }

  if (!HISTORICAL_PHRASE_RE.test(title)) return false;
  if (LIVE_RESUMPTION_RE.test(title)) return false;
  let liveCheckTitle = title.replace(GERUND_NOUN_RE, ' ');
  if (!LIVE_FIRE_CUE_RE.test(title)) {
    liveCheckTitle = liveCheckTitle.replace(NON_BREAKING_FIRE_NOUN_RE, ' ');
  }
  liveCheckTitle = liveCheckTitle.replace(/\b(?:old|past|deep|open|unhealed|war)\s+wounds\b/gi, ' ');
  if (LIVE_EVENT_VERB_RE.test(liveCheckTitle)) return false;
  for (const match of liveCheckTitle.matchAll(LIVE_ATTACK_TARGET_RE)) {
    const targetWord = liveCheckTitle.slice(match.index + match[0].length - 1).match(/^[\w'’-]*/)?.[0] ?? '';
    if (targetWord !== targetWord.toUpperCase() && RELATIVE_PRONOUN_RE.test(targetWord)) continue;
    if (/[A-Z]/.test(match[2]!)) return false;
    const actor = match[1];
    if (!actor || !/^[A-Z]/.test(actor)) continue;
    const before = liveCheckTitle.slice(0, match.index).trimEnd();
    if (before && !before.endsWith(',')) continue;
    if (NON_ACTOR_BEFORE_ATTACK_RE.test(actor) || ADJECTIVAL_ACTOR_RE.test(actor)) continue;
    return false;
  }
  return true;
}

/**
 * Canonical keyword classification returning `'keyword-historical-downgrade'`
 * when a CRITICAL/HIGH match is suppressed by a retrospective marker.
 */
export function classifyByKeywordDetailed(
  title: string,
  variant = 'full',
): KeywordClassificationResult {
  const lower = withoutNonThreatIdioms(title.toLowerCase());

  if (EXCLUSION_RE.test(lower)) {
    return { level: 'info', category: 'general', confidence: 0.3, source: 'keyword' };
  }

  const isTech = variant === 'tech';
  // Historical-retrospective downgrade applies only to CRITICAL/HIGH keyword
  // matches — LOW/MEDIUM matches do not clear alert/brief thresholds.
  const isRetrospective = hasHistoricalMarker(title);

  // Priority cascade: critical → contextual critical → high (+ compound escalation) → medium → low → info
  let match = matchKeywords(lower, CRITICAL_KEYWORDS);
  if (match) {
    if (isRetrospective) {
      return { level: 'info', category: 'general', confidence: 0.85, source: 'keyword-historical-downgrade' };
    }
    return { level: 'critical', category: match.category, confidence: 0.9, source: 'keyword' };
  }

  match = matchKeywords(lower, CONTEXTUAL_CRITICAL_KEYWORDS);
  if (match) {
    if (isRetrospective) {
      return { level: 'info', category: 'general', confidence: 0.85, source: 'keyword-historical-downgrade' };
    }
    return { level: 'critical', category: match.category, confidence: 0.85, source: 'keyword' };
  }

  match = matchKeywords(lower, HIGH_KEYWORDS);
  if (match) {
    if (isRetrospective) {
      return { level: 'info', category: 'general', confidence: 0.85, source: 'keyword-historical-downgrade' };
    }
    // Compound escalation: military action + critical geopolitical target → CRITICAL
    if (shouldEscalateToCritical(lower, match.category)) {
      return { level: 'critical', category: match.category, confidence: 0.85, source: 'keyword' };
    }
    return { level: 'high', category: match.category, confidence: 0.8, source: 'keyword' };
  }

  if (isTech) {
    match = matchKeywords(lower, TECH_HIGH_KEYWORDS);
    if (match) return { level: 'high', category: match.category, confidence: 0.75, source: 'keyword' };
  }

  match = matchKeywords(lower, MEDIUM_KEYWORDS);
  if (match) return { level: 'medium', category: match.category, confidence: 0.7, source: 'keyword' };

  if (isTech) {
    match = matchKeywords(lower, TECH_MEDIUM_KEYWORDS);
    if (match) return { level: 'medium', category: match.category, confidence: 0.65, source: 'keyword' };
  }

  match = matchKeywords(lower, LOW_KEYWORDS);
  if (match) return { level: 'low', category: match.category, confidence: 0.6, source: 'keyword' };

  if (isTech) {
    match = matchKeywords(lower, TECH_LOW_KEYWORDS);
    if (match) return { level: 'low', category: match.category, confidence: 0.55, source: 'keyword' };
  }

  return { level: 'info', category: 'general', confidence: 0.3, source: 'keyword' };
}

export function classifyByKeyword(title: string, variant = 'full'): ThreatClassification {
  const result = classifyByKeywordDetailed(title, variant);
  return {
    level: result.level,
    category: result.category,
    confidence: result.confidence,
    source: 'keyword',
  };
}
