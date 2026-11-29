import { classifyEphemeralLiveCoverage } from './ephemeral-live-classifier.js';

/**
 * Headlines that wrap non-breaking formats — recaps, roundups, video clips,
 * raw URL-slug archive pages, opinion/analysis labels, ephemeral live
 * programming, or historical retrospectives — are not new breaking events,
 * so they never page realtime subscribers as critical.
 *
 * Lives in `shared/` because both the AIS relay (`Dockerfile.relay` copies
 * `shared/`) and the browser breaking-news banner import it.
 */
const MAX_TITLE_CHARS = 300;

const RECAP_OR_BRIEF_PREFIX_RE =
  /^\s*(?:(?:morning|afternoon|evening|midday|daily|weekly|weekend|nightly)[\s_\-\u2013\u2014]+(?:recap|brief(?:ing)?|roundup|digest|wrap(?:-?up)?|bulletin)|(?:news\s+)?(?:recap|roundup|wrap(?:-?up)?))\s*[:|\u2013\u2014-]/i;

const VIDEO_WRAPPER_RE = [
  /^\s*(?:watch|video)\s*[:|\u2013\u2014-]/i,
  /^\s*(?:video|footage|clip|photos?|pictures?)\s+(?:shows?|captures?|emerges?|surfaces?)\b/i,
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

function hasOpinionUrlSegment(link) {
  if (typeof link !== 'string' || link.length === 0) return false;
  try {
    const pathname = new URL(link).pathname.toLowerCase();
    return OPINION_URL_SEGMENTS.some((seg) => pathname.includes(seg));
  } catch {
    return false;
  }
}

export function isNonEventAlertHeadline(title, link) {
  if (typeof title !== 'string') return false;
  const text = title.slice(0, MAX_TITLE_CHARS);
  if (!text.trim()) return false;

  if (classifyEphemeralLiveCoverage({ title: text })) return true;
  if (RECAP_OR_BRIEF_PREFIX_RE.test(text)) return true;
  if (VIDEO_WRAPPER_RE.some((re) => re.test(text))) return true;
  if (ARCHIVE_OR_SLUG_RE.some((re) => re.test(text))) return true;
  if (OPINION_PREFIX_RE.test(text)) return true;
  if (HISTORICAL_ALWAYS_RE.some((re) => re.test(text))) return true;
  if (HISTORICAL_CONTEXTUAL_RE.some((re) => re.test(text)) && !LIVE_EVENT_CONTEXT_RE.test(text)) return true;
  if (hasOpinionUrlSegment(link)) return true;

  return false;
}
