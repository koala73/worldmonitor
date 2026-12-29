/**
 * Funnel for the "New here? Create an account" link on Clerk's sign-in code
 * card (#11510): the card is shown, the link is clicked, and a sign-up that
 * started from the link completes. Each event carries only the surface.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, beforeEach, describe, it } from 'node:test';

const store = new Map<string, string>();
const calls: Array<{ event: string; data?: Record<string, unknown> }> = [];
const localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
};

before(() => {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: localStorage });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage,
      umami: {
        track: (event: string, data?: Record<string, unknown>) => calls.push({ event, data }),
        identify: () => {},
      },
    },
  });
});

const {
  SIGN_UP_ESCAPE_MARKER_KEY,
  SIGN_UP_ESCAPE_MARKER_MAX_AGE_MS,
  createSignUpEscapeFunnel,
} = await import('../shared/sign-up-escape-funnel.ts');
const analytics = await import('../src/services/analytics.ts');

const T0 = 1_800_000_000_000;
let clock = T0;
const now = () => clock;

function funnel(surface: 'dashboard' | 'pro-page') {
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const f = createSignUpEscapeFunnel({
    surface,
    track: (event, data) => events.push({ event, data }),
    store: () => localStorage,
    now,
  });
  return { f, events };
}

beforeEach(() => {
  store.clear();
  calls.length = 0;
  clock = T0;
  analytics.resetAnalyticsForTesting();
});

describe('sign-up escape funnel', () => {
  it('counts the card once per sign-in attempt, with only the surface', () => {
    const { f, events } = funnel('dashboard');
    f.shown('sia_1');
    f.shown('sia_1'); // Clerk re-rendered the card, or the code was resent
    f.shown('sia_2'); // a new email typed into sign-in
    assert.deepEqual(events, [
      { event: 'sign-up-escape-shown', data: { surface: 'dashboard' } },
      { event: 'sign-up-escape-shown', data: { surface: 'dashboard' } },
    ]);
  });

  it('counts a click and stores the surface and time, never the email', () => {
    const { f, events } = funnel('pro-page');
    f.clicked();
    assert.deepEqual(events, [{ event: 'sign-up-escape-clicked', data: { surface: 'pro-page' } }]);
    assert.deepEqual(JSON.parse(store.get(SIGN_UP_ESCAPE_MARKER_KEY)!), { surface: 'pro-page', at: T0 });
  });

  it('counts a completion when the signed-in account was created after the click, once', () => {
    const { f, events } = funnel('dashboard');
    f.clicked();
    clock += 90_000;
    f.signedIn(T0 + 80_000);
    f.signedIn(T0 + 80_000); // the completion reload sees the same user again
    assert.deepEqual(events.slice(1), [{ event: 'sign-up-escape-completed', data: { surface: 'dashboard' } }]);
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), false);
  });

  it('does not count an existing account that signs in after the click, and drops the marker', () => {
    const { f, events } = funnel('dashboard');
    f.clicked();
    clock += 30_000;
    f.signedIn(T0 - 86_400_000);
    assert.deepEqual(events.map((e) => e.event), ['sign-up-escape-clicked']);
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), false);
  });

  it('does not count a sign-up long after an abandoned click', () => {
    const { f, events } = funnel('dashboard');
    f.clicked();
    clock += SIGN_UP_ESCAPE_MARKER_MAX_AGE_MS + 1;
    f.signedIn(clock - 1_000);
    assert.deepEqual(events.map((e) => e.event), ['sign-up-escape-clicked']);
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), false);
  });

  it('allows the client clock to run up to 5s ahead of Clerk', () => {
    const ahead = funnel('dashboard');
    ahead.f.clicked();
    ahead.f.signedIn(T0 - 5_000);
    const tooFar = funnel('dashboard');
    tooFar.f.clicked();
    tooFar.f.signedIn(T0 - 5_001);
    assert.deepEqual(ahead.events.map((e) => e.event), ['sign-up-escape-clicked', 'sign-up-escape-completed']);
    assert.deepEqual(tooFar.events.map((e) => e.event), ['sign-up-escape-clicked']);
  });

  it('keeps the marker until the tracker can deliver, so a checkout redirect cannot lose the completion', () => {
    let ready = false;
    const timers: Array<() => void> = [];
    const events: string[] = [];
    const f = createSignUpEscapeFunnel({
      surface: 'pro-page',
      track: (event) => events.push(event),
      store: () => localStorage,
      now,
      canDeliver: () => ready,
      schedule: (cb) => { timers.push(cb); },
    });
    f.clicked();
    f.signedIn(T0 + 1_000);
    assert.deepEqual(events, ['sign-up-escape-clicked']);
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), true, 'the page can unload now and another surface still credits it');
    timers.shift()!();
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), true);
    ready = true;
    timers.shift()!();
    assert.deepEqual(events, ['sign-up-escape-clicked', 'sign-up-escape-completed']);
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), false);
    assert.equal(timers.length, 0);
  });

  it('stops retrying a tracker that never loads and leaves the marker for the other surface', () => {
    const timers: Array<() => void> = [];
    const f = createSignUpEscapeFunnel({
      surface: 'pro-page',
      track: () => {},
      store: () => localStorage,
      now,
      canDeliver: () => false,
      schedule: (cb) => { timers.push(cb); },
    });
    f.clicked();
    f.signedIn(T0 + 1_000);
    let runs = 0;
    while (timers.length && runs < 1_000) { timers.shift()!(); runs += 1; }
    assert.ok(runs > 0 && runs < 1_000, `bounded retries, ran ${runs}`);
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), true);
    const dashboard = funnel('dashboard');
    dashboard.f.signedIn(T0 + 1_000);
    assert.deepEqual(dashboard.events, [{ event: 'sign-up-escape-completed', data: { surface: 'pro-page' } }]);
  });

  function deferredFunnel() {
    const state = { ready: false };
    const timers: Array<() => void> = [];
    const events: string[] = [];
    const f = createSignUpEscapeFunnel({
      surface: 'pro-page',
      track: (event) => events.push(event),
      store: () => localStorage,
      now,
      canDeliver: () => state.ready,
      schedule: (cb) => { timers.push(cb); },
    });
    return { f, state, timers, events };
  }

  it('credits a sign-up seen before the max age even when delivery waits past it', () => {
    const { f, state, timers, events } = deferredFunnel();
    f.clicked();
    clock += SIGN_UP_ESCAPE_MARKER_MAX_AGE_MS - 100;
    f.signedIn(clock - 1_000);
    clock += 500;
    state.ready = true;
    timers.shift()!();
    assert.deepEqual(events, ['sign-up-escape-clicked', 'sign-up-escape-completed']);
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), false);
  });

  it('a later auth report after the max age leaves a pending completion to its retry', () => {
    const { f, state, timers, events } = deferredFunnel();
    f.clicked();
    clock += SIGN_UP_ESCAPE_MARKER_MAX_AGE_MS - 100;
    f.signedIn(clock - 1_000); // qualifies; tracker not ready
    clock += 500; // the marker is now past its max age
    f.signedIn(clock - 1_500); // Clerk reports the same session again
    f.signedIn(null); // and a sign-out
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), true);
    state.ready = true;
    timers.shift()!();
    assert.deepEqual(events, ['sign-up-escape-clicked', 'sign-up-escape-completed']);
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), false);
  });

  it('releases the marker to a later report once its retries run out', () => {
    const { f, state, timers, events } = deferredFunnel();
    f.clicked();
    f.signedIn(T0 + 1_000);
    while (timers.length) timers.shift()!(); // the tracker never loads in time
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), true);
    state.ready = true;
    clock += SIGN_UP_ESCAPE_MARKER_MAX_AGE_MS + 1; // the marker is past its max age by now
    f.signedIn(T0 + 1_000); // Clerk reports the account again later: the first verdict holds
    assert.deepEqual(events, ['sign-up-escape-clicked', 'sign-up-escape-completed']);
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), false);
  });

  it('an old retry still waiting on the tracker leaves a newer click its own verdict', () => {
    const { f, state, timers, events } = deferredFunnel();
    f.clicked();
    f.signedIn(T0 + 1_000); // account A: retry pending, tracker absent
    f.signedIn(null);
    clock += 60_000;
    f.clicked(); // new marker
    const newClick = clock;
    f.signedIn(newClick + 1_000); // account B qualifies; tracker still absent
    timers.shift()!(); // A's retry runs while the tracker is still absent
    clock = newClick + SIGN_UP_ESCAPE_MARKER_MAX_AGE_MS + 1;
    f.signedIn(newClick + 1_000); // a late report for B must not drop B's verdict
    state.ready = true;
    while (timers.length) timers.shift()!();
    assert.deepEqual(events, ['sign-up-escape-clicked', 'sign-up-escape-clicked', 'sign-up-escape-completed']);
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), false);
  });

  it('a pending retry never removes a marker written by a later click', () => {
    const { f, state, timers, events } = deferredFunnel();
    f.clicked();
    f.signedIn(T0 + 1_000); // account A, tracker not ready: retry pending
    f.signedIn(null); // A signs out
    clock += 60_000;
    f.clicked(); // a new click replaces the marker
    state.ready = true;
    while (timers.length) timers.shift()!();
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), true, 'the new click is still pending');
    f.signedIn(clock + 1_000); // the sign-up from the new click
    assert.deepEqual(events, ['sign-up-escape-clicked', 'sign-up-escape-clicked', 'sign-up-escape-completed']);
  });

  it('keeps the marker while signed out', () => {
    const { f } = funnel('dashboard');
    f.clicked();
    f.signedIn(null);
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), true);
  });

  it('reports the surface of the click when the other surface sees the completion', () => {
    const pro = funnel('pro-page');
    const dashboard = funnel('dashboard');
    pro.f.clicked();
    clock += 120_000;
    dashboard.f.signedIn(T0 + 100_000);
    pro.f.signedIn(T0 + 100_000);
    assert.deepEqual(dashboard.events, [{ event: 'sign-up-escape-completed', data: { surface: 'pro-page' } }]);
    assert.deepEqual(pro.events.map((e) => e.event), ['sign-up-escape-clicked']);
  });

  it('ignores a marker with an unknown surface or a malformed body', () => {
    const { f, events } = funnel('dashboard');
    store.set(SIGN_UP_ESCAPE_MARKER_KEY, JSON.stringify({ surface: 'someone@example.com', at: T0 }));
    f.signedIn(T0 + 1_000);
    store.set(SIGN_UP_ESCAPE_MARKER_KEY, '{not json');
    f.signedIn(T0 + 1_000);
    assert.deepEqual(events, []);
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), false);
  });

  it('still counts when storage throws', () => {
    const events: string[] = [];
    const f = createSignUpEscapeFunnel({
      surface: 'dashboard',
      track: (event) => events.push(event),
      store: () => { throw new Error('SecurityError'); },
      now,
    });
    f.clicked();
    f.signedIn(T0);
    assert.deepEqual(events, ['sign-up-escape-clicked']);
  });
});

describe('dashboard sign-up escape events', () => {
  it('reach Umami with only the dashboard surface', () => {
    analytics.trackSignUpEscapeShown('sia_9');
    analytics.trackSignUpEscapeShown('sia_9');
    analytics.trackSignUpEscapeClicked();
    analytics.trackSignUpEscapeSignedIn(Date.now() + 1_000);
    assert.deepEqual(calls, [
      { event: 'sign-up-escape-shown', data: { surface: 'dashboard' } },
      { event: 'sign-up-escape-clicked', data: { surface: 'dashboard' } },
      { event: 'sign-up-escape-completed', data: { surface: 'dashboard' } },
    ]);
  });
});

describe('dashboard sign-up escape completion before Umami loads', () => {
  it('keeps the marker while Umami is absent and delivers once it loads', async () => {
    const win = (globalThis as unknown as { window: { umami?: unknown } }).window;
    const umami = win.umami;
    analytics.trackSignUpEscapeClicked();
    win.umami = undefined;
    try {
      analytics.trackSignUpEscapeSignedIn(Date.now() + 1_000);
      assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), true, 'an unload now leaves the marker for the next page');
    } finally {
      win.umami = umami;
    }
    await new Promise((r) => setTimeout(r, 700));
    assert.deepEqual(calls.map((c) => c.event), ['sign-up-escape-clicked', 'sign-up-escape-completed']);
    assert.equal(store.has(SIGN_UP_ESCAPE_MARKER_KEY), false);
  });
});

describe('sign-up escape wiring', () => {
  const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

  it('dashboard: the card reports its sign-in attempt, a click counts after the in-flight guard, and sign-in checks the marker', () => {
    const clerk = read('src/services/clerk.ts');
    assert.match(clerk, /\}, \(\) => signInEscapeFunnel\?\.shown\(clerk\.client\?\.signIn\?\.id \?\? null\)\);/);
    assert.match(clerk, /if \(escapeSwitch\.inFlight\(\)\) return;\n\s+signInEscapeFunnel\?\.clicked\(\);\n\s+const emailAddress = clerk\.client\?\.signIn\?\.identifier/);
    const analytics = read('src/services/analytics.ts');
    assert.match(analytics, /registerSignInEscapeFunnel\(\{ shown: trackSignUpEscapeShown, clicked: trackSignUpEscapeClicked \}\);/);
    assert.match(analytics, /if \(prevUserId !== nextUserId\) \{\n\s+_lastSub = null;\n\s+if \(nextUserId !== null\) trackSignUpEscapeSignedIn\(getClerkUserCreatedAt\(\)\);/);
  });

  it('/pro: the card reports its sign-in attempt, every auth change checks the marker, and events use the queued tracker', () => {
    const clerk = read('pro-test/src/services/clerk.ts');
    assert.match(clerk, /\(\) => signUpEscapeFunnel\?\.shown\(instance\.client\?\.signIn\?\.id \?\? null\),/);
    assert.match(clerk, /instance\.addListener\(\(\) => reportSignedIn\(instance\)\);\n[\s\S]*?\n  reportSignedIn\(instance\);/);
    const checkout = read('pro-test/src/services/checkout.ts');
    assert.match(checkout, /void import\('\.\.\/\.\.\/\.\.\/shared\/sign-up-escape-funnel'\)\n\s+\.then\(\(\{ createSignUpEscapeFunnel \}\) => registerSignUpEscapeFunnel\(createSignUpEscapeFunnel\(\{\n\s+surface: 'pro-page',\n\s+track: trackFunnelEvent,\n[\s\S]*?canDeliver: \(\) => getUmami\(\) !== undefined,\n\s+\}\)\)\)/);
    assert.doesNotMatch(checkout, /^import .*sign-up-escape-funnel/m, 'a static import puts the funnel back on the critical path');
  });
});
