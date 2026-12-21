import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { EARLY_WARNING_SEVERITY, matchSaudiCivilDefenseTemplate, publishSaudiCivilDefenseAlerts } = require('../scripts/lib/saudi-civil-defense-alerts.cjs');
const fixture = JSON.parse(readFileSync(new URL('./fixtures/classify-saudi-civil-defense-posts.json', import.meta.url), 'utf8'));
const channelPosts = JSON.parse(readFileSync(new URL('./fixtures/saudi-civil-defense-template-posts.json', import.meta.url), 'utf8')).rows;
const WARNING_POSTS = fixture.rows.filter((row) => row.note.startsWith('early warning'));
const ALL_CLEAR_POST = fixture.rows.find((row) => row.note.startsWith('all-clear'));
const ATTACK_POST = fixture.rows.find((row) => row.judge === 'critical');
const relay = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');
const NOW = Date.parse('2026-09-15T10:00:00Z');
const post = (overrides = {}) => ({
  id: 'SaudiDCD:123', channel: 'SaudiDCD', channelTitle: 'Mutable title',
  ts: new Date(NOW - 60_000).toISOString(),
  text: 'تحذير عاجل: يجب إخلاء المنطقة المتضررة من السيول الآن.',
  ...overrides,
});
function harness(overrides = {}) {
  const cache = new Map();
  const events = [];
  const classified = [];
  const deps = {
    now: () => NOW,
    readCache: async (key) => cache.get(key),
    writeCache: async (key, value) => cache.set(key, value),
    classify: async (titles) => {
      classified.push(titles);
      return titles.map((_, i) => ({ i, l: 'high', c: 'disaster' }));
    },
    publish: async (event) => events.push(event),
    ...overrides,
  };
  return { deps, events, classified, cache };
}

describe('Saudi Civil Defense notification producer', () => {
  it('sends the full post to the provider while retaining the default RSS text limit', async () => {
    const start = relay.indexOf('function classifyFetchLlmSingle(');
    const end = relay.indexOf('\nasync function classifyFetchLlm(', start);
    const bodies = [];
    const transport = { request: (_url, _options, response) => ({
      on() {},
      end(body) {
        bodies.push(JSON.parse(body));
        response({ statusCode: 200, on(event, callback) {
          if (event === 'data') callback(JSON.stringify({ choices: [{ message: { content: '[{"i":0,"l":"info","c":"general"}]' } }] }));
          if (event === 'end') callback();
        } });
      },
    }) };
    const context = { AbortSignal, URL, Buffer, http: transport, https: transport, CLASSIFY_SYSTEM_PROMPT: 'fixture' };
    vm.createContext(context);
    vm.runInContext(relay.slice(start, end), context);
    const text = 'x'.repeat(3000);
    await context.classifyFetchLlmSingle([text], '', 'https://provider.example', 'fixture', {}, {}, 1000, 4096);
    await context.classifyFetchLlmSingle([text], '', 'https://provider.example', 'fixture', {}, {}, 1000);
    assert.equal(bodies[0].messages[1].content, `0|${text}`);
    assert.equal(bodies[1].messages[1].content, `0|${text.slice(0, 200)}`);
  });

  it('retains complete Saudi posts at ingestion without changing other channels', () => {
    const start = relay.indexOf('function normalizeTelegramMessage(');
    const end = relay.indexOf('\nfunction sanitizeTelegramUsername(', start);
    const context = {
      SAUDI_CIVIL_DEFENSE: { handle: 'SaudiDCD' }, MAX_POST_CHARS: 4096,
      TELEGRAM_MAX_TEXT_CHARS: 800, sanitizeTelegramUsername: (handle) => handle,
    };
    vm.createContext(context);
    vm.runInContext(relay.slice(start, end), context);
    const msg = { id: 123, date: NOW / 1000, message: 'x'.repeat(3000) };
    const official = context.normalizeTelegramMessage(msg, { handle: 'SaudiDCD' });
    assert.equal(official.text.length, 3000);
    assert.equal(official.textTruncated, false);
    assert.equal(context.normalizeTelegramMessage({ ...msg, date: undefined }, { handle: 'SaudiDCD' }).ts, '');
    assert.equal(context.normalizeTelegramMessage(msg, { handle: 'Other' }).text.length, 800);
    assert.equal(context.normalizeTelegramMessage({ ...msg, message: 'x'.repeat(4097) }, { handle: 'SaudiDCD' }).textTruncated, true);
  });

  it('preserves Arabic text, canonical source, permalink and country scope', async () => {
    const h = harness();
    await publishSaudiCivilDefenseAlerts([post({ channel: 'saudidcd', url: 'https://untrusted.example/' })], h.deps);
    assert.equal(h.events.length, 1);
    assert.deepEqual(h.events[0], {
      eventType: 'rss_alert', severity: 'high', variant: 'full',
      payload: {
        title: post().text, source: 'Saudi Civil Defense', link: 'https://t.me/SaudiDCD/123',
        publishedAt: NOW - 60_000, countryCode: 'SA', corroborationCount: 1,
        coalesceKey: 'telegram:saudidcd:123',
      },
    });
  });

  it('rejects unregistered lookalikes, stale/future/invalid dates, media-only and truncated posts', async () => {
    const h = harness();
    await publishSaudiCivilDefenseAlerts([
      post({ channel: 'fake', channelTitle: 'Saudi Civil Defense' }),
      post({ ts: new Date(NOW - 900_001).toISOString() }),
      post({ ts: new Date(NOW + 1).toISOString() }), post({ ts: '' }),
      post({ text: ' ' }), post({ textTruncated: true }), post({ text: 'x'.repeat(4097) }),
      post({ id: 'fake:123' }), post({ id: 'SaudiDCD:0' }),
    ], h.deps);
    assert.equal(h.classified.length, 0);
    assert.equal(h.events.length, 0);
  });

  it('classifies complete long posts in one batch and emits only high/critical results', async () => {
    const titles = ['Routine notice ', 'Medium notice ', 'High notice ', 'Critical notice '].map((text) => text.repeat(70));
    const h = harness({ classify: async (texts) => {
      assert.deepEqual(texts, titles.map((text) => text.trim()));
      return ['info', 'medium', 'high', 'critical'].map((l, i) => ({ i, l, c: 'general' }));
    } });
    await publishSaudiCivilDefenseAlerts(titles.map((text, i) => post({ id: `SaudiDCD:${i + 1}`, text })), h.deps);
    assert.deepEqual(h.events.map((event) => event.severity), ['high', 'critical']);
    assert.ok(h.events.every((event) => event.payload.title.length === 500));
  });

  it('fails closed on missing, malformed, duplicate or invalid classification entries', async () => {
    for (const result of [null, {}, [], [{ i: 0, l: 'urgent' }], [{ i: 0.5, l: 'high' }], [{ i: 1, l: 'high' }], [{ i: 0, l: 'high' }, { i: 0, l: 'info' }]]) {
      const h = harness({ classify: async () => result });
      await publishSaudiCivilDefenseAlerts([post()], h.deps);
      assert.equal(h.events.length, 0);
    }
  });

  it('rechecks freshness after slow classification', async () => {
    let clock = NOW;
    const h = harness({ now: () => clock, classify: async () => {
      clock += 900_000;
      return [{ i: 0, l: 'critical' }];
    } });
    await publishSaudiCivilDefenseAlerts([post()], h.deps);
    assert.equal(h.events.length, 0);
  });

  it('deduplicates input and retries cached high classifications through the publisher', async () => {
    const h = harness();
    await publishSaudiCivilDefenseAlerts([post(), post()], h.deps);
    await publishSaudiCivilDefenseAlerts([post()], h.deps);
    assert.equal(h.classified.length, 1);
    assert.equal(h.events.length, 2);
    assert.equal(h.events[0].payload.coalesceKey, h.events[1].payload.coalesceKey);
  });

  it('retries a failed classification without storing an alert decision', async () => {
    const h = harness();
    await publishSaudiCivilDefenseAlerts([post()], { ...h.deps, classify: async () => null });
    assert.equal(h.cache.size, 0);
    await publishSaudiCivilDefenseAlerts([post()], h.deps);
    assert.equal(h.events.length, 1);
  });

  it('runs in the real classifier loop even when RSS digest fetches fail', async () => {
    const h = harness();
    const start = relay.indexOf('async function seedClassify()');
    const end = relay.indexOf('\nasync function startClassifySeedLoop()', start);
    assert.ok(start > 0 && end > start);
    const context = {
      classifyInFlight: false, CLASSIFY_LLM_PROVIDERS: [{ envKey: 'TEST_PROVIDER' }],
      process: { env: { TEST_PROVIDER: 'fixture' } }, Date: { now: () => NOW },
      console: { log() {}, warn() {} }, telegramState: { items: [post()] },
      publishSaudiCivilDefenseAlerts, upstashGet: h.deps.readCache, upstashSet: h.deps.writeCache,
      MAX_POST_CHARS: 4096,
      classifyFetchLlm: async (titles, limit) => { assert.equal(limit, 4096); return h.deps.classify(titles); },
      relayComputeImportanceScore: (severity, source) => {
        assert.equal(severity, 'high'); assert.equal(source, 'Saudi Civil Defense'); return 82;
      },
      publishNotificationEvent: h.deps.publish, RELAY_NOTIFICATIONS_ENABLED: true, CLASSIFY_VARIANTS: ['full'],
      seedClassifyForVariant: async () => ({ fetchFailed: true, total: 0, classified: 0, skipped: 0 }),
      shouldWriteClassifySeedMeta: () => false,
      CROSS_WORDING_MAX_CHECKS: 8,
    };
    vm.createContext(context);
    await vm.runInContext(`${relay.slice(start, end)}\nseedClassify()`, context);
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].payload.countryCode, 'SA');
    assert.equal(h.events[0].payload.importanceScore, 82);
    assert.equal(context.classifyInFlight, false);
  });
});

describe('Saudi Civil Defense template rule', () => {
  it('recognises the fixture templates and leaves free text to the classifier', () => {
    const expected = (row) => {
      if (row.note.startsWith('early warning')) return 'early-warning';
      return row.note.startsWith('all-clear') ? 'all-clear' : null;
    };
    for (const row of fixture.rows) assert.equal(matchSaudiCivilDefenseTemplate(row.text), expected(row), row.note);
  });

  it('recognises every template wording and place in the channel history', () => {
    for (const row of channelPosts) assert.equal(matchSaudiCivilDefenseTemplate(row.text), row.template, `${row.id} ${row.place}`);
  });

  it('logs a template post whose place is not listed and leaves it to the classifier', async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    const h = harness();
    try {
      await publishSaudiCivilDefenseAlerts([
        post({ id: 'SaudiDCD:501', text: WARNING_POSTS[0].text.replace('جازان', 'الدوادمي').replace('Jazan Province', 'Ad Dawadimi Governorate') }),
        post({ id: 'SaudiDCD:502', text: WARNING_POSTS[0].text }),
        post({ id: 'SaudiDCD:503', text: ATTACK_POST.text }),
      ], h.deps);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /saudidcd:501|SaudiDCD\/501/i);
    assert.equal(h.classified.flat().length, 2);
  });

  it('matches the same sentences without bidi marks, on one line, or with non-breaking whitespace', () => {
    for (const row of [...WARNING_POSTS, ALL_CLEAR_POST]) {
      const want = row === ALL_CLEAR_POST ? 'all-clear' : 'early-warning';
      assert.equal(matchSaudiCivilDefenseTemplate(row.text.replace(/[\u200E\u200F\u2066-\u2069]/g, '').replace(/\s+/g, ' ')), want);
      assert.equal(matchSaudiCivilDefenseTemplate(row.text.replace(/ /g, '\u00A0').replace(/\n/g, '\t')), want);
    }
  });

  it('recognises a template posted in one language only', () => {
    for (const [row, want] of [[WARNING_POSTS[0], 'early-warning'], [WARNING_POSTS[1], 'early-warning'], [ALL_CLEAR_POST, 'all-clear']]) {
      for (const half of row.text.split('\n\n')) assert.equal(matchSaudiCivilDefenseTemplate(half), want, row.note);
    }
  });

  it('leaves near-misses and mixed posts to the classifier', () => {
    const cases = [
      `${ATTACK_POST.text}\n${WARNING_POSTS[0].text}`,
      `${ATTACK_POST.text}\n${ALL_CLEAR_POST.text}`,
      `${WARNING_POSTS[0].text}\n${ATTACK_POST.text}`,
      `${ALL_CLEAR_POST.text}\n${ATTACK_POST.text}`,
      `${ATTACK_POST.text}\nتم إطلاق إنذار من المنصة الوطنية للإنذار المبكر في منطقة الرياض بعد الهجوم.`,
      'A warning has been issued by the National Center of Meteorology in Asir Province: thunderstorms until 6pm.',
      'تم إطلاق إنذار من المنصة الوطنية للإنذار المبكر في منطقة جازان.',
      'A warning has been issued by the National Early Warning Platform in Jazan Province.',
      'A warning has been issued by the National Early Warning Platform in Jazan Province. Missile attack on Riyadh, casualties reported, to alert of a potential danger. Please follow the instructions below:',
      'A warning has been issued by the National Early Warning Platform in Drone Attack On Riyadh Tower to alert of a potential danger. Please follow the instructions below:',
      'Alert: The danger has passed in Drone Attack On Riyadh Tower. For your safety, continue following #CivilDefense instructions and avoid gathering and filming. In case of emergency, call (998).',
      'تم إطلاق إنذار من المنصة الوطنية للإنذار المبكر في حالات الطوارئ في منطقة هجوم صاروخي على الرياض للتحذير من خطر، اتبع الآتي:',
      'Alert: The danger has passed in Jazan. Missile strike on Riyadh killed 5. For your safety, continue following #CivilDefense instructions and avoid gathering and filming. In case of emergency, call (998).',
      'The danger has passed in Jazan Province. For your safety, continue following',
      'تنبيه زال الخطر عن منطقة جازان، لسلامتك الاستمرار في اتبع تعليمات',
      `${WARNING_POSTS[0].text}\n${ALL_CLEAR_POST.text}`,
      '',
      undefined,
    ];
    for (const text of cases) assert.equal(matchSaudiCivilDefenseTemplate(text), null, String(text).slice(0, 40));
  });

  it('accepts region and governorate wording in the place slot only', () => {
    const [arWarning, enWarning] = WARNING_POSTS[0].text.split('\n\n');
    const [arAllClear, enAllClear] = ALL_CLEAR_POST.text.split('\n\n');
    const matches = [
      [arWarning.replace('منطقة جازان', 'محافظة شرورة'), 'early-warning'],
      [arWarning.replace('منطقة جازان', 'المنطقة الشرقية'), 'early-warning'],
      [arWarning.replace('منطقة جازان', 'منطقة مكة المكرمة'), 'early-warning'],
      [arWarning.replace('منطقة جازان', 'منطقة الحدود الشمالية'), 'early-warning'],
      [enWarning.replace('in Jazan Province', 'in Najran Province'), 'early-warning'],
      [enWarning.replace('in Jazan Province', 'in the Eastern Province'), 'early-warning'],
      [enWarning.replace('in Jazan Province', 'in Sharurah'), 'early-warning'],
      [enWarning.replace('Jazan Province', 'Al Qassim Region'), 'early-warning'],
      [arAllClear.replace('منطقة جازان', 'محافظة شرورة'), 'all-clear'],
      [enAllClear.replace('Jazan Province', 'Riyadh'), 'all-clear'],
    ];
    for (const [text, want] of matches) assert.equal(matchSaudiCivilDefenseTemplate(text), want, text.slice(0, 60));
    const rejected = [
      arWarning.replace('منطقة جازان', 'منطقة جازان. هجوم على الرياض'),
      arWarning.replace('منطقة جازان', 'منطقة هجوم صاروخي على الرياض'),
      arWarning.replace('في منطقة جازان ', 'في جازان '),
      enWarning.replace('Jazan Province', 'Drone Attack On Riyadh Tower'),
      enWarning.replace('Jazan Province', 'Jazan Province missile attack'),
      enWarning.replace('Jazan Province', 'Riyadh 5 killed'),
    ];
    for (const text of rejected) assert.equal(matchSaudiCivilDefenseTemplate(text), null, text.slice(0, 60));
  });

  it('publishes fixture early warnings at the set severity without the classifier or cache', async () => {
    assert.equal(EARLY_WARNING_SEVERITY, 'high');
    const reads = [];
    const h = harness({ readCache: async (key) => { reads.push(key); } });
    await publishSaudiCivilDefenseAlerts(
      WARNING_POSTS.map((row, i) => post({ id: `SaudiDCD:${200 + i}`, text: row.text })),
      h.deps,
    );
    assert.equal(h.classified.length, 0);
    assert.deepEqual(reads, []);
    assert.equal(h.cache.size, 0);
    assert.deepEqual(h.events, WARNING_POSTS.map((row, i) => ({
      eventType: 'rss_alert', severity: 'high', variant: 'full',
      payload: {
        title: row.text, source: 'Saudi Civil Defense', link: `https://t.me/SaudiDCD/${200 + i}`,
        publishedAt: NOW - 60_000, countryCode: 'SA', corroborationCount: 1, coalesceKey: `telegram:saudidcd:${200 + i}`,
      },
    })));
  });

  it('never publishes, classifies or caches the all-clear template', async () => {
    const reads = [];
    const h = harness({ readCache: async (key) => { reads.push(key); } });
    await publishSaudiCivilDefenseAlerts([post({ text: ALL_CLEAR_POST.text })], h.deps);
    assert.equal(h.classified.length, 0);
    assert.equal(h.events.length, 0);
    assert.deepEqual(reads, []);
    assert.equal(h.cache.size, 0);
  });

  it('sends only free text to the classifier in a mixed batch', async () => {
    const calls = [];
    const h = harness({
      classify: async (titles) => {
        calls.push(titles);
        return [{ i: 0, l: 'critical', c: 'attack' }];
      },
    });
    await publishSaudiCivilDefenseAlerts([
      post({ id: 'SaudiDCD:301', text: ALL_CLEAR_POST.text }),
      post({ id: 'SaudiDCD:302', text: ATTACK_POST.text }),
      post({ id: 'SaudiDCD:303', text: WARNING_POSTS[0].text }),
    ], h.deps);
    assert.deepEqual(calls, [[ATTACK_POST.text]]);
    assert.deepEqual(h.events.map((event) => [event.payload.coalesceKey, event.severity]), [
      ['telegram:saudidcd:302', 'critical'],
      ['telegram:saudidcd:303', 'high'],
    ]);
  });

  it('publishes template warnings when the classifier throws on a mixed batch', async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    const h = harness({ classify: async () => { throw new Error('bad provider url'); } });
    try {
      await publishSaudiCivilDefenseAlerts([
        post({ id: 'SaudiDCD:401', text: ATTACK_POST.text }),
        post({ id: 'SaudiDCD:402', text: WARNING_POSTS[0].text }),
      ], h.deps);
      await publishSaudiCivilDefenseAlerts([post({ id: 'SaudiDCD:403', text: ATTACK_POST.text })], h.deps);
    } finally {
      console.warn = originalWarn;
    }
    assert.deepEqual(h.events.map((event) => event.payload.coalesceKey), ['telegram:saudidcd:402']);
    assert.equal(h.cache.size, 0);
    assert.equal(warnings.length, 2);
  });

  it('drops stale template warnings without calling the classifier', async () => {
    const h = harness();
    await publishSaudiCivilDefenseAlerts([
      post({ text: WARNING_POSTS[0].text, ts: new Date(NOW - 900_001).toISOString() }),
    ], h.deps);
    assert.equal(h.classified.length, 0);
    assert.equal(h.events.length, 0);
  });

  it('rechecks freshness before publishing a template warning', async () => {
    let calls = 0;
    const h = harness({ now: () => NOW + (calls++ === 0 ? 0 : 900_000) });
    await publishSaudiCivilDefenseAlerts([post({ text: WARNING_POSTS[0].text })], h.deps);
    assert.ok(calls >= 2);
    assert.equal(h.events.length, 0);
  });
});
