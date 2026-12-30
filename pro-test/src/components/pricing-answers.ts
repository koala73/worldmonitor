import { planReviewPath } from '../../../shared/plan-review';
import { DASHBOARD_PATH } from '../routes';
import en from '../locales/en.json';

export interface PricingTier {
  name: string;
  localeKey?: string;
  monthlyPrice?: number;
  annualPrice?: number | null;
  monthlyProductId?: string;
  annualProductId?: string;
}

const uses = {
  pro: 'Pro is for personal research by one person. It includes WM Analyst, alerts and scheduled digests.',
  proBusiness: 'Pro Business covers client work and employer reporting for one named user. It includes WM Analyst, a commercial license and report exports.',
  api: 'API Starter includes REST keys, the Python SDK and API-managed webhooks for internal tools. Pro and Pro Business do not include REST keys.',
  apiBusiness: 'API Business includes REST keys and the Python SDK for customer-facing products. Redistribution limits and data source licenses apply.',
};
const freeSummary = 'The free dashboard costs $0 and needs no account.';
type Plan = keyof typeof uses;

export interface PricingAnswer {
  text: string;
  label: string;
  href: string;
  /** Selection for the next question, even when this answer has no price. */
  plan: Plan | undefined;
}

function planKey(tier: PricingTier | undefined): Plan | undefined {
  const key = tier?.localeKey;
  return key && Object.hasOwn(uses, key) ? key as Plan : undefined;
}

function listPrice(tier: PricingTier, annual: boolean): string | undefined {
  const { monthlyPrice: monthly, annualPrice: yearly } = tier;
  if (!tier.monthlyProductId || !monthly || !Number.isFinite(monthly) || monthly < 0) return;
  const base = `${tier.name} costs $${monthly.toFixed(2)}/month`;
  if (!tier.annualProductId || !yearly || !Number.isFinite(yearly) || yearly < 0) {
    return annual ? undefined : `${base} (USD).`;
  }
  const savings = Math.round((1 - yearly / (monthly * 12)) * 100);
  const discount = savings > 0 ? ` Save ${savings}% with annual billing.` : '';
  return `${base} or $${yearly.toFixed(2)}/year (USD).${discount}`;
}

// Match only published buying topics. The question never becomes a URL, a
// request to WM Analyst or a checkout intent.
export function answerPricingQuestion(question: string, tiers: PricingTier[], previous?: Plan): PricingAnswer {
  const q = question.trim().toLowerCase().replace(/\s+/g, ' ');
  // Match longer names first. "Free trial" and "free demo" describe offers, not tiers.
  const planNames = /\b(pro business|pro|api starter|api business|free(?!\s+(trials?|demos?)\b)|enterprise)\b/g;
  const mentions = q.match(planNames) ?? [];
  const names = new Set(mentions);
  const topic = q.replace(planNames, '#');
  const enterprise = names.has('enterprise');
  // "And" must join two tiers, not two properties like "free and available".
  const compareTiers = names.size > 1 && (/\b(compare|difference|vs|versus|between|than|or)\b/.test(q)
    || (!enterprise && /#\s*(and|&)\s*#/.test(topic)));
  // A directional upgrade selects the destination, even when the source is Free.
  const upgrade = !compareTiers && mentions.length === 2 && /\bupgrad(e|ing) from # to #/.test(topic);
  if (upgrade && names.size > 1) names.delete(mentions[0]);
  const trial = /\b(trials?|try|demos?)\b/.test(q);
  // In "Are API Starter keys free?", free describes access to the named tier.
  if (!compareTiers && (names.size > 1 || trial) && !/\bfree (plan|tier|dashboard)\b/.test(q)) names.delete('free');
  // Neutral replies keep the selection. A comparison has no single named plan.
  const named = names.size === 1 ? tiers.find(t => names.has(t.name.toLowerCase())) : undefined;
  const selected = names.size ? planKey(named) : previous;
  function compare(text: string, plan = selected): PricingAnswer {
    return { text, label: 'Compare plans', href: '/pro#pricing', plan };
  }

  if (/\b(on[- ]premises?|sso|scim)\b/.test(q) || (enterprise && !compareTiers)) {
    return { text: 'Enterprise has custom pricing for shared deployments, SSO and on-premises hosting. The other plans are available online without a call.', label: 'Enterprise enquiries', href: '/pro#enterprise-contact', plan: undefined };
  }
  if (/\b(cancel|cancellation|unsubscribe)\b/.test(q)) return compare(en.pricing.cancelAnytime);
  if (compareTiers || (names.size > 1 && !names.has('free'))) {
    const summaries = Array.from(names, name => {
      if (name === 'free') return freeSummary;
      if (name === 'enterprise') return 'Enterprise has custom pricing for shared deployments.';
      const tier = tiers.find(t => t.name.toLowerCase() === name);
      const key = planKey(tier);
      if (!tier || !key) return undefined;
      return [listPrice(tier, false), uses[key]].filter(Boolean).join(' ');
    });
    return compare(summaries.includes(undefined) ? 'Check the plan cards for the current options and prices.' : summaries.join(' '));
  }
  const work = /\b(commercial(?:ly)?|clients?|employer|company|at work|for work|work use|exports?)\b/.test(topic);
  const integration = /\b(integrations?|integrate|slack|teams|discord|telegram|email|alerts?|digests?|webhooks?|mcp|claude|gpt|chatgpt)\b/.test(q);
  const apiPlan = selected === 'apiBusiness' ? selected : 'api';
  const api = /\b(apis?|rest|sdks?|python|programmatic)\b/.test(topic)
    || (selected === apiPlan && /\bkeys?\b/.test(topic));
  const license = /\blicen[cs](es?|ing)\b/.test(q);
  if (trial || (!upgrade && /\bfree\b/.test(q))) {
    if (api || (!trial && selected === apiPlan)) {
      return compare('REST keys require a paid plan. ' + uses[apiPlan]);
    }
    if (work || license) return compare('Free access does not include a commercial license. ' + uses.proBusiness);
    if (/\b(mcp|claude|chatgpt|gpt)\b/.test(q)) {
      return compare('A free account gets up to 5 cached MCP calls a day, including from Claude or ChatGPT. Pro adds live-data tools.');
    }
    if (integration) return compare('Compare Free and paid plans for alerts and integrations.');
    const trialPlan = selected && tiers.find(t => t.localeKey === selected)?.name;
    return { text: `${freeSummary} No card or time limit. We list no separate ${trialPlan ?? 'Pro'} trial. WM Analyst is a paid feature.`, label: 'Open free dashboard', href: DASHBOARD_PATH, plan: selected };
  }
  // Only preselect an interval the buyer asks for, e.g. “monthly instead of annual”.
  const requested = q.replace(/\b(instead of|rather than|not|no|without|don['’]t)\s+(?:want |pay |paying )?(?:by )?(annual(?:ly)?|year(?:ly)?|month(?:ly)?)\b/g, '');
  const monthly = /\bmonth(?:ly)?\b/.test(requested);
  const yearly = /\b(annual(?:ly)?|year(?:ly)?)\b/.test(requested);
  if ((monthly && yearly) || (!monthly && !yearly && requested !== q)) {
    return compare('Choose monthly or annual billing on the pricing page to review the total.');
  }
  const annual = yearly || (!monthly && /\b(discounts?|sav(?:e|ings))\b/.test(q));
  const price = annual || monthly || /\b(prices?|pricing|costs?|billing|how much)\b/.test(q);
  if (!price && /\b(checkout|sign ?up|sign ?in|buy|purchase|subscribe|account|payment)\b/.test(q)) {
    return compare('Choose a plan and billing period, then select Get Started. Sign in or create an account and review taxes, discounts and the final total before paying. No sales call is required.');
  }

  const personal = /\b(personal|individual|solo)\b/.test(q);
  const analyst = /\bwm analyst\b/.test(q);
  if (/\b(compare|which plan|what plan|difference|vs|versus)\b/.test(q) && !api && !integration) {
    return compare(freeSummary + ' Use Pro for personal research, Pro Business for client work, API Starter for internal REST or SDK access and API Business for customer-facing apps.');
  }

  // Match a whole summary request so "Does Pro include refunds?" stays unsupported.
  const summary = names.size === 1 && (!/\w/.test(topic)
    || /^(what does # include|what('s| is) included (in|with) #|# features)[?.!]*$/.test(topic));
  let plan: Plan;
  if (/\b(redistribution|customer-facing)\b/.test(topic)) plan = 'apiBusiness';
  else if (api) plan = apiPlan;
  else if (work) plan = selected && selected !== 'pro' ? selected : 'proBusiness';
  else if (upgrade || summary || personal || license || analyst || integration || price || /^[\s#]*plans?[\s#?.!]*$/.test(topic)) plan = selected ?? 'pro';
  else return compare('I can help with pricing, billing, licenses and integrations. Try “What does Pro cost?”');

  const tier = tiers.find(t => t.localeKey === plan);
  const prices = tier && listPrice(tier, annual);
  if (!prices) return compare('I can’t confirm that price. Check the plan cards for available billing periods.', plan);
  let details = uses[plan];
  if (analyst) {
    details = `${tier.name} includes WM Analyst in the Pro dashboard.`;
  } else if (integration && (plan === 'pro' || plan === 'proBusiness')) {
    details = 'Pro and Pro Business support Slack, Teams, Discord, Telegram, email and webhooks for alerts and digests. Connect Claude or ChatGPT via OAuth MCP. REST keys and API-managed webhooks require an API plan.';
  }
  return {
    plan,
    text: `${prices} ${details}`,
    label: `Review ${tier.name} ${annual ? 'annually' : 'monthly'}`,
    href: planReviewPath(plan, annual ? 'annual' : 'monthly'),
  };
}
