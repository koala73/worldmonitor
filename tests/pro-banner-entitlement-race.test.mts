/**
 * #5728 — Pro banner must not mount for entitled users during the
 * Clerk-hydration / entitlement-unknown window, and the pre-paint strip
 * must honor a cached entitlement hint.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import {
  applyProBannerEntitlementHint,
  decideProBannerMount,
  isPremiumEntitlementHint,
  resolveBannerPremium,
  stabilizeProBannerPremium,
  PRO_BANNER_DOWNGRADE_SETTLE_MS,
  PRO_BANNER_ENTITLEMENT_HINT_KEY,
  PRO_BANNER_ENTITLEMENT_HINT_VALUE,
  type ProBannerDecisionInput,
  type ProBannerPremiumStabilityState,
} from '@/services/pro-banner-policy';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');

const base = (overrides: Partial<ProBannerDecisionInput> = {}): ProBannerDecisionInput => ({
  inIframe: false,
  dismissed: false,
  hasPremiumAccess: false,
  premiumHint: false,
  authPending: false,
  clerkConfigured: true,
  signedIn: false,
  entitlementLoaded: false,
  entitlementUnavailable: false,
  ...overrides,
});

describe('decideProBannerMount (#5728)', () => {
  it('suppresses in iframes and when dismissed', () => {
    assert.equal(decideProBannerMount(base({ inIframe: true })), 'suppress');
    assert.equal(decideProBannerMount(base({ dismissed: true })), 'suppress');
  });

  it('suppresses whenever live premium access is true', () => {
    assert.equal(decideProBannerMount(base({ hasPremiumAccess: true })), 'suppress');
    assert.equal(
      decideProBannerMount(base({
        hasPremiumAccess: true,
        authPending: true,
        premiumHint: false,
      })),
      'suppress',
    );
  });

  it('never mounts the free upsell between half-second snapshots for a confirmed Pro session', () => {
    let state: ProBannerPremiumStabilityState | null = null;
    const decisions = [true, false, true, false, true].map((premium, index) => {
      const stable = stabilizeProBannerPremium({
        now: index * 500,
        userId: 'user_pro',
        premiumHint: true,
        live: { premium, accountBacked: premium },
        previous: state,
      });
      state = stable.state;
      return decideProBannerMount(base({
        hasPremiumAccess: stable.premium,
        premiumHint: true,
        authPending: false,
        signedIn: true,
        entitlementLoaded: true,
      }));
    });

    assert.deepEqual(decisions, [
      'suppress',
      'suppress',
      'suppress',
      'suppress',
      'suppress',
    ]);
  });

  it('defers while Clerk auth is still hydrating (the init race)', () => {
    // getCurrentClerkUser() is null during this window even for cookie-backed
    // Pro sessions — the old signed-in-only guard skipped and mounted the upsell.
    assert.equal(
      decideProBannerMount(base({
        authPending: true,
        clerkConfigured: true,
        signedIn: false,
        entitlementLoaded: false,
      })),
      'defer',
    );
  });

  it('suppresses (no empty reserved strip) when a premium hint exists during hydration', () => {
    assert.equal(
      decideProBannerMount(base({
        authPending: true,
        clerkConfigured: true,
        premiumHint: true,
      })),
      'suppress',
    );
  });

  it('defers for signed-in users until the first entitlement snapshot', () => {
    assert.equal(
      decideProBannerMount(base({
        signedIn: true,
        entitlementLoaded: false,
        authPending: false,
      })),
      'defer',
    );
  });

  it('suppresses instead of reserving an empty strip when a signed-in plan cannot load', () => {
    assert.equal(
      decideProBannerMount(base({
        signedIn: true,
        entitlementLoaded: false,
        entitlementUnavailable: true,
      })),
      'suppress',
    );
    assert.equal(
      decideProBannerMount(base({ signedIn: false, entitlementUnavailable: true })),
      'mount',
    );
  });

  it('mounts for settled signed-out free users (and clears stale hints via caller)', () => {
    assert.equal(
      decideProBannerMount(base({
        signedIn: false,
        authPending: false,
        entitlementLoaded: false,
        premiumHint: true, // stale after sign-out
      })),
      'mount',
    );
  });

  it('mounts for signed-in free users once entitlement is loaded', () => {
    assert.equal(
      decideProBannerMount(base({
        signedIn: true,
        entitlementLoaded: true,
        hasPremiumAccess: false,
      })),
      'mount',
    );
  });

  it('does not stick on authPending when Clerk is not configured', () => {
    // Without a publishable key, isPending never settles — still show free upsell.
    assert.equal(
      decideProBannerMount(base({
        authPending: true,
        clerkConfigured: false,
        signedIn: false,
      })),
      'mount',
    );
  });

  it('mounts after authPending clears even when Clerk permanently failed to load', () => {
    // clerk.ts notifies pending subscribers on initClerk failure so
    // isPending flips false with signedIn still false — free upsell must appear.
    assert.equal(
      decideProBannerMount(base({
        authPending: false,
        clerkConfigured: true,
        signedIn: false,
        entitlementLoaded: false,
      })),
      'mount',
    );
  });
});

describe('resolveBannerPremium (#5728 sign-out + local keys)', () => {
  it('treats settled signed-out without local unlock as free despite stale raw premium', () => {
    assert.deepEqual(
      resolveBannerPremium({
        authPending: false,
        signedIn: false,
        localUnlockPremium: false,
        identityBoundPremium: false,
        unscopedAccountPremium: true,
        acceptUnscopedAccountPremium: true,
      }),
      { premium: false, accountBacked: false },
    );
  });

  it('keeps local unlock premium when signed out (desktop / tester keys)', () => {
    assert.deepEqual(
      resolveBannerPremium({
        authPending: false,
        signedIn: false,
        localUnlockPremium: true,
        identityBoundPremium: false,
        unscopedAccountPremium: false,
        acceptUnscopedAccountPremium: true,
      }),
      { premium: true, accountBacked: false },
    );
  });

  it('reports account-backed when Convex/Clerk pro while signed in', () => {
    assert.deepEqual(
      resolveBannerPremium({
        authPending: false,
        signedIn: true,
        localUnlockPremium: false,
        identityBoundPremium: false,
        unscopedAccountPremium: true,
        acceptUnscopedAccountPremium: true,
      }),
      { premium: true, accountBacked: true },
    );
  });

  it('ignores stale Convex premium during a direct account switch', () => {
    assert.deepEqual(
      resolveBannerPremium({
        authPending: false,
        signedIn: true,
        localUnlockPremium: false,
        identityBoundPremium: false,
        unscopedAccountPremium: true,
        acceptUnscopedAccountPremium: false,
      }),
      { premium: false, accountBacked: false },
    );
  });

  it('preserves current-user and local-unlock premium while Convex is blocked', () => {
    assert.deepEqual(
      resolveBannerPremium({
        authPending: false,
        signedIn: true,
        localUnlockPremium: false,
        identityBoundPremium: true,
        unscopedAccountPremium: true,
        acceptUnscopedAccountPremium: false,
      }),
      { premium: true, accountBacked: true },
    );
    assert.deepEqual(
      resolveBannerPremium({
        authPending: false,
        signedIn: true,
        localUnlockPremium: true,
        identityBoundPremium: false,
        unscopedAccountPremium: true,
        acceptUnscopedAccountPremium: false,
      }),
      { premium: true, accountBacked: false },
    );
  });

  it('defers to raw premium while auth is still pending', () => {
    assert.deepEqual(
      resolveBannerPremium({
        authPending: true,
        signedIn: false,
        localUnlockPremium: false,
        identityBoundPremium: false,
        unscopedAccountPremium: false,
        acceptUnscopedAccountPremium: true,
      }),
      { premium: false, accountBacked: false },
    );
  });
});

describe('stabilizeProBannerPremium (confirmed Pro anti-flap)', () => {
  it('requires a continuous settled-free window before showing a downgrade', () => {
    const confirmed = stabilizeProBannerPremium({
      now: 0,
      userId: 'user_pro',
      premiumHint: false,
      live: { premium: true, accountBacked: true },
      previous: null,
    });
    const transientFree = stabilizeProBannerPremium({
      now: 500,
      userId: 'user_pro',
      premiumHint: true,
      live: { premium: false, accountBacked: false },
      previous: confirmed.state,
    });
    assert.equal(transientFree.premium, true);
    assert.equal(transientFree.heldPremium, true);
    assert.equal(transientFree.recheckAt, 500 + PRO_BANNER_DOWNGRADE_SETTLE_MS);

    const settledFree = stabilizeProBannerPremium({
      now: 500 + PRO_BANNER_DOWNGRADE_SETTLE_MS,
      userId: 'user_pro',
      premiumHint: true,
      live: { premium: false, accountBacked: false },
      previous: transientFree.state,
    });
    assert.equal(settledFree.premium, false);
    assert.equal(settledFree.heldPremium, false);
    assert.equal(settledFree.recheckAt, null);
  });

  it('restarts the downgrade window after a local unlock clears', () => {
    const confirmed = stabilizeProBannerPremium({
      now: 0,
      userId: 'user_pro',
      premiumHint: false,
      live: { premium: true, accountBacked: true },
      previous: null,
    });
    const settlingFree = stabilizeProBannerPremium({
      now: 500,
      userId: 'user_pro',
      premiumHint: false,
      live: { premium: false, accountBacked: false },
      previous: confirmed.state,
    });
    assert.equal(settlingFree.recheckAt, 500 + PRO_BANNER_DOWNGRADE_SETTLE_MS);

    const locallyUnlocked = stabilizeProBannerPremium({
      now: 1_000,
      userId: 'user_pro',
      premiumHint: false,
      live: { premium: true, accountBacked: false },
      previous: settlingFree.state,
    });
    assert.equal(locallyUnlocked.state.accountPremiumConfirmed, true);
    assert.equal(locallyUnlocked.state.freeSince, null);
    assert.equal(locallyUnlocked.recheckAt, null);

    const freeAgain = stabilizeProBannerPremium({
      now: 1_500,
      userId: 'user_pro',
      premiumHint: false,
      live: { premium: false, accountBacked: false },
      previous: locallyUnlocked.state,
    });
    assert.equal(freeAgain.premium, true);
    assert.equal(freeAgain.heldPremium, true);
    assert.equal(freeAgain.recheckAt, 1_500 + PRO_BANNER_DOWNGRADE_SETTLE_MS);
  });

  it('bounds a stale post-checkout hint for a genuinely free account', () => {
    const hinted = stabilizeProBannerPremium({
      now: 10_000,
      userId: 'user_free',
      premiumHint: true,
      live: { premium: false, accountBacked: false },
      previous: null,
    });
    assert.equal(hinted.premium, true);
    assert.equal(hinted.recheckAt, 10_000 + PRO_BANNER_DOWNGRADE_SETTLE_MS);

    const expired = stabilizeProBannerPremium({
      now: 10_000 + PRO_BANNER_DOWNGRADE_SETTLE_MS,
      userId: 'user_free',
      premiumHint: true,
      live: { premium: false, accountBacked: false },
      previous: hinted.state,
    });
    assert.equal(expired.premium, false);
    assert.equal(expired.state.accountPremiumConfirmed, false);
  });

  it('clears remembered Pro immediately on sign-out', () => {
    const confirmed = stabilizeProBannerPremium({
      now: 0,
      userId: 'user_pro',
      premiumHint: false,
      live: { premium: true, accountBacked: true },
      previous: null,
    });
    const signedOut = stabilizeProBannerPremium({
      now: 500,
      userId: null,
      premiumHint: true,
      live: { premium: false, accountBacked: false },
      previous: confirmed.state,
    });
    assert.equal(signedOut.premium, false);
    assert.deepEqual(signedOut.state, {
      userId: null,
      accountPremiumConfirmed: false,
      freeSince: null,
    });
  });

  it('does not carry a Pro hint across a direct account switch', () => {
    const accountA = stabilizeProBannerPremium({
      now: 0,
      userId: 'user_pro_a',
      premiumHint: true,
      live: { premium: true, accountBacked: true },
      previous: null,
    });
    const accountB = stabilizeProBannerPremium({
      now: 500,
      userId: 'user_free_b',
      premiumHint: true,
      live: { premium: false, accountBacked: false },
      previous: accountA.state,
    });
    assert.equal(accountB.premium, false);
    assert.equal(accountB.heldPremium, false);
    assert.equal(accountB.recheckAt, null);
  });
});

describe('entitlement hint helpers', () => {
  it('recognizes only the canonical pro value', () => {
    assert.equal(isPremiumEntitlementHint(PRO_BANNER_ENTITLEMENT_HINT_VALUE), true);
    assert.equal(isPremiumEntitlementHint('1'), false);
    assert.equal(isPremiumEntitlementHint(null), false);
    assert.equal(isPremiumEntitlementHint(''), false);
  });

  it('applyProBannerEntitlementHint writes and clears the shared key', () => {
    const store = new Map<string, string>();
    const storage = {
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    applyProBannerEntitlementHint(storage, true);
    assert.equal(store.get(PRO_BANNER_ENTITLEMENT_HINT_KEY), PRO_BANNER_ENTITLEMENT_HINT_VALUE);
    applyProBannerEntitlementHint(storage, false);
    assert.equal(store.has(PRO_BANNER_ENTITLEMENT_HINT_KEY), false);
  });
});

describe('pre-paint reservation honors entitlement hint', () => {
  function runPrepaint(storageSeed: Record<string, string>): Set<string> {
    const html = readFileSync(resolve(root, 'index.html'), 'utf-8');
    const script = html.match(/<script data-wm-prepaint>([\s\S]*?)<\/script>/);
    assert.ok(script, 'Expected data-wm-prepaint script');

    const classes = new Set<string>();
    const storage = new Map(Object.entries(storageSeed));
    const windowObj: { self?: unknown; top?: unknown } = {};
    windowObj.self = windowObj;
    windowObj.top = windowObj;

    runInNewContext(script[1], {
      document: {
        documentElement: {
          dataset: {},
          classList: {
            add: (name: string) => classes.add(name),
            remove: (name: string) => classes.delete(name),
          },
          removeAttribute: () => {},
        },
      },
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value); },
        removeItem: (key: string) => { storage.delete(key); },
      },
      location: { hostname: 'www.worldmonitor.app' },
      window: windowObj,
      Date,
    });
    return classes;
  }

  it('reserves the banner strip for free visitors without a dismiss or hint', () => {
    const classes = runPrepaint({});
    assert.ok(classes.has('wm-pro-banner-reserved'));
  });

  it('does not reserve when the entitlement hint says pro', () => {
    const classes = runPrepaint({
      [PRO_BANNER_ENTITLEMENT_HINT_KEY]: PRO_BANNER_ENTITLEMENT_HINT_VALUE,
    });
    assert.equal(classes.has('wm-pro-banner-reserved'), false);
  });

  it('still skips reservation when dismissed (even without a pro hint)', () => {
    const classes = runPrepaint({
      'wm-pro-banner-launched-dismissed': String(Date.now()),
    });
    assert.equal(classes.has('wm-pro-banner-reserved'), false);
  });

  // While a promotion runs, its own dismissal decides, matching ProBanner's
  // isDismissed: a regular dismissal this week still reserves the promo strip.
  it('reserves for a running promotion even after the regular banner was dismissed', () => {
    const classes = runPrepaint({
      'wm-pro-banner-launched-dismissed': String(Date.now()),
      'wm-pro-banner-promo-until': String(Date.now() + 60_000),
    });
    assert.ok(classes.has('wm-pro-banner-reserved'));
  });

  it('skips reservation while the promotion banner is dismissed', () => {
    const classes = runPrepaint({
      'wm-pro-banner-promo-until': String(Date.now() + 60_000),
      'wm-pro-banner-promo-dismissed-until': String(Date.now() + 30_000),
    });
    assert.equal(classes.has('wm-pro-banner-reserved'), false);
  });

  // A lapsed subscriber gets the resubscribe strip, so the regular dismissal decides.
  it('a lapsed subscriber who closed the resubscribe strip gets no reservation during a promotion', () => {
    const classes = runPrepaint({
      'wm-pro-banner-launched-dismissed': String(Date.now()),
      'wm-pro-banner-promo-until': String(Date.now() + 60_000),
      'wm-pro-banner-lapsed': '1',
    });
    assert.equal(classes.has('wm-pro-banner-reserved'), false);
    const notClosed = runPrepaint({
      'wm-pro-banner-promo-until': String(Date.now() + 60_000),
      'wm-pro-banner-promo-dismissed-until': String(Date.now() + 30_000),
      'wm-pro-banner-lapsed': '1',
    });
    assert.ok(notClosed.has('wm-pro-banner-reserved'), 'a closed offer does not hide the resubscribe strip');
  });

  it('returns to the regular dismissal once the promotion has ended', () => {
    const classes = runPrepaint({
      'wm-pro-banner-launched-dismissed': String(Date.now()),
      'wm-pro-banner-promo-until': String(Date.now() - 1),
    });
    assert.equal(classes.has('wm-pro-banner-reserved'), false);
    const fresh = runPrepaint({
      'wm-pro-banner-promo-until': String(Date.now() - 1),
      'wm-pro-banner-promo-dismissed-until': String(Date.now() + 30_000),
    });
    assert.ok(fresh.has('wm-pro-banner-reserved'));
  });
});

describe('wiring contracts (#5728)', () => {
  it('ProBanner uses account-backed resolution and auth/entitlement retries', () => {
    const src = readFileSync(resolve(root, 'src/components/ProBanner.ts'), 'utf-8');
    assert.match(src, /decideProBannerMount\(/);
    assert.match(src, /resolveBannerPremium\(/);
    assert.match(src, /stabilizeProBannerPremium\(/);
    assert.match(src, /schedulePremiumStabilityRecheck\(/);
    assert.match(src, /subscribeAuthState\(/);
    assert.match(src, /isClerkAuthEnabled\(/);
    assert.match(src, /accountBacked/);
    assert.match(src, /hasLocalUnlockPremium/);
    assert.match(src, /writePremiumHint\(true\)/);
    assert.match(src, /writePremiumHint\(false\)/);
  });

  it('the pre-paint script reads the same promotion keys ProBanner writes', () => {
    const src = readFileSync(resolve(root, 'src/components/ProBanner.ts'), 'utf-8');
    const html = readFileSync(resolve(root, 'index.html'), 'utf-8');
    for (const name of ['PROMO_LIVE_UNTIL_KEY', 'PROMO_DISMISSED_UNTIL_KEY', 'LAPSED_HINT_KEY']) {
      const key = src.match(new RegExp(`${name}\\s*=\\s*'([^']+)'`))?.[1];
      assert.ok(key, `${name} is declared in ProBanner`);
      assert.ok(html.includes(`localStorage.getItem('${key}')`), `pre-paint reads ${key}`);
    }
  });

  it('Clerk load failure settles pending auth subscribers without dropping the queue', () => {
    const src = readFileSync(resolve(root, 'src/services/clerk.ts'), 'utf-8');
    assert.match(src, /notifyPendingSubscribersOfHydrationFailure\(/);
    assert.match(
      src,
      /catch \(e\) \{[\s\S]*?notifyPendingSubscribersOfHydrationFailure\(\);[\s\S]*?throw e;/,
    );
    // Must NOT splice the queue on failure — a later successful retry still needs attachPendingSubscribers.
    const failureFn = src.match(
      /function notifyPendingSubscribersOfHydrationFailure\(\): void \{[\s\S]*?\n\}/,
    )?.[0] ?? '';
    assert.ok(failureFn.includes('for (const cb of pendingSubscribers)'));
    assert.doesNotMatch(failureFn, /\.splice\(/);
  });

  it('resetEntitlementState notifies listeners so free surfaces re-evaluate', async () => {
    // Was a source grep for `for (const cb of listeners)` inside
    // resetEntitlementState. That pinned the loop's LOCATION, not its
    // behaviour, so hoisting the fan-out into a shared helper reddened it
    // while the guarantee was intact. Driving the real functions covers the
    // same regression and also catches a fan-out that runs but delivers the
    // wrong value — which the grep could not see.
    const { onEntitlementChange, resetEntitlementState } = await import(
      '@/services/entitlements'
    );

    resetEntitlementState(); // normalise: a null currentState means no replay on subscribe
    const seen: Array<unknown> = [];
    const off = onEntitlementChange((state) => seen.push(state));
    try {
      resetEntitlementState();
    } finally {
      off();
    }

    assert.deepEqual(seen, [null]);
  });

  it('hosted checkout return writes the hint, but launching checkout does not', () => {
    const checkout = readFileSync(resolve(root, 'src/services/checkout.ts'), 'utf-8');
    assert.doesNotMatch(checkout, /applyProBannerEntitlementHint\(localStorage, true\)/);
    const ret = readFileSync(resolve(root, 'src/services/checkout-return.ts'), 'utf-8');
    assert.match(ret, /markJustPaidProBannerHint/);
    assert.match(ret, /applyProBannerEntitlementHint\(localStorage, true\)/);
  });

  it('suppresses the Pro banner while post-checkout activation wait is active even if auth settled signed out (WORLDMONITOR-1HT)', async () => {
    assert.equal(
      decideProBannerMount({
        inIframe: false,
        dismissed: false,
        hasPremiumAccess: false,
        premiumHint: false,
        authPending: false,
        clerkConfigured: true,
        signedIn: false,
        entitlementLoaded: false,
        entitlementUnavailable: false,
        checkoutActivationActive: true,
      }),
      'suppress',
    );
    const {
      isCheckoutActivationPending,
      onCheckoutActivationPendingChange,
      setCheckoutActivationPending,
    } = await import('@/services/checkout-banner-state');
    const changes: boolean[] = [];
    const off = onCheckoutActivationPendingChange(() => changes.push(isCheckoutActivationPending()));
    try {
      setCheckoutActivationPending(false); // already false -> no-op
      setCheckoutActivationPending(true);
      setCheckoutActivationPending(true); // duplicate -> no-op
      setCheckoutActivationPending(false);
    } finally {
      off();
      setCheckoutActivationPending(false);
    }
    assert.deepEqual(changes, [true, false]);
  });

  it('pre-paint script and policy share the same hint key/value', () => {
    const html = readFileSync(resolve(root, 'index.html'), 'utf-8');
    const script = html.match(/<script data-wm-prepaint>([\s\S]*?)<\/script>/)?.[1] ?? '';
    assert.match(
      script,
      new RegExp(`localStorage\\.getItem\\('${PRO_BANNER_ENTITLEMENT_HINT_KEY}'\\)==='${PRO_BANNER_ENTITLEMENT_HINT_VALUE}'`),
    );
    assert.match(script, /!entitledHint\)document\.documentElement\.classList\.add\('wm-pro-banner-reserved'\)/);
  });

  it('CSP script-src still pins the updated pre-paint script hash', () => {
    const html = readFileSync(resolve(root, 'index.html'), 'utf-8');
    const script = html.match(/<script data-wm-prepaint>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script);
    const hash = createHash('sha256').update(script!).digest('base64');
    const vercel = readFileSync(resolve(root, 'vercel.json'), 'utf-8');
    assert.ok(
      vercel.includes(`'sha256-${hash}'`),
      `vercel.json CSP must include sha256-${hash} for the pre-paint script`,
    );
  });
});
