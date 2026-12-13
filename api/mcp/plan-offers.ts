/**
 * Which plan an MCP refusal names, and the MCP-only Pro price it quotes.
 *
 * MCP sells nothing in the chat. A refusal states what the caller's plan
 * lacks and links a pricing page the user opens in their own browser; the
 * checkout runs there. These helpers only pick the plan and format its price.
 */

import catalog from '../../shared/product-catalog.generated.json';
import mcpOffers from '../../shared/mcp-offer-plans.generated.json';
import { mcpFreeUpgradeUrl } from '../../shared/mcp-attribution';
import type { McpPlanFeature } from './types';

interface CatalogPlan {
  planKey: string;
  tierGroup: string;
  billingPeriod?: string;
  price?: number;
  selfServe: boolean;
  currentForCheckout: boolean;
}

interface McpOfferPlan extends CatalogPlan {
  dodoProductId: string;
  priceCents: number;
}

/** Plans sold only through MCP (catalog `offerChannel: "mcp"`), never listed publicly. */
const MCP_OFFER_PLANS = mcpOffers.plans as McpOfferPlan[];
const PUBLIC_PLANS = catalog.facts.plans as CatalogPlan[];
const PLANS: CatalogPlan[] = [...PUBLIC_PLANS, ...MCP_OFFER_PLANS];
/** Every self-serve plan currently sold, MCP-only plans included. */
const SELLABLE_PLANS: readonly string[] = PLANS
  .filter((plan) => plan.selfServe && plan.currentForCheckout)
  .map((plan) => plan.planKey);

// One step up within the same product line. Pro Business, API Business and
// Enterprise have no self-serve step above them, so they get no
// recommendation; in-place plan changes stay with the billing portal.
// A free account is offered the MCP-only Pro price when one is on sale.
const NEXT_PLAN_BY_TIER_GROUP: Record<string, string> = {
  free: MCP_OFFER_PLANS.find((plan) => plan.tierGroup === 'pro' && plan.currentForCheckout)?.planKey ?? 'pro_monthly',
  pro: 'pro_business_monthly',
  api_starter: 'api_business',
};

/**
 * The plan to offer a caller whose current plan is `planKey` (`'free'` for a
 * free account). An unknown or missing plan gets no recommendation: guessing
 * Pro for a paid caller whose row lacks a plan key would offer a downgrade.
 */
export function recommendedPlanFor(planKey: string | undefined): string | undefined {
  const tierGroup = PLANS.find((plan) => plan.planKey === planKey)?.tierGroup;
  const next = tierGroup === undefined ? undefined : NEXT_PLAN_BY_TIER_GROUP[tierGroup];
  return next !== undefined && SELLABLE_PLANS.includes(next) ? next : undefined;
}

// The cheapest self-serve plan in the caller's line that carries the feature.
// Pro is the one step up for a free account in general, but Pro lacks these
// features, so a free account is pointed at Pro Business instead.
const FEATURE_PLAN_BY_TIER_GROUP: Record<McpPlanFeature, Record<string, string>> = {
  travelRiskAssessment: {
    free: 'pro_business_monthly',
    pro: 'pro_business_monthly',
    api_starter: 'api_business',
  },
};

/** The plan to offer a caller whose plan lacks `feature`, as `recommendedPlanFor` does for a tier. */
export function recommendedPlanForFeature(planKey: string | undefined, feature: McpPlanFeature): string | undefined {
  const tierGroup = PLANS.find((plan) => plan.planKey === planKey)?.tierGroup;
  const next = tierGroup === undefined ? undefined : FEATURE_PLAN_BY_TIER_GROUP[feature][tierGroup];
  return next !== undefined && SELLABLE_PLANS.includes(next) ? next : undefined;
}

/** Details for an MCP-only offer plan, or undefined for public/non-MCP plans. */
export function mcpOfferPlan(plan: string | undefined): {
  planKey: string;
  priceCents: number;
  priceUsd: number;
  priceFormatted: string;
  standardPriceCents?: number;
  standardPriceFormatted?: string;
  savingsPercent?: number;
} | undefined {
  const offer = MCP_OFFER_PLANS.find((candidate) => candidate.planKey === plan);
  if (!offer) return undefined;
  const priceUsd = offer.priceCents / 100;
  const standardPlan = PUBLIC_PLANS.find(
    (candidate) =>
      candidate.tierGroup === offer.tierGroup
      && candidate.billingPeriod === offer.billingPeriod
      && candidate.selfServe
      && candidate.currentForCheckout
      && typeof candidate.price === 'number'
      && candidate.price > 0,
  );
  const standardPriceCents = standardPlan && typeof standardPlan.price === 'number'
    ? Math.round(standardPlan.price * 100)
    : undefined;
  const hasSavingsAnchor = standardPriceCents !== undefined && standardPriceCents > offer.priceCents;
  const savingsPercent = hasSavingsAnchor
    ? Math.round((1 - offer.priceCents / standardPriceCents) * 100)
    : undefined;
  return {
    planKey: offer.planKey,
    priceCents: offer.priceCents,
    priceUsd,
    priceFormatted: priceUsd.toFixed(2),
    ...(hasSavingsAnchor && savingsPercent !== undefined && savingsPercent > 0
      ? {
          standardPriceCents,
          standardPriceFormatted: (standardPriceCents / 100).toFixed(2),
          savingsPercent,
        }
      : {}),
  };
}

/**
 * The sentence that names an MCP-only plan's price in a denial, or undefined
 * for any other plan. ChatGPT replaces `nextStep` wholesale (host-policy.ts),
 * so the price never reaches an inform-only host.
 */
export function mcpOfferSentence(plan: string | undefined): string | undefined {
  const offer = mcpOfferPlan(plan);
  if (!offer) return undefined;
  return `Pro is $${offer.priceFormatted} a month for accounts that connect through MCP: `
    + `open ${mcpFreeUpgradeUrl('refusal')} to upgrade in your browser.`;
}
