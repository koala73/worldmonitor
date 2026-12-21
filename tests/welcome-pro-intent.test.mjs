import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';

const script = buildSync({
  define: { 'import.meta.env': '{}' },
  entryPoints: ['pro-test/src/welcome/pro-intent.ts'], bundle: true, write: false, format: 'iife', globalName: 'intent',
}).outputFiles[0].text;
const home = 'https://www.worldmonitor.app/';

function fixture(t, { referrer = 'https://www.google.com/', search = '', navigation = 'navigate' } = {}) {
  const dom = new JSDOM(`
    <script data-website-id></script>
    <nav data-wm-nav="primary"><a href="/pro#pricing">Plans</a></nav>
    <a data-umami-event="welcome-cta" data-umami-event-target="welcome-hero-pro" href="/pro#pricing"><span>Hero</span></a>
    <a data-umami-event-target="welcome-pricing-pro" href="/pro#pricing">Pricing</a>
    <a data-umami-event-target="welcome-final-pro" href="/pro">Final</a>
    <nav data-wm-nav="primary"><details open><a href="/pro#pricing">Menu</a></details></nav>`,
  { url: home + search, referrer, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  t.after(() => w.close());
  const events = [];
  w.umami = { track: (event, fields) => events.push([event, { ...fields }]) };
  w.navigator.locks = { request: async (_, run) => run() };
  w.innerWidth = 390;
  w.performance.getEntriesByType = () => [{ type: navigation }];
  let intersect;
  w.IntersectionObserver = class {
    constructor(callback) { intersect = callback; }
    observe() {}
    disconnect() {}
  };
  w.eval(script);
  w.intent.installWelcomeProIntent();
  // Simulate the tracker delaying tagged anchor navigation, and suppress jsdom navigation.
  w.document.addEventListener('click', e => {
    if (e.target.closest('[data-umami-event]')) e.preventDefault();
  }, true);
  w.addEventListener('click', e => e.preventDefault());
  return {
    w, events,
    show(index, ratio) {
      intersect([{ target: w.document.links[index], isIntersecting: true, intersectionRatio: ratio,
        boundingClientRect: { width: 80, height: 40 } }]);
    },
    click(selector, options = {}) {
      w.document.querySelector(selector).dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, ...options }));
      w.dispatchEvent(new w.Event('pagehide'));
    },
    arrive(path = 'pro#pricing', from = home) {
      dom.reconfigure({ url: home + path });
      Object.defineProperty(w.document, 'referrer', { value: from, configurable: true });
      w.intent.consumeWelcomeProArrival();
    },
  };
}

test('visible placements count once, tagged hero keeps its click context through one arrival', t => {
  const { show, events, click, arrive, w } = fixture(t);
  show(0, 0.49);
  assert.equal(events.length, 0);
  for (const i of [0, 1, 1, 2, 3]) show(i, 0.5);
  assert.deepEqual(events.map(([name, data]) => [name, data.placement]),
    ['nav', 'hero', 'pricing', 'final'].map(slot => ['welcome-pro-impression', slot]));
  click('span');
  w.innerWidth = 1440;
  arrive();
  arrive();
  const fields = { placement: 'hero', channel: 'search', vw: 'phone' };
  assert.deepEqual(events.slice(4), [['welcome-pro-click', fields], ['welcome-pro-arrival', fields]]);
});

test('navigation uses coarse campaign data only and expires after 30 seconds', t => {
  const { w, click, arrive, events } = fixture(t, { search: '?utm_medium=email&utm_campaign=private' });
  click('nav a');
  assert.deepEqual(events, [['welcome-pro-click', { placement: 'nav', channel: 'email', vw: 'phone' }]]);
  assert.ok(!JSON.stringify(w.sessionStorage).includes('private'));
  w.Date.now = () => Date.now() + 31_000;
  arrive();
  assert.equal(events.length, 1);
});

test('modified, canceled, unrelated, reload and wrong destination visits never count as arrivals', t => {
  for (const mode of ['ctrl', 'cancel', 'blank', 'reload', 'external', 'hash', 'query', 'future', 'invalid']) {
    const { w, click, arrive, events } = fixture(t, { navigation: mode === 'reload' ? mode : 'navigate' });
    const link = w.document.links[0];
    if (mode === 'blank') link.target = '_blank';
    if (mode === 'cancel') link.onclick = e => e.preventDefault();
    click('nav a', { ctrlKey: mode === 'ctrl' });
    if (mode === 'future') w.Date.now = () => Date.now() - 10_000;
    if (mode === 'invalid') w.sessionStorage.setItem(w.sessionStorage.key(0), '{');
    arrive(mode === 'hash' ? 'pro' : mode === 'query' ? 'pro?other#pricing' : 'pro#pricing',
      mode === 'external' ? 'https://example.org/' : home);
    arrive();
    assert.equal(events.some(([name]) => name === 'welcome-pro-arrival'), false, mode);
    assert.equal(w.sessionStorage.length, 0);
  }
});

test('opt-outs block capture, delayed delivery and consumption', t => {
  const { w, show, events, click, arrive } = fixture(t);
  const tracker = w.umami;
  delete w.umami;
  show(0, 1);
  w.localStorage.setItem('wm-analytics-opt-out', '1');
  w.umami = tracker;
  w.document.querySelector('script').dispatchEvent(new w.Event('load'));
  click('nav a');
  assert.equal(w.sessionStorage.length, 0);
  assert.deepEqual(events, []);
  w.localStorage.clear();
  click('nav a');
  w.localStorage.setItem('umami.disabled', '1');
  arrive();
  assert.equal(events.length, 1);
  assert.equal(w.sessionStorage.length, 0);
});

test('menu visits separate README traffic from other GitHub referrals', t => {
  for (const [search, channel] of [['?utm_source=github&utm_medium=readme', 'github-readme'], ['', 'github']]) {
    const { show, click, arrive, events } = fixture(t, { search, referrer: 'https://github.com/' });
    show(4, 1);
    click('details a');
    arrive();
    assert.deepEqual(events.map(([name]) => name), ['welcome-pro-impression', 'welcome-pro-click', 'welcome-pro-arrival']);
    for (const [, fields] of events) assert.deepEqual(fields, { placement: 'menu', channel, vw: 'phone' });
  }
});

test('assigns once at the 50% boundary and keeps the original arm and channel', t => {
  for (const [roll, arm] of [[0.499, 'control'], [0.5, 'value']]) {
    const { w, events, click, arrive } = fixture(t);
    w.HTMLDialogElement.prototype.showModal = () => {};
    w.Math.random = () => roll;
    const arms = [];
    w.intent.startWelcomeExperiment(a => arms.push(a));
    w.Math.random = () => 1 - roll;
    w.history.replaceState(null, '', '/?utm_medium=email');
    w.intent.startWelcomeExperiment(a => arms.push(a));
    assert.deepEqual(arms, [arm, arm]);
    assert.deepEqual(events, [['welcome-experiment-assigned', { arm, channel: 'search', vw: 'phone' }]]);
    w.document.body.insertAdjacentHTML('beforeend', '<a data-umami-event-target="welcome-hero" href="/dashboard">Free</a><button data-wm-preview-open>Preview</button><a href="/pro#pricing" data-wm-pro="preview">Plans</a>');
    click('[href="/dashboard"]');
    if (arm === 'value') click('button');
    click(arm === 'value' ? '[data-wm-pro]' : 'span');
    arrive();
    assert.equal(events.filter(([name]) => name === 'welcome-pro-preview-open').length, Number(arm === 'value'));
    assert.equal(events[1][0], 'welcome-experiment-free');
    assert.equal(events.at(-1)[0], 'welcome-pro-arrival');
    assert.equal(events.at(-1)[1].arm, arm);
    assert.equal(events.at(-1)[1].placement, arm === 'value' ? 'preview' : 'hero');
  }
});

test('keeps the price link on opt-out, storage failure, unsupported locks or dialogs and expired assignments', t => {
  for (const mode of ['disabled', 'blocked', 'unsupported', 'no-locks', 'expired', 'invalid']) {
    const { w, events } = fixture(t);
    w.HTMLDialogElement.prototype.showModal = mode === 'unsupported' ? undefined : () => {};
    if (mode === 'no-locks') delete w.navigator.locks;
    if (mode === 'disabled') w.localStorage.setItem('wm-analytics-opt-out', '1');
    if (mode === 'blocked') Object.defineProperty(w, 'localStorage', { get() { throw new Error('disabled'); } });
    if (mode === 'expired' || mode === 'invalid') w.localStorage.setItem('wm-welcome-value-v1',
      mode === 'invalid' ? '{' : JSON.stringify({ arm: 'value', assignedAt: 1, channel: 'direct', vw: 'wide' }));
    const renders = [];
    w.intent.startWelcomeExperiment(arm => renders.push(arm))();
    assert.deepEqual(renders, [], mode);
    if (mode === 'no-locks') assert.equal(w.localStorage.length, 0);
    assert.deepEqual(events, []);
  }
});

test('a waiting window uses the assignment created by the lock holder', t => {
  const { w, events } = fixture(t);
  w.HTMLDialogElement.prototype.showModal = () => {};
  const waiting = [];
  w.navigator.locks.request = async (key, run) => {
    assert.equal(key, 'wm-welcome-value-v1');
    waiting.push(run);
  };
  const arms = [];
  const stop = w.intent.startWelcomeExperiment(arm => arms.push(arm));
  w.intent.startWelcomeExperiment(arm => arms.push(arm));
  assert.equal(w.localStorage.length, 0);
  stop();
  waiting[0]();
  assert.equal(w.localStorage.length, 0);
  w.localStorage.setItem('wm-welcome-value-v1', JSON.stringify({
    arm: 'control', assignedAt: Date.now(), channel: 'direct', vw: 'wide',
  }));
  w.Math.random = () => 0.9;
  waiting[1]();
  assert.deepEqual(arms, ['control']);
  assert.deepEqual(events, []);
});

test('an open homepage stops attributing events after another tab clears or replaces its assignment', t => {
  for (const replacement of [null, 'control', 'value']) {
    const { w, events, click, arrive, show } = fixture(t);
    w.HTMLDialogElement.prototype.showModal = () => {};
    w.Math.random = () => 0.9;
    w.intent.startWelcomeExperiment(() => {});
    const key = 'wm-welcome-value-v1';
    const saved = JSON.parse(w.localStorage.getItem(key));
    w.localStorage.removeItem(key);
    if (replacement) w.localStorage.setItem(key, JSON.stringify({
      ...saved, arm: replacement, assignedAt: saved.assignedAt - 1,
    }));
    w.document.body.insertAdjacentHTML('beforeend', '<a href="/dashboard">Free</a><button data-wm-preview-open>Preview</button>');
    events.length = 0;
    click('button');
    click('[href="/dashboard"]');
    show(0, 1);
    click('nav a');
    arrive();
    assert.deepEqual(events.map(([name]) => name), ['welcome-pro-impression', 'welcome-pro-click', 'welcome-pro-arrival']);
    assert.ok(events.every(([, data]) => !('arm' in data)));
  }
});
