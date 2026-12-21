import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { build, type Plugin } from 'esbuild';

import {
  checkoutRetryAtMs,
  checkoutRetryRemainingSeconds,
  parseCheckoutRetryAfterSeconds,
} from '../pro-test/src/services/checkout-rate-limit.ts';

interface ProRateLimitHarness {
  fetchCalls: number;
  phases: Array<{ kind: string; retryAtMs?: number }>;
  reports: Array<{ message: string; payload: Record<string, unknown> }>;
  toastMessages: string[];
}

declare global {
  // eslint-disable-next-line no-var
  var __proRateLimitHarness: ProRateLimitHarness;
}

class FakeElement {
  id = '';
  textContent = '';
  innerHTML = '';
  readonly style: Record<string, string> = {};

  constructor(private readonly elements: Map<string, FakeElement>) {}

  setAttribute(): void {}

  remove(): void {
    if (this.id) this.elements.delete(this.id);
  }
}

function installBrowserHarness(): void {
  const elements = new Map<string, FakeElement>();
  const storage = new Map<string, string>();
  const windowValue = {
    umami: { track: () => {} },
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    location: {
      href: 'https://www.worldmonitor.app/pro',
      pathname: '/pro',
      search: '',
      hash: '',
      assign: () => {},
    },
    history: { replaceState: () => {} },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    open: () => null,
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: windowValue,
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: () => new FakeElement(elements),
      body: {
        appendChild: (element: FakeElement) => {
          if (element.id) elements.set(element.id, element);
          if (element.id === 'wm-checkout-rate-limit-toast') {
            globalThis.__proRateLimitHarness.toastMessages.push(element.textContent);
          }
        },
      },
    },
  });
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: (callback: () => void) => callback(),
  });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async () => {
      globalThis.__proRateLimitHarness.fetchCalls += 1;
      return Response.json(
        {
          error: 'CHECKOUT_RATE_LIMITED',
          message: 'Checkout is temporarily rate limited. Retry shortly.',
        },
        {
          status: 429,
          headers: { 'Retry-After': '10' },
        },
      );
    },
  });
}

// No `dodopayments-checkout` or `./entitlement-watchdog` stub: #7222 removed
// both imports from pro-test/src/services/checkout.ts, so these were dead
// fixtures. Removing them is cleanup only, NOT a regression guard — the
// dashboard still declares the SDK in the root package.json, so a re-added
// import in /pro resolves against the repo-root node_modules and this suite
// stays green either way (verified by mutation). The guard that actually
// catches that is the source sweep in tests/pro-bundle-no-dodo-sdk.test.mts.
const stubSources: Record<string, string> = {
  '@sentry/react': `
    export const addBreadcrumb = () => {};
    export const captureException = () => {};
    export const captureMessage = (message, payload) => {
      globalThis.__proRateLimitHarness.reports.push({ message, payload });
    };
  `,
  './clerk': `
    export class SiteDataBlockedError extends Error { name = 'SiteDataBlockedError'; }
    export const SITE_DATA_BLOCKED_MESSAGE = 'site data blocked';
    export const setAuthReturnUrls = () => {};
    export const registerSignUpEscapeFunnel = () => {};
    export async function ensureClerk() {
      return {
        user: { id: 'user_rate_limited' },
        session: { getToken: async () => 'tok_test' },
        openSignIn: () => {},
      };
    }
  `,
};

const harnessPlugin: Plugin = {
  name: 'pro-rate-limit-harness',
  setup(buildApi) {
    buildApi.onResolve({ filter: /.*/ }, (args) =>
      Object.hasOwn(stubSources, args.path)
        ? { path: args.path, namespace: 'pro-rate-limit-stub' }
        : null,
    );
    buildApi.onLoad(
      { filter: /.*/, namespace: 'pro-rate-limit-stub' },
      (args) => ({ contents: stubSources[args.path], loader: 'js' }),
    );
  },
};

async function loadProCheckoutModule(): Promise<{
  consumeCheckoutCancellation: () => void;
  startCheckout: (productId: string) => Promise<boolean>;
  subscribeCheckoutPhase: (
    callback: (phase: { kind: string; retryAtMs?: number }) => void,
  ) => () => void;
}> {
  const result = await build({
    absWorkingDir: process.cwd(),
    stdin: {
      contents: `
        export {
          consumeCheckoutCancellation,
          startCheckout,
          subscribeCheckoutPhase,
        } from './pro-test/src/services/checkout.ts';
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    define: { 'import.meta.env.VITE_DODO_ENVIRONMENT': '"test_mode"' },
    plugins: [harnessPlugin],
  });
  const dataUrl =
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
  return import(`${dataUrl}#${Date.now()}-${Math.random()}`);
}

function resetHarness(): void {
  globalThis.__proRateLimitHarness = {
    fetchCalls: 0,
    phases: [],
    reports: [],
    toastMessages: [],
  };
  installBrowserHarness();
}

describe('/pro checkout rate-limit policy', () => {
  it('parses and bounds the numeric edge contract', () => {
    assert.equal(parseCheckoutRetryAfterSeconds('15'), 15);
    assert.equal(parseCheckoutRetryAfterSeconds('9999'), 9999);
    assert.equal(parseCheckoutRetryAfterSeconds('10000'), 10);
    assert.equal(parseCheckoutRetryAfterSeconds('later'), 10);
    assert.equal(checkoutRetryAtMs(1_000, 15), 16_000);
    assert.equal(checkoutRetryRemainingSeconds(1_001, 16_000), 15);
    assert.equal(checkoutRetryRemainingSeconds(16_000, 16_000), 0);
  });

  it('shows the cooldown, disables checkout phase, and blocks a repeated request', async () => {
    resetHarness();
    const checkout = await loadProCheckoutModule();
    checkout.subscribeCheckoutPhase((phase) => {
      globalThis.__proRateLimitHarness.phases.push(phase);
    });

    assert.equal(await checkout.startCheckout('prod_rate_limited'), false);
    assert.equal(globalThis.__proRateLimitHarness.fetchCalls, 1);
    assert.equal(globalThis.__proRateLimitHarness.phases.at(-1)?.kind, 'rate_limited');
    assert.match(globalThis.__proRateLimitHarness.toastMessages.at(-1) ?? '', /10 seconds/i);
    assert.deepEqual(globalThis.__proRateLimitHarness.reports.at(-1), {
      message: 'Checkout temporarily rate limited',
      payload: {
        level: 'info',
        tags: { surface: 'pro-marketing', code: 'rate_limited' },
        extra: { retryAfterSeconds: 10 },
      },
    });

    assert.equal(await checkout.startCheckout('prod_rate_limited'), false);
    assert.equal(globalThis.__proRateLimitHarness.fetchCalls, 1);
    assert.match(globalThis.__proRateLimitHarness.toastMessages.at(-1) ?? '', /10 seconds/i);
  });
});

it('replays the saved funnel on a pricing cancellation with a delayed tracker and no checkout', async () => {
  resetHarness();
  const checkout = await loadProCheckoutModule();
  const key = 'wm-pro-funnel-pending';
  const productId = 'pdt_0Nbtt71uObulf7fGXhQup';
  window.location.search = '?wm_checkout_cancel=' + productId;
  const start = { event: 'checkout-start', data: { productId, surface: 'pro-page', authed: true } };
  window.sessionStorage.setItem(key, JSON.stringify([
    start, { event: 'checkout-handoff', data: { productId, surface: 'pro-page' } },
    { event: 'untrusted', data: {} },
  ]));
  const browser = window as unknown as { umami?: { track: (name: string) => Promise<void> }; setInterval: (fn: () => void) => number };
  delete browser.umami;
  let flush = () => {};
  browser.setInterval = (fn) => { flush = fn; return 1; };
  const dashboard = { id: 'dashboard-entry-1', event: 'checkout-handoff', data: { productId, surface: 'dashboard' } };
  window.sessionStorage.setItem('wm-conversion-pending', JSON.stringify([dashboard]));
  checkout.consumeCheckoutCancellation();
  const sent: string[] = [];
  const wire: string[] = [];
  window.fetch = async (_, init) => {
    wire.push(String(init?.body));
    const { name, data } = JSON.parse(String(init?.body)).payload;
    if (name === 'checkout-start') throw new Error('unavailable');
    if (data.surface === 'dashboard') return Response.json({});
    return Response.json({ cache: 'c', sessionId: 's', visitId: 'v' });
  };
  const writes: Promise<void>[] = [];
  browser.umami = { track: async (name, data?: unknown) => {
    sent.push(name);
    const write = Promise.resolve().then(async () => {
      await window.fetch('https://abacus.worldmonitor.app/api/send', {
        method: 'POST', body: JSON.stringify({ type: 'event', payload: { name, data } }),
      }).then(response => response.json()).catch(() => undefined);
    });
    writes.push(write);
    return write;
  } };
  flush();
  await Promise.all(writes);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(wire.length, 4);
  assert.doesNotMatch(wire.join(''), /_wmEntry|dashboard-entry-1/);
  assert.deepEqual(sent, ['checkout-start', 'checkout-handoff', 'checkout-handoff', 'checkout-cancel-return']);
  assert.deepEqual(JSON.parse(window.sessionStorage.getItem(key)!), [start]);
  assert.deepEqual(JSON.parse(window.sessionStorage.getItem('wm-conversion-pending')!), [dashboard]);
  assert.equal(globalThis.__proRateLimitHarness.fetchCalls, 0);
});

it('honors the product opt-out before cancellation and again at delayed flush', async () => {
  for (const delayed of [false, true]) {
    resetHarness();
    const checkout = await loadProCheckoutModule();
    window.location.search = '?wm_checkout_cancel=pdt_0Nbtt71uObulf7fGXhQup';
    let optedOut = !delayed;
    Object.defineProperty(window, 'localStorage', { value: { getItem: (k: string) => optedOut && k === 'wm-analytics-opt-out' ? '1' : null } });
    const sent: string[] = [];
    const tracker = { track: (event: string) => sent.push(event) };
    const browser = window as unknown as { umami?: typeof tracker; setInterval: (fn: () => void) => number };
    let flush = () => {};
    browser.setInterval = fn => { flush = fn; return 1; };
    if (delayed) delete browser.umami;
    else browser.umami = tracker;
    checkout.consumeCheckoutCancellation();
    optedOut = true;
    browser.umami = tracker;
    flush();
    assert.deepEqual(sent, []);
  }
});

it('replays valid dashboard variants when local storage is blocked and drops unknown variants', async () => {
  resetHarness();
  const checkout = await loadProCheckoutModule();
  window.location.search = '?wm_checkout_cancel=pdt_0Nbtt71uObulf7fGXhQup';
  window.sessionStorage.setItem('wm-conversion-pending', JSON.stringify(['finance', 'crafted'].map(variant => ({
    event: 'checkout-start', data: { variant, surface: 'dashboard', authed: true },
  }))));
  Object.defineProperty(window, 'localStorage', { get() { throw new Error('blocked'); } });
  const variants: unknown[] = [];
  Object.assign(window, { umami: { track(name: string, data: Record<string, unknown>) {
    if (name === 'checkout-start') variants.push(data.variant);
  } } });
  checkout.consumeCheckoutCancellation();
  assert.deepEqual(variants, ['finance', undefined]);
});
