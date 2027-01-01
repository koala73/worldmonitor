import { useState, useEffect, useSyncExternalStore } from 'react';
import { Check, ShieldCheck, ArrowRight, Loader2, Link2 } from 'lucide-react';
import { planReviewPath } from '../../../shared/plan-review';
import { reopenAnnualSwitchStatus, subscribeCheckoutPhase, type CheckoutPhase } from '../services/checkout';
import { annualSwitchState, subscribeAnnualSwitch } from '../services/annual-switch-state';
import { createTimeoutSignal } from '../services/timeout-signal';
import { CheckoutConsent } from './CheckoutConsent';
import { PricingAssistant } from './PricingAssistant';
import type { PricingTier } from './pricing-answers';
import { t, tArray, currentLanguageBase } from '../i18n';
import { activePromo, formatPromoEnd, type PromoCampaign } from '../../../shared/promo-campaign';

// Static fallback from build-time generation (used while fetching live prices)
import fallbackTiers from '../generated/tiers.json';
import { resolveCheckoutProduct, resumedBillingMode } from './pricing-billing-mode';
import { parseCheckoutIntentFromSearch } from '../services/checkout-intent-url';
import { promoPricingForTier, type PromoPricing } from './pricing-promo';
import { currentVisitorLocale, isMainlandChinaVisitor, weChatPassProductId } from './pricing-wechat-pass';

interface Tier extends PricingTier {
  description: string;
  features: string[];
  /** License/commercial-use callouts, rendered green + distinct from features. */
  highlightFeatures?: string[];
  highlighted?: boolean;
  price?: number | null;
  period?: string;
  cta?: string;
  href?: string;
}

import {
  fetchWithProFailover,
  resolveProApiBase,
  resolveProEndpointFallbackUrl,
} from '../../../shared/checkout-api-origin';

export function usePricingData(): Tier[] | null {
  const [tiers, setTiers] = useState<Tier[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    const apiBase = resolveProApiBase();
    const fallbackUrl = resolveProEndpointFallbackUrl(apiBase, '/product-catalog');
    const loadCatalog = async (): Promise<void> => {
      try {
        const res = await fetchWithProFailover(
          `${apiBase}/product-catalog`,
          fallbackUrl,
          (url) => fetch(url, { signal: createTimeoutSignal(5000) }),
        );
        const data = res.ok ? await res.json() : null;
        if (Array.isArray(data?.tiers)) {
          if (!cancelled) setTiers(data.tiers);
          return;
        }
      } catch {
        /* Use the published list prices when the live catalog is unreachable. */
      }
      if (!cancelled) setTiers(fallbackTiers);
    };
    void loadCatalog();
    return () => { cancelled = true; };
  }, []);

  return tiers;
}

/**
 * The running promotion, set only after mount so it never reaches prerendered
 * HTML or structured data, and cleared at its end instant on a page left open.
 */
export function useActivePromo(): PromoCampaign | null {
  const [promo, setPromo] = useState<PromoCampaign | null>(null);
  useEffect(() => {
    const running = activePromo(Date.now());
    setPromo(running);
    if (!running) return;
    const timer = setTimeout(() => setPromo(null), Math.max(0, running.endsAtMs - Date.now()));
    return () => clearTimeout(timer);
  }, []);
  return promo;
}

/** The promotion's last minute in the reader's locale and time zone. */
function promoEndLabel(promo: PromoCampaign): string {
  return formatPromoEnd(promo.endsAtMs, currentLanguageBase());
}

/** One line above the tier grid naming the offer, its figures and its end. */
function PromoStrip({ pricing, endLabel }: { pricing: PromoPricing; endLabel: string }) {
  const vsMonthly = pricing.savingsVsMonthlyPct !== null && pricing.monthlyTotalLabel !== null;
  const headline = vsMonthly
    ? t('pricing.promo.stripHeadline', { savings: pricing.savingsVsMonthlyPct, perMonth: pricing.perMonthLabel })
    : t('pricing.promo.stripHeadlineYearlyOnly', { percent: pricing.percentOff });
  const detail = vsMonthly
    ? t('pricing.promo.stripDetail', {
      promoPrice: pricing.promoLabel,
      monthlyTotal: pricing.monthlyTotalLabel,
      listPrice: pricing.listLabel,
    })
    : t('pricing.promo.stripDetailYearlyOnly', {
      promoPrice: pricing.promoLabel,
      listPrice: pricing.listLabel,
    });
  // Headline and detail are one block: the detail carries the monthly
  // reference, the first-year qualifier and the renewal price, so it is never
  // hidden. The offer end is a label on the headline row, away from the
  // cancel sentence, so it never reads as the date by which to cancel.
  //
  // Phones skip the strip, and on laptops it stays two rows: any taller and
  // the checkout buttons drop below the first screen (#10843). The Pro card
  // carries the same figures, renewal price, end and cancel terms.
  return (
    <div
      data-promo-strip=""
      className="hidden md:block mb-5 mx-auto max-w-6xl text-center border border-wm-green/30 bg-wm-card rounded-xl px-5 py-2.5"
    >
      <p className="font-display text-base font-medium text-wm-green">
        {headline}
        <span
          data-promo-ends=""
          className="ml-3 align-middle whitespace-nowrap text-xs font-mono font-normal text-wm-muted"
        >
          {t('pricing.promo.stripEnds', { date: endLabel })}
        </span>
      </p>
      <p className="mt-1 text-sm text-wm-text">{detail}</p>
    </div>
  );
}

/**
 * Stable per-tier key: the generated `localeKey` when present, else the
 * lowercased display name. Used both for locale lookup and for identifying
 * the tier that renders outside the card grid.
 */
function tierKey(tier: Tier): string {
  return tier.localeKey ?? tier.name.toLowerCase();
}

/** The tier that renders as a full-width band below the self-serve columns. */
const BAND_TIER_KEY = 'enterprise';

/**
 * Look up localized copy for a catalog tier, falling back to the catalog
 * value when the locale hasn't translated this tier yet. Generated tiers
 * carry a stable localeKey so display-name changes do not affect lookup.
 */
export function localizeTier(tier: Tier): {
  description: string;
  features: string[];
  highlightFeatures?: string[];
  cta?: string;
} {
  const key = tierKey(tier);
  const description = t(`pricing.tiers.${key}.description`, { defaultValue: tier.description });
  const features = tArray(`pricing.tiers.${key}.features`) ?? tier.features;
  // License callouts (e.g. "No commercial use") live on the catalog as
  // highlightFeatures; fall back to the English catalog when the locale has
  // not translated them yet — same pattern as features.
  const highlightFeatures =
    tArray(`pricing.tiers.${key}.highlightFeatures`) ?? tier.highlightFeatures;
  // Resolve CTA priority: locale-specific tier override → catalog tier.cta →
  // undefined (so getCtaProps applies the generic localized fallback). The
  // SENTINEL trick lets us detect "key missing" vs "key resolves to empty".
  const SENTINEL = '__no_locale_cta__';
  const localeCta = t(`pricing.tiers.${key}.cta`, { defaultValue: SENTINEL });
  const cta = localeCta !== SENTINEL ? localeCta : tier.cta;
  return { description, features, highlightFeatures, cta };
}

export function formatPrice(tier: Tier, billing: 'monthly' | 'annual'): { amount: string; suffix: string } {
  // Free tier
  if (tier.price === 0) {
    return { amount: "$0", suffix: t('pricing.suffixForever') };
  }
  // Enterprise / custom
  if (tier.price === null && tier.monthlyPrice === undefined) {
    return { amount: t('pricing.amountCustom'), suffix: t('pricing.suffixTailored') };
  }
  // API tier (monthly only)
  if (tier.annualPrice === null && tier.monthlyPrice !== undefined) {
    return { amount: `$${tier.monthlyPrice}`, suffix: t('pricing.suffixPerMonth') };
  }
  // Pro tier with toggle
  if (billing === 'annual' && tier.annualPrice != null) {
    return { amount: `$${tier.annualPrice}`, suffix: t('pricing.suffixPerYear') };
  }
  return { amount: `$${tier.monthlyPrice}`, suffix: t('pricing.suffixPerMonth') };
}

export function checkoutPriceLabel(price: ReturnType<typeof formatPrice>, period: 'monthly' | 'annual', promo: PromoPricing | null) {
  return promo && period === 'annual'
    ? `${promo.promoLabel} ${t('pricing.promo.suffixFirstYear')}. ${t('pricing.promo.annualNoteShortYearlyOnly', { listPrice: promo.listLabel })}`
    : `${price.amount}${price.suffix}`;
}

export function ProPriceEstimate({ productId, billing }: { productId: string; billing: 'monthly' | 'annual' }) {
  const [estimate, setEstimate] = useState<{ productId: string; billing: string; country: string; total: string; tax: string }>();
  useEffect(() => {
    let cancelled = false;
    setEstimate(undefined);
    async function load() {
      const url = `${resolveProApiBase()}/product-catalog?preview=${encodeURIComponent(productId)}`;
      const response = await fetch(url, { signal: createTimeoutSignal(4000) });
      if (!response.ok) return;
      const quote = await response.json();
      if (cancelled || quote?.productId !== productId || quote.billing !== billing ||
          !/^[A-Z]{2}$/.test(quote.country) || !/^[A-Z]{3}$/.test(quote.currency) ||
          !Number.isSafeInteger(quote.total) || quote.total <= 0 ||
          !Number.isSafeInteger(quote.tax) || quote.tax < 0 || quote.tax > quote.total) return;
      const money = new Intl.NumberFormat(currentLanguageBase(), {
        style: 'currency', currency: quote.currency, currencyDisplay: 'code',
      });
      const scale = 10 ** (money.resolvedOptions().maximumFractionDigits ?? 2);
      setEstimate({
        productId, billing, country: quote.country,
        total: money.format(quote.total / scale),
        tax: money.format(quote.tax / scale),
      });
    }
    void load().catch(() => { /* Keep the USD list price. */ });
    return () => { cancelled = true; };
  }, [productId, billing]);

  if (estimate?.productId !== productId || estimate.billing !== billing) return null;
  return (
    <p data-pro-estimate="" className="mt-2 text-xs leading-relaxed tabular-nums text-wm-muted">
      <span className="block font-medium text-wm-text">
        {t('pricing.estimatedTotal', { defaultValue: 'Estimated total ({{country}}) {{total}}', country: estimate.country, total: estimate.total })}
      </span>
      {t('pricing.estimatedTax', { defaultValue: 'Includes {{tax}} tax. Final price at checkout.', tax: estimate.tax })}
    </p>
  );
}

type CtaProps =
  | { type: 'link'; label: string; href: string; external: boolean }
  | { type: 'checkout'; label: string; productId: string; billedMonthlyOnly: boolean };

/**
 * Is this href pointing back at our own product surface (so a
 * same-tab navigation is the natural UX), or to something genuinely
 * off-platform (mailto, external docs) where a new tab is preferred?
 *
 * Anchors (`#pricing`) and relative paths are treated as in-product.
 * `mailto:` / `tel:` and any other-origin http(s) URLs are external.
 */
function isInProductHref(href: string): boolean {
  if (!href || href === '#' || href.startsWith('#')) return true;
  // Exclude protocol-relative URLs (//cdn.evilhost.com/x) — they LOOK
  // like leading-slash paths but browsers resolve them to a different
  // origin. Only true absolute paths (`/foo`, `/foo/bar`) are in-product.
  if (href.startsWith('/') && !href.startsWith('//')) return true;
  // Catch relative paths without a leading slash: `pricing`, `./dashboard`,
  // `../foo`. `new URL('pricing')` throws without a base — those were
  // hitting the catch branch below and being misclassified as external.
  // Resolve against the current origin to determine whether the result
  // lands on our product surface.
  const looksRelative = !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('//');
  try {
    const base = typeof window !== 'undefined' ? window.location.href : 'https://worldmonitor.app/';
    const url = new URL(href, looksRelative ? base : undefined);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return url.hostname === 'worldmonitor.app' ||
           url.hostname.endsWith('.worldmonitor.app') ||
           // localhost dev-server case so relative CTAs work in pro-test
           url.hostname === 'localhost' ||
           url.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

function getCtaProps(tier: Tier, billing: 'monthly' | 'annual'): CtaProps {
  if (tier.cta && tier.href && tier.price === 0) {
    // Free tier on an in-product href (e.g. worldmonitor.app dashboard)
    // should open in-place. Only send to a new tab when the href is
    // genuinely off-platform (unusual for free tier but possible).
    return {
      type: 'link',
      label: tier.cta,
      href: tier.href,
      external: !isInProductHref(tier.href),
    };
  }
  if (tier.cta && tier.href && tier.price === null) {
    // Enterprise is typically `mailto:` → external remains true so the
    // OS mail client opens in its own window. Any hypothetical in-
    // product enterprise href would navigate same-tab instead.
    return {
      type: 'link',
      label: tier.cta,
      href: tier.href,
      external: !isInProductHref(tier.href),
    };
  }
  const resolved = resolveCheckoutProduct(tier, billing);
  if (resolved) {
    // Honor per-tier CTA text from the catalog (e.g. "Start Pro",
    // "Subscribe") when present; fall back to a localized generic label
    // so paid checkout buttons aren't English-only on non-English locales.
    // billedMonthlyOnly (#4946 round 4): with the page toggle on Annual, a
    // monthly-only tier (API Business) still checks out its monthly product
    // — the card renders an explicit "billed monthly" note so entering
    // checkout from an annual-selected state is never a silent surprise.
    return {
      type: 'checkout',
      label: tier.cta ?? t('pricing.cta.checkoutDefault'),
      productId: resolved.productId,
      billedMonthlyOnly: resolved.billedMonthlyOnly,
    };
  }
  return { type: 'link', label: t('pricing.cta.learnMore'), href: '#', external: false };
}

const PRIMARY_CTA_CLASS = 'border border-wm-green bg-wm-green text-wm-bg hover:bg-green-300';
// Every plan's CTA must read as a button: grey-on-grey made the non-Pro plans
// look like they had no way to buy (a customer asked how to get API Starter).
export const SECONDARY_CTA_CLASS = 'border border-wm-green text-wm-green bg-wm-green/10 hover:bg-wm-green/20';

function PlanLink({ path, name }: { path: string; name: string }) {
  const [result, setResult] = useState<'copied' | 'manual'>();
  useEffect(() => {
    if (result !== 'copied') return;
    const timer = setTimeout(() => setResult(undefined), 2500);
    return () => clearTimeout(timer);
  }, [result]);

  const label = t('pricing.copyPlanLink');
  return (
    <div className="text-center text-xs text-wm-muted">
      <a href={path} aria-label={`${label} · ${name}`} className="inline-flex items-center gap-1 min-h-8 hover:text-wm-green" onClick={async (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        try {
          await navigator.clipboard.writeText(event.currentTarget.href);
          setResult('copied');
        } catch {
          setResult('manual');
        }
      }}>
        <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
        <span role="status">{result === 'copied' ? t('pricing.linkCopied') : label}</span>
      </a>
      {result === 'manual' && (
        <input readOnly autoFocus aria-label={label} className="block w-full bg-wm-bg p-2"
          value={new URL(path, window.location.origin).href} onFocus={event => event.currentTarget.select()} />
      )}
    </div>
  );
}

/**
 * The tier CTA — rendered identically by the card columns, the Enterprise
 * band and the review page, so the checkout spinner/disabled semantics and the
 * external-link rel policy can never drift between them.
 */
export function TierCta({ cta, highlighted, loadingProductId, rateLimited, onCheckout }: {
  cta: CtaProps;
  highlighted: boolean;
  loadingProductId: string | null;
  rateLimited: boolean;
  onCheckout: (productId: string) => void;
}) {
  if (cta.type === 'link') {
    return (
      <a
        href={cta.href}
        target={cta.external ? "_blank" : undefined}
        rel={cta.external ? "noreferrer" : undefined}
        className={`flex w-full items-center justify-center gap-1.5 text-center py-2.5 px-4 rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-wm-green/50 ${
          highlighted ? PRIMARY_CTA_CLASS : SECONDARY_CTA_CLASS
        }`}
      >
        {cta.label} <ArrowRight className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
      </a>
    );
  }

  const isLoading = loadingProductId === cta.productId;
  const isDisabled = isLoading || rateLimited;
  // Only the clicked tier disables while sign-in or checkout is loading.
  // The service guards repeated clicks until that attempt settles.
  // Assent sits immediately above the button, inside the same fragment, so a
  // card can never render the CTA without it (#6976).
  return (
    <>
    <CheckoutConsent />
    <button
      onClick={() => onCheckout(cta.productId)}
      disabled={isDisabled}
      aria-busy={isLoading || undefined}
      className={`flex w-full items-center justify-center gap-1.5 text-center py-2.5 px-4 rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-wm-green/50 ${
        isLoading ? 'cursor-wait opacity-70' : rateLimited ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
      } ${
        highlighted ? PRIMARY_CTA_CLASS : SECONDARY_CTA_CLASS
      }`}
    >
      {isLoading ? (
        <>
          <Loader2 className="w-4 h-4 shrink-0 animate-spin" strokeWidth={1.5} aria-hidden="true" />
          <span>{t('pricing.opening')}</span>
        </>
      ) : (
        <>
          {cta.label} <ArrowRight className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
        </>
      )}
    </button>
    </>
  );
}

/**
 * Second way to buy a plan for visitors in mainland China: 30 days paid once
 * by WeChat Pay, which Dodo offers only on one-time checkouts. Sits under the
 * plan's own button and is visibly the lesser choice, so the subscription stays
 * the default. The consent line above the plan button covers both.
 */
function WeChatPassCta({ productId, loadingProductId, rateLimited, onCheckout }: {
  productId: string;
  loadingProductId: string | null;
  rateLimited: boolean;
  onCheckout: (productId: string) => void;
}) {
  const isLoading = loadingProductId === productId;
  return (
    <div className="mt-3">
      <button
        type="button"
        data-wechat-pass=""
        onClick={() => onCheckout(productId)}
        disabled={isLoading || rateLimited}
        aria-busy={isLoading || undefined}
        className={`flex w-full items-center justify-center gap-1.5 py-2 px-4 rounded-md text-sm font-medium border border-wm-border text-wm-text transition-colors hover:border-wm-green hover:text-wm-green focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-wm-green/50 ${
          isLoading ? 'cursor-wait opacity-70' : rateLimited ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
        }`}
      >
        {isLoading ? (
          <>
            <Loader2 className="w-4 h-4 shrink-0 animate-spin" strokeWidth={1.5} aria-hidden="true" />
            <span>{t('pricing.opening')}</span>
          </>
        ) : t('pricing.wechatPass.cta')}
      </button>
      <p className="mt-1.5 text-xs text-wm-muted text-center">{t('pricing.wechatPass.note')}</p>
    </div>
  );
}

function readPlanReview() {
  const query = new URLSearchParams(window.location.search);
  const [period, extra] = query.getAll('billing');
  if (extra !== undefined || query.has('wm_reactivate_plan')) return;
  if (period !== 'monthly' && period !== 'annual') return;
  const tier = fallbackTiers.find(item => window.location.hash === `#plan-${item.localeKey}`);
  if (tier && (period === 'annual' ? tier.annualProductId : tier.monthlyProductId)) {
    return { key: tier.localeKey, period } as const;
  }
}

export function useCheckoutStatus() {
  // Loading state is driven by the service's checkout phase. Only the
  // auth loading and `creating_checkout` phases disable the clicked CTA.
  // During the Clerk modal window, phase stays idle —
  // the modal backdrop is the user's feedback, so locking the pricing
  // section underneath adds no value and creates recovery problems
  // (watchdogs, DOM polling) that we don't need.
  const [phase, setPhase] = useState<CheckoutPhase>({ kind: 'idle' });
  const loadingProductId = phase.kind === 'loading_auth' || phase.kind === 'creating_checkout'
    ? phase.productId : null;
  const rateLimited = phase.kind === 'rate_limited';
  useEffect(() => subscribeCheckoutPhase(setPhase), []);
  return { loadingProductId, rateLimited };
}

export function PricingSection({ onCheckout, userId }: {
  userId?: string;
  onCheckout: (productId: string, review?: string, switchUserId?: string) => void;
}) {
  const plan = useSyncExternalStore(subscribeAnnualSwitch, () => annualSwitchState(userId ?? null), () => undefined);
  // Capture the product before App consumes the one-use sign-in URL.
  const [resumeProduct] = useState(() => {
    const previous: unknown = window.history.state?.pricingProductId;
    return parseCheckoutIntentFromSearch(window.location.search)?.productId
      ?? (typeof previous === 'string' ? previous : undefined);
  });
  const [hasDiscount] = useState(() => {
    const query = new URLSearchParams(window.location.search);
    return query.has('discount') || query.has('wm_checkout_discount');
  });
  const [reviewPlan, setReviewPlan] = useState(() => resumeProduct ? undefined : readPlanReview());
  const [selectedBilling, setBilling] = useState<'monthly' | 'annual'>(reviewPlan?.period);
  useEffect(() => {
    // A second plan link with the same query only changes the fragment.
    // Ordinary anchors clear the highlight without changing the billing toggle.
    const syncReview = () => {
      const next = readPlanReview();
      setReviewPlan(next);
      if (next) setBilling(next.period);
    };
    window.addEventListener('hashchange', syncReview);
    return () => window.removeEventListener('hashchange', syncReview);
  }, []);
  const [defaultBilling] = useState<'monthly' | 'annual'>(() => {
    const planKey = new URLSearchParams(window.location.search).get('wm_reactivate_plan');
    // API monthly keys have no period suffix. Unknown links use the public default.
    return planKey && ['pro_monthly', 'pro_monthly_mcp', 'pro_business_monthly', 'api_starter', 'api_business'].includes(planKey)
      ? 'monthly' : 'annual';
  });
  const { loadingProductId, rateLimited } = useCheckoutStatus();
  const catalog = usePricingData();
  const TIERS = catalog?.length ? catalog : fallbackTiers;
  const billing = selectedBilling ?? resumedBillingMode(TIERS, resumeProduct) ?? defaultBilling;
  const promo = useActivePromo();
  const promoTier = promo ? TIERS.find((tier) => tier.annualProductId === promo.productId) : undefined;
  const promoStripPricing = promoTier ? promoPricingForTier(promoTier, promo) : null;
  const promoEnd = promo ? promoEndLabel(promo) : '';
  // Enterprise leaves the card grid and renders as a full-width band below
  // it: it is the only non-self-serve tier, and pulling it out keeps the grid
  // at exactly five columns so the Personal/Commercial axis header can span
  // 1-2 / 3-5 at xl. Partitioning by key (not index) so a catalog reorder or
  // a live payload that omits Enterprise degrades to "no band", never to a
  // mislabelled column.
  const gridTiers = TIERS.filter(tier => tierKey(tier) !== BAND_TIER_KEY);
  const bandTier = TIERS.find(tier => tierKey(tier) === BAND_TIER_KEY);

  // Decided after mount: the page is prerendered, and the visitor's time zone
  // and languages exist only in the browser.
  const [showWeChatPass, setShowWeChatPass] = useState(false);
  useEffect(() => setShowWeChatPass(isMainlandChinaVisitor(currentVisitorLocale())), []);

  return (
    <section id="pricing" className="pt-20 pb-24 px-4 sm:px-6 border-t border-wm-border bg-wm-bg">
      <PricingAssistant tiers={TIERS} />
      <div className="max-w-7xl mx-auto">
        {/* Header. The promotion strip (md and up) sits under it with a
            tighter gap, so the checkout buttons stay in a 1440x900 first
            screen with the site's own fonts loaded (#10843). */}
        <div className={`text-center mb-10 ${promo && promoStripPricing ? 'md:mb-6' : ''}`}>
          <h2 className="text-3xl md:text-5xl font-display font-medium tracking-tight mb-4">
            {t('pricing.headerTitle')}
          </h2>
          <p className="text-wm-muted max-w-xl mx-auto mb-8">
            {t('pricing.headerSubtitle')}
          </p>

          {/* Billing toggle — disabled while a checkout is active.
              Switching billing mid-flight would change cta.productId
              out from under the active checkout, making the spinner
              vanish from the tier the user clicked. Locking the toggle
              during the flow is the simplest correct behavior: the
              user committed to a plan by clicking Checkout. */}
          <div className="inline-flex flex-wrap items-center justify-center gap-1 max-w-full bg-wm-card border border-wm-border rounded-lg p-1">
            <button
              type="button"
              onClick={() => setBilling('monthly')}
              disabled={loadingProductId !== null}
              className={`px-3 sm:px-4 py-2 rounded-md text-xs sm:text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                billing === 'monthly'
                  ? 'bg-wm-green text-wm-bg'
                  : 'text-wm-muted hover:text-wm-text'
              }`}
            >
              {t('pricing.billingMonthly')}
            </button>
            <button
              type="button"
              onClick={() => setBilling('annual')}
              disabled={loadingProductId !== null}
              className={`px-3 sm:px-4 py-2 rounded-md text-xs sm:text-sm font-medium transition-colors flex items-center gap-1.5 sm:gap-2 disabled:cursor-not-allowed disabled:opacity-60 ${
                billing === 'annual'
                  ? 'bg-wm-green text-wm-bg'
                  : 'text-wm-muted hover:text-wm-text'
              }`}
            >
              {/* Lock billing toggle ONLY during creating_checkout (narrow
                  post-auth window). Through the Clerk modal the toggle
                  is covered by the backdrop anyway; locking during the
                  modal was unnecessary. */}
              {t('pricing.billingAnnual')}
            </button>
          </div>

          {/* Cancellation terms follow the EULA: cancelling stops future
              renewals and access runs to the end of the paid period. No
              partial-period refund is offered, so the note promises none. */}
          <p className="text-xs text-wm-muted mt-4">
            {t('pricing.cancelAnytime')}
          </p>
        </div>

        {promo && promoStripPricing && (
          <PromoStrip pricing={promoStripPricing} endLabel={promoEnd} />
        )}

        {/* Tier cards grid */}
        {/* 5 self-serve tiers since Pro Business was published (#5604):
            2-up on tablet, 3+2 on laptop, all five across on desktop.
            Enterprise renders below as a band, not as a sixth column.
            Each card spans three subgrid rows (header, CTA, features), spaced
            by the grid's row gap, so the CTAs sit above the feature lists and
            still line up across a row. The card's own gap-y-6 matches that gap
            and keeps the spacing where subgrid is unsupported.
            Below md the highlighted tier moves first via CSS order only, so
            DOM, tab and prerender order stay unchanged (#10843). */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-6">
          {/* Personal / Commercial axis header — xl only. It is a pair of grid
              children so the spans line up with the columns they label
              (Personal = Free + Pro, Commercial = the three licensed tiers).
              Below xl the grid wraps to 3+2 or 2-up, where a spanning header
              would sit above the wrong cards; there the per-card license
              chips carry the same story. */}
          <div className="hidden xl:block xl:col-span-2 border-t border-wm-border pt-3">
            <p className="font-mono text-xs text-wm-text">
              {t('pricing.axisPersonal')}
            </p>
            <p className="text-xs text-wm-muted mt-0.5">{t('pricing.axisPersonalNote')}</p>
          </div>
          <div className="hidden xl:block xl:col-span-3 border-t border-wm-green/50 pt-3">
            <p className="font-mono text-xs text-wm-green">
              {t('pricing.axisCommercial')}
            </p>
            <p className="text-xs text-wm-muted mt-0.5">{t('pricing.axisCommercialNote')}</p>
          </div>

          {gridTiers.map((tier) => {
            const price = formatPrice(tier, billing);
            const localized = localizeTier(tier);
            // Build a localized tier shape so getCtaProps picks the right
            // CTA label per locale (link CTAs read tier.cta directly).
            const localizedTier: Tier = { ...tier, cta: localized.cta };
            const proPlan = tierKey(tier) === 'pro' ? plan : undefined;
            const cta = getCtaProps(localizedTier, billing);
            const tierPromo = promoPricingForTier(tier, promo);
            const period = cta.type === 'checkout' && cta.billedMonthlyOnly ? 'monthly' : billing;
            const reviewPrice = checkoutPriceLabel(price, period, tierPromo);

            return (
              <div
                key={tier.name}
                id={`plan-${tierKey(tier)}`}
                aria-current={reviewPlan?.key === tierKey(tier) ? 'true' : undefined}
                className={`relative scroll-mt-20 overflow-hidden bg-wm-card rounded-xl p-6 row-span-3 grid grid-cols-1 grid-rows-subgrid gap-y-6 aria-[current=true]:ring-2 aria-[current=true]:ring-wm-green ${
                  tier.highlighted
                    ? 'border border-wm-green/40 order-first md:order-none'
                    : 'border border-wm-border'
                }`}
              >
                {tier.highlighted && (
                  <div className="absolute top-0 inset-x-0 h-0.5 bg-wm-green" aria-hidden="true" />
                )}

                {/* Header: name, description, price */}
                <div>
                  <div className="flex items-baseline justify-between gap-2 mb-1">
                    <h3 className={`font-display text-lg font-medium ${
                      tier.highlighted ? 'text-wm-green' : 'text-wm-text'
                    }`}>
                      {tier.name}
                    </h3>
                    {tier.highlighted && (
                      <span
                        data-most-popular=""
                        className="whitespace-nowrap font-mono text-xs text-wm-green"
                      >
                        {t('pricing.mostPopular')}
                      </span>
                    )}
                  </div>

                  {/* Description */}
                  <p className="text-xs text-wm-muted mb-4 leading-relaxed">{localized.description}</p>

                  {/* Price */}
                  <div>
                    {tierPromo && billing === 'annual' ? (
                      <div data-promo-price="">
                        {/* The struck reference is the price the badge's
                            percentage is measured against: twelve monthly
                            payments when known, else the yearly list price. */}
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-wm-muted tabular-nums">
                          <span className="sr-only">{t('pricing.promo.srReferencePrice')} </span>
                          {tierPromo.monthlyTotalLabel !== null ? (
                            <span>
                              <s className="font-mono">{tierPromo.monthlyTotalLabel}</s>{' '}
                              {t('pricing.promo.payingMonthly')}
                            </span>
                          ) : (
                            <s className="font-mono">{tierPromo.listLabel}{t('pricing.suffixPerYear')}</s>
                          )}
                          <span className="bg-wm-green text-wm-bg px-1.5 py-0.5 rounded text-xs font-mono font-medium">
                            {tierPromo.savingsVsMonthlyPct !== null
                              ? t('pricing.promo.badge', { percent: tierPromo.savingsVsMonthlyPct })
                              : t('pricing.promo.badge', { percent: tierPromo.percentOff })}
                          </span>
                        </div>
                        <span className="sr-only">{t('pricing.promo.srOfferPrice')} </span>
                        <span data-price-amount="" className="text-3xl sm:text-4xl xl:text-[1.75rem] font-display font-medium tabular-nums break-words hyphens-auto text-wm-text">{tierPromo.promoLabel}</span>
                        <span className="text-sm text-wm-muted ml-1 whitespace-nowrap">{t('pricing.promo.suffixFirstYear')}</span>
                        {/* Phones carry the offer end here because they skip
                            the strip; wider screens show it in the strip and
                            keep this line short so the checkout buttons stay
                            on the first screen (#10843). */}
                        <p className="mt-1 text-xs text-wm-green md:hidden">
                          {tierPromo.savingsVsMonthlyPct !== null
                            ? t('pricing.promo.annualNote', {
                              perMonth: tierPromo.perMonthLabel,
                              listPrice: tierPromo.listLabel,
                              date: promoEnd,
                            })
                            : t('pricing.promo.annualNoteYearlyOnly', {
                              listPrice: tierPromo.listLabel,
                              date: promoEnd,
                            })}
                        </p>
                        <p className="mt-1 text-xs text-wm-green hidden md:block">
                          {tierPromo.savingsVsMonthlyPct !== null
                            ? t('pricing.promo.annualNoteShort', {
                              perMonth: tierPromo.perMonthLabel,
                              listPrice: tierPromo.listLabel,
                            })
                            : t('pricing.promo.annualNoteShortYearlyOnly', {
                              listPrice: tierPromo.listLabel,
                            })}
                        </p>
                        <p data-promo-cancel="" className="mt-1 text-xs text-wm-text">
                          {t('pricing.promo.cancelNote')}
                        </p>
                      </div>
                    ) : (
                      <>
                        <span data-price-amount="" className="text-3xl sm:text-4xl xl:text-[1.75rem] font-display font-medium tabular-nums break-words hyphens-auto text-wm-text">{price.amount}</span>
                        <span className="text-sm text-wm-muted ml-1 whitespace-nowrap">{price.suffix}</span>
                        {period === 'annual' && !!tier.annualPrice && !!tier.monthlyPrice && tier.annualPrice < tier.monthlyPrice * 12 && (
                          <div className="mt-1 text-xs text-wm-muted">
                            ${(tier.annualPrice / 12).toFixed(2)}{t('pricing.suffixPerMonth')}
                            <span className="ml-2 rounded bg-wm-green/10 px-1.5 py-0.5 font-mono text-wm-green">
                              {t('pricing.saveAnnual', { percent: Math.round((1 - tier.annualPrice / (tier.monthlyPrice * 12)) * 100) })}
                            </span>
                          </div>
                        )}
                      </>
                    )}
                    {!proPlan && tierKey(tier) === 'pro' && cta.type === 'checkout' && !cta.billedMonthlyOnly &&
                      !hasDiscount && !tierPromo && promo?.productId !== cta.productId && (
                        <ProPriceEstimate productId={cta.productId} billing={billing} />
                      )}
                    {tierPromo && billing === 'monthly' && (
                      <button
                        type="button"
                        data-promo-switch=""
                        onClick={() => setBilling('annual')}
                        disabled={loadingProductId !== null}
                        className="mt-1 block text-left text-xs text-wm-green underline underline-offset-2 hover:text-green-300 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {tierPromo.savingsVsMonthlyPct !== null
                          ? t('pricing.promo.monthlyNote', { savings: tierPromo.savingsVsMonthlyPct })
                          : t('pricing.promo.monthlyNoteYearlyOnly', { percent: tierPromo.percentOff })}
                      </button>
                    )}
                    {cta.type === 'checkout' && cta.billedMonthlyOnly && (
                      <p className="mt-1 text-xs font-mono text-wm-muted">
                        {t('pricing.billedMonthlyNote', { defaultValue: 'Billed monthly — no annual plan' })}
                      </p>
                    )}
                  </div>
                </div>

                {/* CTA above the features, bottom-aligned so a link CTA without
                    the consent line still lines up with checkout buttons. */}
                <div className="flex flex-col justify-end">
                  {proPlan === 'pro_annual' || (proPlan === 'pro_monthly' && billing === 'monthly') ? (
                    <p role="status" className="rounded-md border border-wm-green/40 bg-wm-green/10 py-2.5 text-center text-sm font-medium text-wm-green">
                      {proPlan === 'pro_annual'
                        ? t('pricing.currentPlanProAnnual', { defaultValue: 'Current plan · Pro Annual' })
                        : t('pricing.currentPlanProMonthly', { defaultValue: 'Current plan · Pro Monthly' })}
                    </p>
                  ) : proPlan === 'pending' && userId ? (
                    <button type="button" className={`rounded-md py-2.5 text-sm font-medium ${SECONDARY_CTA_CLASS}`}
                      onClick={() => reopenAnnualSwitchStatus(userId)}>
                      {t('pricing.checkStatus', { defaultValue: 'Check status' })}
                    </button>
                  ) : (
                    <TierCta
                      cta={proPlan === 'pro_monthly' && cta.type === 'checkout' && billing === 'annual'
                        ? { ...cta, label: t('pricing.switchToAnnual', { defaultValue: 'Switch to Annual' }) } : cta}
                      highlighted={!!tier.highlighted}
                      loadingProductId={loadingProductId}
                      rateLimited={rateLimited || plan === 'pending'}
                      onCheckout={productId => proPlan === 'pro_monthly'
                        ? onCheckout(productId, undefined, userId)
                        : onCheckout(productId, `${tier.name} · ${reviewPrice} USD`)}
                    />
                  )}
                  {!proPlan && plan !== 'pending' && showWeChatPass && cta.type === 'checkout' && (() => {
                    const passProductId = weChatPassProductId(tierKey(tier));
                    return passProductId ? (
                      <WeChatPassCta
                        productId={passProductId}
                        loadingProductId={loadingProductId}
                        rateLimited={rateLimited}
                        onCheckout={onCheckout}
                      />
                    ) : null;
                  })()}
                </div>

                {/* Features */}
                <ul className="space-y-2.5">
                  {cta.type === 'checkout' && (
                    <li key={period} className="-mt-4">
                      <PlanLink path={planReviewPath(tierKey(tier), period)} name={tier.name} />
                    </li>
                  )}
                  {localized.features.map((feature, fi) => (
                    <li key={fi} className="flex items-start gap-2.5 text-sm leading-snug">
                      <Check className={`w-4 h-4 shrink-0 mt-0.5 ${
                        tier.highlighted ? 'text-wm-green' : 'text-wm-muted'
                      }`} strokeWidth={1.5} aria-hidden="true" />
                      <span className="text-wm-muted">{feature}</span>
                    </li>
                  ))}
                  {localized.highlightFeatures?.map((hf, hi) => (
                    <li key={`hl-${hi}`} className="flex items-start gap-2.5 text-sm leading-snug">
                      <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-wm-green" strokeWidth={1.5} aria-hidden="true" />
                      <span className="text-wm-text font-medium">{hf}</span>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>

        {/* Enterprise band — full width below the self-serve columns:
            identity + custom price on the left, features across the middle,
            Contact Sales on the right. Stacks to a single column below lg. */}
        {bandTier && (() => {
          const price = formatPrice(bandTier, billing);
          const localized = localizeTier(bandTier);
          const localizedTier: Tier = { ...bandTier, cta: localized.cta };
          const cta = getCtaProps(localizedTier, billing);

          return (
            <div
              id={`plan-${tierKey(bandTier)}`}
              data-tier-band={BAND_TIER_KEY}
              className="mt-6 bg-wm-card border border-wm-border rounded-xl p-6 md:p-8 flex flex-col gap-6 lg:flex-row lg:items-center lg:gap-10"
            >
              {/* Identity + price */}
              <div className="lg:w-72 lg:shrink-0">
                <h3 className="font-display text-lg font-medium mb-1 text-wm-text">{bandTier.name}</h3>
                <p className="text-xs text-wm-muted mb-4 leading-relaxed">{localized.description}</p>
                <div>
                  <span data-price-amount="" className="text-3xl sm:text-4xl font-display font-medium tabular-nums break-words hyphens-auto text-wm-text">{price.amount}</span>
                  <span className="text-sm text-wm-muted ml-1 whitespace-nowrap">{price.suffix}</span>
                </div>
              </div>

              {/* Features — multi-column so the band stays a band */}
              <ul className="flex-1 grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-x-8 gap-y-2.5">
                {localized.features.map((feature, fi) => (
                  <li key={fi} className="flex items-start gap-2.5 text-sm leading-snug">
                    <Check className="w-4 h-4 shrink-0 mt-0.5 text-wm-muted" strokeWidth={1.5} aria-hidden="true" />
                    <span className="text-wm-muted">{feature}</span>
                  </li>
                ))}
                {localized.highlightFeatures?.map((hf, hi) => (
                  <li key={`hl-${hi}`} className="flex items-start gap-2.5 text-sm leading-snug">
                    <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-wm-green" strokeWidth={1.5} aria-hidden="true" />
                    <span className="text-wm-text font-medium">{hf}</span>
                  </li>
                ))}
              </ul>

              {/* CTA */}
              <div className="lg:w-56 lg:shrink-0">
                <TierCta
                  cta={cta}
                  highlighted={!!bandTier.highlighted}
                  loadingProductId={loadingProductId}
                  rateLimited={rateLimited || plan === 'pending'}
                  onCheckout={onCheckout}
                />
              </div>
            </div>
          );
        })()}

        {/* Self-host strip: the open-source, own-keys route is free and needs
            no plan. Buyers who already pay for an LLM otherwise read the paid
            tiers as the only way in and the MCP allowance as rationed model
            access. */}
        <div
          data-pricing-self-host
          className="mt-6 border border-wm-border bg-wm-card/60 rounded-xl p-6 flex flex-col gap-3 md:flex-row md:items-center md:gap-8"
        >
          <div className="flex-1">
            {/* role="heading", not an <h3>: every h3 in #pricing is a plan
                title (e2e/pro-pricing-anchor.spec.ts), and this is not a plan,
                but screen-reader heading navigation should still reach it. */}
            <p role="heading" aria-level={3} className="font-display text-base font-medium text-wm-text mb-1">{t('pricing.selfHost.title')}</p>
            <p className="text-sm text-wm-muted leading-relaxed">{t('pricing.selfHost.body')}</p>
          </div>
          <a
            href="/docs/self-hosting"
            className="shrink-0 font-mono text-xs text-wm-green hover:text-green-300 transition-colors"
          >
            {t('pricing.selfHost.link')} →
          </a>
        </div>

        {/* Discount code note */}
        <p className="text-center text-xs text-wm-muted font-mono mt-8">
          {t('pricing.promoCodeNote')}
        </p>
      </div>
    </section>
  );
}
