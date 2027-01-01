import { useEffect, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, Check, ShieldCheck } from 'lucide-react';
import { t } from '../i18n';
import { annualSwitchState, subscribeAnnualSwitch } from '../services/annual-switch-state';
import { reopenAnnualSwitchStatus } from '../services/checkout';
import { withVisitContext } from '../services/checkout-intent-url';
import { Logo } from './Logo';
import {
  checkoutPriceLabel, formatPrice, localizeTier, ProPriceEstimate, SECONDARY_CTA_CLASS, TierCta,
  useActivePromo, useCheckoutStatus, usePricingData,
} from './PricingSection';
import { resolveCheckoutProduct } from './pricing-billing-mode';
import { promoPricingForTier } from './pricing-promo';

export default function CheckoutReview({ onCheckout, userId }: {
  onCheckout: (productId: string, review?: string, switchUserId?: string) => void;
  userId?: string;
}) {
  const tiers = usePricingData();
  const promo = useActivePromo();
  const status = useCheckoutStatus();
  const plan = useSyncExternalStore(subscribeAnnualSwitch, () => annualSwitchState(userId ?? null));
  const query = new URLSearchParams(window.location.search);
  const [key, extraKey] = query.getAll('review');
  const [initialPeriod, extraPeriod] = query.getAll('billing');
  const [period, setPeriod] = useState(initialPeriod);
  const tier = tiers?.find(item => item?.localeKey === key);

  useEffect(() => {
    document.title = `${t('pricing.review.title')} · World Monitor`;
  }, []);

  if (!tiers) return <main aria-busy="true" className="p-12 text-center">{t('pricing.opening')}</main>;

  const unavailable = (
    <main className="max-w-lg mx-auto px-5 py-20">
      <Logo />
      <h1 className="my-6 font-display text-2xl">{t('pricing.review.unavailable')}</h1>
      <a href={withVisitContext('/pro#pricing', window.location.search)} className="text-wm-green underline">{t('pricing.review.compare')}</a>
    </main>
  );
  if (!key || extraKey !== undefined || extraPeriod !== undefined || !tier ||
      (period !== 'annual' && period !== 'monthly')) return unavailable;

  // Validate both the active selection and every alternative against the same catalog.
  const choices = (['monthly', 'annual'] as const).flatMap(option => {
    const product = resolveCheckoutProduct(tier, option);
    const amount = option === 'annual' ? tier.annualPrice : tier.monthlyPrice;
    if (!product || product.billedMonthlyOnly || typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return [];
    return [{ option, product, price: formatPrice(tier, option) }];
  });
  const selection = choices.find(choice => choice.option === period);
  if (!selection) return unavailable;
  const { product } = selection;

  const copy = localizeTier(tier);
  const offer = promoPricingForTier(tier, promo);
  const price = checkoutPriceLabel(selection.price, period, offer);
  const proPlan = key === 'pro' ? plan : undefined;
  return (
    <div className="min-h-screen">
      <header className="border-b border-wm-border">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-5 py-5 sm:px-8">
          <Logo compactOnNarrow />
          <a className="flex items-center gap-2 min-w-0 text-end text-sm text-wm-muted hover:text-wm-text"
            href={withVisitContext(`/pro?billing=${period}#plan-${encodeURIComponent(key)}`, window.location.search)}>
            <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden="true" />{t('pricing.review.compare')}
          </a>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-5 py-5 sm:px-8 md:py-16">
        <h1 className="mb-4 font-display text-3xl font-medium tracking-tight sm:text-4xl md:mb-10">
          {t('pricing.review.title')}
        </h1>
        <div className="grid gap-5 md:grid-cols-2 md:gap-x-12 md:gap-y-7 lg:gap-x-20">
          <div>
            <h2 className="font-display text-2xl font-medium">{tier.name}</h2>
            <p className="mt-1 text-wm-muted">{copy.description}</p>
            <ul className="mt-4 space-y-1.5 text-sm text-wm-green">
              {copy.highlightFeatures?.map(line => (
                <li key={line} className="flex items-start gap-2">
                  <ShieldCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0" />{line}
                </li>
              ))}
            </ul>
          </div>
          <section className="rounded-xl border border-wm-border bg-wm-card p-5 sm:p-7 md:col-start-2 md:row-span-2 md:row-start-1 md:self-start">
            <fieldset disabled={status.loadingProductId !== null} className="min-w-0 space-y-3">
              <legend className="mb-3 font-display text-lg font-medium">{t('pricing.review.billing')}</legend>
              {/* `!`: the inline critical CSS sets `main .border` outside any layer, which outranks utilities. */}
              {choices.map(({ option, price }) => (
                <label key={option}
                  className="flex cursor-pointer flex-wrap items-center justify-between gap-2 rounded-lg border border-white/15 p-3 text-sm hover:border-wm-muted has-checked:border-wm-green! has-checked:bg-wm-green/5 has-focus-visible:ring-2 has-focus-visible:ring-wm-green">
                  <span className="flex items-center gap-2">
                    <input type="radio" name="billing" value={option} checked={period === option}
                      className="size-4 accent-wm-green scheme-dark"
                      onChange={() => {
                        const url = new URL(window.location.href);
                        url.searchParams.set('billing', option);
                        window.history.replaceState(window.history.state, '', url);
                        setPeriod(option);
                      }} />
                    {t(option === 'annual' ? 'pricing.billingAnnual' : 'pricing.billingMonthly')}
                  </span>
                  <span className="font-medium tabular-nums">
                    {option === 'annual' && offer
                      ? `${offer.promoLabel} ${t('pricing.promo.suffixFirstYear')}`
                      : price.amount}
                  </span>
                </label>
              ))}
            </fieldset>
            <div className="my-4 border-t border-wm-border pt-4">
              <p aria-live="polite" className="font-display text-xl font-medium tabular-nums">{price} USD</p>
              {key === 'pro' && promo?.productId !== product.productId && <ProPriceEstimate productId={product.productId} billing={period} />}
              <p className="mt-2 text-sm text-wm-muted">{t('pricing.review.renewal')} {t('pricing.cancelAnytime')}</p>
              <p className="mt-2 text-sm text-wm-muted">{t('pricing.review.total')}</p>
            </div>
            {proPlan === 'pro_annual' || (proPlan === 'pro_monthly' && period === 'monthly') ? (
              <p role="status" className="rounded-md border border-wm-green/40 bg-wm-green/10 py-2.5 text-center text-sm font-medium text-wm-green">
                {proPlan === 'pro_annual'
                  ? t('pricing.currentPlanProAnnual', { defaultValue: 'Current plan · Pro Annual' })
                  : t('pricing.currentPlanProMonthly', { defaultValue: 'Current plan · Pro Monthly' })}
              </p>
            ) : proPlan === 'pending' && userId ? (
              <button type="button" className={`w-full rounded-md py-2.5 text-sm font-medium ${SECONDARY_CTA_CLASS}`}
                onClick={() => reopenAnnualSwitchStatus(userId)}>
                {t('pricing.checkStatus', { defaultValue: 'Check status' })}
              </button>
            ) : (
              <TierCta {...status} highlighted
                rateLimited={status.rateLimited || plan === 'pending'}
                cta={{
                  type: 'checkout',
                  ...product,
                  label: proPlan === 'pro_monthly' && period === 'annual'
                    ? t('pricing.switchToAnnual', { defaultValue: 'Switch to Annual' })
                    : t('pricing.review.continue'),
                }}
                onCheckout={id => proPlan === 'pro_monthly' && period === 'annual'
                  ? onCheckout(id, undefined, userId)
                  : onCheckout(id, `${tier.name} · ${price} USD`)} />
            )}
          </section>
          <section className="border-t border-wm-border pt-5 md:col-start-1">
            <h2 className="mb-4 font-display text-lg font-medium">{t('pricing.review.included')}</h2>
            <ul className="space-y-3 text-sm leading-relaxed text-wm-muted">
              {copy.features.map(line => (
                <li key={line} className="flex items-start gap-3">
                  <Check className="mt-1 size-4 shrink-0 text-wm-green" aria-hidden="true" />{line}
                </li>
              ))}
            </ul>
          </section>
        </div>
      </main>
    </div>
  );
}
