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

// Require plan/subscription/account context for upgrade/downgrade so credit
// rating or equity queries ("Moody's downgrade of France") never trigger
// World Monitor billing help.
const BILLING_TOPIC_RE =
  /\b(?:(?:upgrade|downgrade)\s+(?:to\s+|from\s+)?(?:my\s+|a\s+|another\s+|different\s+)?(?:plan|tier|subscription|account|pro|business|api|enterprise|annual|monthly)\b|(?:plan|subscription|account|billing)\s+(?:upgrade|downgrade)\b|how\s+(?:can|do)\s+i\s+(?:upgrade|downgrade)(?:\s*[?!.]*\s*$|\s+(?:to|from)\b|\s+my\s+(?:plan|account|subscription|tier)\b|\s+world\s*monitor\b)|(?:billing|subscription|pricing|plans?|tier|tiers|pro\s+business|pro\s+annual|api\s+starter|api\s+business|enterprise\s+plan|switch\s+(?:to\s+)?(?:annual|yearly|monthly|pro|business|api)|cancel\s+(?:my\s+)?(?:plan|subscription)|manage\s+(?:my\s+)?(?:plan|billing|subscription)|commercial\s+licen[cs]e|extra\s+seats?)\b)/i;

// Avoid triggering billing help on geopolitics/macro queries like
// "China's five-year economic plan", "peace plan", "OPEC pricing", or
// "Moody's downgrade of France".
const BILLING_WORLDMONITOR_QUALIFIER_RE =
  /\b(?:(?:upgrade|downgrade)\s+(?:to\s+|from\s+)?(?:my\s+|a\s+|another\s+|different\s+)?(?:plan|tier|subscription|account|pro|business|api|enterprise|annual|monthly)\b|(?:plan|subscription|account|billing)\s+(?:upgrade|downgrade)\b|how\s+(?:can|do)\s+i\s+(?:upgrade|downgrade)(?:\s*[?!.]*\s*$|\s+(?:to|from)\b|\s+my\s+(?:plan|account|subscription|tier)\b|\s+world\s*monitor\b)|(?:billing|subscription|pro\s+business|pro\s+annual|api\s+starter|api\s+business|enterprise\s+plan|my\s+plan|different\s+plan|higher\s+plan|world\s*monitor\s+(?:plans?|pricing|tiers?)|switch\s+(?:to\s+)?(?:annual|yearly|monthly|pro|business|api)|cancel\s+(?:my\s+)?(?:plan|subscription)|manage\s+(?:my\s+)?(?:plan|billing|subscription)|pricing\s+(?:tiers?|plans?|page)|commercial\s+licen[cs]e)\b)/i;

const SETTINGS_TOPIC_RE =
  /\b(settings?|preferences?|notifications?\s+settings?|alert\s+(?:settings?|preferences?|rules?)|dark\s+mode|light\s+mode|theme|display\s+settings?|api\s+keys?|news\s+sources?\s+settings?|mcp\s+clients?|ai\s+agents?\s+settings?)\b/i;

const PANELS_TOPIC_RE =
  /\b((?:add|enable|turn\s+on|restore|hide|disable|remove|customi[sz]e|configure|manage)\s+(?:a\s+|the\s+|my\s+)?(?:\w+\s+){0,2}panels?|dashboard\s+layout|missing\s+panel|panel\s+settings?)\b/i;

export function detectProductHelpTopic(query: string): ProductHelpTopic | null {
  const trimmed = query.trim();
  if (!trimmed) return null;

  if (BILLING_TOPIC_RE.test(trimmed) && BILLING_WORLDMONITOR_QUALIFIER_RE.test(trimmed)) {
    return 'billing';
  }
  if (PANELS_TOPIC_RE.test(trimmed)) {
    return 'panels';
  }
  if (SETTINGS_TOPIC_RE.test(trimmed)) {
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

export function buildProductHelpContext(
  topic: ProductHelpTopic,
  facts: PublicProductFactsShape = PUBLIC_PRODUCT_FACTS as PublicProductFactsShape,
): string {
  if (topic === 'billing') {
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
      `Pricing & comparison page: ${facts.product.pricingUrl}`,
      'In-app upgrade & billing paths:',
      '- Open Settings -> Account to view your active plan, upgrade in place (Pro Monthly -> Pro Annual, Pro -> Pro Business, or switch to API Starter), or open the Billing Portal to manage payment methods, invoices, and subscription changes.',
      '- API Business and Enterprise upgrades: compare plans or contact sales via the pricing page above.',
      '- WM Analyst can open Settings -> Account via a handoff button when you click it, and never modifies billing or subscriptions automatically.',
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
    '- WM Analyst can open Settings directly to the relevant section (with an inline Undo button to close it). Persistent preference changes are made inside Settings.',
  ].join('\n');
}
