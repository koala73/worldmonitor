import { classifyEphemeralLiveCoverage } from './ephemeral-live-classifier.js';

/**
 * Headlines that wrap non-breaking formats — recaps, roundups, coverage indexes,
 * video clips, raw URL-slug archive pages, opinion/analysis labels, ephemeral live
 * programming, historical retrospectives, or a toll update under ten — are not
 * new breaking events,
 * so they never page realtime subscribers as critical.
 *
 * Lives in `shared/` because both the AIS relay (`Dockerfile.relay` copies
 * `shared/`) and the browser breaking-news banner import it.
 *
 * The callers do different things with a match, so size a new rule on each:
 * the relay (`publishAlert`) and the browser banner alert a critical headline
 * as high, and the digest (`list-feed-digest.ts`) leaves the headline out of
 * the alert pool, so a copy that is not on the dashboard is never classified.
 */
const MAX_TITLE_CHARS = 300;

const RECAP_OR_BRIEF_PREFIX_RE =
  /^\s*(?:(?:morning|afternoon|evening|midday|daily|weekly|weekend|nightly)[\s_\-\u2013\u2014]+(?:recap|brief(?:ing)?|roundup|digest|wrap(?:-?up)?|bulletin)|(?:news\s+)?(?:recap|roundup|wrap(?:-?up)?))\s*[:|\u2013\u2014-]/i;

// Periodic bulletin/roundup slot appended after a separator ("Deadly strikes on
// Ukraine as NATO meets | Morning News Bulletin 3 December 2026 - SBS").
const RECAP_OR_BRIEF_SUFFIX_RE =
  /(?:\||\s+[\u2013\u2014-])\s*(?:(?:morning|afternoon|evening|midday|daily|weekly|weekend|nightly)[\s_\-\u2013\u2014]+(?:news[\s_\-\u2013\u2014]+)?(?:recap|brief(?:ing)?|roundup|digest|wrap(?:-?up)?|bulletin)|news[\s_\-\u2013\u2014]+(?:recap|roundup|bulletin|digest))\b/i;

// An index or summary of coverage already published ("Catch up on the AP's
// coverage of the US airstrikes on Cuba", "What we know so far about US strikes
// on Cuba", "... - as it happened"). Only the wrapper forms are matched: an
// event with a trailing label ("US launches strike on Cuba: What we know") can
// be the first report, so it stays with the classifier.
const COVERAGE_INDEX_RE = [
  /^\s*catch up (?:on|with)\b/i,
  /^\s*(?:here['’]s\s+)?(?:everything|what)\s+(?:we|to|you need to)\s+know\s+(?:so far\s+)?(?:about|on)\b/i,
  /\s[\u2013\u2014-]\s*as it happened\b/i,
];

const VIDEO_WRAPPER_RE = [
  /^\s*(?:watch|video)\s*[:|\u2013\u2014-]/i,
  /^\s*(?:video|footage|clip|photos?|pictures?)\s+(?:shows?|captures?|emerges?|surfaces?)\b/i,
  // Viral clip wrappers ("Moment missile hits central Kyiv", "Moment after
  // missile hits Kyiv", "The moment blast rocks port") circulate hours after
  // the event and are never wire alerts. Exclude prepositional idioms ("Moment
  // of truth: Russia invades Moldova").
  /^\s*(?:the\s+)?moment\s+(?!(?:of|for|to|in|before)\b)/i,
];

// WordPress tag/category archives ("... Archives - TV ONE USA") and literal
// lowercase hyphenated URL slugs leaked into RSS titles.
const ARCHIVE_OR_SLUG_RE = [
  /\bArchives\s*[-\u2013\u2014|]\s*[^-\u2013\u2014|]{1,60}$/,
  /(?:^|\s)[a-z0-9]{2,}(?:-[a-z0-9]{2,}){4,}(?:\s|$)/,
];

// Mirrors STRONG_HEADLINE_PREFIX_RE and STRONG_URL_SEGMENTS in
// server/_shared/opinion-classifier.js (which is outside the relay image).
const OPINION_PREFIX_RE =
  /^\s*(?:opinion|analysis|commentary|op-?ed|editorial|perspective|viewpoint|explainer|fact\s*check)\s*[:|\u2013\u2014]/i;

const OPINION_URL_SEGMENTS = [
  '/opinion/',
  '/opinions/',
  '/views/',
  '/commentary/',
  '/editorial/',
  '/editorials/',
  '/op-ed/',
  '/op-eds/',
  '/columnists/',
  '/columnist/',
  '/columns/',
];

// Mirrors the title-level retrospective markers in
// server/worldmonitor/news/v1/_classifier.ts (hasHistoricalMarker), but only
// flags explicit retrospective framing. Editorial slot prefixes ("Throwback:",
// "On this day in 1986") are unconditional; commemorative and temporal phrases
// ("Remembering...", "10 years after...", "Nth anniversary of...") yield to
// LIVE_EVENT_CONTEXT_RE so a live attack wrapped in commemorative framing is
// never suppressed. Bare "on [war] anniversary" is not matched at all.
const HISTORICAL_ALWAYS_RE = [
  /^\s*(?:science history|throwback|flashback|in memoriam|retrospective)\s*:/i,
  /^\s*(?:[A-Z][\w'&-]*\s+){1,4}(?:[Tt]hrowback|[Ff]lashback)(?:\s+[A-Za-z]+)?\s*:/,
  /^\s*on this day in\s+(?:19|20)\d{2}\b/i,
  /^\s*this day in history\b/i,
];

const HISTORICAL_CONTEXTUAL_RE = [
  /^\s*(?:the\s+)?(?:\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth|tenth|twentieth|25th|50th)\s+anniversary\s+of\b/i,
  /^\s*\d+\s+(?:years?|decades?)\s+(?:after|later)\b/i,
  /^\s*(?:remembering|commemorating)\b/i,
  /\b(?:in memoriam|retrospective)\b/i,
  /\b(?:remembering|commemorating)\s+(?:the\s+)?(?:victims?|dead|fallen|lost|lives|heroes|martyrs)\b/i,
  /\b\d+\s+(?:years?|decades?)\s+ago\b/i,
  /\b(?:marks?|marking|marked|commemorat(?:e|es|ed|ing)|observ(?:e|es|ed|ing)|reflect(?:s|ing)?\s+on)\s+(?:the\s+)?(?:\d+(?:st|nd|rd|th)\s+)?anniversary\b/i,
];

// Present-tense / active-participle breaking verbs only — past-tense verbs
// ("Remembering the victims killed in the 2005 London bombings") describe the
// historical event itself and must not override retrospective framing.
const LIVE_EVENT_CONTEXT_RE =
  /\b(?:kills?|killing|wounds?|wounding|injures?|injuring|fires?|firing|launch(?:es|ing)?|hits?|hitting|seizes?|seizing|closes?|closing|shells?|shelling|bombards?|bombarding|pounds?|pounding|destroys?|destroying|storms?|storming|invades?|invading|ceasefire|coup)\b/i;

// Analytical / rhetorical questions ("Hormuz turns into war zone... Is America
// losing its grip on the strait?", "Explosions on two tankers—is the Strait of
// Hormuz becoming increasingly dangerous? - The Business Standard") are not
// breaking event reports. Strip only a confirmed trailing publisher credit or
// format tag (exact publisher match, bare host/URL, standalone format tag, or
// Title-Case outlet masthead with no clause punctuation or event verbs) so an
// event clause after a dash ("Can the ceasefire hold? - Iran attacks US base
// today", "Will Iran retaliate? - US bombs Fordow, AP") is never discarded.
const TRAILING_CREDIT_RE = /\s+[-\u2013\u2014|]\s+([^-\u2013\u2014|]{1,60})$/;
const QUESTION_END_RE = /\?["'\u201d\u2019)\]]*$/;
const BARE_HOST_OR_URL_RE = /^(?:https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}(?:\/\S*)?$/i;
const FORMAT_TAG_RE = /^(?:video|opinion|analysis|explainer|podcast|watch|editorial|commentary|live)$/i;
const CREDIT_CONNECTOR_WORDS = new Set(['of', 'the', 'and', 'for', 'in', 'on', 'at', 'to', 'by', 'de', 'la', 'le', 'el', 'al', 'di', '&']);
const OUTLET_NAME_WORD_RE =
  /\b(?:post|times|news|journal|herald|tribune|guardian|telegraph|gazette|press|reuters|bloomberg|jazeera|bbc|cnn|cnbc|nbc|cbs|abc|npr|pbs|sbs|afp|ap|dw|tv|television|radio|daily|weekly|observer|independent|monitor|chronicle|express|mail|standard|insider|magazine|media|network|wire|agency|today|online)\b/i;
const EVENT_CLAUSE_VERB_RE =
  /\b(?:attacks?|attacked|attacking|bombs?|bombed|bombing|strikes?|striking|struck|kills?|killed|killing|hits?|hitting|sinks?|sank|sunk|fires?|fired|firing|launches?|launched|launching|seizes?|seized|seizing|closes?|closed|closing|invades?|invaded|invading|destroys?|destroyed|destroying|shells?|shelled|shelling|pounds?|pounded|pounding|storms?|stormed|storming|blasts?|shoots?|shot|downs?|downed|targets?|targeted|raids?|halts?|blocks?|retaliates?|warns?|vows?)\b/i;

// A toll update under ten ("Death toll in Israel strike on tents sheltering
// Gaza displaced people rises to two") is a follow-up on a strike that was
// already reported. The classify prompt asks for high on a follow-up, and the
// model sometimes answers critical. The repeat check skips an updated figure
// only when the first report was alerted, so an update on a strike that never
// alerted paged everyone (#12375). Only a headline that opens with the toll
// and ends its claim at the count is matched: before the toll only a format
// label ("Update:"), no new attack named in it ("from new strike on ..."),
// and after the count only a place, injury counts, an attribution and the
// outlet. Ten or more, a count
// that starts a larger number ("9,000", "two dozen") and any other tail
// ("rises to nine as second wave of drones hits port", "rises to two as
// ceasefire collapses") are left to the classifier: a missed cap costs one
// extra alert, a wrong cap silently drops a critical one. isRunningTally
// leaves a single-attack toll alone at any count, because it has no threshold
// and a toll of 11 can be the alert; this rule takes only the counts under
// ten. The strike's own report ("Israeli strike kills two in Gaza tents") is
// not a toll update and is not matched.
const TOLL_HEAD_RE =
  /^\s*["'“‘[(]*(?:(?:update[sd]?|breaking|latest|developing|just in)\s*:\s+)?((?:[\p{L}’'-]+\s+){0,3})toll\b/iu;
const TOLL_FIGURE_RE =
  /\b(?:(?:rises|rose|climbs|climbed|jumps|jumped|increases|increased|grows|grew)\s+to|reaches|reached)\s+/i;
const TOLL_SMALL_COUNT_RE =
  /^(?:[1-9]|one|two|three|four|five|six|seven|eight|nine)\b(?![\d-]|[,.]\d|\s+(?:dozen|hundred|thousand|million)\b)/i;
const TOLL_MAX_SUBJECT_CHARS = 140;
const TOLL_NEW_EVENT_RE = /;|\b(?:new|fresh|another|second|third|latest|again)\b/i;
const TOLL_SPEAKER_RE = /^[\p{Lu}][\p{L}.'’]*$/u;
const TOLL_PLACE_RE = /^\s+(?:in|at|near)\s+[\p{Lu}][\p{L}.'’-]*(?:\s+[\p{Lu}][\p{L}.'’-]*){0,2}(?=\s*(?:,|$))/u;
const TOLL_INJURY_RE =
  /^(?:with\s+|and\s+)?(?:\d{1,4}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|several|dozens)\s+(?:others?\s+|more\s+)?(?:injured|wounded|hurt|missing)$/i;
// A role, with only names and known modifiers before it ("Gaza health
// ministry says", "local official"), or a name that says it. Any other word
// before the role can be a statement ("gunmen kidnap governor").
const TOLL_ATTRIBUTION_RE =
  /^(?:(?:says?\s+)?(?:(?:[\p{Lu}][\p{L}.'’-]*|local|regional|military|health|emergency|city|state|civil|defen[cs]e|interior|foreign|rescue|youth|senior|government|medical)\s+){0,3}(?:officials?|governor|mayor|ministry|minister|police|authorities|army|military|medics|rescuers|group|agency|service|spokes(?:man|woman|person)|sources?|media|president|administration|council|prosecutors?|hospital|doctors?)(?:\s+(?:says?|said))?|[\p{Lu}][\p{L}.'’-]*(?:\s+[\p{Lu}][\p{L}.'’-]*){0,2}\s+(?:says?|said))$/u;
// The toll's subject names one incident. A comma or a joining word after its
// opening preposition starts a second claim ("... as Russia invades Moldova rises to
// two", "... amid ceasefire collapse rises to two").
const TOLL_SUBJECT_LEAD_RE = /^\s*(?:after|following)\s+/i;
const TOLL_SUBJECT_CLAUSE_RE =
  /,|\b(?:as|while|when|but|that|which|who|amid|amidst|during|following|after|before|since|despite|and|with)\b/i;
const TOLL_SUBJECT_COUNT_RE =
  /\d|\b(?:tolls?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozens?|scores|hundreds?|thousands?)\b/i;

function isTollFollowUpTail(tail, publisher) {
  let rest = tail;
  const credit = TRAILING_CREDIT_RE.exec(rest);
  if (credit) {
    const name = credit[1].trim();
    if (!isConfirmedPublisherCredit(name, publisher) && !TOLL_SPEAKER_RE.test(name)) return false;
    rest = rest.slice(0, credit.index);
  }
  if (TOLL_NEW_EVENT_RE.test(rest) || EVENT_CLAUSE_VERB_RE.test(rest) || LIVE_EVENT_CONTEXT_RE.test(rest)) return false;
  if (credit && LIVE_EVENT_CONTEXT_RE.test(credit[1])) return false;
  rest = rest.replace(TOLL_PLACE_RE, '');
  if (rest.trim() && !/^\s*,/.test(rest)) return false;
  return rest.split(',').map((part) => part.trim()).filter(Boolean)
    .every((part) => TOLL_INJURY_RE.test(part) || TOLL_ATTRIBUTION_RE.test(part));
}

function isSmallTollUpdate(text, publisher) {
  const head = TOLL_HEAD_RE.exec(text);
  if (!head || TOLL_NEW_EVENT_RE.test(head[1])) return false;
  const rest = text.slice(head[0].length);
  // The opening toll's own figure: a later, smaller one ("rises to 12, injury
  // toll climbs to nine") does not decide.
  const figure = TOLL_FIGURE_RE.exec(rest);
  if (!figure || figure.index > TOLL_MAX_SUBJECT_CHARS) return false;
  const subject = rest.slice(0, figure.index);
  // A count before the figure is the toll itself ("at 12 as injury toll climbs
  // to nine").
  if (/[;:]/.test(subject) || TOLL_NEW_EVENT_RE.test(subject) || TOLL_SUBJECT_COUNT_RE.test(subject)) return false;
  if (TOLL_SUBJECT_CLAUSE_RE.test(subject.replace(TOLL_SUBJECT_LEAD_RE, ''))) return false;
  const after = rest.slice(figure.index + figure[0].length);
  const count = TOLL_SMALL_COUNT_RE.exec(after);
  return Boolean(count) && isTollFollowUpTail(after.slice(count[0].length), publisher);
}

function normalizeCredit(value) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : '';
}

function isTitleCaseOutletName(rawTail) {
  if (/[,;:]/.test(rawTail)) return false;
  const words = rawTail.trim().split(/\s+/);
  if (words.length === 0 || words.length > 4) return false;
  return words.every((word) => {
    if (CREDIT_CONNECTOR_WORDS.has(word.toLowerCase())) return true;
    return /^[A-Z0-9\p{Lu}]/u.test(word);
  });
}

function matchesPublisherCandidate(normalizedTail, publisher) {
  if (Array.isArray(publisher)) {
    return publisher.some((candidate) => matchesPublisherCandidate(normalizedTail, candidate));
  }
  const normalizedPublisher = normalizeCredit(publisher);
  return Boolean(normalizedPublisher) && normalizedTail === normalizedPublisher;
}

function isConfirmedPublisherCredit(tail, publisher) {
  const trimmed = typeof tail === 'string' ? tail.trim().replace(/\s+/g, ' ') : '';
  const normalizedTail = normalizeCredit(trimmed);
  if (!normalizedTail) return false;
  if (matchesPublisherCandidate(normalizedTail, publisher)) return true;
  if (BARE_HOST_OR_URL_RE.test(trimmed) || FORMAT_TAG_RE.test(trimmed)) return true;
  return isTitleCaseOutletName(trimmed)
    && !LIVE_EVENT_CONTEXT_RE.test(normalizedTail)
    && !EVENT_CLAUSE_VERB_RE.test(normalizedTail)
    && OUTLET_NAME_WORD_RE.test(normalizedTail);
}

export function withoutPublisherCredit(text, publisher) {
  const body = text.trim();
  // Keep the credit scan bounded even for untruncated feed titles.
  const start = Math.max(0, body.length - MAX_TITLE_CHARS);
  const credit = TRAILING_CREDIT_RE.exec(body.slice(start));
  if (credit && isConfirmedPublisherCredit(credit[1], publisher)) {
    return body.slice(0, start + credit.index).trim() || body;
  }
  return body;
}

function hasOpinionUrlSegment(link) {
  if (typeof link !== 'string' || link.length === 0) return false;
  try {
    const pathname = new URL(link).pathname.toLowerCase();
    return OPINION_URL_SEGMENTS.some((seg) => pathname.includes(seg));
  } catch {
    return false;
  }
}

// Daily retail bullion/fuel rate-sheet boilerplate ("Silver Rate Today in
// Koderma (02 Jan 2027) - Kotak Neo", "Gold price today in Mumbai hits Rs 90,000")
// is never a breaking event and otherwise crowds out commodity alert-pool slots.
// Keep rate-sheet prefixes that carry an explicit crisis/event clause ("after
// port strike", "amid refinery blast") without treating price verbs like "hits"
// as live events.
const RETAIL_RATE_SHEET_RE =
  /^\s*(?:(?:22k|24k)\s+)?(?:gold|silver|platinum|palladium|petrol|diesel)\s+(?:rate|price)s?\s+today\s+in\b/i;
const RETAIL_RATE_SHEET_EVENT_RE =
  /\b(?:strikes?|attacks?|bombs?|bombings?|missiles?|drones?|blasts?|explosions?|protests?|riots?|clashes?|war|invasion|coup|sanctions?|embargo|blockade|shutdown|closure|kills?|killing|wounds?|wounding|injures?|injuring)\b/i;

// Explicit editorial framing only. Anniversary coverage can include a new attack.
export function hasRetrospectivePrefix(title) {
  return typeof title === 'string' && HISTORICAL_ALWAYS_RE.some((re) => re.test(title.slice(0, MAX_TITLE_CHARS)));
}

export function isNonEventAlertHeadline(title, link, publisher) {
  if (typeof title !== 'string') return false;
  const text = title.slice(0, MAX_TITLE_CHARS);
  if (!text.trim()) return false;

  if (classifyEphemeralLiveCoverage({ title: text })) return true;
  if (RECAP_OR_BRIEF_PREFIX_RE.test(text)) return true;
  if (RECAP_OR_BRIEF_SUFFIX_RE.test(text)) return true;
  if (VIDEO_WRAPPER_RE.some((re) => re.test(text))) return true;
  if (COVERAGE_INDEX_RE.some((re) => re.test(text))) return true;
  if (ARCHIVE_OR_SLUG_RE.some((re) => re.test(text))) return true;
  if (OPINION_PREFIX_RE.test(text)) return true;
  if (QUESTION_END_RE.test(withoutPublisherCredit(text, publisher))) return true;
  if (hasRetrospectivePrefix(text)) return true;
  if (HISTORICAL_CONTEXTUAL_RE.some((re) => re.test(text)) && !LIVE_EVENT_CONTEXT_RE.test(text)) return true;
  if (RETAIL_RATE_SHEET_RE.test(text) && !RETAIL_RATE_SHEET_EVENT_RE.test(text)) return true;
  if (hasOpinionUrlSegment(link)) return true;
  // The toll rule reads the whole claim, so it skips a title it cannot see the end of.
  if (title.length <= MAX_TITLE_CHARS && isSmallTollUpdate(text, publisher)) return true;

  return false;
}
