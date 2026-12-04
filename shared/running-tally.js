/**
 * A headline that reports a running total ("16 schoolchildren killed so far
 * this month", "Russian attacks on Kyiv kill 19, injure about 160 over past
 * three days", "Gaza death toll rises to 74,736") counts deaths or attacks
 * over multiple days, weeks, months or a whole war. It is not a new event, so
 * it never pages a realtime subscriber, whatever level the classifier gave it.
 *
 * Matches only an explicit multi-day or longer window. A toll from one attack
 * or disaster ("death toll in the El Fasher assault rises to 1,500"), or a
 * count over the past day or 48 hours, is not matched. A headline that also
 * reports a new event, one of the event kinds the classifier prompt calls
 * critical (a ceasefire, a coup, a closure), or uses an ordinal or superlative
 * ("third strike in two weeks", "second tanker attacked in two days"), is
 * treated as a new event: a missed cap costs one extra alert, a wrong cap
 * silently drops a critical one.
 *
 * Lives in `shared/` because the AIS relay needs it (Dockerfile.relay copies
 * `shared/`).
 */
// A headline is short. The clip and the bounded numbers keep every pattern
// linear on a crafted publisher title.
const MAX_TITLE_CHARS = 300;
const NUMBER = String.raw`(?<!\d,)(?:\d{1,3}(?:,\d{3}){1,3}|\d{1,9})`;
const THOUSANDS = String.raw`(?<!\d,)(?:\d{1,3}(?:,\d{3}){1,3}|\d{4,9})`;
const COUNT = String.raw`(?:${NUMBER}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|few|several)`;
const PLURAL_NUMBER = String.raw`(?<!\d,)(?:[2-9]|[1-9]\d{1,3})`;
const MULTI_DAY = String.raw`(?:${PLURAL_NUMBER}|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|few|several|couple(?: of)?|multiple)`;
const MULTI_DAY_SPAN = String.raw`(?:${MULTI_DAY} days|(?:7[2-9]|[89]\d|[1-9]\d{2}) hours)`;
// Plural and uncountable mass-action campaign nouns only — singular "attack" or
// "strike" can describe one continuous assault ("two-day attack"), not a recap.
const CONFLICT_CAMPAIGN = String.raw`(?:attacks|strikes|airstrikes|drone strikes|missile strikes|rocket strikes|shelling|bombardment|bombings|raids|barrages|clashes|fighting|violence|hostilities)`;
const TALLY_COUNT = String.raw`(?:${COUNT}|hundreds|thousands|dozens|scores)`;
const CASUALTY_NOUN = String.raw`(?:killed|martyred|dead|deaths|slain|died|wounded|injured|displaced|casualties|fatalities|lives)`;
const CASUALTY_VERB = String.raw`(?:kill(?:s|ed|ing)?|martyr(?:s|ed)?|wound(?:s|ed|ing)?|injur(?:es?|ed|ing)|displac(?:es?|ed|ing))`;
const TALLY_NOUN = String.raw`(?:${CASUALTY_NOUN}|missiles|drones|attacks|attacked|strikes|struck|airstrikes|bombs|blasts|shells|rockets|tankers|ships|vessels)`;
const TALLY_VERB = String.raw`(?:${CASUALTY_VERB}|fir(?:es?|ed|ing)|launch(?:es|ed|ing)?|dropp?(?:s|ed|ing)?|hit(?:s|ting)?|attack(?:s|ed|ing)?|strik(?:es?|ing)|struck)`;
// Treat thousands-separator commas inside numbers ("1,200") as intra-clause,
// not clause boundaries.
const CLAUSE_CHAR = String.raw`(?:[^,.;:]|(?<=\d),(?=\d))`;
// Stay inside the tally's own clause so neither a semicolon/comma boundary
// ("Russia strikes Kyiv; NATO to deploy 200 troops in three days") nor a future
// clause ("as NATO summit begins in three days", "warned it will launch ...")
// suppresses a new strike or warning.
const SAME_CLAUSE_CHAR = String.raw`(?:(?!\b(?:as|after|before|ahead|while|when|due|set|expected|scheduled|begins?|opens?|starts?|will|would|plans?|planned|planning|vows?|vowed|threatens?|threatened|threatening|tomorrow)\b)${CLAUSE_CHAR})`;
const SAME_CLAUSE_SHORT = String.raw`${SAME_CLAUSE_CHAR}{0,40}`;
const SAME_CLAUSE_GAP = String.raw`${SAME_CLAUSE_CHAR}{0,60}`;
// Reject multi-day counts preceded by a separate semicolon clause ("Israel
// launches ground operation; 200 drones fired over past three days") or inside
// a same-clause background/future phrase ("after at least 10 strikes",
// "after firing 200 drones", "will launch 200 missiles in three days").
const NOT_AFTER_BACKGROUND = String.raw`(?<!;[^;]{0,300})(?<!\b(?:after|following|despite|amid|will|would|plans?|planned|planning|vows?|vowed|threatens?|threatened|threatening|(?:going|set|due|expected|scheduled)\s+to)\b${CLAUSE_CHAR}{0,80})`;
const NOT_TOMORROW_IN_CLAUSE = String.raw`(?!${CLAUSE_CHAR}{0,40}\btomorrow\b)`;
const CASUALTY_TALLY = String.raw`(?:\b${TALLY_COUNT}\b${SAME_CLAUSE_SHORT}\b${CASUALTY_NOUN}\b|\b${CASUALTY_VERB}\b${SAME_CLAUSE_SHORT}\b${TALLY_COUNT}\b|\bdeath toll\b)${NOT_TOMORROW_IN_CLAUSE}`;
const CUMULATIVE_TALLY = String.raw`(?:\b${TALLY_COUNT}\b${SAME_CLAUSE_SHORT}\b${TALLY_NOUN}\b|\b${TALLY_VERB}\b${SAME_CLAUSE_SHORT}\b${TALLY_COUNT}\b|\bdeath toll\b)${NOT_TOMORROW_IN_CLAUSE}`;
// Modifiers directly describing a conflict campaign ("Russian strikes",
// "heavy Israeli drone strikes"), stopping at prepositions/subordinators and
// non-campaign duration nouns so "in three days of national mourning after
// attacks" does not cross "after" to match a trailing campaign noun.
const CAMPAIGN_MODIFIER = String.raw`(?:(?!(?:after|before|during|following|amid|over|in|on|at|to|from|by|for|with|without|of|as|while|when|despite|until|since|against|under|through|between|into|towards?|around|about|but|mourning|talks|negotiations|protests|summit|truce|ceasefire|elections?|festivals?|holidays?)\b)[A-Za-z'\u2019-]+\s+){0,3}`;
// Bare "during <N> days of" / "in <N> days of" requires a campaign noun so
// "bombs Beirut during/in three days of mourning" stays critical.
const MULTI_DAY_WINDOW = String.raw`(?:(?:in|during|over) (?:the )?(?:past|last) ${MULTI_DAY_SPAN}|over ${MULTI_DAY_SPAN}|(?:in|during) ${MULTI_DAY_SPAN} of ${CAMPAIGN_MODIFIER}${CONFLICT_CAMPAIGN}|in ${MULTI_DAY_SPAN}(?!\s+of\b))`;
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
  new RegExp(String.raw`\b(?:in|during) (?:the )?(?:(?:past|last) )?${COUNT} (?:weeks|months|years)\b`, 'i'),
  new RegExp(String.raw`\bover (?:the )?(?:past|last) ${COUNT} (?:weeks|months|years)\b`, 'i'),
  /\b(?:in|during|over) (?:the )?(?:past|last) (?:week|month|year)\b/i,
  /\bin (?:one|a single) (?:week|month|year)\b/i,
  // Multi-day cumulative windows ("over past three days", "in the last 3 days",
  // "over the past few days", "over past 72 hours", "in three days of strikes",
  // "Three Tankers Attacked in Two Days"). Require a same-clause cumulative
  // count or leading recap subject so background windows ("Russian drones hit
  // Kyiv after lull in attacks over past three days") and cross-clause future
  // counts ("Russia strikes Kyiv; NATO to deploy 200 troops in three days")
  // stay critical.
  new RegExp(String.raw`${NOT_AFTER_BACKGROUND}\b${TALLY_COUNT}\b${SAME_CLAUSE_SHORT}\b${TALLY_NOUN}\b${SAME_CLAUSE_GAP}\b${MULTI_DAY_WINDOW}\b`, 'i'),
  new RegExp(String.raw`${NOT_AFTER_BACKGROUND}\b${TALLY_VERB}\b${SAME_CLAUSE_SHORT}\b${TALLY_COUNT}\b${SAME_CLAUSE_GAP}\b${MULTI_DAY_WINDOW}\b`, 'i'),
  new RegExp(String.raw`${NOT_AFTER_BACKGROUND}\bdeath toll\b${SAME_CLAUSE_GAP}\b${MULTI_DAY_WINDOW}\b`, 'i'),
  new RegExp(String.raw`^\s*(?:[^:]{1,40}:\s*)?(?:(?:the\s+)?(?:past|last)\s+)?${MULTI_DAY}\s+days\s+of\s+${CAMPAIGN_MODIFIER}${CONFLICT_CAMPAIGN}\b${SAME_CLAUSE_GAP}${CASUALTY_TALLY}`, 'i'),
  new RegExp(String.raw`^\s*(?:[^:]{1,40}:\s*)?(?:in|during|over)\s+(?:the\s+)?(?:past|last)\s+${MULTI_DAY_SPAN}\s*,${SAME_CLAUSE_GAP}${CUMULATIVE_TALLY}`, 'i'),
  new RegExp(String.raw`\b${COUNT}\b.{0,40}\b(?:killed|martyred|dead|deaths|slain|died|wounded|injured|displaced|casualties|fatalities|missiles|drones|attacks|strikes|bombs|shells|rockets)\b.{0,80}\bthis (?:week|month|year)\b`, 'i'),
  new RegExp(String.raw`\b(?:kill(?:s|ed|ing)?|martyr(?:s|ed)?|wound(?:s|ed|ing)?|injur(?:es?|ed|ing)|displac(?:es?|ed|ing)|fir(?:es?|ed|ing)|launch(?:es|ed|ing)?|dropp?(?:s|ed|ing)?)\b.{0,40}\b${COUNT}\b.{0,80}\bthis (?:week|month|year)\b`, 'i'),
  new RegExp(String.raw`\b(?:death toll|number of martyrs|martyrs)\b.{0,40}\b(?:rises|rose|climbs|surges|reaches|hits|tops|passes|exceeds|surpasses|nears) (?:to )?${THOUSANDS}\b`, 'i'),
  new RegExp(String.raw`\b(?:outbreak|epidemic|cases|infections)\b.{0,40}\b(?:rises|rose|climbs|surges|reaches|hits|tops|passes|exceeds|surpasses) (?:to )?${THOUSANDS}\b`, 'i'),
  // Four-digit-plus cumulative casualty/displacement tolls over a whole war or
  // ceasefire window ("Almost 1,700 Palestinians, including 360 children,
  // killed during Gaza ceasefire"). Deliberately omits taken/abducted/missing
  // so mass prisoner or hostage releases ("Hamas releases 1,000 prisoners taken
  // during war") are never matched as running totals.
  new RegExp(String.raw`\b${THOUSANDS}\b.{0,60}\b(?:killed|martyred|dead|deaths|slain|died|wounded|injured|displaced|casualties|fatalities)\b.{0,40}\bduring\s+(?:the\s+)?(?:[\w'\u2019-]+\s+){0,3}(?:war|conflict|ceasefire|truce|offensive|campaign|siege|invasion)\b`, 'i'),
];

// Stop at the first ceasefire/truce token or clause/conflict boundary so a
// later ceasefire event ("1,700 killed during truce as ceasefire collapses",
// "1,700 killed during war as ceasefire announced") survives.
const CEASEFIRE_WINDOW_RE = /\b(?:during|since)\s+(?:the\s+)?(?:(?!(?:ceasefire|truce|war|conflict|offensive|campaign|siege|invasion|as|after|while|when|before|amid|with|and|but|or|despite)\b)[\w'\u2019-]+\s+){0,3}(?:ceasefire|truce)\b/gi;
const CEASEFIRE_MENTION_RE = /\b(?:ceasefire|truce)\b/i;

const NEW_EVENT = [
  /\b(?:as|after|amid|with) (?:a |an )?(?:new|fresh|latest|another)\b/i,
  /\b(?:first|second|third|fourth|fifth|\d+(?:st|nd|rd|th)|most|best|worst|deadliest|biggest|largest|heaviest|highest|record)\b/i,
  /\bas\b[^,.;]{0,40}\b(?:hit|struck|attacked|killed|sunk|downed)\b/i,
  // A single-event strike/attack subject (with optional locative before the verb:
  // "Israeli strike on Gaza school kills 17 at shelter rebuilt this year",
  // "Israeli shelling kills 17 at Gaza school rebuilt this year") or victims
  // attributed to one attack ("Israeli forces kill 17 in a single airstrike this week",
  // "17 killed in Israeli airstrike on school rebuilt in the past month") is a
  // discrete event, not a multi-week running total.
  new RegExp(String.raw`\b${SINGLE_ATTACK}\b(?:\s+(?:on|in|at|near|against|hitting|targeting)\b(?:\s+\S+){1,5})?\s+(?:kills?|wounds?|injures?|hits?|destroys?|leaves?)\b`, 'i'),
  new RegExp(String.raw`\b(?:killed|wounded|injured|martyred)\s+in\s+(?:a\s+single\s+|one\s+|an?\s+)?${ATTACK_MODIFIER}${SINGLE_ATTACK}\b`, 'i'),
  new RegExp(String.raw`\bin\s+(?:a\s+single|one|an?)\s+${ATTACK_MODIFIER}(?:${SINGLE_ATTACK}|bombardment)\b`, 'i'),
  new RegExp(String.raw`\bin\s+(?:overnight|daytime|single)\s+${ATTACK_MODIFIER}${SINGLE_ATTACK}\b`, 'i'),
  /\b(?:rebuilt|built|opened|reopened|renovated|restored|constructed|inaugurated|established|founded)\s+(?:in\s+the\s+(?:past|last)\s+|this\s+)(?:week|month|year)\b/i,
  /\b(?:death )?toll (?:from|in|after|of)\b(?: \S+){0,5}? (?:assault|attack|strike|bombing|blast|explosion|raid|massacre|shelling|earthquake|quake|floods?|fire|crash|storm|cyclone|hurricane|typhoon|landslide|collapse)\b/i,
  /\b(?:death )?toll from\b/i,
  new RegExp(String.raw`\b${SINGLE_DISASTER}\b(?:\s+(?:in|near|off|across|on)\b(?:\s+\S+){1,5})?\s+(?:kills?|killed|wounds?|wounded|injures?|injured|hits?|strikes?|destroys?|leaves?|left|claims?)\b`, 'i'),
  new RegExp(String.raw`\b(?:killed|dead|deaths|wounded|injured|displaced|fatalities|casualties)\s+(?:in|by|from|after)\s+(?:a\s+|an\s+|the\s+)?(?:[A-Za-z0-9.'-]+\s+){0,3}${SINGLE_DISASTER}\b`, 'i'),
  new RegExp(
    String.raw`\b(?:releases?|frees|swaps?|exchanges?)\s+(?:\S+\s+){0,4}?(?:prisoners?|hostages?|captives?|detainees?)\b|\b(?:free|released|freed|swapped|exchanged)\s+${RELEASE_QUANTIFIER}\b.{0,30}\b(?:prisoners?|hostages?|captives?|detainees?)\b|\b(?:prisoners?|hostages?|captives?|detainees?)\s+(?:are\s+|were\s+|have\s+been\s+)?(?:released|freed|swapped|exchanged)\b|\b(?:prisoner|hostage|captive|detainee)\s+(?:swap|exchange|release)\b`,
    'i',
  ),
  /\b(?:coup|nuclear|pandemic|invades|invaded|declares|declared|closes|closed|agree|agrees|agreed|signs|signed)\b/i,
];

export function isRunningTally(title) {
  if (typeof title !== 'string') return false;
  const text = title.slice(0, MAX_TITLE_CHARS);
  if (!RUNNING_TOTAL.some((re) => re.test(text))) return false;
  if (NEW_EVENT.some((re) => re.test(text))) return false;
  // Blank only the cumulative time-window phrase ("during Gaza ceasefire",
  // "during truce") so a separate ceasefire event in the same headline
  // ("Gaza ceasefire extended after 1,700 killed during truce") still exempts it.
  if (CEASEFIRE_MENTION_RE.test(text.replace(CEASEFIRE_WINDOW_RE, ' '))) return false;
  return true;
}
