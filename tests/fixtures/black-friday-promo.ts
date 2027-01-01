import { vi } from 'vitest';
import type { PromoCampaign } from '../../shared/promo-campaign';

export const PROMO: PromoCampaign = {
  id: 'black-friday-2026',
  discountCode: 'BLACKFRIDAY',
  productId: 'pdt_0NbttMIfjLWC10jHQWYgJ',
  planKey: 'pro_annual',
  monthlyPlanKey: 'pro_monthly',
  percentOff: 60,
  startsAtMs: Date.UTC(2026, 10, 26, 0, 0, 0),
  endsAtMs: Date.UTC(2026, 11, 6, 23, 45, 0),
};

// Exercise the retired campaign without changing the production clock or config.
export async function promoModule() {
  const campaign = await vi.importActual<typeof import('../../shared/promo-campaign')>('../../shared/promo-campaign');
  return {
    ...campaign,
    activePromo: (now: number, promo = PROMO) => campaign.activePromo(now, promo),
    activePromoFor: (id: string, now: number, promo = PROMO) => campaign.activePromoFor(id, now, promo),
  };
}
