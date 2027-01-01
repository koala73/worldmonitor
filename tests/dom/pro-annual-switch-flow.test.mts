/**
 * The /pro build's Pro Monthly -> Pro Yearly switch (pro-test/src/services/
 * pro-business-upgrade.ts), driven through its real dialog and fetch calls.
 * The dashboard flow has the same behaviour under node tests; this pins the
 * sealed /pro mirror at runtime, not only by copy parity.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const annual = vi.hoisted(() => ({
  beginAnnualSwitch: vi.fn(),
  endAnnualSwitch: vi.fn(),
  checkAnnualSwitch: vi.fn<() => Promise<'active' | 'pending' | 'changed'>>(),
}));
vi.mock('../../pro-test/src/services/annual-switch-state', () => annual);

const { captureMessage } = vi.hoisted(() => ({ captureMessage: vi.fn() }));
vi.mock('@sentry/react', () => ({
  addBreadcrumb: vi.fn(),
  captureException: vi.fn(),
  captureMessage,
}));

// A variable specifier keeps tsconfig.dom-tests.json from type-checking the
// pro-test module, whose `@sentry/react` is installed only under pro-test/.
// At run time vitest.dom.config.mts aliases that import to a no-op stub.
const PRO_UPGRADE_MODULE = '../../pro-test/src/services/pro-business-upgrade.ts';
type RunProAnnualSwitchFlow = (options: {
  apiBase: string;
  getToken: () => Promise<string | null>;
  getUserId: () => Promise<string | null>;
  openPortal: () => void;
  fallback: () => void;
}) => Promise<void>;
type RunProBusinessUpgradeFlow = (options: Parameters<RunProAnnualSwitchFlow>[0] & { planDisplayName: string }) => Promise<void>;
type RunApiStarterSwitchFlow = (options: Omit<Parameters<RunProAnnualSwitchFlow>[0], 'fallback'>) => Promise<'shown' | 'not-switchable'>;
const { runProAnnualSwitchFlow, runProBusinessUpgradeFlow, runApiStarterSwitchFlow, showAnnualSwitchStatus } = (await import(/* @vite-ignore */ PRO_UPGRADE_MODULE)) as {
  showAnnualSwitchStatus: (options: Parameters<RunProAnnualSwitchFlow>[0], userId: string) => void;
  runProAnnualSwitchFlow: RunProAnnualSwitchFlow;
  runProBusinessUpgradeFlow: RunProBusinessUpgradeFlow;
  runApiStarterSwitchFlow: RunApiStarterSwitchFlow;
};

const QUOTE = {
  kind: 'preview',
  fromPlanKey: 'pro_monthly',
  toPlanKey: 'pro_annual',
  chargeAmount: 5656,
  currency: 'USD',
  renewalAmount: 23900,
  renewalCurrency: 'USD',
  renewalDate: '2027-11-26T10:00:00Z',
  billingPeriod: 'annual',
  discounted: true,
  percentOff: 60,
};
const LIST_QUOTE = { ...QUOTE, chargeAmount: 21404, discounted: false, percentOff: null };
const UPGRADED = { kind: 'upgraded', fromPlanKey: 'pro_monthly', toPlanKey: 'pro_annual' };

type Reply = { status: number; body: unknown };
let replies: Reply[];
let bodies: unknown[];
let paths: string[];
let fellBack: boolean;

function options() {
  return {
    apiBase: 'https://api.test',
    getToken: async () => 'token',
    getUserId: async () => 'user_a',
    openPortal: () => {},
    fallback: () => { fellBack = true; },
  };
}

function dialog() {
  const root = document.getElementById('wm-pro-business-upgrade-dialog');
  return {
    open: root !== null,
    title: root?.querySelector('h2')?.textContent ?? '',
    body: root?.querySelector('p')?.textContent ?? '',
    confirmLabel: document.getElementById('wm-pro-business-upgrade-dialog-confirm')?.textContent ?? '',
    confirm: () => (document.getElementById('wm-pro-business-upgrade-dialog-confirm') as HTMLButtonElement).click(),
  };
}

beforeEach(() => {
  annual.checkAnnualSwitch.mockReset().mockResolvedValue('active');
  annual.beginAnnualSwitch.mockClear();
  annual.endAnnualSwitch.mockClear();
  replies = [];
  bodies = [];
  paths = [];
  fellBack = false;
  captureMessage.mockReset();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    paths.push(new URL(url).pathname);
    bodies.push(JSON.parse(String(init.body)));
    const reply = replies.shift() ?? { status: 500, body: {} };
    // Status 0: the request never reaches a server.
    if (reply.status === 0) throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('/pro Pro Yearly switch flow', () => {
  it('allows one confirmation and only reads status after a delay', async () => {
    vi.useFakeTimers();
    annual.checkAnnualSwitch.mockResolvedValue('pending');
    replies = [{ status: 200, body: QUOTE }, { status: 200, body: UPGRADED }];
    await runProAnnualSwitchFlow(options());
    const button = document.querySelector<HTMLButtonElement>('[id$="-confirm"]')!;
    button.click();
    button.click();
    expect(annual.beginAnnualSwitch).toHaveBeenCalledWith('user_a');
    expect(document.querySelector('[role="status"] span')).not.toBeNull();
    expect(dialog().confirmLabel).toBe('');
    await vi.advanceTimersByTimeAsync(5000);
    expect(dialog().title).toBe('Upgrading your subscription…');
    expect(annual.checkAnnualSwitch.mock.calls.length).toBeGreaterThan(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(dialog().confirmLabel).toBe('Check status');
    expect(annual.endAnnualSwitch).not.toHaveBeenCalled();
    annual.checkAnnualSwitch.mockResolvedValue('active');
    dialog().confirm();
    await vi.advanceTimersByTimeAsync(0);
    expect(dialog().title).toBe('Pro Annual is active');
    expect(bodies).toEqual([{ confirm: false }, { confirm: true, discounted: true }]);
  });

  it('delivers a decline to the reopened dialog before starting verification', async () => {
    replies = [{ status: 200, body: QUOTE }, { status: 409, body: { error: 'PLAN_CHANGE_PAYMENT_FAILED' } }];
    await runProAnnualSwitchFlow(options());
    dialog().confirm();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    showAnnualSwitchStatus(options(), 'user_a');
    await vi.waitFor(() => expect(dialog().title).toBe('Payment declined'));
    expect(dialog().confirmLabel).toBe('Open billing portal');
    expect(annual.checkAnnualSwitch).not.toHaveBeenCalled();
    expect(bodies).toHaveLength(2);
  });

  it('keeps a lost confirmation pending when the fallback refuses it', async () => {
    replies = [{ status: 200, body: QUOTE },
      { status: 0, body: {} }, { status: 401, body: { error: 'Unauthorized' } }];
    await runProAnnualSwitchFlow({ ...options(), apiBase: 'https://www.worldmonitor.app/api' });
    dialog().confirm();
    await vi.waitFor(() => expect(dialog().confirmLabel).toBe('Check status'));
    expect(vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).host))
      .toEqual(['www.worldmonitor.app', 'www.worldmonitor.app', 'api.worldmonitor.app']);
    expect(annual.endAnnualSwitch).not.toHaveBeenCalled();
  });

  it('respects dismissal during verification and reopens without another charge', async () => {
    let finish!: (value: 'active') => void;
    const result = new Promise<'active'>(resolve => { finish = resolve; });
    annual.checkAnnualSwitch.mockReturnValueOnce(result);
    replies = [{ status: 200, body: QUOTE }, { status: 200, body: UPGRADED }];
    await runProAnnualSwitchFlow(options());
    dialog().confirm();
    await vi.waitFor(() => expect(annual.checkAnnualSwitch).toHaveBeenCalledWith(expect.anything(), 'user_a'));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    finish('active');
    await result;
    expect(dialog().open).toBe(false);
    showAnnualSwitchStatus(options(), 'user_a');
    await vi.waitFor(() => expect(dialog().title).toBe('Pro Annual is active'));
    expect(bodies).toHaveLength(2);
  });

  it('closes verification when the buyer changes', async () => {
    annual.checkAnnualSwitch.mockResolvedValue('changed');
    showAnnualSwitchStatus(options(), 'user_a');
    await vi.waitFor(() => expect(dialog().open).toBe(false));
    expect(annual.endAnnualSwitch).not.toHaveBeenCalled();
    expect(bodies).toEqual([]);
  });

  it('quotes and confirms with the quote it showed', async () => {
    replies = [{ status: 200, body: QUOTE }, { status: 200, body: UPGRADED }];
    const openPortal = vi.fn();
    await runProAnnualSwitchFlow({ ...options(), openPortal });
    expect(dialog().title).toBe('Switch to Pro Yearly');
    expect(dialog().body).toContain('You pay $56.56 today: your first year at 60% off, less the unused part of this month.');
    dialog().confirm();
    expect(dialog().title).toBe('Upgrading your subscription…');
    await vi.waitFor(() => expect(dialog().title).toBe('Pro Annual is active'));
    const billing = document.querySelector<HTMLButtonElement>('[id$="-dismiss"]')!;
    expect(billing.textContent).toBe('View billing');
    billing.click();
    expect(openPortal).toHaveBeenCalledOnce();
    expect(bodies).toEqual([
      { confirm: false },
      { confirm: true, discounted: true },
    ]);
    expect(paths).toEqual(['/pro-annual-switch', '/pro-annual-switch']);
  });

  // Each plan change has its own route, so an edge or Convex deployment that
  // predates the switch answers 404 instead of running a Pro Business upgrade.
  describe('a deployment that predates the switch route', () => {
    // What the old edge answers today: api/[...notfound].ts.
    const NOT_FOUND = { status: 404, body: { error: { code: 'not_found', message: 'No API endpoint matches /api/pro-annual-switch.' } } };

    it('falls back on the quote, and never tries the Pro Business route', async () => {
      replies = [NOT_FOUND];
      await runProAnnualSwitchFlow(options());
      expect(fellBack).toBe(true);
      expect(dialog().open).toBe(false);
      expect(paths).toEqual(['/pro-annual-switch']);
    });

    // A rollback between the quote and the confirm.
    it('fails closed on the confirm, and never tries the Pro Business route', async () => {
      replies = [{ status: 200, body: QUOTE }, NOT_FOUND];
      await runProAnnualSwitchFlow(options());
      dialog().confirm();
      await vi.waitFor(() => expect(dialog().title).toBe('Switch not confirmed'));
      expect(paths).toEqual(['/pro-annual-switch', '/pro-annual-switch']);
    });

    // The browser waits past the edge route's own 25 s cap, so it reads the
    // route's answer instead of timing out first.
    it('the confirm waits longer than the edge route can run', async () => {
      const timeouts: number[] = [];
      const original = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => { timeouts.push(ms); return original(ms); });
      replies = [{ status: 200, body: QUOTE }, { status: 200, body: UPGRADED }];
      await runProAnnualSwitchFlow(options());
      dialog().confirm();
      await vi.waitFor(() => expect(dialog().title).toBe('Pro Annual is active'));
      expect(timeouts.length).toBeGreaterThanOrEqual(2);
      for (const ms of timeouts) expect(ms).toBeGreaterThanOrEqual(30_000);
    });

    it('fails closed when the confirm cannot reach the route', async () => {
      replies = [{ status: 200, body: QUOTE }, { status: 0, body: null }];
      await runProAnnualSwitchFlow(options());
      dialog().confirm();
      await vi.waitFor(() => expect(dialog().title).toBe('Switch not confirmed'));
      expect(annual.endAnnualSwitch).not.toHaveBeenCalled();
      expect(dialog().confirmLabel).toBe('Check status');
      dialog().confirm();
      await vi.waitFor(() => expect(dialog().title).toBe('Pro Annual is active'));
      expect(paths).toEqual(['/pro-annual-switch', '/pro-annual-switch']);
    });

    // Only a reply that says the plan is now Pro Yearly is a switch.
    it('does not report a switch for a success reply that names another plan', async () => {
      replies = [
        { status: 200, body: QUOTE },
        { status: 200, body: { kind: 'upgraded', fromPlanKey: 'pro_monthly', toPlanKey: 'pro_business_monthly' } },
      ];
      await runProAnnualSwitchFlow(options());
      dialog().confirm();
      await vi.waitFor(() => expect(dialog().title).toBe('Switch not confirmed'));
    });
  });

  it.each([
    ['https://api.test', 502, 'DODO_PLAN_CHANGE_NOT_APPLIED'],
    ['https://www.worldmonitor.app/api', 502, 'DODO_PLAN_CHANGE_NOT_APPLIED'],
    ['https://www.worldmonitor.app/api', 503, 'Service unavailable'],
    ['https://www.worldmonitor.app/api', 503, 'Rate-limit service temporarily unavailable'],
  ] as const)('unlocks checkout without duplicate confirm when relay confirms no change at %s (%i %s)', async (apiBase, status, error) => {
    replies = [{ status: 200, body: QUOTE }, { status, body: { error } }];
    await runProAnnualSwitchFlow({ ...options(), apiBase });
    dialog().confirm();
    await vi.waitFor(() => expect(annual.endAnnualSwitch).toHaveBeenCalledWith('user_a'));
    expect(dialog().confirmLabel).not.toBe('Check status');
    expect(bodies).toHaveLength(2);
  });

  it('keeps relay JSON 502 single-shot on www without failing over to api', async () => {
    replies = [
      { status: 200, body: QUOTE },
      { status: 502, body: { error: 'Upgrade unavailable' } },
      { status: 200, body: UPGRADED },
    ];
    await runProAnnualSwitchFlow({ ...options(), apiBase: 'https://www.worldmonitor.app/api' });
    dialog().confirm();
    await vi.waitFor(() => expect(dialog().confirmLabel).toBe('Check status'));
    expect(vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).host))
      .toEqual(['www.worldmonitor.app', 'www.worldmonitor.app']);
    expect(annual.endAnnualSwitch).not.toHaveBeenCalled();
  });

  it('trusts fallback payment decline and charge-changed refusals after a primary 403 WAF block', async () => {
    replies = [
      { status: 200, body: QUOTE },
      { status: 403, body: { message: 'blocked by waf' } },
      { status: 409, body: { error: 'PLAN_CHANGE_PAYMENT_FAILED' } },
    ];
    await runProAnnualSwitchFlow({ ...options(), apiBase: 'https://www.worldmonitor.app/api' });
    dialog().confirm();
    await vi.waitFor(() => expect(dialog().title).toBe('Payment declined'));
    expect(dialog().confirmLabel).toBe('Open billing portal');
    expect(annual.endAnnualSwitch).toHaveBeenCalledWith('user_a');
    expect(vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).host))
      .toEqual(['www.worldmonitor.app', 'www.worldmonitor.app', 'api.worldmonitor.app']);
  });

  it('re-quotes once after PROMO_ENDED and confirms only the new price', async () => {
    replies = [
      { status: 200, body: QUOTE },
      { status: 409, body: { error: 'PROMO_ENDED' } },
      { status: 200, body: LIST_QUOTE },
      { status: 200, body: UPGRADED },
    ];
    await runProAnnualSwitchFlow(options());
    dialog().confirm();
    await vi.waitFor(() => expect(dialog().body).toMatch(/^The offer is no longer available and your plan has not changed\./));
    expect(annual.endAnnualSwitch).toHaveBeenCalledWith('user_a');
    expect(dialog().body).toContain('You pay $214.04 today: less the unused part of this month.');
    dialog().confirm();
    await vi.waitFor(() => expect(dialog().title).toBe('Pro Annual is active'));
    expect(bodies).toEqual([
      { confirm: false },
      { confirm: true, discounted: true },
      { confirm: false },
      { confirm: true, discounted: false },
    ]);
  });

  it('ends with the failed dialog when the fresh quote still carries the offer', async () => {
    replies = [
      { status: 200, body: QUOTE },
      { status: 409, body: { error: 'PROMO_CODE_REJECTED' } },
      { status: 200, body: QUOTE },
    ];
    await runProAnnualSwitchFlow(options());
    dialog().confirm();
    await vi.waitFor(() => expect(dialog().title).toBe('Switch not confirmed'));
    expect(bodies).toHaveLength(3);
  });

  // A relay that predates the switch ignores `kind` and quotes Pro Business.
  it('falls back instead of showing a quote for another plan', async () => {
    replies = [{ status: 200, body: { ...LIST_QUOTE, toPlanKey: 'pro_business_monthly', billingPeriod: 'monthly' } }];
    await runProAnnualSwitchFlow(options());
    expect(fellBack).toBe(true);
    expect(dialog().open).toBe(false);
    expect(bodies).toEqual([{ confirm: false }]);
  });

  describe('accepted charge', () => {
    const GUARDED = { ...QUOTE, acceptsQuoteGuards: true };

    it('confirms with the charge the quote showed when the quote advertises the check', async () => {
      replies = [{ status: 200, body: GUARDED }, { status: 200, body: UPGRADED }];
      await runProAnnualSwitchFlow(options());
      dialog().confirm();
      await vi.waitFor(() => expect(dialog().title).toBe('Pro Annual is active'));
      expect(bodies[1]).toEqual({
        confirm: true, discounted: true, acceptedChargeAmount: 5656, acceptedChargeCurrency: 'USD',
      });
    });

    it('after CHARGE_CHANGED shows the new charge for acceptance and confirms only that charge', async () => {
      replies = [
        { status: 200, body: GUARDED },
        { status: 409, body: { error: 'CHARGE_CHANGED' } },
        { status: 200, body: { ...GUARDED, chargeAmount: 10600 } },
        { status: 200, body: UPGRADED },
      ];
      await runProAnnualSwitchFlow(options());
      dialog().confirm();
      await vi.waitFor(() => expect(dialog().body).toMatch(/^The price changed since your quote and your plan has not changed\./));
      expect(dialog().body).toContain('You pay $106.00 today: your first year at 60% off');
      dialog().confirm();
      await vi.waitFor(() => expect(dialog().title).toBe('Pro Annual is active'));
      expect(bodies.slice(2)).toEqual([
        { confirm: false },
        { confirm: true, discounted: true, acceptedChargeAmount: 10600, acceptedChargeCurrency: 'USD' },
      ]);
    });

    const LOST_OFFER = { ...LIST_QUOTE, acceptsQuoteGuards: true, offerNotApplied: true };

    it('says so on a first quote that lost the running offer', async () => {
      replies = [{ status: 200, body: LOST_OFFER }];
      await runProAnnualSwitchFlow(options());
      expect(dialog().body).toMatch(/^The offer is not available for this switch\. Here is the price without it\. Your Pro Monthly/);
    });

    it('after PROMO_CODE_REJECTED asks for a list-price quote and confirms only that', async () => {
      replies = [
        { status: 200, body: GUARDED },
        { status: 409, body: { error: 'PROMO_CODE_REJECTED' } },
        { status: 200, body: LOST_OFFER },
        { status: 200, body: UPGRADED },
      ];
      await runProAnnualSwitchFlow(options());
      dialog().confirm();
      await vi.waitFor(() => expect(dialog().body).toMatch(/^The offer is no longer available and your plan has not changed\. Here is the price without it\. Your Pro Monthly/));
      dialog().confirm();
      await vi.waitFor(() => expect(dialog().title).toBe('Pro Annual is active'));
      expect(bodies.slice(2)).toEqual([
        { confirm: false, listPrice: true },
        { confirm: true, discounted: false, acceptedChargeAmount: 21404, acceptedChargeCurrency: 'USD' },
      ]);
    });

    it('re-quotes a changed charge at most once', async () => {
      replies = [
        { status: 200, body: GUARDED },
        { status: 409, body: { error: 'CHARGE_CHANGED' } },
        { status: 200, body: GUARDED },
        { status: 409, body: { error: 'CHARGE_CHANGED' } },
      ];
      await runProAnnualSwitchFlow(options());
      dialog().confirm();
      await vi.waitFor(() => expect(dialog().body).toMatch(/^The price changed/));
      dialog().confirm();
      await vi.waitFor(() => expect(dialog().title).toBe('Switch not confirmed'));
      expect(bodies).toHaveLength(4);
    });
  });

  // getAuthToken waits 2 s before its retry, which reads the active Clerk
  // session again: a token for another account can come back. The account
  // check must run after the token resolves.
  describe('account switch while the confirm token resolves', () => {
    function switchingAccountOptions() {
      let user = 'user_a';
      let tokenCalls = 0;
      return {
        ...options(),
        getUserId: async () => user,
        getToken: async () => {
          tokenCalls += 1;
          if (tokenCalls > 1) user = 'user_b';
          return `token_${user}`;
        },
      };
    }

    it('the Pro Yearly switch refuses to confirm for the other account', async () => {
      replies = [{ status: 200, body: QUOTE }, { status: 200, body: UPGRADED }];
      await runProAnnualSwitchFlow(switchingAccountOptions());
      dialog().confirm();
      await vi.waitFor(() => expect(dialog().title).toBe('Account changed'));
      expect(bodies).toEqual([{ confirm: false }]);
    });

    it('the Pro Business upgrade refuses to confirm for the other account', async () => {
      replies = [
        {
          status: 200,
          body: { ...LIST_QUOTE, toPlanKey: 'pro_business_monthly', billingPeriod: 'monthly', chargeAmount: 667, renewalAmount: 4999 },
        },
        { status: 200, body: { kind: 'upgraded', fromPlanKey: 'pro_monthly', toPlanKey: 'pro_business_monthly' } },
      ];
      await runProBusinessUpgradeFlow({ ...switchingAccountOptions(), planDisplayName: 'Pro Monthly' });
      expect(dialog().title).toBe('Upgrade to Pro Business');
      dialog().confirm();
      await vi.waitFor(() => expect(dialog().title).toBe('Account changed'));
      expect(bodies).toEqual([{ confirm: false }]);
    });
  });

  // Dodo declined the charge and the server kept the old plan (409
  // PLAN_CHANGE_PAYMENT_FAILED): say so, send the user to fix the payment
  // method, and report nothing.
  describe('a declined payment', () => {
    const DECLINED = { status: 409, body: { error: 'PLAN_CHANGE_PAYMENT_FAILED' } };
    const BUSINESS_QUOTE = { ...QUOTE, toPlanKey: 'pro_business_monthly', billingPeriod: 'monthly', discounted: false, percentOff: null };
    const API_QUOTE = { ...QUOTE, toPlanKey: 'api_starter', billingPeriod: 'monthly', discounted: false, percentOff: null };
    const cases: Array<[string, Reply, (o: ReturnType<typeof options>) => Promise<unknown>]> = [
      ['Pro Yearly switch', { status: 200, body: QUOTE }, (o) => runProAnnualSwitchFlow(o)],
      ['Pro Business upgrade', { status: 200, body: BUSINESS_QUOTE }, (o) => runProBusinessUpgradeFlow({ ...o, planDisplayName: 'Pro Monthly' })],
      ['API Starter switch', { status: 200, body: API_QUOTE }, (o) => runApiStarterSwitchFlow(o)],
    ];
    for (const [name, quote, run] of cases) {
      it(`${name}: says the plan has not changed and opens the billing portal`, async () => {
        let portal = 0;
        replies = [quote, DECLINED];
        await run({ ...options(), openPortal: () => { portal += 1; } });
        dialog().confirm();
        await vi.waitFor(() => expect(dialog().title).toBe('Payment declined'));
        expect(dialog().body).toContain('plan has not changed');
        expect(dialog().confirmLabel).toBe('Open billing portal');
        expect(bodies).toHaveLength(2);
        dialog().confirm();
        expect(portal).toBe(1);
        expect(captureMessage).not.toHaveBeenCalled();
      });
    }
  });

  it('asks a cancelling Pro Monthly to resume first', async () => {
    replies = [{ status: 409, body: { error: 'PRO_CANCEL_SCHEDULED' } }];
    await runProAnnualSwitchFlow(options());
    expect(dialog().title).toBe('Resume Pro Monthly first');
    expect(fellBack).toBe(false);
  });

  it.each(['UPGRADE_IN_PROGRESS', 'ALREADY_PRO_ANNUAL'])('restores status for %s without a second confirmation', async error => {
    replies = [{ status: 409, body: { error } }];
    await runProAnnualSwitchFlow(options());
    expect(fellBack).toBe(false);
    expect(annual.beginAnnualSwitch).toHaveBeenCalledWith('user_a');
    await vi.waitFor(() => expect(dialog().title).toBe('Pro Annual is active'));
    expect(bodies).toEqual([{ confirm: false }]);
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it('keeps the Business fallback for a pending preview', async () => {
    replies = [{ status: 409, body: { error: 'UPGRADE_IN_PROGRESS' } }];
    await runProBusinessUpgradeFlow({
      ...options(),
      apiBase: 'https://www.worldmonitor.app/api',
      planDisplayName: 'Pro Monthly',
    });
    expect(fellBack).toBe(true);
    expect(dialog().open).toBe(false);
    expect(paths).toEqual(['/api/pro-business-upgrade']);
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it('still reports to Sentry when a preview returns 502 DODO_PLAN_CHANGE_ERROR', async () => {
    replies = [
      { status: 502, body: { error: 'DODO_PLAN_CHANGE_ERROR' } },
      { status: 502, body: { error: 'DODO_PLAN_CHANGE_ERROR' } },
    ];
    await runProAnnualSwitchFlow(options());
    expect(fellBack).toBe(true);
    expect(captureMessage).toHaveBeenCalledWith(
      'Pro Yearly switch preview unavailable',
      expect.objectContaining({
        level: 'warning',
        tags: expect.objectContaining({ code: 'DODO_PLAN_CHANGE_ERROR' }),
      }),
    );

    captureMessage.mockReset();
    fellBack = false;
    replies = [
      { status: 502, body: { error: 'DODO_PLAN_CHANGE_ERROR' } },
      { status: 502, body: { error: 'DODO_PLAN_CHANGE_ERROR' } },
    ];
    await runProBusinessUpgradeFlow({ ...options(), planDisplayName: 'Pro Monthly' });
    expect(fellBack).toBe(true);
    expect(captureMessage).toHaveBeenCalledWith(
      'Pro Business upgrade preview unavailable',
      expect.objectContaining({
        level: 'warning',
        tags: expect.objectContaining({ code: 'DODO_PLAN_CHANGE_ERROR' }),
      }),
    );
  });

  it('skips Sentry for expected refusal codes on preview/confirm but still reports DODO_PLAN_CHANGE_ERROR on confirm', async () => {
    replies = [{ status: 409, body: { error: 'NO_UPGRADEABLE_PRO' } }];
    await runProAnnualSwitchFlow(options());
    expect(fellBack).toBe(true);
    expect(captureMessage).not.toHaveBeenCalled();

    fellBack = false;
    replies = [
      { status: 200, body: QUOTE },
      { status: 502, body: { error: 'DODO_PLAN_CHANGE_ERROR' } },
    ];
    await runProAnnualSwitchFlow(options());
    dialog().confirm();
    await vi.waitFor(() => expect(dialog().title).toBe('Switch not confirmed'));
    expect(captureMessage).toHaveBeenCalledWith(
      'Pro Yearly switch failed',
      expect.objectContaining({
        level: 'warning',
        tags: expect.objectContaining({ code: 'DODO_PLAN_CHANGE_ERROR' }),
      }),
    );

    captureMessage.mockReset();
    replies = [
      {
        status: 200,
        body: { ...LIST_QUOTE, toPlanKey: 'pro_business_monthly', billingPeriod: 'monthly', chargeAmount: 667, renewalAmount: 4999 },
      },
      { status: 409, body: { error: 'UPGRADE_IN_PROGRESS' } },
    ];
    await runProBusinessUpgradeFlow({ ...options(), planDisplayName: 'Pro Monthly' });
    dialog().confirm();
    await vi.waitFor(() => expect(dialog().title).toBe('Upgrade not confirmed'));
    expect(captureMessage).not.toHaveBeenCalled();

    replies = [
      {
        status: 200,
        body: { ...LIST_QUOTE, toPlanKey: 'pro_business_monthly', billingPeriod: 'monthly', chargeAmount: 667, renewalAmount: 4999 },
      },
      { status: 502, body: { error: 'DODO_PLAN_CHANGE_ERROR' } },
    ];
    await runProBusinessUpgradeFlow({ ...options(), planDisplayName: 'Pro Monthly' });
    dialog().confirm();
    await vi.waitFor(() => expect(dialog().title).toBe('Upgrade not confirmed'));
    expect(captureMessage).toHaveBeenCalledWith(
      'Pro Business upgrade failed',
      expect.objectContaining({
        level: 'warning',
        tags: expect.objectContaining({ code: 'DODO_PLAN_CHANGE_ERROR' }),
      }),
    );
  });
});
