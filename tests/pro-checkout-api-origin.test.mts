import assert from 'node:assert/strict';
import { afterEach, before, describe, it, mock } from 'node:test';
import { build } from 'esbuild';
import { Window } from 'happy-dom';
import tiers from '../pro-test/src/generated/tiers.json' with { type: 'json' };
import {
  CANONICAL_API_BASE,
  resolveDashboardApiFallbackUrl,
  resolveDashboardCheckoutFallbackUrl,
  resolveProApiBase,
  resolveProCheckoutFallbackUrl,
} from '../shared/checkout-api-origin';

const PRO_YEARLY_PRODUCT_ID = (tiers as Array<{ name?: string; annualProductId?: string }>)
  .find((t) => t.name === 'Pro')!.annualProductId!;

describe('shared/checkout-api-origin', () => {
  it('routes /pro same-origin and enables cross-host failover on production WorldMonitor subdomains', () => {
    for (const origin of [
      'https://www.worldmonitor.app',
      'https://app.worldmonitor.app',
      'https://tech.worldmonitor.app',
      'https://finance.worldmonitor.app',
      'https://commodity.worldmonitor.app',
      'https://happy.worldmonitor.app',
      'https://energy.worldmonitor.app',
    ]) {
      const apiBase = resolveProApiBase(`${origin}/pro#pricing`);
      assert.equal(apiBase, `${origin}/api`);
      assert.equal(
        resolveProCheckoutFallbackUrl(apiBase),
        `${CANONICAL_API_BASE}/create-checkout`,
      );
      assert.equal(
        resolveDashboardCheckoutFallbackUrl(false, `${origin}/dashboard`),
        `${origin}/api/create-checkout`,
      );
    }
  });

  it('keeps Vercel preview deployments same-origin without cross-deployment failover to production', () => {
    const previewOrigin = 'https://worldmonitor-git-fix-pro.vercel.app';
    const apiBase = resolveProApiBase(`${previewOrigin}/pro#pricing`);
    assert.equal(apiBase, `${previewOrigin}/api`);
    assert.equal(resolveProCheckoutFallbackUrl(apiBase), undefined);
    assert.equal(resolveDashboardCheckoutFallbackUrl(false, `${previewOrigin}/dashboard`), undefined);
  });

  it('never routes POSTs same-origin on bare apex worldmonitor.app (301 redirect)', () => {
    assert.equal(resolveProApiBase('https://worldmonitor.app/pro'), CANONICAL_API_BASE);
    assert.equal(resolveDashboardCheckoutFallbackUrl(false, 'https://worldmonitor.app/'), undefined);
  });

  it('returns undefined fallback when primary is already api.worldmonitor.app', () => {
    const apiBase = resolveProApiBase('https://api.worldmonitor.app/pro');
    assert.equal(apiBase, CANONICAL_API_BASE);
    assert.equal(resolveProCheckoutFallbackUrl(apiBase), undefined);
    assert.equal(resolveDashboardCheckoutFallbackUrl(false, 'https://api.worldmonitor.app/'), undefined);
  });

  it('falls back to canonical API base on local dev, non-HTTPS, custom ports, and untrusted hosts', () => {
    for (const href of [
      'http://localhost:5173/pro',
      'http://www.worldmonitor.app/pro',
      'https://www.worldmonitor.app:8443/pro',
      'https://evil-worldmonitor.app/pro',
      'https://worldmonitor.app.evil.com/pro',
      'https://sub.preview.vercel.app/pro',
      'not-a-valid-url',
      '',
    ]) {
      assert.equal(resolveProApiBase(href), CANONICAL_API_BASE, `expected canonical for ${href}`);
      assert.equal(resolveDashboardCheckoutFallbackUrl(false, href), undefined, `expected undefined fallback for ${href}`);
    }
  });

  it('disables dashboard same-origin fallback in desktop runtime', () => {
    assert.equal(
      resolveDashboardCheckoutFallbackUrl(true, 'https://www.worldmonitor.app/dashboard'),
      undefined,
    );
  });

  it('resolves dashboard same-origin fallback for arbitrary API paths like /user-api-keys', () => {
    assert.equal(
      resolveDashboardApiFallbackUrl('/user-api-keys', false, 'https://www.worldmonitor.app/'),
      'https://www.worldmonitor.app/api/user-api-keys',
    );
    assert.equal(
      resolveDashboardApiFallbackUrl('user-api-keys', false, 'https://finance.worldmonitor.app/'),
      'https://finance.worldmonitor.app/api/user-api-keys',
    );
    assert.equal(
      resolveDashboardApiFallbackUrl('/user-api-keys', true, 'https://www.worldmonitor.app/'),
      undefined,
    );
    assert.equal(
      resolveDashboardApiFallbackUrl('/user-api-keys', false, 'https://api.worldmonitor.app/'),
      undefined,
    );
    assert.equal(
      resolveDashboardApiFallbackUrl('/user-api-keys', false, 'https://worldmonitor.app/'),
      undefined,
    );
  });
});

describe('/pro checkout same-origin routing, failover, and upstream telemetry', () => {
  let moduleUrl: string;
  let browser: Window;
  const originalGlobals = new Map<string, PropertyDescriptor | undefined>();

  before(async () => {
    const result = await build({
      stdin: {
        resolveDir: process.cwd(),
        contents: `export * from './pro-test/src/services/checkout';
                   export * from './pro-test/src/services/annual-switch-state';`,
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      plugins: [{
        name: 'checkout-origin-fixtures',
        setup(builder) {
          builder.onResolve({ filter: /^(\.\/clerk|@sentry\/react)$/ }, (args) => ({
            path: args.path,
            namespace: 'fixture',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
            contents: args.path === './clerk'
              ? `export class SiteDataBlockedError extends Error { name = 'SiteDataBlockedError'; }
                 export const SITE_DATA_BLOCKED_MESSAGE = 'site data blocked';
                 export const ensureClerk = () => globalThis.__checkoutOriginFixture.clerk();
                 export const setAuthReturnUrls = () => {};
                 export const registerSignUpEscapeFunnel = () => {};`
              : `export const captureException = (...args) => { globalThis.__checkoutOriginFixture.exceptions.push(args); };
                 export const captureMessage = (...args) => { globalThis.__checkoutOriginFixture.messages.push(args); };`,
          }));
        },
      }],
    });
    moduleUrl = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
  });

  afterEach(async () => {
    mock.timers.reset();
    await browser?.happyDOM.abort();
    mock.restoreAll();
    for (const [key, descriptor] of originalGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    originalGlobals.clear();
  });

  async function setupProCheckout(options: {
    href?: string;
    onFetch: (url: string, init: RequestInit) => Promise<Response>;
  }) {
    mock.method(console, 'error', () => {});
    mock.timers.enable({ apis: ['setTimeout'] });
    const href = options.href ?? 'https://www.worldmonitor.app/pro#pricing';
    browser = new Window({ url: href });
    const navigations: string[] = [];
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const messages: unknown[][] = [];
    const exceptions: unknown[][] = [];
    const analyticsEvents: Array<{ event: string; data?: Record<string, unknown> }> = [];

    const globals: Record<string, unknown> = {
      document: browser.document,
      requestAnimationFrame: (callback: () => void) => { callback(); return 1; },
      window: {
        innerWidth: 1280,
        addEventListener: () => {},
        removeEventListener: () => {},
        location: { href, assign: (url: string) => navigations.push(url) },
        sessionStorage: browser.sessionStorage,
        umami: { track: (event: string, data?: Record<string, unknown>) => analyticsEvents.push({ event, data }) },
        setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
        clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
        setInterval: browser.setInterval.bind(browser),
        clearInterval: browser.clearInterval.bind(browser),
      },
      fetch: async (url: string, init: RequestInit) => {
        requests.push({ url, init });
        return options.onFetch(url, init);
      },
      __checkoutOriginFixture: {
        messages,
        exceptions,
        clerk: async () => ({
          user: { id: 'user_test' },
          session: { getToken: async () => 'synthetic-token' },
          openSignIn: () => {},
          openSignUp: () => {},
        }),
      },
    };
    for (const [key, value] of Object.entries(globals)) {
      originalGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    const checkout = await import(`${moduleUrl}#${Math.random()}`);
    return { checkout, navigations, requests, messages, exceptions, analyticsEvents };
  }

  it('previews a known monthly switch directly and blocks repeat payment while pending or annual', async () => {
    const { checkout, requests, analyticsEvents } = await setupProCheckout({
      onFetch: async () => Response.json({ error: 'NOT_SWITCHABLE' }, { status: 409 }),
    });
    const user = 'user_test';
    checkout.recordProPlan(user, { isPro: true, planKey: 'pro_monthly' });
    await checkout.startCheckout(PRO_YEARLY_PRODUCT_ID, { switchUserId: 'previous_user' });
    assert.equal(requests.length, 0);
    await checkout.startCheckout(PRO_YEARLY_PRODUCT_ID, { switchUserId: user });
    assert.deepEqual(requests.map(r => r.url), ['https://www.worldmonitor.app/api/pro-annual-switch']);
    assert.deepEqual(JSON.parse(String(requests[0]!.init.body)), { confirm: false });
    checkout.beginAnnualSwitch(user);
    await checkout.startCheckout(PRO_YEARLY_PRODUCT_ID);
    await checkout.startCheckout('another-product');
    checkout.endAnnualSwitch(user);
    assert.equal(checkout.annualSwitchState(user), 'pro_monthly');
    checkout.recordProPlan(user, { isPro: true, planKey: 'pro_annual' });
    await checkout.startCheckout(PRO_YEARLY_PRODUCT_ID);
    assert.equal(requests.length, 1);
    assert.ok(!analyticsEvents.some(e => e.event === 'checkout-start'));
  });

  it('requires a matching active annual entitlement and ignores late responses after an account change', async () => {
    const user = 'user_test';
    let current = user;
    let data = { isPro: false, planKey: 'pro_annual' };
    let changeAccount = false;
    const { checkout, requests } = await setupProCheckout({
      onFetch: async url => {
        if (url.startsWith('https://www.')) return new Response('', { status: 403 });
        if (changeAccount) current = 'other';
        return Response.json(data);
      },
    });
    const options = {
      apiBase: 'https://www.worldmonitor.app/api',
      getUserId: async () => current,
      getToken: async () => 'synthetic-token',
    };
    checkout.recordProPlan(user, data);
    assert.equal(checkout.annualSwitchState(user), undefined);
    checkout.beginAnnualSwitch(user);
    assert.equal(await checkout.checkAnnualSwitch({ ...options, getToken: async () => { throw new Error('offline'); } }, user), 'pending');
    assert.equal(requests.length, 0);
    assert.equal(await checkout.checkAnnualSwitch(options, user), 'pending');
    data = { isPro: true, planKey: 'pro_monthly' };
    assert.equal(await checkout.checkAnnualSwitch(options, user), 'pending');
    data.planKey = 'pro_annual';
    changeAccount = true;
    assert.equal(await checkout.checkAnnualSwitch(options, user), 'changed');
    assert.equal(checkout.annualSwitchState('other'), undefined);
    assert.equal(checkout.annualSwitchState(user), 'pending');
    current = user;
    changeAccount = false;
    assert.equal(await checkout.checkAnnualSwitch(options, user), 'active');
    assert.equal(checkout.annualSwitchState(user), 'pro_annual');
    assert.equal(requests.at(-1)?.url, 'https://api.worldmonitor.app/api/me/entitlement?verify=annual');
    assert.ok(requests.every(r => !r.init.body && r.init.signal && r.url.endsWith('/me/entitlement?verify=annual')));
  });

  it('sends create-checkout same-origin on https://www.worldmonitor.app/pro', async () => {
    const f = await setupProCheckout({
      onFetch: async () => Response.json({ checkout_url: 'https://checkout.dodopayments.com/same-origin' }),
    });
    assert.equal(await f.checkout.startCheckout('synthetic-product'), true);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0]!.url, 'https://www.worldmonitor.app/api/create-checkout');
    assert.deepEqual(f.navigations, ['https://checkout.dodopayments.com/same-origin']);
  });

  it('fails over from www.worldmonitor.app to api.worldmonitor.app on 403 with the same Idempotency-Key', async () => {
    const f = await setupProCheckout({
      onFetch: async (url) => {
        if (url === 'https://www.worldmonitor.app/api/create-checkout') {
          return new Response('<html>blocked</html>', { status: 403 });
        }
        return Response.json({ checkout_url: 'https://checkout.dodopayments.com/fallback-ok' });
      },
    });
    assert.equal(await f.checkout.startCheckout('synthetic-product'), true);
    assert.deepEqual(
      f.requests.map((r) => r.url),
      [
        'https://www.worldmonitor.app/api/create-checkout',
        'https://api.worldmonitor.app/api/create-checkout',
      ],
    );
    const key0 = (f.requests[0]!.init.headers as Record<string, string>)['Idempotency-Key'];
    const key1 = (f.requests[1]!.init.headers as Record<string, string>)['Idempotency-Key'];
    assert.ok(key0);
    assert.equal(key1, key0);
    assert.deepEqual(f.navigations, ['https://checkout.dodopayments.com/fallback-ok']);
  });

  it('captures upstream headers and redacted body snippet in Sentry when both hosts return non-JSON 403', async () => {
    const f = await setupProCheckout({
      onFetch: async (url) => {
        const resp = new Response(
          '<html>Access denied {"anonymous_claim_token":"secret_tok_123"}</html>',
          {
            status: 403,
            headers: {
              'cf-ray': '9abc123-SIN',
              server: 'cloudflare',
              'x-vercel-id': 'sin1::edge-1',
            },
          },
        );
        Object.defineProperty(resp, 'url', { value: url });
        return resp;
      },
    });
    assert.equal(await f.checkout.startCheckout('synthetic-product'), false);
    assert.equal(f.requests.length, 2);
    assert.equal(f.messages.length, 1);
    const [msg, opts] = f.messages[0] as [string, { extra: Record<string, unknown> }];
    assert.equal(msg, 'Checkout edge error: 403');
    assert.equal(opts.extra.cfRay, '9abc123-SIN');
    assert.equal(opts.extra.server, 'cloudflare');
    assert.equal(opts.extra.vercelId, 'sin1::edge-1');
    assert.equal(opts.extra.responseHost, 'api.worldmonitor.app');
    assert.match(String(opts.extra.bodySnippet), /Access denied/);
    assert.doesNotMatch(String(opts.extra.bodySnippet), /secret_tok_123/);
    const unavail = f.analyticsEvents.filter((e) => e.event === 'checkout-unavailable');
    assert.equal(unavail.length, 1);
    assert.deepEqual(unavail[0]?.data, {
      surface: 'pro-page',
      reason: 'edge_403',
      productId: 'unknown',
    });
  });

  it('tracks checkout-unavailable with reason network_error on fetch failure', async () => {
    const netFail = await setupProCheckout({
      onFetch: async () => { throw new TypeError('Failed to fetch'); },
    });
    assert.equal(await netFail.checkout.startCheckout('synthetic-product'), false);
    assert.deepEqual(
      netFail.analyticsEvents.filter((e) => e.event === 'checkout-unavailable').map((e) => e.data),
      [{ surface: 'pro-page', reason: 'network_error', productId: 'unknown' }],
    );
  });

  it('tracks checkout-unavailable with reason missing_checkout_url on unusable 200 payload', async () => {
    const missingUrl = await setupProCheckout({
      onFetch: async () => Response.json({ checkout_url: 'https://untrusted.example/pay' }),
    });
    assert.equal(await missingUrl.checkout.startCheckout('synthetic-product'), false);
    assert.deepEqual(
      missingUrl.analyticsEvents.filter((e) => e.event === 'checkout-unavailable').map((e) => e.data),
      [{ surface: 'pro-page', reason: 'missing_checkout_url', productId: 'unknown' }],
    );
  });

  it('does not emit checkout-unavailable on handled 429 rate-limit responses', async () => {
    const rateLimited = await setupProCheckout({
      onFetch: async () => Response.json({ error: 'Too many requests' }, { status: 429, headers: { 'Retry-After': '30' } }),
    });
    assert.equal(await rateLimited.checkout.startCheckout('synthetic-product'), false);
    assert.deepEqual(
      rateLimited.analyticsEvents.filter((e) => e.event === 'checkout-unavailable'),
      [],
    );
  });

  it('routes follow-up plan-change quote to the fallback host that answered 409 ACTIVE_SUBSCRIPTION_EXISTS', async () => {
    const f = await setupProCheckout({
      onFetch: async (url) => {
        if (url === 'https://www.worldmonitor.app/api/create-checkout') {
          return new Response('<html>blocked</html>', { status: 403 });
        }
        if (url === 'https://api.worldmonitor.app/api/create-checkout') {
          const resp = Response.json(
            {
              error: 'ACTIVE_SUBSCRIPTION_EXISTS',
              subscription: { planKey: 'pro_monthly', status: 'active' },
            },
            { status: 409 },
          );
          Object.defineProperty(resp, 'url', { value: url });
          return resp;
        }
        return Response.json({ error: 'NOT_SWITCHABLE' }, { status: 409 });
      },
    });
    assert.equal(await f.checkout.startCheckout(PRO_YEARLY_PRODUCT_ID), false);
    for (let i = 0; i < 50 && f.requests.length < 3; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(
      f.requests.map((r) => r.url),
      [
        'https://www.worldmonitor.app/api/create-checkout',
        'https://api.worldmonitor.app/api/create-checkout',
        'https://api.worldmonitor.app/api/pro-annual-switch',
      ],
    );
  });
});
