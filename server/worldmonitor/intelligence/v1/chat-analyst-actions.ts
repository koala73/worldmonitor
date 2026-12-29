/**
 * Intent detection for chat analyst action events.
 * Exported for unit testing; consumed by api/chat-analyst.ts.
 *
 * Security invariant (#3724):
 *   Every action emitted here is derived strictly from the authenticated user's
 *   own `query` text, never from untrusted feed content inside LIVE_CONTEXT_OPEN
 *   and never from model output. Feed headlines containing imperative phrases
 *   cannot trigger dashboard navigation, panel mutations, settings changes, or
 *   billing flows.
 */

import { parseAgentBusAction, type AgentBusAction } from '../../../../shared/agent-bus-actions';
import { MAX_LAYER_ACTION_TARGETS, type DashboardSettingsSection } from '../../../../shared/agent-bus-contract';
import {
  lookupCountry,
  lookupLayer,
  lookupPanel,
  normalizePhrase,
  type CountryName,
  type LayerName,
  type PanelName,
} from './chat-analyst-vocabulary';
import { isAlertSetupRequest } from './chat-analyst-product-help';

export { ANALYST_PANEL_INTENTS } from './chat-analyst-vocabulary';

// Matches compound visual keywords to avoid false-positives on bare nouns
// (e.g. "UN Charter", "GDP", "chart a course", or "add panel to my dashboard").
export const VISUAL_INTENT_RE =
  /\b(chart(\s+\w+)?\s+(prices?|data|rates?|trends?|performance|comparison|history)|graph(\s+\w+)?\s+(prices?|data|rates?|trends?|performance)|plot(\s+\w+)?\s+(prices?|data|rates?|trends?|performance)|visuali[sz]e|(show|give|get|make|build|create)\s+(me\s+)?(a\s+)?(custom\s+)?(chart|graph|plot|dashboard|trend|visualization)|price\s+chart|compare\s+(prices?|rates?|data|performance)|candlestick)\b/i;

// Analytical questions frequently contain "show" / "open" / "focus" alongside
// domain nouns ("What do prediction markets show for Iran?", "Show me how
// European markets reacted to rate cuts", "How does an open conflict affect
// markets?"). Require imperative UI phrasing directly targeting the panel.
const ANALYTICAL_SHOW_CLAUSE_RE =
  /\bshow\s+(?:me\s+)?(?:how|why|what|whether|if|which|when|where)\b|\b(?:how\s+to|where\s+(?:do|can)\s+i)\b/i;

const INTERROGATIVE_ANALYTICS_RE =
  /^\s*(?:what|why|how|when|where|who|which|is|are|was|were|do|does|did|can|will|would|could|should|explain|summari[sz]e|analy[sz]e|assess|evaluate|describe|discuss)\b/i;

const POLITE_COMMAND_PREFIX_RE =
  /^\s*(?:can|could|would|will)\s+(?:you|we)\s+(?:please\s+)?(?:open|show|pull\s+up|bring\s+up|go\s+to|switch\s+(?:to|on)|focus|add|enable|turn\s+on|activate|restore|pan|zoom|fly|move|center|pin|save|chart|graph|plot|visuali[sz]e|compare)\b/i;

// "Hey, can you…", "OK, open…" — conversational openers carry no intent.
const LEADING_INTERJECTION_RE = /^\s*(?:(?:hey|hi|ok(?:ay)?|so|alright)\b[\s,!.]*)+/i;

const FOLLOW_UP_QUESTION_RE = /\b(?:what|why|how|when|where|who|which)\b/i;
const UI_TARGET_RE = /\b(?:panels?|map|globe|settings?|preferences?)\b|\binv[_-][a-z0-9]/i;

function stripLeadingInterjection(query: string): string {
  return query.replace(LEADING_INTERJECTION_RE, '');
}

const DIRECT_COMMAND_PREFIX_RE =
  /^\s*(?:please\s+)?(?:(?:open|pull\s+up|bring\s+up|go\s+to|switch\s+to|add|enable|turn\s+on|switch\s+on|activate|restore|pin|save)\s+(?:the\s+|my\s+|a\s+|this\s+|notification|account|billing|subscription|alert|digest|display|theme|panel|panels|news|sources?|map|ai|analyst|api|mcp|sync|settings?|preferences?|(?:investigation\s+)?inv[_-])|(?:zoom|pan|fly|center|move|focus)\s+(?:the\s+|my\s+|in|out|to|on)\b|show(?:\s+(?:me|us))?\s+(?:the\s+|my\s+)?(?:(?:map|globe|settings?|preferences?)\b|(?:investigation\s+)?inv[_-]))/i;

function isAnalyticalQuestion(rawQuery: string): boolean {
  const query = stripLeadingInterjection(rawQuery);
  // Check explanatory/how-to clauses BEFORE polite command prefixes so
  // "Can you show me how to open notification settings?" explains how rather
  // than popping Settings over the conversation.
  if (ANALYTICAL_SHOW_CLAUSE_RE.test(query)) return true;
  if (POLITE_COMMAND_PREFIX_RE.test(query)) return false;
  // A message that opens with a command stays a command, even when a question
  // follows it, if it names a UI target ("Zoom the map to Europe — what are the
  // hotspots?"). Without one, "Focus on markets: how did they react?" is analysis.
  if (
    DIRECT_COMMAND_PREFIX_RE.test(query)
    && (!FOLLOW_UP_QUESTION_RE.test(query) || UI_TARGET_RE.test(query))
  ) {
    return false;
  }
  if (INTERROGATIVE_ANALYTICS_RE.test(query)) return true;
  return /\?\s*$/.test(query);
}

// A dashboard command opens its sentence with a verb, after an optional polite
// lead ("Can you …", "I'd like to …", "Let's …").
const COMMAND_LEAD_SOURCE =
  '(?:(?:please|just|also|now|then|and|so)\\s+)*'
  + '(?:(?:can|could|would|will)\\s+(?:you|we)\\s+(?:please\\s+)?|(?:i\\s+(?:want|would\\s+like)|i[\'’]d\\s+like)\\s+(?:you\\s+)?to\\s+|let(?:[\'’]s|s)\\s+)?'
  + '(?:(?:please|just)\\s+)?';

const OPEN_PANEL_VERB_SOURCE =
  '(?:open(?:\\s+up)?|pull\\s+up|bring\\s+up|go\\s+to|switch\\s+to|jump\\s+to|navigate\\s+to|take\\s+me\\s+to|show(?:\\s+(?:me|us))?|display)';
// "Focus on" is mostly analysis ("Focus on markets: how did they react?"), so
// it opens a panel only when the word "panel" follows the name.
const FOCUS_PANEL_VERB_SOURCE = 'focus\\s+on';
const ENABLE_PANEL_VERB_SOURCE = '(?:add|enable|turn\\s+on|switch\\s+on|activate|restore)';
const MAP_MOVE_VERB_SOURCE = '(?:zoom|pan|fly|cent(?:er|re))';
const LAYER_ON_VERB_SOURCE = '(?:show(?:\\s+(?:me|us))?|display|turn\\s+on|switch\\s+on|enable|add|activate)';
const LAYER_OFF_VERB_SOURCE = '(?:hide|turn\\s+off|switch\\s+off|disable|remove|deactivate)';

const COMMAND_VERB_SOURCE =
  `(?:${OPEN_PANEL_VERB_SOURCE}|${FOCUS_PANEL_VERB_SOURCE}|${ENABLE_PANEL_VERB_SOURCE}|${MAP_MOVE_VERB_SOURCE}|${LAYER_OFF_VERB_SOURCE}|move|focus|pin|save)`;
const COMMAND_START_RE = new RegExp(`^\\s*${COMMAND_LEAD_SOURCE}${COMMAND_VERB_SOURCE}\\b`, 'i');
// A map verb opens a command when a direction or the map follows it ("zoom to
// Ukraine", "pan the map", "pan left"), not a noun ("Zoom shares fell").
const MAP_MOVE_FOLLOWER_SOURCE =
  '(?:the|my|in|out|back|over|across|around|away|to|towards?|on|onto|into|there|here|left|right|up|down|north|south|east|west|way|further|farther|closer|slightly|a\\s+(?:bit|little))';
const MAP_MOVE_START_RE = new RegExp(
  `^\\s*${COMMAND_LEAD_SOURCE}${MAP_MOVE_VERB_SOURCE}(?:\\s+${MAP_MOVE_FOLLOWER_SOURCE}\\b|[\\s.!?]*$)`,
  'i',
);

// Where a second command may begin: "…, then zoom", "… and open", "…; hide",
// "… — pan", "…, turn on".
const CHAIN_POINT_RE = new RegExp(
  `(?:\\s*[;—–]\\s*|\\s+-\\s+|\\s*,\\s*(?:and\\s+)?then\\s+|,?\\s+and(?:\\s+then)?\\s+|\\s+then\\s+|\\s*,\\s*)(?=${COMMAND_LEAD_SOURCE}${COMMAND_VERB_SOURCE}\\b)`,
  'gi',
);

const PANEL_CLAUSE_RE = new RegExp(
  `^\\s*${COMMAND_LEAD_SOURCE}(?<verb>${OPEN_PANEL_VERB_SOURCE}|${FOCUS_PANEL_VERB_SOURCE}|${ENABLE_PANEL_VERB_SOURCE})\\s+(?<object>\\S.*)$`,
  'is',
);
const ENABLE_PANEL_VERB_RE = new RegExp(`^${ENABLE_PANEL_VERB_SOURCE}$`, 'i');
const FOCUS_PANEL_VERB_RE = new RegExp(`^${FOCUS_PANEL_VERB_SOURCE}$`, 'i');

const TRAILING_FILLER_RE = /(?:[\s.,;:?!]|\b(?:please|now|for\s+me)\b)+$/i;
const DASHBOARD_TAIL_RE =
  /\s+(?:back\s+)?(?:to|on|onto|in|into)\s+(?:my|the|our)\s+(?:dashboard|screen|workspace|layout)$|\s+back$/i;
// "the Forecasts panel, the CII panel etc." names Forecasts. The word "panel"
// marks the end of the name, so text after it may continue the sentence.
const PANEL_NOUN_RE =
  /^(?<name>.+?)\s+panels?(?=$|\s*[,;:.!?—–(]|\s+(?:and|then|to|on|onto|in|into|for|please|now|so|with|back)\b)/i;
const LEADING_DETERMINER_RE = /^(?:the|my|our|a|an|this)\s+/i;
// A request for analysis that follows a command: "…, then tell me", "… and
// explain".
const ANALYSIS_REQUEST_SOURCE =
  '(?:\\s*,\\s*(?:and\\s+)?then|\\s+and\\s+then|\\s+then|\\s+and)\\s+(?:(?:tell|give|show|brief|walk)\\s+(?:me|us)|summari[sz]e|explain|analy[sz]e|compare|describe)\\b';
const ANALYSIS_REQUEST_RE = new RegExp(ANALYSIS_REQUEST_SOURCE, 'i');
// A request may follow a bare name: "Open Markets, then tell me what moved".
// Any other tail keeps the whole object as the name.
const REQUEST_AFTER_NAME_RE = new RegExp(`^(?<name>.+?)${ANALYSIS_REQUEST_SOURCE}`, 'i');
const SHOW_VERB_RE = /^(?:show|display)\b/i;

interface PanelCommand {
  kind: 'open' | 'enable';
  panel: PanelName;
  /** One word names the panel and the command does not call it a panel. */
  oneBareWord: boolean;
}

function lookupWithDeterminer(phrase: string): PanelName | undefined {
  const bare = phrase.replace(LEADING_DETERMINER_RE, '');
  return lookupPanel(phrase) ?? (bare !== phrase ? lookupPanel(bare) : undefined);
}

// Without the word "panel", the name must be the whole object of the verb, so
// "Open markets and free trade are under pressure" names nothing.
function parsePanelClause(clause: string): PanelCommand | null {
  const groups = PANEL_CLAUSE_RE.exec(clause)?.groups;
  if (!groups?.verb || !groups.object) return null;
  const verb = groups.verb.replace(/\s+/g, ' ');
  const object = groups.object.replace(TRAILING_FILLER_RE, '').replace(DASHBOARD_TAIL_RE, '');
  const named = PANEL_NOUN_RE.exec(object)?.groups?.name;
  if (!named && FOCUS_PANEL_VERB_RE.test(verb)) return null;
  const bare = lookupWithDeterminer(object) ? object : REQUEST_AFTER_NAME_RE.exec(object)?.groups?.name ?? object;
  // "Show Europe" and "Display the Middle East" could ask for the map or for
  // the panel, so they open neither.
  if (!named && SHOW_VERB_RE.test(verb) && isRegionName(bare.replace(LEADING_DETERMINER_RE, ''))) return null;
  const panel = named
    ? lookupWithDeterminer(`${named} panel`) ?? lookupWithDeterminer(named)
    : lookupWithDeterminer(bare);
  if (!panel) return null;
  return {
    kind: ENABLE_PANEL_VERB_RE.test(verb) ? 'enable' : 'open',
    panel,
    oneBareWord: !named && !normalizePhrase(lookupPanel(bare) ? bare : bare.replace(LEADING_DETERMINER_RE, '')).includes(' '),
  };
}

const QUESTION_SENTENCE_RE = /^\s*(?:what|why|how|when|where|who|which|is|are|was|were|do|does|did)\b|\?\s*$/i;

function isQuestionSentence(rawSentence: string): boolean {
  const sentence = stripLeadingInterjection(rawSentence);
  return !COMMAND_START_RE.test(sentence) && QUESTION_SENTENCE_RE.test(sentence);
}

// "Open markets. What do they mean for trade?" reads as analysis.
function hasQuestionSentence(query: string): boolean {
  return splitSentences(stripLeadingInterjection(query)).some(isQuestionSentence);
}

// The sentences a settings or investigation command can sit in. "Open the
// Markets panel. How do I open notification settings?" asks about Settings
// and opens only the panel.
function withoutQuestionSentences(query: string): string {
  return splitSentences(query).filter((sentence) => !isQuestionSentence(sentence)).join(' ');
}

const LAYER_CLAUSE_RE = new RegExp(
  `^\\s*${COMMAND_LEAD_SOURCE}(?:(?<on>${LAYER_ON_VERB_SOURCE})|${LAYER_OFF_VERB_SOURCE})\\s+(?<object>\\S.*)$`,
  'is',
);
// A layer command calls its target a layer or puts it on the map: "Turn on the
// Fires layer", "Show Fires on the map". "Turn on the Fires layer in Ukraine"
// asks for more than a layer switch, so it names nothing.
const MAP_PLACE_SOURCE = '(?:on|onto|to|from|off|in)\\s+(?:the\\s+|my\\s+)?(?:map|globe)';
const LAYER_OBJECT_RE = new RegExp(
  `^(?<list>.+?)(?:\\s+(?:layers?|overlays?)(?:\\s+${MAP_PLACE_SOURCE})?|\\s+${MAP_PLACE_SOURCE})$`,
  'is',
);
const LAYER_LIST_SEPARATOR_RE = /\s*,\s*(?:and\s+)?|\s+(?:and|&)\s+/i;
const LAYER_NOUN_TAIL_RE = /\s+(?:layers?|overlays?)$/i;

interface LayerCommand {
  on: boolean;
  layers: LayerName[];
  /** Where the layer names sit in the clause. */
  namesStart: number;
  namesEnd: number;
}

// Every item of the list must be a layer label, so "Turn on the Fires and
// Ukraine layers" switches nothing.
function namedLayers(object: string): { list: string; layers: LayerName[] } | null {
  const list = LAYER_OBJECT_RE.exec(object)?.groups?.list;
  if (!list) return null;
  const layers: LayerName[] = [];
  for (const item of list.split(LAYER_LIST_SEPARATOR_RE)) {
    const layer = lookupLayer(item.replace(LEADING_DETERMINER_RE, '').replace(LAYER_NOUN_TAIL_RE, ''));
    if (!layer) return null;
    layers.push(layer);
  }
  return { list, layers };
}

function parseLayerClause(clause: string): LayerCommand | null {
  const groups = LAYER_CLAUSE_RE.exec(clause)?.groups;
  if (!groups?.object) return null;
  const object = groups.object.replace(TRAILING_FILLER_RE, '');
  // A request for analysis may follow the layers: "Hide the Fires layer, then
  // tell me what changed on the map".
  const named = namedLayers(object) ?? namedLayers(REQUEST_AFTER_NAME_RE.exec(object)?.groups?.name ?? '');
  if (!named) return null;
  const namesStart = clause.length - groups.object.length;
  return { on: groups.on !== undefined, layers: named.layers, namesStart, namesEnd: namesStart + named.list.length };
}

// A chain point splits only when what follows is itself a command, so "Open
// markets, open borders" and "Open markets and open borders are under
// pressure" each stay one clause of analysis.
function isChainedCommand(clause: string): boolean {
  if (MAP_MOVE_START_RE.test(clause) || parsePanelClause(clause) || parseLayerClause(clause)) return true;
  return COMMAND_START_RE.test(clause)
    && (isMapCommand(clause) || OPEN_SETTINGS_COMMAND_RE.test(clause) || INVESTIGATION_ID_IN_TEXT_RE.test(clause));
}

interface ClauseSpan {
  start: number;
  end: number;
}

function commandClauseSpans(sentence: string): ClauseSpan[] {
  const spans: ClauseSpan[] = [];
  let end = sentence.length;
  for (const point of [...sentence.matchAll(CHAIN_POINT_RE)].reverse()) {
    const start = point.index + point[0].length;
    if (!isChainedCommand(sentence.slice(start, end))) continue;
    spans.unshift({ start, end });
    end = point.index;
  }
  spans.unshift({ start: 0, end });
  return spans;
}

function commandClauses(sentence: string): string[] {
  return commandClauseSpans(sentence).map(({ start, end }) => sentence.slice(start, end));
}

// A sentence that opens with a command, up to the first request the how-to
// gate reads as a question ("explain how to…", "show me what…"). "Open Markets
// and explain how to read it" asks how to read the panel, so the question is
// for the reply and the panel opens. Such a request takes the rest of the
// sentence: "…explain how to open settings and zoom the map" asks how to do
// both. "Show me how to open Markets" has no command before its question and
// stays whole. A chart request counts as a command here: "Make a chart of oil
// prices and explain how to read it".
function withoutExplanatoryRequests(sentence: string): string {
  const lead = sentence.length - stripLeadingInterjection(sentence).length;
  const body = sentence.slice(lead);
  if (!COMMAND_START_RE.test(body) && !EXPLICIT_CHART_REQUEST_RE.test(body)) return sentence;
  let commandsEnd = 0;
  for (const { start, end } of commandClauseSpans(body)) {
    const clause = body.slice(start, end);
    const request = ANALYSIS_REQUEST_RE.exec(clause);
    // "…, then show me how to open settings" is itself the request.
    if (ANALYTICAL_SHOW_CLAUSE_RE.test(request ? clause.slice(0, request.index) : clause)) break;
    if (request && ANALYTICAL_SHOW_CLAUSE_RE.test(clause.slice(request.index))) {
      commandsEnd = start + request.index;
      break;
    }
    commandsEnd = end;
  }
  if (commandsEnd === 0 || commandsEnd === body.length) return sentence;
  const commands = body.slice(0, commandsEnd).replace(/[\s,;—–-]+$/, '');
  // The request took the full stop, which still ends the sentence.
  const ended = /[.?!]\s*$/.test(body) && !/[.?!]$/.test(commands);
  return sentence.slice(0, lead) + commands + (ended ? '.' : '');
}

// The message as the command grammar reads it.
function commandText(query: string): string {
  return splitSentences(query).map(withoutExplanatoryRequests).join(' ');
}

// A sentence that is still a how-to question has no command before its
// question, so after the opening sentence it is for the reply: "Open
// notification settings. Show me how to set up alerts." A message that opens
// with one stays a question.
function withoutHowToSentences(text: string): string {
  return splitSentences(text)
    .filter((sentence, index) => index === 0 || !ANALYTICAL_SHOW_CLAUSE_RE.test(sentence))
    .join(' ');
}

// The panel and layer grammars already act on a message that opens this way,
// so the map gate must not read it as analysis because it ends in a question
// mark or a question follows: "Hide the Fires layer and zoom the map to
// Ukraine?" asks for both changes.
function opensWithParsedCommand(text: string): boolean {
  const sentence = stripLeadingInterjection(splitSentences(stripLeadingInterjection(text))[0] ?? '');
  if (!COMMAND_START_RE.test(sentence) || ANALYTICAL_SHOW_CLAUSE_RE.test(sentence)) return false;
  const first = commandClauses(sentence)[0] ?? '';
  return parsePanelClause(first) !== null || parseLayerClause(first) !== null;
}

// Sentences that open with a command, split into their chained commands. A
// question sentence beside them ("Open Markets. What changed?") is skipped,
// never mined for verbs ("How do I open the Markets panel and add Crypto?").
function commandSentenceClauses(query: string): string[][] {
  return splitSentences(stripLeadingInterjection(query))
    .map(stripLeadingInterjection)
    .filter((sentence) => COMMAND_START_RE.test(sentence) && !ANALYTICAL_SHOW_CLAUSE_RE.test(sentence))
    .map(commandClauses);
}

const INVESTIGATION_ID_IN_TEXT_RE = /\binv[_-][a-z0-9][a-z0-9_-]{1,120}\b/i;
const PIN_INVESTIGATION_RE =
  /\b(?:pin|save)\s+(?:(?:the|this|my)\s+)?(?:investigation\s+)?inv[_-][a-z0-9][a-z0-9_-]{1,120}\b|\b(?:pin|save)\s+(?:(?:the|this|my)\s+)?investigation\b/i;
const OPEN_INVESTIGATION_RE =
  /\b(?:open|show(?:\s+(?:me|us))?|focus(?:\s+on)?|pull\s+up|go\s+to|bring\s+up)\s+(?:(?:the|this|my)\s+)?(?:investigation\s+)?inv[_-][a-z0-9][a-z0-9_-]{1,120}\b|\b(?:open|show(?:\s+(?:me|us))?|focus(?:\s+on)?|pull\s+up|go\s+to|bring\s+up)\s+(?:(?:the|this|my)\s+)?investigation\b/i;

const VIEW_INTENTS = [
  { view: 'global', label: 'Show global map', pattern: /\b(global|world(?:wide)?)\b/i },
  { view: 'america', label: 'Show Americas', pattern: /\bgulf\s+of\s+(?:mexico|america)\b/i },
  { view: 'america', label: 'Show Americas', pattern: /\b[Aa]mericas?\b|\b[Uu]nited\s+[Ss]tates\b|\b[Uu][Ss][Aa]\b|\bUS\b|\b[Uu]\.[Ss]\.?(?![A-Za-z])/ },
  { view: 'mena', label: 'Show MENA', pattern: /\b(mena|middle\s+east|north\s+africa|gulf(?!\s+of\s+(?:mexico|america|alaska|guinea|thailand|tonkin|finland|bothnia|california|maine|st\.?\s+lawrence|saint\s+lawrence)))\b/i },
  { view: 'eu', label: 'Show Europe', pattern: /\b(europe|european\s+union|eu)\b/i },
  { view: 'asia', label: 'Show Asia', pattern: /\b(asia|indo-?pacific|china|taiwan|korea|japan)\b/i },
  { view: 'latam', label: 'Show Latin America', pattern: /\b(latam|latin\s+america|south\s+america)\b/i },
  { view: 'africa', label: 'Show Africa', pattern: /\b(africa|sub-?saharan)\b/i },
  { view: 'oceania', label: 'Show Oceania', pattern: /\b(oceania|australia|new\s+zealand|pacific)\b/i },
] as const;

function isRegionName(text: string): boolean {
  const rest = VIEW_INTENTS.reduce(
    (left, { pattern }) => left.replace(new RegExp(pattern.source, `${pattern.flags}g`), ' '),
    text,
  );
  return !/[\p{L}\p{N}]/u.test(rest);
}

// "Show me the global map" moves the map, but "Show me the Global Map panel"
// and "Show Global Map reacting to the news" name a panel or ask for analysis,
// so the show/switch form needs the map noun to end the phrase.
const MAP_VIEW_RE =
  /\b(?:zoom|pan|fly|center|move|focus)\s+(?:the\s+|my\s+)?(?:(?:[A-Za-z.]+\s+){0,2})?(?:map(?:\s+view)?|globe)\b|\b(?:show(?:\s+(?:me|us))?|zoom|pan|fly|center|move|focus)\s+(?:the\s+)?(?:[\w.'’&()-]+\s+){1,6}on\s+(?:the\s+)?(?:map|globe)\b|\b(?:show(?:\s+(?:me|us))?|switch(?:\s+to)?)\s+(?:the\s+)?(?:(?:[A-Za-z.]+\s+){0,2})?(?:map(?:\s+view)?|globe)(?=\s*$|\s*[.,;:!?—–]|\s+-\s|\s+(?:of|to|from|and|then|with|for|in|on|over|at|please|now)\b)|\b(?:map|globe)\b[^.?!;]*?(?:,\s*|\band\s+|\bthen\s+)(?:zoom|pan|fly|center)\s+(?:in\s+)?(?:to|on|over)\b/i;

// "Focus on Global Map" names a panel, so its verb does not open the map
// grammar; "Focus on the map of Europe" and "Focus on world map" still do.
const FOCUS_ON_MAP_RE = /\bfocus\s+on\s+((?:[A-Za-z.]+\s+)?(?:map(?:\s+view)?|globe))\b/gi;

// "Show Türkiye on the map": the map grammar reads unaccented letters.
function isMapCommand(text: string): boolean {
  const folded = text.normalize('NFKD').replace(/\p{Diacritic}/gu, '');
  return MAP_VIEW_RE.test(folded.replace(FOCUS_ON_MAP_RE, (phrase, object: string) =>
    lookupPanel(object) ? `${' '.repeat(phrase.length - object.length)}${object}` : phrase));
}

// Map destination, in order of precedence:
//   "show X on the map"       -> X ("Show Ukraine on the map")
//   "from X to Y"             -> Y ("Zoom the map from the U.S. to Asia")
//   movement preposition + Y  -> Y ("Pan the Pacific map to Asia")
//   first clause of command   -> "Show Europe on the map, then summarize Asia"
// The first clause of a panel command names a destination only beside a
// movement clause: "Open the Europe panel and zoom the map" moves to Europe,
// "Open the Europe panel and tell me if I should zoom the map to Ukraine" does not.
// A country must be the whole destination; otherwise the first region named
// wins. Each candidate stops at the next clause break so a follow-up cannot
// win, except that a country name may span one ("Bosnia and Herzegovina").
const CLAUSE_BREAK_RE = /[,;]|\b(?:then|and)\b/i;
const CLAUSE_BREAKS_RE = new RegExp(CLAUSE_BREAK_RE.source, 'gi');
const FROM_TO_TARGET_RE = /\bfrom\b.*?\bto\s+(.+)/i;
const PREPOSITION_TARGET_RE =
  /\b(?:zoom|pan|fly|center|move|focus|show|switch)\b[^?!;]*?\b(?:over\s+to|to|on|over|onto|into|of)\s+(.+)/i;
const ON_MAP_TAIL_RE = /\s+(?:on|in)\s+(?:the\s+|my\s+)?(?:map|globe)$/i;

// A movement clause opens with the verb, after the lead any command may take,
// so "summarize what forecasts show for Europe" is not a map movement.
const MOVEMENT_LEAD_SOURCE = `^\\s*${COMMAND_LEAD_SOURCE}`;
const MOVEMENT_VERB_RE = new RegExp(`${MOVEMENT_LEAD_SOURCE}(?:zoom|pan|fly|center|move|focus|show|switch)\\b`, 'i');
const SHOW_OBJECT_RE = new RegExp(`${MOVEMENT_LEAD_SOURCE}show(?:\\s+(?:me|us))?\\s+`, 'i');

type ViewIntent = (typeof VIEW_INTENTS)[number];
type MapTarget = { country: CountryName } | { view: ViewIntent };

// The United States keeps the Americas view the map has always used for it.
function focusableCountry(text: string): CountryName | undefined {
  const country = lookupCountry(text);
  return country?.iso2 === 'US' ? undefined : country;
}

// The country that `tail` opens with, trying the longest span first.
function countryAt(tail: string, needsMapNoun: boolean): CountryName | undefined {
  const ends = [...tail.matchAll(CLAUSE_BREAKS_RE)].map((m) => m.index).concat(tail.length).sort((a, b) => b - a);
  for (const end of ends) {
    const candidate = tail.slice(0, end).replace(TRAILING_FILLER_RE, '');
    if (needsMapNoun && !ON_MAP_TAIL_RE.test(candidate)) continue;
    const country = focusableCountry(candidate.replace(ON_MAP_TAIL_RE, ''));
    if (country) return country;
  }
  return undefined;
}

function clauseParts(clause: string): Array<{ text: string; start: number }> {
  const parts: Array<{ text: string; start: number }> = [];
  let start = 0;
  for (const point of clause.matchAll(CLAUSE_BREAKS_RE)) {
    parts.push({ text: clause.slice(start, point.index), start });
    start = point.index + point[0].length;
  }
  parts.push({ text: clause.slice(start), start });
  return parts;
}

function mapTarget(clause: string): MapTarget | undefined {
  // Check clauses with a movement verb in order so "Show the map and zoom to Asia"
  // advances past "Show the map", while a follow-up without a movement verb
  // (", then summarize flights from Asia to Africa") cannot supply the route.
  const parts = clauseParts(clause);
  let moves = false;
  for (const { text: part, start } of parts) {
    if (!MOVEMENT_VERB_RE.test(part)) continue;
    moves = true;
    const shown = SHOW_OBJECT_RE.exec(part);
    const route = FROM_TO_TARGET_RE.exec(part) ?? PREPOSITION_TARGET_RE.exec(part);
    const routeTarget = route?.[1];
    const country = (shown ? countryAt(clause.slice(start + shown[0].length), true) : undefined)
      ?? (route && routeTarget
        ? countryAt(clause.slice(start + route.index + route[0].length - routeTarget.length), false)
        : undefined);
    if (country) return { country };
    const view = (routeTarget ? firstNamedView(routeTarget) : undefined) ?? firstNamedView(part);
    if (view) return { view };
  }
  const first = parts[0]?.text ?? clause;
  if (!moves && parsePanelClause(first)) return undefined;
  const view = firstNamedView(first);
  return view ? { view } : undefined;
}

// Sentences end at . ? ! followed by whitespace, in either case ("…panel. does
// the dashboard…?"), except after abbreviations, so "Show the U.S. West Coast
// on the map" and "the Gulf of St. Lawrence" stay whole.
const SENTENCE_BREAK_RE =
  /(?<=[.?!])(?<!\b[A-Z]\.[A-Z]\.)(?<!\b(?:e\.g|i\.e|vs|Mr|Mrs|Ms|Dr|St|Mt|Jr|Sr)\.)\s+/i;

function splitSentences(text: string): string[] {
  return text.split(SENTENCE_BREAK_RE);
}

// The region named first wins, so a follow-up that mentions another region
// ("Zoom the map to Asia. Any news about Europe?") cannot override it.
function firstNamedView(text: string): ViewIntent | undefined {
  let best: { intent: ViewIntent; index: number } | undefined;
  for (const intent of VIEW_INTENTS) {
    const index = text.search(intent.pattern);
    if (index >= 0 && (!best || index < best.index)) best = { intent, index };
  }
  return best?.intent;
}

// The map command ends where a follow-up begins, so the region in
// "Zoom the map to Asia — what changed in Europe?" comes from the command.
// Cut only where a follow-up question starts, so "Hey! Zoom the map to Europe"
// and "Zoom the map to: Asia" keep their destination.
const FOLLOW_UP_BOUNDARY_RE =
  /\s*(?:[—–;:?!.]\s*|\s-\s+)(?=(?:what|why|how|when|where|who|which|is|are|was|were)\b)/i;

function mapCommandClause(query: string): string {
  return stripLeadingInterjection(query).split(FOLLOW_UP_BOUNDARY_RE)[0] ?? query;
}

interface SettingsSectionIntent {
  section?: DashboardSettingsSection;
  label: string;
  pattern: RegExp;
}

const SETTINGS_SECTION_INTENTS: readonly SettingsSectionIntent[] = [
  {
    section: 'notifications',
    label: 'Open Notification settings',
    pattern: /\b(notifications?|alert\s+(?:settings?|preferences?|rules?)|digest\s+settings?)\b/i,
  },
  {
    section: 'display',
    label: 'Open Display settings',
    pattern: /\b(display|theme|dark\s+mode|light\s+mode|font\s+(?:size|scale)|appearance)\b/i,
  },
  {
    section: 'panels',
    label: 'Open Panel settings',
    pattern: /\b(panel\s+settings?|configure\s+panels?|manage\s+panels?|dashboard\s+panels?\s+settings?)\b/i,
  },
  {
    section: 'sources',
    label: 'Open Sources settings',
    pattern: /\b((?:news\s+)?sources?\s+settings?|manage\s+(?:news\s+)?sources?|rss\s+sources?)\b/i,
  },
  {
    section: 'map',
    label: 'Open Map settings',
    pattern: /\b(map\s+settings?|map\s+preferences?)\b/i,
  },
  {
    section: 'ai',
    label: 'Open AI settings',
    pattern: /\b(ai\s+settings?|analyst\s+settings?|model\s+settings?)\b/i,
  },
  {
    section: 'api-keys',
    label: 'Open API Keys settings',
    pattern: /\b(api\s+keys?|desktop\s+keys?)\b/i,
  },
  {
    section: 'mcp-clients',
    label: 'Open AI Agents settings',
    pattern: /\b(mcp\s+clients?|ai\s+agents?\s+settings?|connect\s+(?:claude|chatgpt))\b/i,
  },
  {
    section: 'account',
    label: 'Open Account settings',
    pattern: /\b(account\s+settings?|billing\s+settings?|subscription\s+settings?)\b/i,
  },
  {
    section: 'sync',
    label: 'Open Sync settings',
    pattern: /\b(sync\s+settings?|cloud\s+sync)\b/i,
  },
];

/** Settings section -> the exact chip label buildOpenSettingsAction emits for it. */
export const SETTINGS_SECTION_LABELS: Readonly<Record<string, string>> = Object.assign(
  Object.create(null) as Record<string, string>,
  Object.fromEntries(
    SETTINGS_SECTION_INTENTS.flatMap((intent) => (intent.section ? [[intent.section, intent.label]] : [])),
  ),
);

// Explicit imperative command to open Settings (Tier 3 handoff — clickable chip, never auto-opens modal over reply).
const OPEN_SETTINGS_COMMAND_RE =
  /\b(?:open|go\s+to|pull\s+up|bring\s+up|show(?:\s+me)?)\s+(?:the\s+|my\s+)?(?:(?:account|billing|subscription|notifications?|alert|digest|display|theme|panel|panels|news\s+sources?|sources?|map|ai|analyst|api\s+keys?|mcp\s+clients?|ai\s+agents?|sync)\s+)?(?:settings?|preferences?)\b|\b(?:open|go\s+to|show(?:\s+me)?)\s+(?:my\s+)?(?:api\s+keys?|notification\s+preferences?)\b/i;

// Plan / upgrade / billing help question (Tier 3 handoff — clickable chip, never auto-opens modal).
// Require plan/account/subscription context for upgrade/downgrade so financial
// queries like "What does Moody's downgrade of France mean for bond pricing?"
// never trigger billing handoffs.
const BILLING_UPGRADE_QUESTION_RE =
  /\b(?:(?:upgrade|downgrade)\s+(?:to\s+|from\s+)?(?:my\s+|a\s+|another\s+|different\s+|higher\s+)?(?:plan|tier|subscription|account|pro|business|api|enterprise|annual|monthly)\b|(?:plan|subscription|account|billing)\s+(?:upgrade|downgrade)\b|how\s+(?:can|do)\s+i\s+(?:upgrade|downgrade)(?:\s*[?!.]*\s*$|\s+(?:to|from)\b|\s+my\s+(?:plan|account|subscription|tier)\b|\s+world\s*monitor\b)|switch\s+(?:to\s+)?(?:a\s+different\s+plan|another\s+plan|a\s+higher\s+plan|pro\s+business|pro\s+annual|annual|yearly|api\s+starter|api\s+business|enterprise)\b|world\s*monitor\s+(?:plans?|pricing|tiers?)\b|(?:^\s*|\b(?:your|our|world\s*monitor)\s+)pricing\s+(?:plans?|tiers?)\b|how\s+much\s+(?:is|are|does|do)\s+(?:the\s+)?(?:pro\s+business|api\s+starter|api\s+business|enterprise\s+plan)\b|(?:price|pricing|cost)\s+(?:of|for)\s+(?:the\s+)?(?:pro\s+business|api\s+starter|api\s+business|enterprise\s+plan)\b|(?:pro\s+business|api\s+starter|api\s+business)\s+(?:plan|tier|pricing|price|costs?|includes?)\b)/i;

const BILLING_MANAGE_QUESTION_RE =
  /\b(?:manage\s+(?:my\s+)?(?:billing|subscription|plan)|cancel\s+(?:my\s+)?(?:subscription|plan)|billing\s+portal|change\s+(?:my\s+)?(?:payment|card|billing\s+email)|(?:my|billing|subscription|account)\s+(?:invoices?|receipts?)|(?:view|download|get|find|access)\s+(?:my\s+)?(?:billing\s+)?(?:invoices?|receipts?))\b/i;

function validatedAction(input: unknown): AgentBusAction | null {
  const parsed = parseAgentBusAction(input);
  return parsed.ok ? parsed.action : null;
}

function buildPanelAction(query: string): AgentBusAction | null {
  const besideQuestion = hasQuestionSentence(query);
  for (const clauses of commandSentenceClauses(query)) {
    for (const clause of clauses) {
      const command = parsePanelClause(clause);
      if (!command) continue;
      // "Open markets. What do they mean for trade?" may not be a command. A
      // second command in its sentence settles that it is one.
      if (command.oneBareWord && besideQuestion && clauses.length === 1) continue;
      const { panelId, name } = command.panel;
      return command.kind === 'enable'
        ? validatedAction({
          type: 'enable_panel',
          label: `Enable & open ${name}`,
          panelId,
          openAfter: true,
          reason: 'Click to enable and open this panel on your dashboard.',
        })
        : validatedAction({
          type: 'open_panel',
          label: `Open ${name}`,
          panelId,
          reason: 'Analyst inferred an explicit panel focus request.',
        });
    }
  }
  return null;
}

function overwrite(text: string, start: number, end: number, fill: string): string {
  return text.slice(0, start) + fill.padEnd(end - start) + text.slice(end);
}

// The sentence as the map grammar reads it, at the same length.
// Layer names are blanked: "Show Middle East Strikes on the map" switches a
// layer and does not move the map to the Middle East. The rest of a layer
// command still counts, so "Show the Fires layer on the map and zoom to
// Ukraine" keeps its map noun.
// A chain separator the map grammar does not read becomes ";", so the
// destination in "Zoom the map to Ukraine — turn on the Fires layer" ends at
// Ukraine.
function forMapGrammar(sentence: string): string {
  const command = stripLeadingInterjection(sentence);
  if (!COMMAND_START_RE.test(command)) return sentence;
  let text = command;
  let previousEnd = 0;
  for (const { start, end } of commandClauseSpans(command)) {
    if (start > previousEnd && !CLAUSE_BREAK_RE.test(command.slice(previousEnd, start))) {
      text = overwrite(text, previousEnd, start, ';');
    }
    previousEnd = end;
    const layer = parseLayerClause(command.slice(start, end));
    if (layer) text = overwrite(text, start + layer.namesStart, start + layer.namesEnd, '');
  }
  return text;
}

function buildMapMoveAction(query: string): AgentBusAction | null {
  if (isAnalyticalQuestion(query) && !opensWithParsedCommand(query)) return null;
  // The command lives in one sentence; a map verb inside a question
  // ("Does the dashboard zoom the map to Asia?") is not a command.
  // Take the first map sentence that names a destination ("Show the map. Pan
  // the map to Europe"), skipping sentences that are questions.
  let target: MapTarget | undefined;
  for (const sentence of splitSentences(stripLeadingInterjection(query))) {
    const command = forMapGrammar(sentence);
    if (!isMapCommand(command)) continue;
    if (isAnalyticalQuestion(command) && !opensWithParsedCommand(sentence)) continue;
    target = mapTarget(mapCommandClause(command));
    if (target) break;
  }
  if (!target) return null;
  if ('country' in target) {
    return validatedAction({
      type: 'focus_country',
      label: `Focus map on ${target.country.name}`,
      iso2: target.country.iso2,
      reason: 'Analyst inferred an explicit map focus request.',
    });
  }
  return validatedAction({
    type: 'set_view',
    label: target.view.label,
    view: target.view.view,
    reason: 'Analyst inferred an explicit map view request.',
  });
}

function layerList(names: readonly string[]): string {
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function layersLabel(on: readonly string[], off: readonly string[]): string {
  const noun = on.length + off.length === 1 ? 'layer' : 'layers';
  const label = on.length && off.length
    ? `Show ${layerList(on)}, hide ${layerList(off)}`
    : `${on.length ? 'Show' : 'Hide'} the ${layerList(on.length ? on : off)} ${noun}`;
  return label.length <= 96 ? label : `Update ${on.length + off.length} map layers`;
}

// One action for every layer the message switches. A layer asked both on and
// off is dropped, and a list longer than the action accepts is declined rather
// than cut short.
function buildLayersAction(query: string): AgentBusAction | null {
  const requested = new Map<string, { name: string; on: boolean }>();
  const contradicted = new Set<string>();
  for (const clauses of commandSentenceClauses(query)) {
    for (const clause of clauses) {
      const command = parseLayerClause(clause);
      if (!command) continue;
      for (const layer of command.layers) {
        const earlier = requested.get(layer.key);
        if (!earlier) requested.set(layer.key, { name: layer.name, on: command.on });
        else if (earlier.on !== command.on) contradicted.add(layer.key);
      }
    }
  }
  for (const key of contradicted) requested.delete(key);
  if (requested.size === 0 || requested.size > MAX_LAYER_ACTION_TARGETS) return null;
  const entries = [...requested];
  return validatedAction({
    type: 'set_layers',
    label: layersLabel(
      entries.filter(([, layer]) => layer.on).map(([, layer]) => layer.name),
      entries.filter(([, layer]) => !layer.on).map(([, layer]) => layer.name),
    ),
    layers: Object.fromEntries(entries.map(([key, layer]) => [key, layer.on])),
    reason: 'Analyst inferred an explicit map layer request.',
  });
}

function opensSettings(query: string): boolean {
  return !isAnalyticalQuestion(query) && OPEN_SETTINGS_COMMAND_RE.test(withoutQuestionSentences(query));
}

function buildOpenSettingsAction(query: string): AgentBusAction | null {
  if (!opensSettings(query)) return null;
  const commands = withoutQuestionSentences(query);
  // The section the command names wins over one the rest of the message
  // mentions: "Turn on notifications and open display settings".
  const section = (text: string) => SETTINGS_SECTION_INTENTS.find((candidate) => candidate.pattern.test(text));
  const matched = section(OPEN_SETTINGS_COMMAND_RE.exec(commands)?.[0] ?? '') ?? section(commands);
  return validatedAction({
    type: 'open_settings',
    label: matched?.label ?? 'Open Settings',
    ...(matched?.section ? { section: matched.section } : {}),
    reason: 'Analyst inferred an explicit Settings navigation request.',
  });
}

// A request to be alerted is answered in Settings -> Notifications, so the
// reply offers that section as a click-only button even when phrased as a
// question, as the billing chip does (#12019).
function buildAlertSetupAction(query: string): AgentBusAction | null {
  if (!isAlertSetupRequest(query)) return null;
  return validatedAction({
    type: 'open_settings',
    label: SETTINGS_SECTION_LABELS.notifications,
    section: 'notifications',
    reason: 'Click to set up alerts in Settings -> Notifications.',
  });
}

function buildOpenBillingAction(query: string): AgentBusAction | null {
  // If user gave a direct imperative "open account/billing settings", let
  // open_settings handle it rather than emitting duplicate handoff chips.
  if (opensSettings(query)) return null;
  if (BILLING_MANAGE_QUESTION_RE.test(query)) {
    return validatedAction({
      type: 'open_billing',
      label: 'Open Account & Billing',
      intent: 'manage',
      reason: 'Click to open Account & Billing in Settings.',
    });
  }
  if (BILLING_UPGRADE_QUESTION_RE.test(query.trim())) {
    return validatedAction({
      type: 'open_billing',
      label: 'Open Account & Plans',
      intent: 'upgrade',
      reason: 'Click to compare plans or upgrade in Settings -> Account.',
    });
  }
  return null;
}

// A named price series is a chart request when phrased as one ("show me the
// gold price trend"), but not when asked about ("What is the price history of gold?").
const PRICE_SERIES_RE = /\bprice\s+(?:history|over\s+time|comparison|trends?)\b/i;

// Asking for a chart outright ("Can I get a chart of oil prices?") is a request
// even in question form, but only in command position: "Why does the Fed give
// us a chart?" is analysis. Other visual phrases only count outside questions,
// so "What does the oil price chart indicate about demand?" stays analysis.
const EXPLICIT_CHART_REQUEST_RE =
  /^\s*(?:please\s+)?(?:(?:can|could|would|will|may)\s+(?:you|we|i)\s+(?:please\s+)?)?(?:(?:i\s+(?:want|would\s+like)|i['’]d\s+like)\s+(?:you\s+)?to\s+)?(?:show|give|get|make|build|create|draw)\s+(?:me\s+|us\s+)?(?:(?:a|an|the)\s+)?(?<subject>(?:(?!(?:how|what|why|when|where|who|which|whether|if)\b)[\w-]+\s+){0,2}(?:chart|graph|plot|visualization|dashboard))\b/i;

// "Chart oil prices?" — a chart verb opening the message is a command.
const CHART_VERB_COMMAND_RE = /^\s*(?:please\s+)?(?:chart|graph|plot|visuali[sz]e)\b/i;

function wantsChart(text: string): boolean {
  const stripped = stripLeadingInterjection(text);
  // "Show me the AI Regulation Dashboard" names a panel, not a new chart.
  const explicitSubject = EXPLICIT_CHART_REQUEST_RE.exec(stripped)?.groups?.subject;
  return (explicitSubject !== undefined && !lookupPanel(explicitSubject) && !ANALYTICAL_SHOW_CLAUSE_RE.test(text))
    || (CHART_VERB_COMMAND_RE.test(stripped) && VISUAL_INTENT_RE.test(text))
    || ((VISUAL_INTENT_RE.test(text) || PRICE_SERIES_RE.test(text)) && !isAnalyticalQuestion(text));
}

// `commands` is the message without the how-to requests that follow a command,
// so "Show me a chart of oil prices and explain how to read it" still asks for
// the chart.
function buildSuggestWidgetAction(query: string, commands: string): AgentBusAction | null {
  if (!wantsChart(query) && !wantsChart(commands)) return null;
  return validatedAction({ type: 'suggest-widget', label: 'Create chart widget', prefill: query });
}

// The id a pin or open command names. A command that names none ("Pin the
// investigation and open inv_abc123") takes the first id in the message.
function commandedInvestigation(command: RegExp, text: string): string | null {
  const matched = command.exec(text)?.[0];
  if (matched === undefined) return null;
  return (INVESTIGATION_ID_IN_TEXT_RE.exec(matched) ?? INVESTIGATION_ID_IN_TEXT_RE.exec(text))?.[0].toLowerCase() ?? null;
}

function buildInvestigationAction(query: string): AgentBusAction | null {
  if (isAnalyticalQuestion(query)) return null;
  const commands = withoutQuestionSentences(query);
  const pinned = commandedInvestigation(PIN_INVESTIGATION_RE, commands);
  if (pinned) {
    return validatedAction({
      type: 'pin_investigation',
      label: `Pin ${pinned}`,
      investigationId: pinned,
      reason: 'Click to pin this investigation to your War Room workspace.',
    });
  }
  const opened = commandedInvestigation(OPEN_INVESTIGATION_RE, commands);
  if (opened) {
    return validatedAction({
      type: 'open_investigation',
      label: `Open ${opened}`,
      investigationId: opened,
      reason: 'Analyst inferred an explicit investigation War Room request.',
    });
  }
  return null;
}

const MAP_PANEL_ID = 'map';

export function buildActionEvents(query: string): AgentBusAction[] {
  // Commands read the message without a how-to request that follows them.
  // Billing help answers such a request, so it reads all of the message. The
  // chart offer reads both.
  const command = commandText(query);
  // The investigation, map and settings builders gate on the whole message, so
  // they also read it without a how-to question in a sentence of its own. The
  // panel grammar reads that sentence to tell a command from analysis.
  const gated = withoutHowToSentences(command);
  const mapMove = buildMapMoveAction(gated);
  // A map command already brings the map into view, so "Show me the global
  // map" moves the map instead of also opening the panel named "Global Map".
  const panel = buildPanelAction(command);
  const panelAction = mapMove && panel?.type === 'open_panel' && panel.panelId === MAP_PANEL_ID ? null : panel;
  const settings = buildOpenSettingsAction(gated) ?? buildAlertSetupAction(query);
  // The billing chip leads to Account settings, so one of the two is enough.
  const opensAccount = settings?.type === 'open_settings' && settings.section === 'account';

  return [
    buildInvestigationAction(gated),
    panelAction,
    mapMove,
    buildLayersAction(command),
    settings,
    opensAccount ? null : buildOpenBillingAction(query),
    buildSuggestWidgetAction(query, gated),
  ].filter((action): action is AgentBusAction => action !== null);
}
