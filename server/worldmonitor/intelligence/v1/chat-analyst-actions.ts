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
import type { DashboardSettingsSection } from '../../../../shared/agent-bus-contract';

// Matches compound visual keywords to avoid false-positives on bare nouns
// (e.g. "UN Charter", "GDP", "chart a course", or "add panel to my dashboard").
export const VISUAL_INTENT_RE =
  /\b(chart(\s+\w+)?\s+(prices?|data|rates?|trends?|performance|comparison|history)|graph(\s+\w+)?\s+(prices?|data|rates?|trends?|performance)|plot(\s+\w+)?\s+(prices?|data|rates?|trends?|performance)|visuali[sz]e|(show|give|get|make|build|create)\s+(me\s+)?(a\s+)?(custom\s+)?(chart|graph|plot|dashboard|trend|visualization)|price\s+chart|compare\s+(prices?|rates?|data|performance)|candlestick)\b/i;

interface PanelIntent {
  panelId: string;
  name: string;
  /** Exact regex source for the panel noun phrase (no outer slashes). */
  nounSource: string;
}

/**
 * Canonical panel catalog allowlist for WM Analyst navigation & enablement.
 * Every panelId must exist in ALL_PANELS (verified by tests).
 */
export const ANALYST_PANEL_INTENTS: readonly PanelIntent[] = [
  { panelId: 'strategic-risk', name: 'Strategic Risk', nounSource: '(?:strategic\\s+risk|risk\\s+panel)' },
  { panelId: 'forecast', name: 'Forecasts', nounSource: '(?:forecasts?|prediction\\s+markets?)(?:\\s+panel)?' },
  { panelId: 'cii', name: 'CII', nounSource: '(?:cii|country\\s+instability(?:\\s+index)?|instability\\s+index)(?:\\s+panel)?' },
  { panelId: 'markets', name: 'Markets', nounSource: '(?:markets?(?:\\s+panel)?|macro\\s+panel|finance\\s+panel)' },
  { panelId: 'commodities', name: 'Commodities', nounSource: '(?:commodit(?:y|ies)(?:\\s+panel)?)' },
  { panelId: 'macro-signals', name: 'Macro Signals', nounSource: '(?:macro\\s+signals?(?:\\s+panel)?)' },
  { panelId: 'polymarket', name: 'Predictions', nounSource: '(?:polymarket(?:\\s+panel)?)' },
  { panelId: 'economic', name: 'Economic Indicators', nounSource: '(?:economic\\s+indicators?(?:\\s+panel)?)' },
  { panelId: 'deduction', name: 'Deduction', nounSource: '(?:deduction(?:\\s+panel)?|reasoning\\s+panel|hypothesis\\s+panel)' },
  { panelId: 'regional-intelligence', name: 'Regional Intelligence', nounSource: '(?:regional\\s+intelligence|regional\\s+brief)(?:\\s+panel)?' },
  { panelId: 'investigation-war-room', name: 'Investigation War Room', nounSource: '(?:war\\s+room|living\\s+investigations?|investigation\\s+panel)' },
  { panelId: 'live-news', name: 'Live News', nounSource: '(?:live\\s+news(?:\\s+panel)?)' },
  { panelId: 'crypto', name: 'Crypto', nounSource: '(?:crypto(?:\\s+panel)?)' },
  { panelId: 'intel', name: 'Intel Feed', nounSource: '(?:intel(?:\\s+feed)?\\s+panel)' },
] as const;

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
  /^\s*(?:please\s+)?(?:(?:open|pull\s+up|bring\s+up|go\s+to|switch\s+to|add|enable|turn\s+on|switch\s+on|activate|restore|pin|save)\s+(?:the\s+|my\s+|a\s+|this\s+|notification|account|billing|subscription|alert|digest|display|theme|panel|panels|news|sources?|map|ai|analyst|api|mcp|sync|settings?|preferences?|inv[_-])|(?:zoom|pan|fly|center|move|focus)\s+(?:the\s+|my\s+|in|out|to|on)\b|show(?:\s+(?:me|us))?\s+(?:the\s+|my\s+)?(?:map|globe|settings?|preferences?)\b)/i;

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

const COMMAND_PREFIX_SOURCE =
  '(?:(?:please\\s+)?|(?:can|could|would|will)\\s+(?:you|we)\\s+(?:please\\s+)?|(?:(?:i\\s+(?:want|would\\s+like)|i[\'’]d\\s+like)\\s+to\\s+)|(?:let(?:[\'’]s|s)\\s+))';

const ENABLE_PANEL_VERB_SOURCE =
  '(?:add|enable|turn\\s+on|switch\\s+on|activate|restore)';

const OPEN_PANEL_VERB_SOURCE =
  '(?:open|pull\\s+up|bring\\s+up|go\\s+to|switch\\s+to|focus(?:\\s+on)?|show(?:\\s+me)?)';

const INVESTIGATION_ID_IN_TEXT_RE = /\binv[_-][a-z0-9][a-z0-9_-]{1,120}\b/i;
const PIN_INVESTIGATION_RE =
  /\b(?:pin|save)\s+(?:(?:the|this|my)\s+)?(?:investigation\s+)?inv[_-][a-z0-9][a-z0-9_-]{1,120}\b|\b(?:pin|save)\s+(?:(?:the|this|my)\s+)?investigation\b/i;
const OPEN_INVESTIGATION_RE =
  /\b(?:open|show|focus(?:\s+on)?|pull\s+up|go\s+to|bring\s+up)\s+(?:(?:the|this|my)\s+)?(?:investigation\s+)?inv[_-][a-z0-9][a-z0-9_-]{1,120}\b|\b(?:open|show|focus(?:\s+on)?|pull\s+up|go\s+to|bring\s+up)\s+(?:(?:the|this|my)\s+)?investigation\b/i;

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

const MAP_VIEW_RE =
  /\b(?:zoom|pan|fly|center|move|focus)\s+(?:the\s+|my\s+)?(?:(?:[A-Za-z.]+\s+){0,2})?(?:map(?:\s+view)?|globe)\b|\b(?:show(?:\s+(?:me|us))?|zoom|pan|fly|center|move|focus)\s+(?:the\s+)?(?:[\w.'-]+\s+){1,4}on\s+(?:the\s+)?(?:map|globe)\b|\b(?:show(?:\s+(?:me|us))?|switch(?:\s+to)?)\s+(?:the\s+)?(?:(?:[A-Za-z.]+\s+){0,2})?(?:map(?:\s+view)?|globe)\b|\b(?:map|globe)\b[^.?!;]*?(?:,\s*|\band\s+|\bthen\s+)(?:zoom|pan|fly|center)\s+(?:in\s+)?(?:to|on|over)\b/i;

// Map destination, in order of precedence:
//   "from X to Y"             -> Y ("Zoom the map from the U.S. to Asia")
//   movement preposition + Y  -> Y ("Pan the Pacific map to Asia")
//   first clause of command   -> "Show Europe on the map, then summarize Asia"
// Each candidate stops at the next clause break so a follow-up cannot win.
const CLAUSE_BREAK_RE = /[,;]|\b(?:then|and)\b/i;
const FROM_TO_TARGET_RE = /\bfrom\b.*?\bto\s+(.+)/i;
const PREPOSITION_TARGET_RE =
  /\b(?:zoom|pan|fly|center|move|focus|show|switch)\b[^?!;]*?\b(?:to|on|over|onto|into|of)\s+(.+)/i;

// A movement clause opens with the verb, optionally after a polite prefix, so
// "summarize what forecasts show for Europe" is not a map movement.
const MOVEMENT_VERB_RE =
  /^\s*(?:please\s+)?(?:(?:can|could|would|will)\s+(?:you|we)\s+(?:please\s+)?|(?:i\s+(?:want|would\s+like)|i['’]d\s+like)\s+(?:you\s+)?to\s+|let(?:['’]s|s)\s+)?(?:just\s+)?(?:zoom|pan|fly|center|move|focus|show|switch)\b/i;

function mapTargetView(clause: string): (typeof VIEW_INTENTS)[number] | undefined {
  // Check clauses with a movement verb in order so "Show the map and zoom to Asia"
  // advances past "Show the map", while a follow-up without a movement verb
  // (", then summarize flights from Asia to Africa") cannot supply the route.
  const parts = clause.split(CLAUSE_BREAK_RE);
  for (const part of parts) {
    if (!MOVEMENT_VERB_RE.test(part)) continue;
    const target = (FROM_TO_TARGET_RE.exec(part) ?? PREPOSITION_TARGET_RE.exec(part))?.[1];
    const intent = (target ? firstNamedView(target) : undefined) ?? firstNamedView(part);
    if (intent) return intent;
  }
  return firstNamedView(parts[0] ?? clause);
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
function firstNamedView(text: string): (typeof VIEW_INTENTS)[number] | undefined {
  let best: { intent: (typeof VIEW_INTENTS)[number]; index: number } | undefined;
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

function buildEnablePanelAction(query: string): AgentBusAction | null {
  if (isAnalyticalQuestion(query)) return null;
  for (const candidate of ANALYST_PANEL_INTENTS) {
    // Direct imperative: "add the Forecasts panel", "enable Strategic Risk",
    // "turn on Markets panel", "can you add CII to my dashboard"
    const directRe = new RegExp(
      `^\\s*${COMMAND_PREFIX_SOURCE}${ENABLE_PANEL_VERB_SOURCE}\\s+(?:the\\s+|my\\s+|a\\s+)?${candidate.nounSource}(?:\\s+panel)?\\b`,
      'i',
    );
    if (directRe.test(stripLeadingInterjection(query))) {
      return validatedAction({
        type: 'enable_panel',
        label: `Enable & open ${candidate.name}`,
        panelId: candidate.panelId,
        openAfter: true,
        reason: 'Click to enable and open this panel on your dashboard.',
      });
    }
  }
  return null;
}

function buildOpenPanelAction(query: string): AgentBusAction | null {
  if (isAnalyticalQuestion(query)) return null;
  for (const candidate of ANALYST_PANEL_INTENTS) {
    const directRe = new RegExp(
      `\\b${OPEN_PANEL_VERB_SOURCE}\\s+(?:the\\s+|my\\s+)?${candidate.nounSource}\\b`,
      'i',
    );
    if (directRe.test(query)) {
      // Guard bare "markets" / "forecasts" inside analytical phrases such as
      // "show markets reacting to..." or "focus on markets impact" unless
      // paired with an explicit non-analytical verb or "panel".
      if (
        /\b(?:markets?|forecasts?|commodities|crypto)\b/i.test(query)
        && !/\bpanel\b/i.test(query)
        && /\b(?:show(?:\s+me)?|focus(?:\s+on)?)\s+(?:the\s+|my\s+)?(?:markets?|forecasts?|commodities|crypto)\s+(?:react\w*|impact\w*|mov\w*|out\w*|risk\w*|trend\w*|data|pric\w*|after|since|for|in|on|during)\b/i.test(query)
      ) {
        continue;
      }
      return validatedAction({
        type: 'open_panel',
        label: `Open ${candidate.name}`,
        panelId: candidate.panelId,
        reason: 'Analyst inferred an explicit panel focus request.',
      });
    }
  }
  return null;
}

function buildSetViewAction(query: string): AgentBusAction | null {
  if (isAnalyticalQuestion(query)) return null;
  // The command lives in one sentence; a map verb inside a question
  // ("Does the dashboard zoom the map to Asia?") is not a command.
  // Take the first map sentence that names a region ("Show the map. Pan the
  // map to Europe"), skipping sentences that are questions.
  let intent: (typeof VIEW_INTENTS)[number] | undefined;
  for (const sentence of splitSentences(stripLeadingInterjection(query))) {
    if (!MAP_VIEW_RE.test(sentence) || isAnalyticalQuestion(sentence)) continue;
    intent = mapTargetView(mapCommandClause(sentence));
    if (intent) break;
  }
  if (!intent) return null;
  return validatedAction({
    type: 'set_view',
    label: intent.label,
    view: intent.view,
    reason: 'Analyst inferred an explicit map view request.',
  });
}

function buildOpenSettingsAction(query: string): AgentBusAction | null {
  if (isAnalyticalQuestion(query)) return null;
  if (!OPEN_SETTINGS_COMMAND_RE.test(query)) return null;
  const matched = SETTINGS_SECTION_INTENTS.find((candidate) => candidate.pattern.test(query));
  return validatedAction({
    type: 'open_settings',
    label: matched?.label ?? 'Open Settings',
    ...(matched?.section ? { section: matched.section } : {}),
    reason: 'Analyst inferred an explicit Settings navigation request.',
  });
}

function buildOpenBillingAction(query: string): AgentBusAction | null {
  // If user gave a direct imperative "open account/billing settings", let
  // open_settings handle it rather than emitting duplicate handoff chips.
  if (!isAnalyticalQuestion(query) && OPEN_SETTINGS_COMMAND_RE.test(query)) {
    return null;
  }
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
  /^\s*(?:please\s+)?(?:(?:can|could|would|will|may)\s+(?:you|we|i)\s+(?:please\s+)?)?(?:(?:i\s+(?:want|would\s+like)|i['’]d\s+like)\s+(?:you\s+)?to\s+)?(?:show|give|get|make|build|create|draw)\s+(?:me\s+|us\s+)?(?:(?:a|an|the)\s+)?(?:(?!(?:how|what|why|when|where|who|which|whether|if)\b)[\w-]+\s+){0,2}(?:chart|graph|plot|visualization|dashboard)\b/i;

// "Chart oil prices?" — a chart verb opening the message is a command.
const CHART_VERB_COMMAND_RE = /^\s*(?:please\s+)?(?:chart|graph|plot|visuali[sz]e)\b/i;

function buildSuggestWidgetAction(query: string): AgentBusAction | null {
  const stripped = stripLeadingInterjection(query);
  const wantsChart =
    (EXPLICIT_CHART_REQUEST_RE.test(stripped) && !ANALYTICAL_SHOW_CLAUSE_RE.test(query))
    || (CHART_VERB_COMMAND_RE.test(stripped) && VISUAL_INTENT_RE.test(query))
    || ((VISUAL_INTENT_RE.test(query) || PRICE_SERIES_RE.test(query)) && !isAnalyticalQuestion(query));
  if (!wantsChart) return null;
  return validatedAction({ type: 'suggest-widget', label: 'Create chart widget', prefill: query });
}

function buildInvestigationAction(query: string): AgentBusAction | null {
  if (isAnalyticalQuestion(query)) return null;
  const match = INVESTIGATION_ID_IN_TEXT_RE.exec(query);
  if (!match) return null;
  const investigationId = match[0].toLowerCase();
  if (PIN_INVESTIGATION_RE.test(query)) {
    return validatedAction({
      type: 'pin_investigation',
      label: `Pin ${investigationId}`,
      investigationId,
      reason: 'Click to pin this investigation to your War Room workspace.',
    });
  }
  if (OPEN_INVESTIGATION_RE.test(query)) {
    return validatedAction({
      type: 'open_investigation',
      label: `Open ${investigationId}`,
      investigationId,
      reason: 'Analyst inferred an explicit investigation War Room request.',
    });
  }
  return null;
}

export function buildActionEvents(query: string): AgentBusAction[] {
  const enablePanel = buildEnablePanelAction(query);
  const openPanel = enablePanel ? null : buildOpenPanelAction(query);
  const openSettings = buildOpenSettingsAction(query);
  const openBilling = buildOpenBillingAction(query);

  return [
    buildInvestigationAction(query),
    enablePanel,
    openPanel,
    buildSetViewAction(query),
    openSettings,
    openBilling,
    buildSuggestWidgetAction(query),
  ].filter((action): action is AgentBusAction => action !== null);
}
