import { useState, useEffect, useCallback } from 'react';
import { motion } from 'motion/react';
import { Check, ShieldCheck, ArrowRight, Zap, Loader2 } from 'lucide-react';
import { startCheckout, subscribeCheckoutPhase, type CheckoutPhase } from '../services/checkout';
import { createTimeoutSignal } from '../services/timeout-signal';
import { CheckoutConsent } from './CheckoutConsent';
import { t, tArray, currentLanguageBase } from '../i18n';
import type { CheckoutAttribution } from '../../../shared/checkout-attribution';
import type { DesktopCheckoutHandoff } from '../../../shared/desktop-checkout-handoff';
import { activePromo, formatPromoEnd, type PromoCampaign } from '../../../shared/promo-campaign';

// Static fallback from build-time generation (used while fetching live prices)
import fallbackTiers from '../generated/tiers.json';
import { resolveCheckoutProduct } from './pricing-billing-mode';
import { promoPricingForTier, type PromoPricing } from './pricing-promo';

interface Tier {
  name: string;
  localeKey?: string;
  description: string;
  features: string[];
  /** License/commercial-use callouts, rendered green + distinct from features. */
  highlightFeatures?: string[];
  highlighted?: boolean;
  price?: number | null;
  period?: string;
  monthlyPrice?: number;
  annualPrice?: number | null;
  cta?: string;
  href?: string;
  monthlyProductId?: string;
  annualProductId?: string;
}

const CATALOG_API = 'https://api.worldmonitor.app/api/product-catalog';

function usePricingData(): Tier[] {
  const [tiers, setTiers] = useState<Tier[]>(fallbackTiers as Tier[]);

  useEffect(() => {
    let cancelled = false;
    fetch(CATALOG_API, { signal: createTimeoutSignal(5000) })
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (!cancelled && data?.tiers?.length) {
          setTiers(data.tiers as Tier[]);
        }
      })
      .catch(() => { /* keep fallback */ });
    return () => { cancelled = true; };
  }, []);

  return tiers;
}

/**
 * The running promotion, set only after mount so it never reaches prerendered
 * HTML or structured data, and cleared at its end instant on a page left open.
 */
function useActivePromo(): PromoCampaign | null {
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
      className="hidden md:block mb-5 mx-auto max-w-6xl text-center border border-wm-green/40 bg-wm-green/5 rounded-sm px-4 py-2"
    >
      <p className="font-display text-lg font-bold text-wm-green">
        {headline}
        <span
          data-promo-ends=""
          className="ml-3 align-middle whitespace-nowrap border border-wm-green/40 rounded-sm px-1.5 py-0.5 text-xs font-mono font-normal uppercase tracking-wider text-wm-muted"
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
function localizeTier(tier: Tier): {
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

function formatPrice(tier: Tier, billing: 'monthly' | 'annual'): { amount: string; suffix: string } {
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

/**
 * The tier CTA — rendered identically by the card columns and the Enterprise
 * band, so the checkout spinner/disabled semantics and the external-link rel
 * policy can never drift between the two surfaces.
 */
function TierCta({ cta, highlighted, loadingProductId, rateLimited, onCheckout }: {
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
        className={`block text-center py-3 rounded-sm font-mono text-xs uppercase tracking-wider font-bold transition-colors ${
          highlighted
            ? 'bg-wm-green text-wm-bg hover:bg-green-400'
            : 'border border-wm-border text-wm-muted hover:text-wm-text hover:border-wm-text'
        }`}
      >
        {cta.label} <ArrowRight className="w-3.5 h-3.5 inline-block ml-1" aria-hidden="true" />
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
      className={`block w-full text-center py-3 rounded-sm font-mono text-xs uppercase tracking-wider font-bold transition-colors ${
        isLoading ? 'cursor-wait opacity-70' : rateLimited ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
      } ${
        highlighted
          ? 'bg-wm-green text-wm-bg hover:bg-green-400'
          : 'border border-wm-border text-wm-muted hover:text-wm-text hover:border-wm-text'
      }`}
    >
      {isLoading ? (
        <>
          <Loader2 className="w-3.5 h-3.5 inline-block mr-2 animate-spin" aria-hidden="true" />
          <span>{t('pricing.opening')}</span>
        </>
      ) : (
        <>
          {cta.label} <ArrowRight className="w-3.5 h-3.5 inline-block ml-1" aria-hidden="true" />
        </>
      )}
    </button>
    </>
  );
}

export function PricingSection({
  refCode,
  attributionSource,
  checkoutAttribution,
  desktopHandoff,
}: {
  refCode?: string;
  attributionSource?: string;
  checkoutAttribution?: CheckoutAttribution;
  desktopHandoff?: DesktopCheckoutHandoff;
}) {
  const [billing, setBilling] = useState<'monthly' | 'annual'>(() => {
    const planKey = new URLSearchParams(window.location.search).get('wm_reactivate_plan');
    return planKey?.endsWith('_annual') ? 'annual' : 'monthly';
  });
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
  const TIERS = usePricingData();
  const promo = useActivePromo();
  // The offer is yearly only, so a monthly default would hide it. A
  // reactivation link naming a plan still decides the starting mode.
  useEffect(() => {
    if (!promo) return;
    if (new URLSearchParams(window.location.search).get('wm_reactivate_plan')) return;
    setBilling('annual');
  }, [promo]);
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

  useEffect(() => subscribeCheckoutPhase(setPhase), []);

  // checkoutInFlight in the service guards concurrent doCheckout runs.
  // The handler is fire-and-forget — no local loading state to manage.
  const handleCheckout = useCallback((productId: string) => {
    void startCheckout(productId, {
      referralCode: refCode,
      attributionSource,
      checkoutAttribution,
      desktopHandoff,
    });
  }, [refCode, attributionSource, checkoutAttribution, desktopHandoff]);

  return (
    <section id="pricing" className="py-24 px-6 border-t border-wm-border bg-[#060606]">
      <div className="max-w-7xl mx-auto">
        {/* Header. The promotion strip (md and up) sits under it with a
            tighter gap, so the checkout buttons stay in a 1440x900 first
            screen with the site's own fonts loaded (#10843). */}
        <div className={`text-center mb-16 ${promo && promoStripPricing ? 'md:mb-8' : ''}`}>
          <motion.h2
            className="text-3xl md:text-5xl font-display font-bold mb-4"
            initial={{ opacity: 0, y: 20 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.5 }}
          >
            {t('pricing.headerTitle')}
          </motion.h2>
          <motion.p
            className="text-wm-muted max-w-xl mx-auto mb-8"
            initial={{ opacity: 0, y: 10 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.5, delay: 0.1 }}
          >
            {t('pricing.headerSubtitle')}
          </motion.p>

          {/* Billing toggle — disabled while a checkout is active.
              Switching billing mid-flight would change cta.productId
              out from under the active checkout, making the spinner
              vanish from the tier the user clicked. Locking the toggle
              during the flow is the simplest correct behavior: the
              user committed to a plan by clicking Checkout. */}
          <motion.div
            className="inline-flex items-center gap-3 bg-wm-card border border-wm-border rounded-sm p-1"
            initial={{ opacity: 0, y: 10 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.5, delay: 0.2 }}
          >
            <button
              onClick={() => setBilling('monthly')}
              disabled={loadingProductId !== null}
              className={`px-4 py-2 rounded-sm font-mono text-xs uppercase tracking-wider transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                billing === 'monthly'
                  ? 'bg-wm-green text-wm-bg font-bold'
                  : 'text-wm-muted hover:text-wm-text'
              }`}
            >
              {t('pricing.billingMonthly')}
            </button>
            <button
              onClick={() => setBilling('annual')}
              disabled={loadingProductId !== null}
              className={`px-4 py-2 rounded-sm font-mono text-xs uppercase tracking-wider transition-colors flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-60 ${
                billing === 'annual'
                  ? 'bg-wm-green text-wm-bg font-bold'
                  : 'text-wm-muted hover:text-wm-text'
              }`}
            >
              {/* Lock billing toggle ONLY during creating_checkout (narrow
                  post-auth window). Through the Clerk modal the toggle
                  is covered by the backdrop anyway; locking during the
                  modal was unnecessary. */}
              {t('pricing.billingAnnual')}
              <span className={`text-xs px-1.5 py-0.5 rounded-sm ${
                billing === 'annual'
                  ? 'bg-wm-bg/20 text-wm-bg'
                  : 'bg-wm-green/10 text-wm-green'
              }`}>
                {t('pricing.saveAnnual')}
              </span>
            </button>
          </motion.div>

          {/* Cancellation terms follow the EULA: cancelling stops future
              renewals and access runs to the end of the paid period. No
              partial-period refund is offered, so the note promises none. */}
          <p className="text-xs text-wm-muted font-mono mt-4">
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
              chips carry the same story.
              Deliberately NOT motion elements: they start `display: none`, so
              an entrance animation gated on whileInView would depend on the
              observer re-firing when a resize past xl reveals them — a label
              stuck at opacity 0 is a worse failure than no animation. */}
          <div className="hidden xl:block xl:col-span-2 border-t border-wm-border pt-3">
            <p className="font-mono text-xs uppercase tracking-wider text-wm-muted">
              {t('pricing.axisPersonal')}
            </p>
            <p className="text-xs text-wm-muted mt-0.5">{t('pricing.axisPersonalNote')}</p>
          </div>
          <div className="hidden xl:block xl:col-span-3 border-t border-wm-green pt-3">
            <p className="font-mono text-xs uppercase tracking-wider text-wm-green font-bold">
              {t('pricing.axisCommercial')}
            </p>
            <p className="text-xs text-wm-muted mt-0.5">{t('pricing.axisCommercialNote')}</p>
          </div>

          {gridTiers.map((tier, i) => {
            const price = formatPrice(tier, billing);
            const localized = localizeTier(tier);
            // Build a localized tier shape so getCtaProps picks the right
            // CTA label per locale (link CTAs read tier.cta directly).
            const localizedTier: Tier = { ...tier, cta: localized.cta };
            const cta = getCtaProps(localizedTier, billing);
            const tierPromo = promoPricingForTier(tier, promo);

            return (
              <motion.div
                key={tier.name}
                id={`plan-${tierKey(tier)}`}
                className={`relative bg-zinc-900 rounded-lg p-6 row-span-3 grid grid-cols-1 grid-rows-subgrid gap-y-6 ${
                  tier.highlighted
                    ? 'border-2 border-wm-green shadow-lg shadow-wm-green/10 order-first md:order-none'
                    : 'border border-wm-border'
                }`}
                initial={{ opacity: 0, y: 30 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true }}
                transition={{ duration: 0.5, delay: i * 0.1 }}
              >
                {/* Most Popular badge */}
                {tier.highlighted && (
                  <div data-most-popular="" className="absolute -top-3 left-1/2 -translate-x-1/2 inline-flex whitespace-nowrap items-center gap-1 bg-wm-green text-wm-bg px-3 py-1 rounded-full text-xs font-mono font-bold uppercase tracking-wider">
                    <Zap className="w-3 h-3" aria-hidden="true" />
                    {t('pricing.mostPopular')}
                  </div>
                )}

                {/* Header: name, description, price */}
                <div>
                  <h3 className={`font-display text-lg font-bold mb-1 ${
                    tier.highlighted ? 'text-wm-green' : 'text-wm-text'
                  }`}>
                    {tier.name}
                  </h3>

                  {/* Description */}
                  <p className="text-xs text-wm-muted mb-4">{localized.description}</p>

                  {/* Price */}
                  <div>
                    {tierPromo && billing === 'annual' ? (
                      <div data-promo-price="">
                        {/* The struck reference is the price the badge's
                            percentage is measured against: twelve monthly
                            payments when known, else the yearly list price. */}
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-wm-muted">
                          <span className="sr-only">{t('pricing.promo.srReferencePrice')} </span>
                          {tierPromo.monthlyTotalLabel !== null ? (
                            <span>
                              <s className="font-mono">{tierPromo.monthlyTotalLabel}</s>{' '}
                              {t('pricing.promo.payingMonthly')}
                            </span>
                          ) : (
                            <s className="font-mono">{tierPromo.listLabel}{t('pricing.suffixPerYear')}</s>
                          )}
                          <span className="bg-wm-green text-wm-bg px-1.5 py-0.5 rounded-sm text-xs font-mono font-bold uppercase tracking-wider">
                            {tierPromo.savingsVsMonthlyPct !== null
                              ? t('pricing.promo.badge', { percent: tierPromo.savingsVsMonthlyPct })
                              : t('pricing.promo.badge', { percent: tierPromo.percentOff })}
                          </span>
                        </div>
                        <span className="sr-only">{t('pricing.promo.srOfferPrice')} </span>
                        <span data-price-amount="" className="text-4xl xl:text-[1.75rem] font-display font-bold break-words hyphens-auto">{tierPromo.promoLabel}</span>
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
                        <span data-price-amount="" className="text-4xl xl:text-[1.75rem] font-display font-bold break-words hyphens-auto">{price.amount}</span>
                        <span className="text-sm text-wm-muted ml-1 whitespace-nowrap">{price.suffix}</span>
                      </>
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
                      <p className="mt-1 text-xs font-mono uppercase tracking-wider text-wm-muted">
                        {t('pricing.billedMonthlyNote', { defaultValue: 'Billed monthly — no annual plan' })}
                      </p>
                    )}
                  </div>
                </div>

                {/* CTA above the features, bottom-aligned so a link CTA without
                    the consent line still lines up with checkout buttons. */}
                <div className="flex flex-col justify-end">
                  <TierCta
                    cta={cta}
                    highlighted={!!tier.highlighted}
                    loadingProductId={loadingProductId}
                    rateLimited={rateLimited}
                    onCheckout={handleCheckout}
                  />
                </div>

                {/* Features */}
                <ul className="space-y-3">
                  {localized.features.map((feature, fi) => (
                    <li key={fi} className="flex items-start gap-2 text-sm">
                      <Check className={`w-4 h-4 shrink-0 mt-0.5 ${
                        tier.highlighted ? 'text-wm-green' : 'text-wm-muted'
                      }`} aria-hidden="true" />
                      <span className="text-wm-muted">{feature}</span>
                    </li>
                  ))}
                  {localized.highlightFeatures?.map((hf, hi) => (
                    <li key={`hl-${hi}`} className="flex items-start gap-2 text-sm">
                      <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-wm-green" aria-hidden="true" />
                      <span className="text-wm-green font-medium">{hf}</span>
                    </li>
                  ))}
                </ul>
              </motion.div>
            );
          })}
        </div>

        {/* Enterprise band — full width below the self-serve columns:
            identity + custom price on the left, features across the middle,
            Contact Sales on the right. Stacks to a single column below lg.
            Its stagger delay continues from the band's rendered position
            (after the grid), not from Enterprise's index in the catalog. */}
        {bandTier && (() => {
          const price = formatPrice(bandTier, billing);
          const localized = localizeTier(bandTier);
          const localizedTier: Tier = { ...bandTier, cta: localized.cta };
          const cta = getCtaProps(localizedTier, billing);

          return (
            <motion.div
              id={`plan-${tierKey(bandTier)}`}
              data-tier-band={BAND_TIER_KEY}
              className="mt-6 bg-zinc-900 border border-wm-border rounded-lg p-6 md:p-8 flex flex-col gap-6 lg:flex-row lg:items-center lg:gap-10"
              initial={{ opacity: 0, y: 30 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ duration: 0.5, delay: gridTiers.length * 0.1 }}
            >
              {/* Identity + price */}
              <div className="lg:w-72 lg:shrink-0">
                <h3 className="font-display text-lg font-bold mb-1 text-wm-text">{bandTier.name}</h3>
                <p className="text-xs text-wm-muted mb-4">{localized.description}</p>
                <div>
                  <span data-price-amount="" className="text-4xl font-display font-bold break-words hyphens-auto">{price.amount}</span>
                  <span className="text-sm text-wm-muted ml-1 whitespace-nowrap">{price.suffix}</span>
                </div>
              </div>

              {/* Features — multi-column so the band stays a band */}
              <ul className="flex-1 grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-x-8 gap-y-3">
                {localized.features.map((feature, fi) => (
                  <li key={fi} className="flex items-start gap-2 text-sm">
                    <Check className="w-4 h-4 shrink-0 mt-0.5 text-wm-muted" aria-hidden="true" />
                    <span className="text-wm-muted">{feature}</span>
                  </li>
                ))}
                {localized.highlightFeatures?.map((hf, hi) => (
                  <li key={`hl-${hi}`} className="flex items-start gap-2 text-sm">
                    <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-wm-green" aria-hidden="true" />
                    <span className="text-wm-green font-medium">{hf}</span>
                  </li>
                ))}
              </ul>

              {/* CTA */}
              <div className="lg:w-56 lg:shrink-0">
                <TierCta
                  cta={cta}
                  highlighted={!!bandTier.highlighted}
                  loadingProductId={loadingProductId}
                  rateLimited={rateLimited}
                  onCheckout={handleCheckout}
                />
              </div>
            </motion.div>
          );
        })()}

        {/* Self-host strip: the open-source, own-keys route is free and needs
            no plan. Buyers who already pay for an LLM otherwise read the paid
            tiers as the only way in and the MCP allowance as rationed model
            access. */}
        <div
          data-pricing-self-host
          className="mt-6 border border-dashed border-wm-border rounded-lg p-6 flex flex-col gap-3 md:flex-row md:items-center md:gap-8"
        >
          <div className="flex-1">
            {/* role="heading", not an <h3>: every h3 in #pricing is a plan
                title (e2e/pro-pricing-anchor.spec.ts), and this is not a plan,
                but screen-reader heading navigation should still reach it. */}
            <p role="heading" aria-level={3} className="font-display text-base font-bold text-wm-text mb-1">{t('pricing.selfHost.title')}</p>
            <p className="text-sm text-wm-muted">{t('pricing.selfHost.body')}</p>
          </div>
          <a
            href="/docs/self-hosting"
            className="shrink-0 font-mono text-sm text-wm-green hover:underline"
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
