/**
 * Canonical product, settings, and plan-upgrade grounding for WM Analyst.
 *
 * Plan names, prices, quotas, and pricing URLs come strictly from
 * `api/_product-catalog.generated.js` (generated from
 * `convex/config/productCatalog.ts` via `npm run product:facts`) so WM Analyst
 * never invents pricing or drifts from checkout reality.
 *
 * Security boundary (#3724):
 *   - Topic detection reads ONLY the authenticated user's own query string,
 *     never untrusted feed text inside LIVE_CONTEXT_OPEN.
 *   - Product help text is deterministic and server-authored from canonical
 *     constants, so it is safe to include in the trusted system prompt and
 *     price-grounding text.
 *
 * Pro-gate boundary (api/chat-analyst.ts):
 *   - `/api/chat-analyst` enforces `resolvePremiumCallerIdentity(req)` (401
 *     anonymous, 403 free) and `ChatAnalystPanel` is `premium: 'locked'`.
 *   - Therefore only paid/entitled accounts (Pro, Pro Business, API Starter,
 *     API Business, Enterprise, desktop-key, self-host) can submit prompts
 *     today. Answering upgrade/plan questions here serves paying users who want
 *     to move up (e.g., Pro Monthly -> Pro Annual, Pro -> Pro Business,
 *     Pro -> API Starter/Business, Enterprise) or manage billing.
 *   - Supporting anonymous/Free users asking "how do I upgrade?" would require
 *     a separate non-LLM or quota-isolated product-help surface outside the
 *     frontier-LLM `/api/chat-analyst` route, not weakening its Pro gate.
 */

// @ts-expect-error — JS generated module with @ts-check, no .d.ts file
import { PUBLIC_PRODUCT_FACTS } from '../../../../api/_product-catalog.generated.js';
import { TERMS_PATH } from '../../../../shared/legal';
import {
  ALL_ALERT_CHANNELS,
  FREE_ALERT_CHANNELS,
  FREE_ALERT_MAX_COUNTRIES,
  PAID_ALERT_MAX_COUNTRIES,
} from '../../../../shared/alert-capabilities';
import { CHOKEPOINT_REGISTRY } from '../../../_shared/chokepoint-registry';

export type ProductHelpTopic = 'billing' | 'settings' | 'panels';

export interface PublicProductPlan {
  planKey: string;
  name: string;
  tierGroup: string;
  billingPeriod: string;
  price: number | null;
  priceCurrency: string;
  url: string;
  currentForCheckout: boolean;
  selfServe: boolean;
  dashboardAiCallsPerDay: number | null;
  travelRiskAssessment: boolean;
  description: string;
}

export interface PublicProductFactsShape {
  product: {
    name: string;
    pricingUrl: string;
  };
  plans: readonly PublicProductPlan[];
}

// A World Monitor plan named as the subject of a price question. The trailing
// lookahead ends the name at the clause, so "pro bono" and "pro-Russian" are
// not the Pro plan and bare "enterprise" is never a plan.
const WM_PLAN = String.raw`(?:world\s*monitor(?:'s)?\s+)?(?:pro(?:\s+(?:monthly|annual|business(?:\s+(?:monthly|annual))?))?|api\s+(?:starter|business)(?:\s+(?:monthly|annual))?|enterprise\s+plan)(?:\s+(?:plan|tier|subscription))?`;
// "and"/"or" end the clause only before another plan or a new question, so
// "pro or anti EU sentiment" stays analysis.
const CLAUSE_END = String.raw`(?=\s*(?:[?.!,;:)]|$)|\s+(?:and|or)\s+(?:the\s+)?(?:world\s*monitor\s+)?(?:pro|api|enterprise|annual|monthly|yearly|business|how|what|which|where|when|why|does|do|is|are|can|could)\b|\s+(?:cost|costs|per|vs\.?|versus|compared|include|includes|available|option|instead|cheaper|than|worth|features?|seats?|limits?|quotas?|a\s+(?:month|year))\b)`;

// "How much is a subscription?" and "How do I subscribe?" name no product, so
// they are World Monitor billing unless the previous turn set up another one.
const BARE_SUBSCRIPTION_PRICE = String.raw`^(?:how\s+(?:do|can)\s+(?:i|we)\s+subscribe|(?:how\s+much\s+(?:is|does|do|would|will)|what\s+(?:does|would|will)|what(?:'s|\s+is)\s+the\s+(?:price|cost)\s+(?:of|for))\s+(?:a\s+|the\s+)?subscription(?:\s+(?:cost|per\s+(?:month|year)|a\s+(?:month|year)|monthly|annually|yearly))*)\s*[?!.]*$`;
const BARE_SUBSCRIPTION_PRICE_RE = new RegExp(BARE_SUBSCRIPTION_PRICE, 'i');
const STANDALONE_PRICING = String.raw`^(?:(?:(?:(?:can|could)\s+you\s+)?(?:show|give|send|tell)\s+me|what\s+are|where\s+is|open)\s+)?(?:the\s+|your\s+)?pricing\s+(?:tiers?|plans?|page)\s*[?!.]*$`;
const STANDALONE_PRICING_RE = new RegExp(STANDALONE_PRICING, 'i');
const WM_SUBSCRIPTION_CONTEXT_RE = /world\s*monitor(?:'s)?(?:\s+\w+){0,3}\s+(?:subscri|pric)|(?:subscri|pric)\w*\s+(?:(?:to|for|of|on)\s+|(?:to|in\s+order\s+to)\s+(?:use|access|get)\s+)world\s*monitor/i;

// Billing help needs a World Monitor plan, account, or first-person purchase
// signal, so geopolitics and macro queries ("China's five-year economic plan",
// "peace plan", "OPEC pricing", "Moody's downgrade of France") stay analysis.
const BILLING_TOPIC_RE = new RegExp(
  String.raw`\b(?:${[
    String.raw`(?:upgrade|downgrade)\s+(?:to\s+|from\s+)?(?:my\s+|a\s+|another\s+|different\s+)?(?:plan|tier|subscription|account|pro|business|api|enterprise|annual|monthly)\b`,
    String.raw`(?:plan|subscription|account|billing)\s+(?:upgrade|downgrade)\b`,
    String.raw`how\s+(?:can|do)\s+i\s+(?:upgrade|downgrade)(?:\s*[?!.]*\s*$|\s+(?:to|from)\b|\s+my\s+(?:plan|account|subscription|tier)\b|\s+world\s*monitor\b)`,
    String.raw`^billing\s*[?!.]*$`,
    String.raw`(?:(?:my|our|world\s*monitor(?:'s)?)\s+billing|billing\s+(?:portal|settings|page|cycle|history|date|issue|problem|question|help|support|address|details)|billing\s+(?:works?\s+)?(?:for|on|with)\s+world\s*monitor|my\s+plan|different\s+plan|higher\s+plan|commercial\s+licen[cs]e)\b`,
    String.raw`world\s*monitor(?:'s)?\s+(?:enterprise|pro\s+business|api\s+(?:starter|business))\b(?!\s+(?:api\s+)?keys?\b(?!\s+(?:cost|costs|price|pricing)\b))`,
    String.raw`(?:pro\s+business|pro\s+annual|api\s+starter|api\s+business)(?:\s+(?:monthly|annual))?(?:\s+(?:plan|tier|subscription))?${CLAUSE_END}`,
    String.raw`(?:my|our)\s+subscriptions?\b`,
    String.raw`(?:subscribe|sign\s+up|pay)\s+(?:to|for)\s+(?:(?:a\s+|the\s+)?${WM_PLAN}(?:\s+(?:monthly|annually|yearly))?\s*[?!.]*$|world\s*monitor(?:'s)?(?:\s+${WM_PLAN})?(?:\s+(?:monthly|annually|yearly))?${CLAUSE_END})`,
    BARE_SUBSCRIPTION_PRICE,
    String.raw`switch\s+(?:to\s+)?(?:annual|yearly|monthly|pro|business|api)\b`,
    String.raw`cancel\s+(?:my\s+)?(?:plan|subscription)\b`,
    String.raw`manage\s+(?:my\s+)?(?:plan|billing|subscription)\b`,
    String.raw`(?:your|world\s*monitor(?:'s)?)\s+pricing\s+(?:tiers?|plans?|page)\b`,
    STANDALONE_PRICING,
    String.raw`world\s*monitor(?:'s)?\s+(?:costs?|charges?|offers?|pricing|prices?|plans?|tiers?|subscriptions?)\b`,
    String.raw`(?:plans?|pricing|prices?|tiers?|subscriptions?|cost)\s+(?:(?:of|for|does|do|on|in)\s+)?world\s*monitor\b`,
    String.raw`how\s+much\s+(?:is|are|does|do|would|will)\s+(?:a\s+|the\s+)?${WM_PLAN}${CLAUSE_END}`,
    String.raw`how\s+much\s+(?:is|does|do|would|will)\s+world\s*monitor${CLAUSE_END}`,
    String.raw`(?:price|pricing|cost)\s+(?:of|for)\s+(?:a\s+|the\s+)?${WM_PLAN}${CLAUSE_END}`,
    String.raw`what\s+(?:does|do|would|will)\s+(?:a\s+|the\s+)?${WM_PLAN}\s+cost\b`,
    String.raw`how\s+much\s+(?:is\s+it\s+|does\s+it\s+cost\s+)?(?:a|per)\s+(?:month|year)\s+for\s+(?:a\s+|the\s+)?${WM_PLAN}${CLAUSE_END}`,
    String.raw`(?:is|are)\s+(?:a\s+|the\s+)?${WM_PLAN}\s+worth\s+(?:it|the\s+(?:money|price|cost))\b`,
    String.raw`worth\s+(?:upgrading|switching|paying)\s+(?:to|for)\s+(?:a\s+|the\s+)?(?:(?:annual|yearly)(?:\s+(?:plan|billing|subscription))?|${WM_PLAN})${CLAUSE_END}`,
    String.raw`(?:does|do|is|are)\s+(?:a\s+|the\s+)?${WM_PLAN}\s+(?:include|come\s+with|have|give|get)\s+(?:an?\s+)?(?:rest\s+)?api\b`,
    String.raw`(?:is\s+there|do\s+you\s+(?:have|offer)|can\s+i\s+(?:get|buy|switch\s+to))\s+(?:an?\s+)?(?:annual|yearly|monthly)\s+(?:plan|subscription|option|billing)${CLAUSE_END}`,
    String.raw`(?:can|could|do)\s+(?:i|we)\s+pay\s+(?:annually|yearly|monthly)\b`,
    String.raw`how\s+many\s+(?:dashboard\s+)?(?:ai|analyst|mcp|api)\s+(?:calls?|requests?|queries|questions)\s+(?:do|can|will|would)\s+(?:i|we)\s+(?:get|have|make)\b`,
    String.raw`(?:my|daily)\s+(?:ai|analyst|mcp|api)\s+(?:call\s+)?(?:quota|limit|allowance)\b`,
    String.raw`(?:get|buy|need|request|obtain)\s+(?:an?\s+)?api\s+access\b(?!\s+(?:to|for|from|on)\s+(?!(?:my\s+|our\s+|the\s+)?(?:world\s*monitor|(?:account|team|company|organi[sz]ation|app|project|startup|business)(?!\s+(?:on|at|with|from)\s+(?!(?:the\s+)?world\s*monitor)))\b))`,
    // A refund is World Monitor's unless it names another payee or purchase:
    // "a refund from Boeing" and "a refund for my cancelled flight" stay analysis.
    String.raw`(?:can|could|how\s+(?:can|do))\s+(?:i|we)\s+(?:get|request|ask\s+for|claim)\s+(?:a\s+)?refund\b(?!\s+(?:from|for|on|of|with)\s+(?!(?:my|our)\s+(?:world\s*monitor\s+)?(?:plan|subscription|payment|purchase|pro|account|renewal)\b|(?:the\s+)?world\s*monitor\b))`,
    String.raw`(?:your|world\s*monitor(?:'s)?)\s+refund\s+policy\b|refund\s+policy(?:\s+(?:for|of|on)\s+world\s*monitor)?\s*[?!.]*$|refund\s+my\s+(?:plan|subscription|payment)\b`,
    String.raw`(?:i|we)\s+(?:add|buy|get|purchase)\s+(?:more\s+|extra\s+|additional\s+)?seats?\b`,
  ].map((alt) => `(?:${alt})`).join('|')})`,
  'i',
);

const SETTINGS_TOPIC_RE =
  /\b(settings?|preferences?|notifications?\s+settings?|alert\s+(?:settings?|preferences?|rules?)|dark\s+mode|light\s+mode|theme|display\s+settings?|api\s+keys?|news\s+sources?\s+settings?|mcp\s+clients?|ai\s+agents?\s+settings?)\b/i;

// Asking to be alerted (#12019): "alert me", "how do I get notified", "set up
// an alert for Taiwan". The setup must be the user's own request: a command
// opening the sentence, "can you ...", "help me ...", or "I"/"we" bound to it
// ("I want to", "how do I", "can we"). So "Did Israel get an alert?", "Will
// Congress be notified?", "I think Japan will get an alert" and "Can we
// confirm whether Israel did get an alert?" stay analysis. "Turn on the
// Weather Alerts and Fires layers" names map layers, not an alert rule.
// Creating a rule is a request whoever asks it; receiving one ("get alerts",
// "get notified") is a request only after a request lead, since "Would I get
// an alert before a strike?" asks about the event.
const ACTIVE_VERB = String.raw`(?:set\s*up|setup|create|add|make|configure|turn\s+on|enable|subscribe\s+to)`;
const RECEIVE_VERB = '(?:get|receive)';
// A map layer, overlay or panel named after the alert word, possibly after a
// list ("Weather Alerts, Fires and Earthquakes layers"), or put on the map
// ("add Weather Alerts to the map"). A list word is never "and", "or" or
// "the", and the list is capped, so the check cannot split one stretch of
// text across items in many ways: it runs in linear time (ReDoS).
const LIST_WORD = String.raw`(?!(?:and|or|the)\b)[\w-]+`;
const NOT_A_LAYER = String.raw`(?!(?:\s*(?:,\s*(?:and|or)\b|,|\band\b|\bor\b|&)\s*(?:the\s+)?${LIST_WORD}(?:\s+${LIST_WORD}){0,2}?){0,8}\s+(?:(?:layers?|overlays?|panels?|feeds?|tabs?|widgets?)\b|(?:to|on|onto|from)\s+(?:the\s+)?(?:map|globe)\b))`;
const alertObject = (verb: string): string =>
  String.raw`${verb}\s+(?:an?\s+|my\s+|our\s+|some\s+|the\s+)?(?:[\w-]+\s+){0,2}?(?:alerts?|notifications?)\b${NOT_A_LAYER}`;
const ACTIVE_OBJECT = `(?:${alertObject(ACTIVE_VERB)})`;
const ANY_OBJECT = String.raw`(?:${alertObject(`(?:${ACTIVE_VERB}|${RECEIVE_VERB})`)}|(?:get|be|stay)\s+(?:notified|alerted)\b)`;
const FIRST_PERSON = '(?:i|we)';
/** Leads after which getting or creating alerts is a request: "how do I", "can I", "I want to", "help me". */
const REQUEST_LEAD = [
  String.raw`\b(?:how|where)\s+(?:do|can|could|should|would|may)\s+${FIRST_PERSON}`,
  String.raw`\b(?:can|could|may)\s+${FIRST_PERSON}`,
  String.raw`\b${FIRST_PERSON}(?:\s+(?:want|need|wish|(?:would|['’]d)\s+(?:like|love)|(?:am|are)\s+trying)|['’](?:d\s+(?:like|love)|m\s+trying|re\s+trying))\s+to`,
  String.raw`\b${FIRST_PERSON}\s+wanna`,
  String.raw`\bhelp\s+(?:me|us)(?:\s+to)?`,
].join('|');
/** Leads after which only creating a rule is a request: "should I enable alerts", "can you set up". */
const CREATE_LEAD = [
  String.raw`\b(?:do|should|would)\s+${FIRST_PERSON}`,
  String.raw`\b${FIRST_PERSON}(?:\s+(?:can|could|should|will|must)|['’]ll)`,
  String.raw`\b(?:can|could|would|will)\s+you`,
].join('|');
/**
 * "us" the pronoun, not "US" the country: the next word must be one that can
 * follow a pronoun ("notify us when", "alert us about"), so "notify US
 * officials" and "alert US forces" stay analysis.
 */
const US_PRONOUN = String.raw`us(?=\s*(?:$|[.,;:!?)])|\s+(?:when|whenever|if|once|as|about|of|on|for|before|after|by|via|in|at|to|the|any|and|or|too|also|please|immediately|right|asap)\b)`;
const ALERT_SETUP_RE = new RegExp([
  // "Alert me about Iran" is a request; "Did the embassy notify me?" is not.
  String.raw`(?:^\s*|[.?!]\s+|(?:${REQUEST_LEAD}|${CREATE_LEAD})\s+)(?:please\s+)?(?:alert|notify|ping)\s+(?:me\b|${US_PRONOUN})`,
  String.raw`(?:${REQUEST_LEAD})\s+(?:please\s+)?(?:also\s+|just\s+)?${ANY_OBJECT}`,
  String.raw`(?:${CREATE_LEAD})\s+(?:please\s+)?(?:also\s+|just\s+)?${ACTIVE_OBJECT}`,
  String.raw`(?:^\s*|[.?!]\s+|\b(?:way|how)\s+to\s+)(?:please\s+)?${ANY_OBJECT}`,
].join('|'), 'i');

export function isAlertSetupRequest(query: string): boolean {
  return ALERT_SETUP_RE.test(query);
}

const PANELS_TOPIC_RE =
  /\b((?:add|enable|turn\s+on|restore|hide|disable|remove|customi[sz]e|configure|manage)\s+(?:a\s+|the\s+|my\s+)?(?:\w+\s+){0,2}panels?|dashboard\s+layout|missing\s+panel|panel\s+settings?)\b/i;

export function detectProductHelpTopic(query: string): ProductHelpTopic | null {
  const trimmed = query.trim();
  if (!trimmed) return null;

  if (BILLING_TOPIC_RE.test(trimmed)) {
    return 'billing';
  }
  if (PANELS_TOPIC_RE.test(trimmed)) {
    return 'panels';
  }
  if (SETTINGS_TOPIC_RE.test(trimmed) || isAlertSetupRequest(trimmed)) {
    return 'settings';
  }
  return null;
}

const PRODUCT_HELP_FOLLOWUP_RE =
  /\b(how\s+much|what\s+does\s+(?:it|that)\s+cost|cost|per\s+(?:month|year)|monthly|annual|yearly|included|include|quota|limit|calls?\s*(?:\/|\s*per)\s*day|seats?|licen[cs]e|where\s+(?:do|can)\s+i\s+(?:click|find|change|open|go)|how\s+do\s+i\s+(?:switch|cancel|change|enable|turn\s+it|do\s+that))\b/i;

/**
 * Resolve product-help topic across the current user turn and — only when the
 * current query is a product-help follow-up (e.g. "How much is that per month?")
 * rather than an unrelated intelligence pivot ("What is Brent trading at?") —
 * the immediately preceding user turn. Reads ONLY authenticated user turns —
 * never untrusted feed text and never assistant responses (#3724).
 */
export function resolveProductHelpTopic(
  query: string,
  prevUserTurn?: string,
): ProductHelpTopic | null {
  const direct = detectProductHelpTopic(query);
  if (
    direct === 'billing'
    && prevUserTurn
    && (BARE_SUBSCRIPTION_PRICE_RE.test(query.trim()) || STANDALONE_PRICING_RE.test(query.trim()))
    && /\b(?:subscri|pric)/i.test(prevUserTurn)
    && !WM_SUBSCRIPTION_CONTEXT_RE.test(prevUserTurn)
    && detectProductHelpTopic(prevUserTurn) !== 'billing'
  ) {
    return null;
  }
  if (direct) return direct;
  if (!prevUserTurn || !PRODUCT_HELP_FOLLOWUP_RE.test(query)) return null;
  return detectProductHelpTopic(prevUserTurn);
}

function formatPlanPrice(plan: PublicProductPlan): string {
  if (plan.price === null) return 'Custom pricing (by contract)';
  if (plan.price === 0) return '$0';
  const periodSuffix = plan.billingPeriod === 'annual'
    ? '/year'
    : plan.billingPeriod === 'monthly'
      ? '/month'
      : '';
  return `$${plan.price.toFixed(2)}${periodSuffix}`;
}

const usd = (amount: number): string => `$${(Math.round(amount * 100) / 100).toFixed(2)}`;

// Comparisons an answer derives from the catalog ("saves $119.89/year") are
// computed here, so the model quotes them instead of doing the arithmetic and
// the price check finds them in the trusted product facts.
function planComparisonLines(plans: readonly PublicProductPlan[]): string[] {
  const priced = plans.filter((plan): plan is PublicProductPlan & { price: number } =>
    typeof plan.price === 'number' && plan.price > 0);
  const lines: string[] = [];
  for (const annual of priced.filter((plan) => plan.billingPeriod === 'annual')) {
    const monthly = priced.find((plan) => plan.billingPeriod === 'monthly' && plan.tierGroup === annual.tierGroup);
    if (!monthly) continue;
    const yearOfMonthly = monthly.price * 12;
    const saving = yearOfMonthly - annual.price;
    lines.push(`- ${annual.name} ${usd(annual.price)}/year vs 12 x ${monthly.name} ${usd(yearOfMonthly)}/year: saves ${usd(saving)}/year (${Math.round((saving / yearOfMonthly) * 100)}%), about ${usd(annual.price / 12)}/month.`);
  }
  for (const period of ['monthly', 'annual'] as const) {
    const suffix = period === 'monthly' ? '/month' : '/year';
    const samePeriod = priced.filter((plan) => plan.billingPeriod === period).sort((a, b) => a.price - b.price);
    const gaps = samePeriod.flatMap((lower, i) => samePeriod.slice(i + 1).map((higher) =>
      `${higher.name} - ${lower.name} = ${usd(higher.price - lower.price)}${suffix}`));
    if (gaps.length > 0) lines.push(`- Price differences (${period}): ${gaps.join('; ')}.`);
  }
  return lines;
}

const ALERT_CHANNEL_NAMES: Record<(typeof ALL_ALERT_CHANNELS)[number], string> = {
  web_push: 'browser push',
  email: 'email',
  slack: 'Slack',
  discord: 'Discord',
  telegram: 'Telegram',
  teams: 'Microsoft Teams',
  webhook: 'webhooks',
};

function channelList(channels: readonly (typeof ALL_ALERT_CHANNELS)[number][]): string {
  const names = channels.map((channel) => ALERT_CHANNEL_NAMES[channel]);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names.join('');
}

// What an alert rule can follow (alertRules in convex/schema.ts, set up in
// src/services/notifications-settings.ts), so "set up an alert for Taiwan"
// gets the country scope rather than "Taiwan cannot be tracked" (#12019).
const ALERT_GUIDE_LINES: readonly string[] = [
  'Alerts are set up in Settings -> Notifications (WM Analyst cannot create or change an alert rule itself):',
  `- Country scope: pick up to ${PAID_ALERT_MAX_COUNTRIES} countries (Pro), and local events there (severe weather, airport disruption, sirens, conflict) reach you in real time. With no country picked, Pro real-time alerts still cover global critical events such as a market crash, a shipping shock or a national airspace shutdown.`,
  '- Opt-in alert types: watchlist story alerts (high-importance stories about companies on your market watchlist), chokepoint disruption alerts (chosen shipping chokepoints, or all of them), satellite imaging windows at your watched sites, intelligence findings, and Strategic Water Levels for reservoirs you follow. Confirmed imagery-change alerts at watched sites are held while change detection is under review: say they are not sent yet.',
  `- Chokepoints an alert can follow: ${CHOKEPOINT_REGISTRY.map((chokepoint) => chokepoint.displayName).join(', ')}.`,
  `- Delivery: real time (Critical events only, except watched-site and reservoir alerts, and the notice that a country's air traffic recovered after a collapse, which arrive in real time at their own severity, still subject to quiet hours) or a daily, twice-daily or weekly digest (High & critical, or All events), with quiet hours. Channels: ${channelList(ALL_ALERT_CHANNELS)}.`,
  `- Free plan: Critical alerts for up to ${FREE_ALERT_MAX_COUNTRIES} countries over ${channelList(FREE_ALERT_CHANNELS)}. Pro adds the other channels, all sensitivities, digests and worldwide scope.`,
  '- Alerts on a keyword or free-text topic (such as "anything mentioning a company or a person") are not available yet. Scope an alert by country, chokepoint, watchlist company, watched site or reservoir instead. For an alert about a country ("anything about Taiwan"), lead with its country scope and what that covers.',
];

export function buildProductHelpContext(
  topic: ProductHelpTopic,
  facts: PublicProductFactsShape = PUBLIC_PRODUCT_FACTS as PublicProductFactsShape,
  currentPlanKey?: string,
): string {
  if (topic === 'billing') {
    const currentPlan = facts.plans.find((plan) => plan.planKey === currentPlanKey && plan.price !== 0);
    const planLines = facts.plans.map((plan) => {
      const price = formatPlanPrice(plan);
      const aiQuota = plan.dashboardAiCallsPerDay != null && plan.dashboardAiCallsPerDay > 0
        ? `, ${plan.dashboardAiCallsPerDay} dashboard AI calls/day`
        : '';
      const summary = plan.description ? ` — ${plan.description}` : '';
      return `- ${plan.name} (${plan.planKey}): ${price}${aiQuota}${summary}`;
    });

    return [
      'WORLD MONITOR PLANS & UPGRADE GUIDE (canonical product catalog):',
      ...planLines,
      'Plan comparisons (computed from the catalog prices above):',
      ...planComparisonLines(facts.plans),
      ...(currentPlan
        ? [`The signed-in user's current plan: ${currentPlan.name} (${currentPlan.planKey}). This access can come from their own subscription, an API Business team seat, or their organization's Enterprise agreement, and Settings -> Account shows which. The API Business owner manages team seats. Enterprise admins invite and remove teammates under Settings -> Account -> Enterprise Seats, within the agreement's seat limit. Start upgrade answers from this plan, and say when they already have access to the plan they ask about.`]
        : []),
      `Pricing & comparison page: ${facts.product.pricingUrl}`,
      'In-app upgrade & billing paths:',
      '- Open Settings -> Account to view your active plan, upgrade in place (Pro Monthly -> Pro Annual, Pro -> Pro Business, or switch to API Starter), or open the Billing Portal to manage payment methods, invoices, and subscription changes.',
      '- API Business and Enterprise upgrades: compare plans or contact sales via the pricing page above.',
      '- WM Analyst can open Settings -> Account via a handoff button when you click it, and never modifies billing or subscriptions automatically.',
      'API access: the REST API, official SDKs, and an API key come with API Starter, API Business, and Enterprise. Pro and Pro Business connect AI clients over MCP only, with no REST API key.',
      'Seats: every self-serve plan except API Business is one named user, and shared logins are not allowed. Enterprise seats are set by the signed agreement. API Business includes five Pro licenses (the owner plus four invited teammates), managed on monthly API Business under Avatar -> Plan & billing -> Business Seats; API Business Annual seat changes go through support. More seats, SSO, or central administration need an Enterprise agreement via the pricing page.',
      `Refunds: Dodo Payments is the merchant of record and handles payments and refunds. Fees are non-refundable except when World Monitor discontinues or materially and permanently degrades a feature that was part of the paid plan at purchase (World Monitor gives at least 30 days' notice, and you can choose a refund of the unused prepaid period), when you object to a material change to the Terms and cancel before it takes effect (World Monitor gives at least 30 days' notice; pro-rata refund of the remaining prepaid term), or where consumer-protection law requires it. Beta, preview, and experimental features are excluded and can change or be withdrawn without refund. Cancelling in the Billing Portal stops renewal, and access continues to the paid-through date. A signed Enterprise agreement controls over these rules for that customer. Terms: ${new URL(TERMS_PATH, facts.product.pricingUrl).href}`,
    ].join('\n');
  }

  if (topic === 'panels') {
    return [
      'WORLD MONITOR PANEL MANAGEMENT GUIDE:',
      '- Enabled dashboard panels can be opened directly when you ask (with an inline Undo button).',
      '- Disabled catalog panels are never enabled silently: WM Analyst offers a 1-click "Enable & open" confirmation button so you stay in control of your layout.',
      '- To browse, enable, disable, or reorder all panels, open Settings -> Panels.',
    ].join('\n');
  }

  return [
    'WORLD MONITOR SETTINGS GUIDE:',
    '- Available Settings sections: Account (plan & billing), Panels, Sources, Notifications (alerts & digests), Display (theme & appearance), Map, AI, Video, API Keys, AI Agents (MCP clients), Sync, and About.',
    '- WM Analyst can offer a 1-click button below your reply that opens Settings to the relevant section; it never opens Settings on its own. Persistent preference changes are made inside Settings.',
    ...ALERT_GUIDE_LINES,
  ].join('\n');
}
