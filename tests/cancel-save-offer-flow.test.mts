/**
 * The dashboard's cancel save offer flow (Settings → Account): its quote copy,
 * the confirm that names the charge it showed, a closed offer, and one
 * re-quote when the charge grew. Every service is injected, so this runs
 * without a DOM or Convex.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runProAnnualSaveFlow, type ProAnnualSaveFlowOptions, type ProAnnualSaveRequest } from '../src/services/pro-business-upgrade-dialog.ts';
import { buildSaveOfferLine, buildSaveOfferPreviewBody, saveOfferCopy } from '../src/services/pro-business-upgrade-copy.ts';
import type { CheckoutConfirmDialogOptions } from '../src/services/checkout-dialog-factory.ts';
import type { ProBusinessUpgradeResponse } from '../src/services/billing.ts';
import { enTranslate } from './helpers/en-translate.mts';

const OFFER = { priceCents: 19_900, listCents: 35_999 };
const QUOTE = {
  kind: 'preview' as const,
  fromPlanKey: 'pro_monthly',
  toPlanKey: 'pro_annual',
  chargeAmount: 17_012,
  currency: 'USD',
  renewalAmount: 35_999,
  renewalCurrency: 'USD',
  renewalDate: '2027-12-04T10:00:00Z',
  billingPeriod: 'annual' as const,
  discounted: true,
  percentOff: null,
  acceptsQuoteGuards: true as const,
};
const upgraded = { kind: 'upgraded' as const, fromPlanKey: 'pro_monthly', toPlanKey: 'pro_annual' };
const refusal = (kind: string) => Object.assign(new Error(kind), { data: { kind } });
const settle = () => new Promise((r) => setTimeout(r, 0));

function harness(requestSwitch: (call: ProAnnualSaveRequest, index: number) => Promise<ProBusinessUpgradeResponse>) {
  const dialogs: CheckoutConfirmDialogOptions[] = [];
  const calls: ProAnnualSaveRequest[] = [];
  const reported: string[] = [];
  let fellBack = false;
  let succeeded = false;
  const options: ProAnnualSaveFlowOptions = {
    offer: OFFER,
    fallback: () => { fellBack = true; },
    requestSwitch: async (call) => {
      calls.push(call);
      return requestSwitch(call, calls.length - 1);
    },
    currentUserId: () => 'user_a',
    afterSuccess: () => { succeeded = true; },
    showDialog: (d) => { dialogs.push(d); },
    errorKind: (err) => (err as { data?: { kind?: string } })?.data?.kind ?? null,
    reportError: (action) => { reported.push(action); },
    translate: enTranslate,
  };
  return { options, dialogs, calls, reported, fellBack: () => fellBack, succeeded: () => succeeded };
}

describe('save offer copy', () => {
  it('quotes the charge in the subscriber currency, the offer against the list price, and the withdrawn cancellation', () => {
    const body = buildSaveOfferPreviewBody({ ...QUOTE, chargeAmount: 23_412, currency: 'CAD' }, OFFER, enTranslate);
    // US$ beside a charge in another currency, so "$" is not read as CA$.
    assert.match(body, /You pay CA\$234\.12 today: your first year at US\$199\.00 instead of US\$359\.99/);
    assert.match(body, /Your cancellation is withdrawn once the payment confirms\./);
    assert.match(body, /It renews at US\$359\.99 a year plus any tax on December 4, 2027\./);
  });

  it('keeps a plain "$" when the charge is in US dollars', () => {
    const body = buildSaveOfferPreviewBody(QUOTE, OFFER, enTranslate);
    assert.match(body, /You pay \$170\.12 today: your first year at \$199\.00 instead of \$359\.99/);
    assert.doesNotMatch(body, /US\$/);
  });

  it('names the offer and its closing date on the Settings line and button', () => {
    const line = buildSaveOfferLine({ ...OFFER, offerEndsAt: Date.UTC(2026, 11, 20, 9) }, enTranslate);
    assert.equal(
      line,
      'You cancelled Pro Monthly. Keep Pro with Pro Yearly at $199.00 for your first year instead of $359.99. The offer is open until December 20, 2026.',
    );
    assert.equal(saveOfferCopy(enTranslate, OFFER.priceCents).entryLabel, 'Keep Pro for $199.00');
  });
});

describe('runProAnnualSaveFlow', () => {
  it('confirms with the charge the quote showed', async () => {
    const h = harness(async (call) => (call.confirm ? upgraded : QUOTE));
    await runProAnnualSaveFlow(h.options);
    assert.equal(h.dialogs[0]?.title, 'Keep Pro with Pro Yearly');
    assert.equal(h.dialogs[0]?.confirmLabel, 'Switch and keep Pro');
    h.dialogs[0]!.onConfirm();
    await settle();
    assert.deepEqual(h.calls[1], { confirm: true, acceptedChargeAmount: 17_012, acceptedChargeCurrency: 'USD' });
    assert.equal(h.dialogs[1]?.title, 'Switched to Pro Yearly');
    assert.match(h.dialogs[1]!.body, /cancellation is withdrawn/);
    h.dialogs[1]!.onConfirm();
    assert.equal(h.succeeded(), true);
  });

  it('a closed offer says so instead of falling back to another price', async () => {
    const h = harness(async () => { throw refusal('SAVE_OFFER_UNAVAILABLE'); });
    await runProAnnualSaveFlow(h.options);
    assert.equal(h.fellBack(), false);
    assert.equal(h.dialogs.length, 1);
    assert.equal(h.dialogs[0]?.title, 'Offer not available');
    assert.deepEqual(h.reported, []);
  });

  it('an offer that closes between quote and confirm says so and changes nothing', async () => {
    const h = harness(async (call) => {
      if (call.confirm) throw refusal('SAVE_OFFER_UNAVAILABLE');
      return QUOTE;
    });
    await runProAnnualSaveFlow(h.options);
    h.dialogs[0]!.onConfirm();
    await settle();
    assert.equal(h.dialogs[1]?.title, 'Offer not available');
    assert.equal(h.calls.length, 2);
  });

  it('a grown charge is re-quoted once with a notice, and that quote confirms with its own charge', async () => {
    const h = harness(async (call, index) => {
      if (index === 1) throw refusal('CHARGE_CHANGED');
      if (index === 2) return { ...QUOTE, chargeAmount: 17_040 };
      return call.confirm ? upgraded : QUOTE;
    });
    await runProAnnualSaveFlow(h.options);
    h.dialogs[0]!.onConfirm();
    await settle();
    assert.match(h.dialogs[1]!.body, /^The price changed since your quote/);
    h.dialogs[1]!.onConfirm();
    await settle();
    assert.deepEqual(h.calls[3], { confirm: true, acceptedChargeAmount: 17_040, acceptedChargeCurrency: 'USD' });
  });

  it('a closed offer tells Settings to stop showing it, at the quote and at the confirm', async () => {
    for (const failAt of ['quote', 'confirm'] as const) {
      let closed = 0;
      const h = harness(async (call) => {
        if (failAt === 'quote' || call.confirm) throw refusal('SAVE_OFFER_UNAVAILABLE');
        return QUOTE;
      });
      await runProAnnualSaveFlow({ ...h.options, onUnavailable: () => { closed += 1; } });
      if (failAt === 'confirm') {
        h.dialogs[0]!.onConfirm();
        await settle();
      }
      assert.equal(closed, 1, failAt);
    }
  });

  it('a second confirm while the first is in flight sends nothing, and a new flow does not open', async () => {
    let finish: (value: ProBusinessUpgradeResponse) => void = () => {};
    const h = harness((call) => (call.confirm ? new Promise((r) => { finish = r; }) : Promise.resolve(QUOTE)));
    await runProAnnualSaveFlow(h.options);
    h.dialogs[0]!.onConfirm();
    h.dialogs[0]!.onConfirm();
    await settle();
    assert.equal(h.calls.filter((c) => c.confirm).length, 1);
    const other = harness(async () => QUOTE);
    await runProAnnualSaveFlow(other.options);
    assert.equal(other.calls.length, 0);
    finish(upgraded);
    await settle();
    assert.equal(h.dialogs.at(-1)?.title, 'Switched to Pro Yearly');
    // Released once the confirm settles.
    await runProAnnualSaveFlow(other.options);
    assert.equal(other.calls.length, 1);
  });

  it('a failed quote for another reason runs the fallback and is reported', async () => {
    const h = harness(async () => { throw new Error('network'); });
    await runProAnnualSaveFlow(h.options);
    assert.equal(h.fellBack(), true);
    assert.deepEqual(h.reported, ['previewProAnnualSave']);
  });
});
