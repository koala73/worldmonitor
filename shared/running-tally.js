/**
 * A headline that reports a running total or periodic casualty/attack rate
 * ("16 schoolchildren killed so far this month", "Nearly 1,000 civilians
 * killed monthly in Sudan", "Russian attacks on Kyiv kill 19, injure about
 * 160 over past three days", "Gaza death toll rises to 74,736") counts deaths
 * or attacks over multiple days, weeks, months, a recurring period, or a whole
 * war. It is not a new event, so it never pages a realtime subscriber,
 * whatever level the classifier gave it.
 *
 * Matches only an explicit multi-day, periodic/rate, calendar-month/year, or
 * longer window. A toll from one attack or disaster ("death toll in the El
 * Fasher assault rises to 1,500"), or a count over the past day or 48 hours,
 * is not matched. A headline that also reports a new event, one of the event
 * kinds the classifier prompt calls critical (a ceasefire, a coup, a closure),
 * or uses an ordinal or superlative ("third strike in two weeks", "second
 * tanker attacked in two days"), is treated as a new event: a missed cap costs
 * one extra alert, a wrong cap silently drops a critical one.
 *
 * Lives in `shared/` because the AIS relay needs it (Dockerfile.relay copies
 * `shared/`).
 */
// A headline is short. The clip and the bounded numbers keep every pattern
// linear on a crafted publisher title.
//
// No pattern may use lookbehind: Safari before 16.4 rejects it, and the
// browser builds these patterns when the module loads (WORLDMONITOR-1HP).
const MAX_TITLE_CHARS = 300;
// isRunningTally first turns each comma between two digits ("1,200") into this
// private-use character, so a thousands separator is never a clause boundary
// and the patterns need no lookbehind to tell the two apart.
const GROUP_SEP = '\uE000';
const GROUP_COMMA_RE = /(\d),(?=\d)/g;
const NUMBER = String.raw`(?:\d{1,3}(?:\uE000\d{3}){1,3}|\d{1,9})`;
const THOUSANDS = String.raw`(?:\d{1,3}(?:\uE000\d{3}){1,3}|\d{4,9})`;
const COUNT = String.raw`(?:${NUMBER}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|few|several)`;
const PLURAL_NUMBER = String.raw`(?:[2-9]|[1-9]\d{1,3})`;
const MULTI_DAY = String.raw`(?:${PLURAL_NUMBER}|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|few|several|couple(?: of)?|multiple)`;
const MULTI_DAY_SPAN = String.raw`(?:${MULTI_DAY} days|(?:7[2-9]|[89]\d|[1-9]\d{2}) hours)`;
// Plural and uncountable mass-action campaign nouns only — singular "attack" or
// "strike" can describe one continuous assault ("two-day attack"), not a recap.
const CONFLICT_CAMPAIGN = String.raw`(?:attacks|strikes|airstrikes|drone strikes|missile strikes|rocket strikes|shelling|bombardment|bombings|raids|barrages|clashes|fighting|violence|hostilities)`;
const TALLY_COUNT = String.raw`(?:${COUNT}|hundreds|thousands|dozens|scores)`;
const CASUALTY_NOUN = String.raw`(?:killed|martyred|dead|deaths|slain|die(?:s|d)?|wounded|injured|displaced|casualties|fatalities|lives)`;
const CASUALTY_VERB = String.raw`(?:kill(?:s|ed|ing)?|martyr(?:s|ed)?|wound(?:s|ed|ing)?|injur(?:es?|ed|ing)|displac(?:es?|ed|ing))`;
const TALLY_NOUN = String.raw`(?:${CASUALTY_NOUN}|missiles|drones|attacks|attacked|strikes|struck|airstrikes|bombs|blasts|shells|rockets|tankers|ships|vessels)`;
const TALLY_VERB = String.raw`(?:${CASUALTY_VERB}|fir(?:es?|ed|ing)|launch(?:es|ed|ing)?|dropp?(?:s|ed|ing)?|hit(?:s|ting)?|attack(?:s|ed|ing)?|strik(?:es?|ing)|struck)`;
// Thousands separators are GROUP_SEP by now, so they stay inside the clause.
const CLAUSE_CHAR = String.raw`[^,.;:]`;
// Stay inside the tally's own clause so neither a semicolon/comma boundary
// ("Russia strikes Kyiv; NATO to deploy 200 troops in three days") nor a future
// clause ("as NATO summit begins in three days", "warned it will launch ...")
// suppresses a new strike or warning.
const SAME_CLAUSE_CHAR = String.raw`(?:(?!\b(?:as|after|before|ahead|while|when|where|for|that|which|held|used|visited|runs?|running|operat(?:es?|ed|ing)|host(?:s|ed|ing)?|serv(?:es?|ed|ing)|shelled|bombed|besieged|targeted|raided|pounded|due|set|expected|scheduled|begins?|opens?|starts?|will|would|plans?|planned|planning|vows?|vowed|threatens?|threatened|threatening|tomorrow)\b)${CLAUSE_CHAR})`;
const SAME_CLAUSE_SHORT = String.raw`${SAME_CLAUSE_CHAR}{0,40}`;
const SAME_CLAUSE_GAP = String.raw`${SAME_CLAUSE_CHAR}{0,60}`;
// Between a tally and a trailing period window, also stop at building-history
// participles so "Russian strikes kill 14 at power plant built in 2024" stays
// critical while leading recaps ("In the past three days, Israeli strikes on
// the school opened last year killed 40") still match.
const TALLY_WINDOW_CHAR = String.raw`(?:(?!\b(?:rebuilt|built|opened|reopened|renovated|restored|constructed|inaugurated|established|founded)\b)${SAME_CLAUSE_CHAR})`;
const TALLY_WINDOW_GAP = String.raw`${TALLY_WINDOW_CHAR}{0,60}`;
// A multi-day count only counts before the first semicolon ("Israel launches
// ground operation; 200 drones fired over past three days") and outside a
// same-clause background/future phrase ("after at least 10 strikes", "after
// firing 200 drones", "will launch 200 missiles in three days"):
// isClauseTally checks that at each possible start.
const BACKGROUND_WORD_RE = /\b(?:after|following|despite|amid|as|while|when|where|will|would|plans?|planned|planning|vows?|vowed|threatens?|threatened|threatening|(?:going|set|due|expected|scheduled)\s+to|to(?=\s+(?:launch|fire|strike|attack|drop|hit|deploy|send|shell|bomb|kill)\b))\b/gi;
const BACKGROUND_REACH = 80;
const NOT_FUTURE_IN_CLAUSE = String.raw`(?!${CLAUSE_CHAR}{0,40}\b(?:tomorrow|will|would|(?:expected|set|due|scheduled)\s+to)\b)`;
const CASUALTY_TALLY = String.raw`(?:\b${TALLY_COUNT}\b${SAME_CLAUSE_SHORT}\b${CASUALTY_NOUN}\b|\b${CASUALTY_VERB}\b${SAME_CLAUSE_SHORT}\b${TALLY_COUNT}\b|\bdeath toll\b)${NOT_FUTURE_IN_CLAUSE}`;
const CUMULATIVE_TALLY = String.raw`(?:\b${TALLY_COUNT}\b${SAME_CLAUSE_SHORT}\b${TALLY_NOUN}\b|\b${TALLY_VERB}\b${SAME_CLAUSE_SHORT}\b${TALLY_COUNT}\b|\bdeath toll\b)${NOT_FUTURE_IN_CLAUSE}`;
// Modifiers directly describing a conflict campaign ("Russian strikes",
// "heavy Israeli drone strikes"), stopping at prepositions/subordinators and
// non-campaign duration nouns so "in three days of national mourning after
// attacks" does not cross "after" to match a trailing campaign noun.
const CAMPAIGN_MODIFIER = String.raw`(?:(?!(?:after|before|during|following|amid|over|in|on|at|to|from|by|for|with|without|of|as|while|when|despite|until|since|against|under|through|between|into|towards?|around|about|but|mourning|talks|negotiations|protests|summit|truce|ceasefire|elections?|festivals?|holidays?)\b)[A-Za-z'\u2019-]+\s+){0,3}`;
// Bare "during <N> days of" / "in <N> days of" requires a campaign noun so
// "bombs Beirut during/in three days of mourning" stays critical.
const MULTI_DAY_WINDOW = String.raw`(?:(?:in|during|over) (?:the )?(?:past|last) ${MULTI_DAY_SPAN}|over ${MULTI_DAY_SPAN}|(?:in|during) ${MULTI_DAY_SPAN} of ${CAMPAIGN_MODIFIER}${CONFLICT_CAMPAIGN}|in ${MULTI_DAY_SPAN}(?!\s+of\b))`;
// A rate adverb ("killed monthly in Sudan", "kills 1,000 civilians monthly")
// or standalone calendar period ("killed in November", "killed in Nov. in
// Sudan") ends at end-of-string, punctuation, or a preposition/conjunction/
// attribution token — never before a noun or day-of-month ("weekly market",
// "Daily News", "June 12 attack", "January 6 attacks").
const RATE_END_BOUNDARY = String.raw`(?=$|\s*[,.;:|\u2013\u2014)\]-]|\s+(?:in|at|on|across|from|by|for|to|into|against|near|around|throughout|within|through|over|under|with|without|as|amid|during|since|while|where|when|and|or|but|says?|said|warns?|warned|according|alone)\b)`;
const NOT_RELATIVE_TIME = String.raw`(?!-|\s+(?:ago|later|earlier|after|before|old)\b)`;
const NOT_NON_CAMPAIGN_OF = String.raw`(?!\s+of\b(?!\s+${CAMPAIGN_MODIFIER}(?:${CONFLICT_CAMPAIGN}|war|conflict|siege|invasion|offensive|campaign)\b))`;
const PERIODIC_ADVERB = String.raw`(?:monthly|weekly|yearly|annually|daily)${RATE_END_BOUNDARY}`;
// Recurring/rate phrases ("monthly", "per month", "every month", "each month",
// "a month"). "a day" is excluded so 24-hour breaking surges ("in a day") stay
// critical; explicit "per/every/each day", "daily", and "averaging ... a day"
// are still caught.
const PERIODIC_RATE = String.raw`(?:${PERIODIC_ADVERB}|(?:per|every|each)\s+(?:day|week|month|year)${NOT_RELATIVE_TIME}${NOT_NON_CAMPAIGN_OF}|a\s+(?:week|month|year)${NOT_RELATIVE_TIME}${NOT_NON_CAMPAIGN_OF})`;
const ANY_MONTH = String.raw`(?:january|february|march|april|may|june|july|august|september|october|november|december|jan\.|feb\.|mar\.|apr\.|aug\.|sept?\.|oct\.|nov\.|dec\.)`;
// Require explicit cumulative framing ("the month of November", "throughout
// November", "throughout 2025") rather than bare "in November" / "in 2025",
// which also appears in discrete single-event headlines.
const CALENDAR_PERIOD = String.raw`(?:(?:in|during|over|throughout)\s+the\s+month\s+of\s+${ANY_MONTH}|throughout\s+(?:${ANY_MONTH}(?:\s+20\d\d)?|20\d\d))${RATE_END_BOUNDARY}`;
const EXTENDED_PERIOD_WINDOW = String.raw`(?:(?:in|during|over|within|throughout)\s+(?:the\s+)?(?:course\s+of\s+)?(?:(?:past|last)\s+)?(?:(?:a|one|the|a\s+single)\s+(?:week|month|year)|${COUNT}\s+(?:weeks|months|years))${NOT_RELATIVE_TIME}${NOT_NON_CAMPAIGN_OF}|${CALENDAR_PERIOD})`;
const TALLY_WINDOW = String.raw`(?:${MULTI_DAY_WINDOW}|${PERIODIC_RATE}|${EXTENDED_PERIOD_WINDOW})`;
const PERIODIC_ADJ = String.raw`(?:monthly|weekly|yearly|annual|daily)`;
const PERIODIC_MODIFIER = String.raw`(?:(?:civilian|military|soldier|child|children|reported|official|overall|combined|total|conflict|war)\s+){0,2}`;
const PERIODIC_TOLL_NOUN = String.raw`(?:death\s+toll|toll|deaths|fatalities|casualties|killings)`;
const AVERAGE_DAILY_WINDOW = String.raw`(?:on\s+average${SAME_CLAUSE_SHORT}a\s+day|a\s+day${SAME_CLAUSE_SHORT}on\s+average)${NOT_RELATIVE_TIME}`;
// Countable singular attack nouns only — uncountable mass-action nouns
// ("shelling", "bombardment") can describe month-long cumulative totals
// ("Israeli shelling kills 200 in Gaza so far this month") and must not
// bypass the running-tally guard without other discrete-event evidence.
const SINGLE_ATTACK = String.raw`(?:airstrike|drone strike|missile strike|rocket strike|strike|attack|bombing|blast|explosion|raid|massacre|assault|barrage|ambush|shooting)`;
// Modifiers preceding a single-attack noun ("overnight missile strike",
// "Israeli airstrike"), explicitly excluding purpose/preposition words so
// "in a bid to attack" is not mistaken for a single attack.
const ATTACK_MODIFIER = String.raw`(?:(?!(?:to|of|for|by|on|in|at|as|and|or|bid|attempt|effort|plan|move|push|drive|order|vow|threat|way)\b)[A-Za-z'-]+\s+){0,2}`;
// Discrete sudden-onset disaster subjects so a disaster toll during an ongoing
// war or ceasefire ("Earthquake leaves 1,200 dead during Gaza ceasefire") is
// not mistaken for a cumulative conflict tally. Excludes bare "fire" (gunfire/
// artillery fire) and plural "floods" (seasonal cumulative flood tolls).
const SINGLE_DISASTER = String.raw`(?:earthquake|quake|tsunami|flash floods?|wildfire|cyclone|hurricane|typhoon|tornado|landslide|eruption|dam collapse|building collapse|bridge collapse)`;
const RELEASE_QUANTIFIER = String.raw`(?:over\s+|nearly\s+|about\s+|around\s+|at\s+least\s+|more\s+than\s+)?(?:${COUNT}|hundreds|thousands|dozens|scores|all|the|its|their|some|more)`;

const RUNNING_TOTAL = [
  /\bso far (?:this|in) (?:week|month|year)\b/i,
  /\bso far in 20\d\d\b/i,
  /\bsince (?:the )?(?:start|beginning|outbreak) of\b/i,
  /\bsince (?:october 7|oct\.? 7|20\d\d)\b/i,
  new RegExp(String.raw`\b(?:in|during) (?:the )?(?:(?:past|last) )?${COUNT} (?:weeks|months|years)\b${NOT_NON_CAMPAIGN_OF}`, 'i'),
  new RegExp(String.raw`\bover (?:the )?(?:past|last) ${COUNT} (?:weeks|months|years)\b${NOT_NON_CAMPAIGN_OF}`, 'i'),
  new RegExp(String.raw`\b(?:in|during|over) (?:the )?(?:past|last) (?:week|month|year)\b${NOT_NON_CAMPAIGN_OF}`, 'i'),
  new RegExp(String.raw`\bin (?:one|a single) (?:week|month|year)\b${NOT_NON_CAMPAIGN_OF}`, 'i'),
  // A leading recap subject ("Two days of Russian attacks on Kyiv leave 14
  // dead", "Over the past three days, ...", "Every month, 1,000 civilians are
  // killed..."); same-clause counts are in CLAUSE_TALLY.
  new RegExp(String.raw`^\s*[\[\("'\u201c\u2018]*(?:[^:]{1,40}:\s*)?(?:(?:the\s+)?(?:past|last)\s+)?${MULTI_DAY}\s+days\s+of\s+${CAMPAIGN_MODIFIER}${CONFLICT_CAMPAIGN}\b${SAME_CLAUSE_GAP}${CASUALTY_TALLY}`, 'i'),
  new RegExp(String.raw`^\s*[\[\("'\u201c\u2018]*(?:[^:]{1,40}:\s*)?(?:in|during|over)\s+(?:the\s+)?(?:past|last)\s+${MULTI_DAY_SPAN}\s*,${SAME_CLAUSE_GAP}${CUMULATIVE_TALLY}`, 'i'),
  new RegExp(String.raw`^\s*[\[\("'\u201c\u2018]*(?:[^:]{1,40}:\s*)?(?:(?:every|each)\s+(?:day|week|month|year)|${PERIODIC_ADVERB}|${EXTENDED_PERIOD_WINDOW})\s*,${SAME_CLAUSE_GAP}${CUMULATIVE_TALLY}`, 'i'),
  new RegExp(String.raw`\b(?:kill(?:s|ed|ing)?|martyr(?:s|ed)?|wound(?:s|ed|ing)?|injur(?:es?|ed|ing)|displac(?:es?|ed|ing)|fir(?:es?|ed|ing)|launch(?:es|ed|ing)?|dropp?(?:s|ed|ing)?)\b.{0,40}\b${COUNT}\b.{0,80}\bthis (?:week|month|year)\b`, 'i'),
  new RegExp(String.raw`\b(?:death toll|number of martyrs|martyrs)\b.{0,40}\b(?:rises|rose|climbs|surges|reaches|hits|tops|passes|exceeds|surpasses|nears) (?:to )?${THOUSANDS}\b`, 'i'),
  new RegExp(String.raw`\b(?:outbreak|epidemic|cases|infections)\b.{0,40}\b(?:rises|rose|climbs|surges|reaches|hits|tops|passes|exceeds|surpasses) (?:to )?${THOUSANDS}\b`, 'i'),
];

// Running totals that open with the count. Sticky: matchesAtTokenStart tests
// each one only where a number can start.
const COUNT_FIRST = [
  new RegExp(String.raw`\b${COUNT}\b.{0,40}\b(?:killed|martyred|dead|deaths|slain|died|wounded|injured|displaced|casualties|fatalities|missiles|drones|attacks|strikes|bombs|shells|rockets)\b.{0,80}\bthis (?:week|month|year)\b`, 'iy'),
  // Four-digit-plus cumulative casualty/displacement tolls over a whole war or
  // ceasefire window ("Almost 1,700 Palestinians, including 360 children,
  // killed during Gaza ceasefire"). Deliberately omits taken/abducted/missing
  // so mass prisoner or hostage releases ("Hamas releases 1,000 prisoners taken
  // during war") are never matched as running totals.
  new RegExp(String.raw`\b${THOUSANDS}\b.{0,60}\b(?:killed|martyred|dead|deaths|slain|died|wounded|injured|displaced|casualties|fatalities)\b.{0,40}\bduring\s+(?:the\s+)?(?:[\w'\u2019-]+\s+){0,3}(?:war|conflict|ceasefire|truce|offensive|campaign|siege|invasion)\b`, 'iy'),
];

// Multi-day, periodic/rate, and calendar-period windows with a same-clause
// tally ("over past three days", "killed monthly", "killed a month", "monthly
// death toll", "killed in November", "averaging 50 killed a day"). The tally
// must sit in the window's own clause, so background windows ("Russian drones
// hit Kyiv after lull in attacks over past three days") and cross-clause
// future counts ("Russia strikes Kyiv; NATO to deploy 200 troops in three
// days") stay critical. Sticky: matchesAtTokenStart tests each one only at the
// starts isClauseTally allows.
const CLAUSE_TALLY = [
  new RegExp(String.raw`\b${TALLY_COUNT}\b${SAME_CLAUSE_SHORT}\b${TALLY_NOUN}\b${TALLY_WINDOW_GAP}\b${TALLY_WINDOW}(?![A-Za-z0-9_])`, 'iy'),
  new RegExp(String.raw`\b${TALLY_VERB}\b${SAME_CLAUSE_SHORT}\b${TALLY_COUNT}\b${TALLY_WINDOW_GAP}\b${TALLY_WINDOW}(?![A-Za-z0-9_])`, 'iy'),
  new RegExp(String.raw`\bdeath toll\b${TALLY_WINDOW_GAP}\b${TALLY_WINDOW}(?![A-Za-z0-9_])`, 'iy'),
  new RegExp(String.raw`\b(?:averaging|average\s+of)\s+(?:nearly\s+|almost\s+|about\s+|around\s+|over\s+|more\s+than\s+|at\s+least\s+)?${TALLY_COUNT}\b${SAME_CLAUSE_SHORT}\b${TALLY_NOUN}\b${TALLY_WINDOW_GAP}\ba\s+day\b${NOT_RELATIVE_TIME}`, 'iy'),
  new RegExp(String.raw`\b${TALLY_COUNT}\b${SAME_CLAUSE_SHORT}\b${TALLY_NOUN}\b${TALLY_WINDOW_GAP}\b${AVERAGE_DAILY_WINDOW}\b`, 'iy'),
];
// Standalone periodic toll subjects ("Monthly death toll in Sudan nears 1,000",
// "Sudan's monthly civilian death toll hits 1,000") are checked only in the
// opening clause (before any comma or semicolon) so trailing recap clauses
// ("Russian drones hit Kyiv, monthly death toll reaches 50") stay critical.
const LEADING_PERIODIC_TOLL = [
  new RegExp(String.raw`\b${PERIODIC_ADJ}\s+${PERIODIC_MODIFIER}${PERIODIC_TOLL_NOUN}\b`, 'iy'),
];
const WORD_START_RE = /\b\w/g;

// True when a background or future word ("after", "will", "set to") ends
// within BACKGROUND_REACH characters before `start`, in the same clause.
function followsBackgroundWord(text, backgroundEnds, start) {
  for (const end of backgroundEnds) {
    if (end > start || start - end > BACKGROUND_REACH) continue;
    let sameClause = true;
    for (let i = end; i < start; i += 1) {
      if (',.;:'.includes(text[i])) { sameClause = false; break; }
    }
    if (sameClause) return true;
  }
  return false;
}

// Tests sticky patterns at each word start, skipping the inside of a grouped
// number ("200" in "1,200") and any start `skip` rejects.
function matchesAtTokenStart(patterns, text, skip) {
  for (const word of text.matchAll(WORD_START_RE)) {
    const start = word.index;
    if (text[start - 1] === GROUP_SEP) continue;
    if (skip?.(start)) continue;
    for (const re of patterns) {
      re.lastIndex = start;
      if (re.test(text)) return true;
    }
  }
  return false;
}

const CONTINUATIVE_BEFORE_TO_RE = /\b(?:continues?|continued|continuing)\s+$/i;

function isClauseTally(text) {
  const semicolon = text.indexOf(';');
  const head = semicolon === -1 ? text : text.slice(0, semicolon);
  const backgroundEnds = [];
  for (const m of head.matchAll(BACKGROUND_WORD_RE)) {
    if (m[0].toLowerCase() === 'to' && CONTINUATIVE_BEFORE_TO_RE.test(head.slice(0, m.index))) continue;
    backgroundEnds.push(m.index + m[0].length);
  }
  const isSkipped = (start) => followsBackgroundWord(head, backgroundEnds, start);
  if (matchesAtTokenStart(CLAUSE_TALLY, head, isSkipped)) return true;
  const comma = head.indexOf(',');
  const opening = comma === -1 ? head : head.slice(0, comma);
  return matchesAtTokenStart(LEADING_PERIODIC_TOLL, opening, isSkipped);
}

// Stop at the first ceasefire/truce token or clause/conflict boundary so a
// later ceasefire event ("1,700 killed during truce as ceasefire collapses",
// "1,700 killed during war as ceasefire announced") survives.
const CEASEFIRE_WINDOW_RE = /\b(?:during|since)\s+(?:the\s+)?(?:(?!(?:ceasefire|truce|war|conflict|offensive|campaign|siege|invasion|as|after|while|when|before|amid|with|and|but|or|despite)\b)[\w'\u2019-]+\s+){0,3}(?:ceasefire|truce)\b/gi;
const CEASEFIRE_MENTION_RE = /\b(?:ceasefire|truce)\b/i;

const NEW_EVENT = [
  /\b(?:as|after|amid|with) (?:a |an )?(?:new|fresh|latest|another)\b/i,
  /\b(?:first|second|third|fourth|fifth|\d+(?:st|nd|rd|th)|most|best|worst|deadliest|biggest|largest|heaviest|highest|record)\b/i,
  /\bas\b[^,.;\uE000]{0,40}\b(?:hit|struck|attacked|killed|sunk|downed)\b/i,
  // A single-event strike/attack subject (with optional locative before the verb:
  // "Israeli strike on Gaza school kills 17 at shelter rebuilt this year",
  // "Israeli shelling kills 17 at Gaza school rebuilt this year") or victims
  // attributed to one attack ("Israeli forces kill 17 in a single airstrike this week",
  // "17 killed in Israeli airstrike on school rebuilt in the past month") is a
  // discrete event, not a multi-week running total.
  new RegExp(String.raw`\b${SINGLE_ATTACK}\b(?:\s+(?:on|in|at|near|against|hitting|targeting)\b(?:\s+\S+){1,5})?\s+(?:kills?|wounds?|injures?|hits?|destroys?|leaves?)\b`, 'i'),
  new RegExp(String.raw`\b(?:killed|wounded|injured|martyred|die(?:s|d)?)\s+(?:in|by|from)\s+(?:a\s+single\s+|one\s+|an?\s+|the\s+)?${ATTACK_MODIFIER}${SINGLE_ATTACK}\b`, 'i'),
  new RegExp(String.raw`\bin\s+(?:a\s+single|one|an?)\s+${ATTACK_MODIFIER}(?:${SINGLE_ATTACK}|bombardment)\b`, 'i'),
  new RegExp(String.raw`\bin\s+(?:overnight|daytime|single)\s+${ATTACK_MODIFIER}${SINGLE_ATTACK}\b`, 'i'),
  /\bopen(?:s|ed|ing)?\s+(?:[a-z]+\s+)?fire\b/i,
  /\b(?:rebuilt|built|opened|reopened|renovated|restored|constructed|inaugurated|established|founded)\s+(?:in\s+the\s+(?:past|last)\s+|this\s+)(?:week|month|year)\b/i,
  /\b(?:death )?toll (?:from|in|after|of)\b(?: \S+){0,5}? (?:assault|attack|strike|bombing|blast|explosion|raid|massacre|shelling|earthquake|quake|floods?|fire|crash|storm|cyclone|hurricane|typhoon|landslide|collapse)\b/i,
  /\b(?:death )?toll from\b/i,
  new RegExp(String.raw`\b${SINGLE_DISASTER}\b(?:\s+(?:in|near|off|across|on)\b(?:\s+\S+){1,5})?\s+(?:kills?|killed|wounds?|wounded|injures?|injured|hits?|strikes?|destroys?|leaves?|left|claims?)\b`, 'i'),
  new RegExp(String.raw`\b(?:killed|dead|deaths|die(?:s|d)?|wounded|injured|displaced|fatalities|casualties)\s+(?:in|by|from|after)\s+(?:a\s+|an\s+|the\s+)?(?:[A-Za-z0-9.'-]+\s+){0,3}${SINGLE_DISASTER}\b`, 'i'),
  new RegExp(
    String.raw`\b(?:releases?|frees|swaps?|exchanges?)\s+(?:\S+\s+){0,4}?(?:prisoners?|hostages?|captives?|detainees?)\b|\b(?:free|released|freed|swapped|exchanged)\s+${RELEASE_QUANTIFIER}\b.{0,30}\b(?:prisoners?|hostages?|captives?|detainees?)\b|\b(?:prisoners?|hostages?|captives?|detainees?)\s+(?:are\s+|were\s+|have\s+been\s+)?(?:released|freed|swapped|exchanged)\b|\b(?:prisoner|hostage|captive|detainee)\s+(?:swap|exchange|release)\b`,
    'i',
  ),
  /\b(?:coup|nuclear|pandemic|invades|invaded|declares|declared|closes|closed|agree|agrees|agreed|signs|signed)\b/i,
];

export function isRunningTally(title) {
  if (typeof title !== 'string') return false;
  const text = title.slice(0, MAX_TITLE_CHARS).replace(GROUP_COMMA_RE, `$1${GROUP_SEP}`);
  const total = RUNNING_TOTAL.some((re) => re.test(text))
    || matchesAtTokenStart(COUNT_FIRST, text)
    || isClauseTally(text);
  if (!total) return false;
  if (NEW_EVENT.some((re) => re.test(text))) return false;
  // Blank only the cumulative time-window phrase ("during Gaza ceasefire",
  // "during truce") so a separate ceasefire event in the same headline
  // ("Gaza ceasefire extended after 1,700 killed during truce") still exempts it.
  if (CEASEFIRE_MENTION_RE.test(text.replace(CEASEFIRE_WINDOW_RE, ' '))) return false;
  return true;
}
