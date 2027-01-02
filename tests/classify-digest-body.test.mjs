import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const helpers = require('../scripts/lib/classify-digest-request.cjs');
const {
  POOL_CLASSIFIED_TTL_SECONDS,
  poolClassifiedDayKey,
  poolClassifiedField,
  buildClassifyCandidateMap,
  buildDisplayLabelCandidateMap,
  effectiveCandidateRecencyAt,
} = require('../scripts/lib/digest-stale-gate.cjs');
const { reachesRealtimeRules, reachesLocalRules } = require('../scripts/lib/news-story-key.cjs');
const { isRunningTally } = require('../shared/running-tally.js');
const { isLiveBlogTopicHeader } = require('../shared/live-blog-topic.js');
const { isNonEventAlertHeadline } = require('../shared/non-event-alert.js');
const source = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');
const start = source.indexOf('async function seedClassifyForVariant');
const end = source.indexOf('\nasync function seedClassify()', start);

function loadVariant(url, observedErrors, { timeoutMs, digests = [], pools = [], upstashGet = async () => null, upstashPipeline = async () => null, extra = {} } = {}) {
  const transport = { get(url, options, callback) {
    return http.get(url, { ...options, ...(timeoutMs ? { timeout: timeoutMs } : {}) }, response => {
      // Observe the transport error without letting the old reader crash the test process.
      response.on('error', error => observedErrors.push(error.code));
      callback(response);
    });
  } };
  const context = vm.createContext({
    ...helpers, http: transport, https: transport,
    buildClassifyDigestUrl: () => url,
    CLASSIFY_DIGEST_RETRY_DELAYS_MS: [],
    classifyDigestRetryDecision: () => ({ retry: false }),
    CHROME_UA: 'fixture', RELAY_API_KEY: '', RELAY_API_LOOP_SKIP_REASON: null, console: { log() {}, warn() {} },
    AbortSignal, setTimeout, clearTimeout,
    isStaleDigestReplay: () => false,
    buildDisplayLabelCandidateMap,
    xNewsAccounts: { collectXAlertCandidates: () => [] }, xState: { items: [] },
    upstashGet, upstashPipeline,
    upstashSet: async (key, value, ttl) => upstashPipeline([['SET', key, JSON.stringify(value), 'EX', String(ttl)]]),
    // #10977: publisher coverage and cross-wording checks add nothing here.
    readObservedPublishers: async () => new Map(), crossWordingFamilies: async () => new Map(),
    // #10976: a cached critical label goes through the publish path; by
    // default it scores 0 and publishes nothing.
    reachesRealtimeRules, reachesLocalRules, isRunningTally, isLiveBlogTopicHeader, isNonEventAlertHeadline,
    POOL_CLASSIFIED_TTL_SECONDS, poolClassifiedDayKey, poolClassifiedField, effectiveCandidateRecencyAt,
    shouldDropRelaySourceForTier: () => false, RELAY_GATES_READY: false, RELAY_TIER4_SOURCES: new Set(),
    relayComputeImportanceScore: () => 0, newsAlertClaimKey: () => '', NEWS_STORY_DEDUP_TTL_SECONDS: 86_400,
    matchCountryNamesInText: () => [], countriesNamedInHeadline: () => [],
    notifyPolicy: { primaryNewsCountryCode: () => null, resolvePrimaryNewsCountryCode: () => null }, publishNotificationEvent: async () => {},
    alertArticleLink: async link => link, pageShadow: { observe() {} },
    RELAY_SOURCE_TIERS: {}, buildClassifyCandidateMap: (digest, _x, _v, _n, _r, _f, pool) => { digests.push(digest); pools.push(pool); return new Map(); },
    ...extra,
  });
  vm.runInContext(source.slice(start, end), context);
  return context.seedClassifyForVariant;
}

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('digest body did not settle')), 1000);
    })]);
  } finally { clearTimeout(timer); }
}

test('a keyless relay that targets the production API skips the digest fetch', async () => {
  const requested = [];
  const transport = { get(url) { requested.push(url); throw new Error('no request expected'); } };
  const seed = loadVariant('https://api.worldmonitor.app/digest', [], { extra: { http: transport, https: transport, RELAY_API_LOOP_SKIP_REASON: 'no WORLDMONITOR_RELAY_KEY' } });
  assert.deepEqual({ ...(await bounded(seed('full'))) }, { total: 0, classified: 0, skipped: 0, fetchFailed: true });
  assert.deepEqual(requested, []);
});

test('a truncated digest body settles as failure and a later invocation can succeed', async t => {
  let requests = 0;
  const server = http.createServer((_req, response) => {
    if (++requests === 1) {
      response.writeHead(200, { 'Content-Length': '1000' });
      response.write('{"categories":');
      setTimeout(() => response.destroy(), 20);
    } else {
      const body = Buffer.from('{"categories":{},"title":"Montréal"}');
      const split = body.indexOf(Buffer.from('é')) + 1;
      response.write(body.subarray(0, split));
      setTimeout(() => response.end(body.subarray(split)), 10);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const errors = [];
  const digests = [];
  const classify = loadVariant(`http://127.0.0.1:${server.address().port}/digest`, errors, { digests });
  const failed = await bounded(classify('full', new Set()));
  assert.equal(failed.fetchFailed, true);
  assert.ok(errors.includes('ECONNRESET'));
  const next = await bounded(classify('full', new Set()));
  assert.equal(next.fetchFailed, undefined);
  assert.equal(next.total, 0);
  assert.equal(requests, 2);
  assert.equal(digests[0].title, 'Montréal');
});

test('the alert pool drops operator-revoked URLs and is skipped when the set is unreadable (#10978)', async t => {
  const server = http.createServer((_req, response) => response.end('{"categories":{}}'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/digest`;
  const pool = { items: [{ title: 'kept', link: 'https://example.com/a' }, { title: 'revoked', link: 'https://example.com/revoked' }] };
  const pools = [];
  const readable = loadVariant(url, [], { pools, upstashGet: async () => pool, upstashPipeline: async () => [{ result: ['https://example.com/revoked'] }, { result: null }] });
  await bounded(readable('full', new Set()));
  assert.deepEqual(Array.from(pools[0], item => item.title), ['kept']);
  const unreadable = loadVariant(url, [], { pools, upstashGet: async () => pool, upstashPipeline: async () => null });
  await bounded(unreadable('full', new Set()));
  assert.equal(pools[1].length, 0);
});

test('alerts follow their own label before batch writes, even on partial and missing replies', async t => {
  const server = http.createServer((_req, response) => response.end('{"categories":{}}'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/digest`;
  const titles = Array.from({ length: 102 }, (_, i) => `Story ${i}`);
  const batches = [];
  const singles = [];
  const events = [];
  const answer = (i, l) => ({ i, l, c: 'conflict' });
  const replies = [
    [answer(1, 'bad'), answer(1, 'critical'), answer(1, 'high'), answer(0, 'high'), answer(2.5, 'high'), answer(50, 'high')],
    [answer(1, 'medium'), answer(0, 'high')],
    null,
  ];
  const stats = await bounded(loadVariant(url, [], {
    upstashPipeline: async commands => {
      batches.push(structuredClone(commands));
      await Promise.resolve();
      events.push('write');
      if (batches.length === 1) return commands.map((_, i) => i === 0 ? { error: 'ERR' } : { result: 'OK' });
      return null;
    },
    extra: {
      upstashSet: async (key, value, ttl) => {
        singles.push(['SET', key, JSON.stringify(value), 'EX', String(ttl)]);
        events.push(key);
        return false;
      },
      buildClassifyCandidateMap: () => new Map(titles.map(title => [title, {}])),
      classifyCacheKey: title => `label:${title}`,
      upstashMGet: async keys => keys.map(() => null),
      classifyFetchLlm: async () => replies.shift(),
      crossWordingFamilies: async () => new Map([['Story 1', { families: ['Reuters'] }]]),
      threatSummaryCountries: () => ['US'],
      publishNotificationEvent: async event => events.push(event.payload.title),
      observeJevShadow: async (_variant, rows) => { events.push('shadow ' + rows.map(r => r.title).join(',')); },
      pageShadow: { observe: (_variant, rows) => { events.push('page ' + rows.map(r => `${r.title}=${r.llm}`).join(',')); } },
      CLASSIFY_VALID_LEVELS: ['critical', 'high', 'medium'], CLASSIFY_VALID_CATEGORIES: ['conflict'],
      CLASSIFY_BATCH_SIZE: 50, CLASSIFY_SKIP_TTL: 1800, CLASSIFY_CACHE_TTL: 86_400,
    },
  })('full', new Set()));
  assert.deepEqual(batches.map(batch => batch.length), [48, 49, 2]);
  const commands = [...singles, ...batches.flat()];
  assert.deepEqual(commands.map(c => c[1]).sort(), titles.map(title => `label:${title}`).sort());
  for (const [op, key, value, ...options] of commands) {
    assert.equal(op, 'SET');
    const { timestamp, ...row } = JSON.parse(value);
    assert.ok(Number.isFinite(timestamp));
    if (key === 'label:Story 1') assert.deepEqual(row, { level: 'critical', category: 'conflict', corroboratedBy: ['Reuters'] });
    else if (key === 'label:Story 0' || key === 'label:Story 50') assert.deepEqual(row, { level: 'high', category: 'conflict' });
    else if (key === 'label:Story 51') assert.deepEqual(row, { level: 'medium', category: 'conflict' });
    else assert.deepEqual(row, { level: '_skip' });
    assert.deepEqual(options, row.level === '_skip' ? ['NX', 'EX', '1800'] : ['EX', '86400']);
  }
  assert.deepEqual(events, [
    'label:Story 1', 'Story 1', 'label:Story 0', 'Story 0', 'write', 'page Story 1=critical,Story 0=high', 'shadow Story 1,Story 0',
    'label:Story 50', 'Story 50', 'write', 'page Story 51=medium,Story 50=high', 'shadow Story 51,Story 50', 'write',
  ]);
  assert.deepEqual([stats.classified, stats.skipped, stats.unlabelled, stats.byCountry.US.critical, stats.byCountry.US.high], [4, 98, 98, 1, 2]);
});

function recordLabelWrites(written) {
  return async commands => commands.map(([op, key]) => {
    if (op === 'SET' && key.startsWith('label:')) written.push(key);
    return { result: 'OK' };
  });
}

test('a pool headline keeps its own label per edition and stays out of the country threat summary (#10978)', async t => {
  const server = http.createServer((_req, response) => response.end('{"categories":{}}'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/digest`;
  const candidates = () => new Map([
    ['Strike hits Iran port', {}],
    ['Tanker attacked off Oman', { fromPool: true }],
    ['Blast reported in Yemen', { fromPool: true }],
  ]);
  const labels = {
    'label:Strike hits Iran port': { level: 'critical', category: 'conflict' },
    'label:Tanker attacked off Oman:pool:full': { level: 'critical', category: 'conflict' },
    'label:Blast reported in Yemen:pool:full': { level: '_skip' },
  };
  const read = [];
  const written = [];
  const run = (stored) => loadVariant(url, [], { upstashPipeline: recordLabelWrites(written), extra: {
    buildClassifyCandidateMap: candidates,
    classifyCacheKey: title => `label:${title}`,
    upstashMGet: async keys => { read.push(...keys); return keys.map(key => stored[key] ?? null); },
    classifyFetchLlm: async () => null,
    threatSummaryCountries: title => [title.split(' ').at(-1)],
    CLASSIFY_VALID_LEVELS: ['critical', 'high', 'medium', 'low', 'info'],
    CLASSIFY_BATCH_SIZE: 50, CLASSIFY_SKIP_TTL: 1800,
  } })('full', new Set());

  const cachedPass = await bounded(run(labels));
  assert.deepEqual(read, ['label:Strike hits Iran port', 'label:Tanker attacked off Oman:pool:full', 'label:Blast reported in Yemen:pool:full']);
  assert.deepEqual(Object.keys(cachedPass.byCountry), ['port']);
  assert.equal(cachedPass.unlabelled, 0);

  const unansweredPass = await bounded(run({}));
  assert.deepEqual(written, read.slice(0, 3));
  assert.equal(unansweredPass.unlabelled, 1);
});

test('the first read of an edition\'s pool is a backlog that never alerts, and headlines after it do (#10978)', async t => {
  const server = http.createServer((_req, response) => response.end('{"categories":{}}'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/digest`;
  const warmKey = 'classify:alert-pool-warm:v3:full';
  const critical = async chunk => chunk.map((_t, i) => ({ i, l: 'critical', c: 'conflict' }));
  const pass = async (store, titles, { classifyFetchLlm = critical, markerWrites = true, labelWrites = true } = {}) => {
    const published = [];
    await bounded(loadVariant(url, [], {
      upstashGet: async () => ({ items: titles.map(title => ({ title })) }),
      upstashPipeline: async commands => commands.map(([command, key, value, option]) => {
        if (command === 'SMEMBERS') return { result: [] };
        if (command === 'GET') return { result: store.get(key) ?? null };
        if (command !== 'SET') return { result: 1 };
        if (!(key === warmKey ? markerWrites : labelWrites)) return { error: 'ERR write refused' };
        if (option === 'NX' && store.has(key)) return { result: null };
        store.set(key, value);
        return { result: 'OK' };
      }),
      extra: {
        buildClassifyCandidateMap: () => new Map(titles.map(title => [title, { source: 'Reuters', publishedAt: Date.now(), corroborationCount: 1, link: '', fromPool: true }])),
        classifyCacheKey: title => `label:${title}`,
        upstashMGet: async keys => keys.map(key => store.get(key) ?? null),
        classifyFetchLlm,
        publishNotificationEvent: async event => { published.push(event.payload.title); },
        threatSummaryCountries: () => [], matchCountryNamesInText: () => [], countriesNamedInHeadline: () => [],
        notifyPolicy: { primaryNewsCountryCode: () => null, resolvePrimaryNewsCountryCode: () => null },
        shouldDropRelaySourceForTier: () => false, RELAY_GATES_READY: false, RELAY_TIER4_SOURCES: new Set(), RELAY_RECENCY_MS: 900_000,
        // A story key, so a cached critical label re-publishes unless it is backlog (#10976).
        relayComputeImportanceScore: () => 88, newsAlertClaimKey: () => 'news-story:realtime:x', NEWS_STORY_DEDUP_TTL_SECONDS: 86_400,
        recordAlertLatency() {}, alertLatency: () => ({}), observeJevShadow: async () => null,
        CLASSIFY_VALID_LEVELS: ['critical', 'high', 'medium', 'low', 'info'], CLASSIFY_VALID_CATEGORIES: ['conflict'],
        CLASSIFY_BATCH_SIZE: 50, CLASSIFY_SKIP_TTL: 1800, CLASSIFY_CACHE_TTL: 86_400,
      },
    })('full', new Set()));
    return published;
  };
  const backlog = 'Backlog strike closes strait';
  const fresh = 'New strike closes strait';

  const store = new Map();
  assert.deepEqual(await pass(store, [backlog]), []);
  assert.ok(store.has(`label:${backlog}:pool:full`));
  assert.ok(store.has(warmKey));
  assert.deepEqual(await pass(store, [backlog, fresh]), [fresh]);
  const aged = JSON.parse(store.get(warmKey));
  aged.recordedAt -= 7 * 3_600_000;
  store.set(warmKey, JSON.stringify(aged));
  store.delete(`label:${backlog}:pool:full`);
  assert.deepEqual(await pass(store, [backlog]), [backlog], 'a backlog headline reused after the pool window alerts');

  const unanswered = new Map();
  assert.deepEqual(await pass(unanswered, [backlog], { classifyFetchLlm: async () => null }), []);
  unanswered.delete(`label:${backlog}:pool:full`);
  assert.deepEqual(await pass(unanswered, [backlog, fresh]), [fresh], 'a backlog headline labelled late stays silent, a new one alerts');

  const lostLabel = new Map();
  assert.deepEqual(await pass(lostLabel, [backlog], { labelWrites: false }), []);
  assert.deepEqual(await pass(lostLabel, [backlog, fresh]), [fresh], 'a backlog headline whose label was not stored stays silent');

  const refused = new Map();
  assert.deepEqual(await pass(refused, [backlog], { markerWrites: false }), []);
  assert.equal(refused.size, 0, 'nothing from the pool is labelled until the backlog is recorded');
  assert.deepEqual(await pass(refused, [backlog, fresh]), []);
  assert.deepEqual(await pass(refused, [backlog, fresh, 'Third strike closes strait']), ['Third strike closes strait']);
});

test('a critical headline from a feed in another language is labelled but not alerted', async t => {
  const server = http.createServer((_req, response) => response.end('{"categories":{}}'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/digest`;
  const published = [];
  const written = [];
  const meta = { source: 'Reuters', publishedAt: Date.now(), corroborationCount: 1, link: '' };
  await bounded(loadVariant(url, [], { upstashPipeline: recordLabelWrites(written), extra: {
    buildClassifyCandidateMap: () => new Map([['Strike closes strait', meta], ['Serangan menutup selat', { ...meta, source: 'ANTARA News', otherLanguage: true }]]),
    classifyCacheKey: title => `label:${title}`,
    upstashMGet: async keys => keys.map(() => null),
    classifyFetchLlm: async chunk => chunk.map((_t, i) => ({ i, l: 'critical', c: 'conflict' })),
    publishNotificationEvent: async event => { published.push(event.payload.title); },
    threatSummaryCountries: () => [],
    relayComputeImportanceScore: () => 88, newsAlertClaimKey: () => 'news-story:realtime:x',
    RELAY_RECENCY_MS: 900_000, recordAlertLatency() {}, alertLatency: () => ({}), observeJevShadow: async () => null,
    CLASSIFY_VALID_LEVELS: ['critical', 'high', 'medium', 'low', 'info'], CLASSIFY_VALID_CATEGORIES: ['conflict'],
    CLASSIFY_BATCH_SIZE: 50, CLASSIFY_SKIP_TTL: 1800, CLASSIFY_CACHE_TTL: 86_400,
  } })('full', new Set()));
  assert.deepEqual(written, ['label:Strike closes strait', 'label:Serangan menutup selat']);
  assert.deepEqual(published, ['Strike closes strait']);
});

test('a running total labelled critical alerts as high, fresh or cached, and a new attack stays critical', async t => {
  const server = http.createServer((_req, response) => response.end('{"categories":{}}'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/digest`;
  const tally = 'Israeli strikes kill 16 schoolchildren so far this month, Gaza ministry says';
  const periodicRate = '[Nearly 1,000 Civilians Killed Monthly in Sudan';
  const multiDayRecap = 'Russian attacks on Kyiv kill 19, injure about 160 over past three days';
  const cachedTally = 'Gaza death toll rises to 74,736 as Israeli aggression continues';
  const attack = 'Israeli strike on Gaza school shelter kills 14, civil defence says';
  const published = new Map();
  const meta = { source: 'Guardian World', publishedAt: Date.now(), corroborationCount: 1, link: '' };
  await bounded(loadVariant(url, [], { upstashPipeline: async commands => commands.map(() => ({ result: 'OK' })), extra: {
    buildClassifyCandidateMap: () => new Map([[tally, meta], [periodicRate, meta], [multiDayRecap, meta], [cachedTally, meta], [attack, meta]]),
    classifyCacheKey: title => `label:${title}`,
    upstashMGet: async keys => keys.map(key => (key === `label:${cachedTally}` ? JSON.stringify({ level: 'critical', category: 'conflict' }) : null)),
    classifyFetchLlm: async chunk => chunk.map((_t, i) => ({ i, l: 'critical', c: 'conflict' })),
    publishNotificationEvent: async event => { published.set(event.payload.title, event.severity); },
    threatSummaryCountries: () => [],
    relayComputeImportanceScore: level => (level === 'critical' ? 88 : 70), newsAlertClaimKey: () => 'news-story:realtime:x',
    RELAY_RECENCY_MS: 900_000, recordAlertLatency() {}, alertLatency: () => ({}), observeJevShadow: async () => null,
    CLASSIFY_VALID_LEVELS: ['critical', 'high', 'medium', 'low', 'info'], CLASSIFY_VALID_CATEGORIES: ['conflict'],
    CLASSIFY_BATCH_SIZE: 50, CLASSIFY_SKIP_TTL: 1800, CLASSIFY_CACHE_TTL: 86_400,
  } })('full', new Set()));
  assert.equal(published.get(tally), 'high', 'a fresh running total');
  assert.equal(published.get(periodicRate), 'high', 'a periodic monthly casualty rate');
  assert.equal(published.get(multiDayRecap), 'high', 'a multi-day cumulative recap');
  assert.equal(published.get(cachedTally), 'high', 'a cached running total');
  assert.equal(published.get(attack), 'critical', 'a new attack');
});

test('a live-blog header that names no event alerts as high, and a live update with an event stays critical', async t => {
  const server = http.createServer((_req, response) => response.end('{"categories":{}}'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/digest`;
  const header = 'Live Updates: LIVE: Iran-US war - Business Recorder';
  const update = 'Iran war live: Tankers set ablaze in Hormuz as IRGC warns of unrest threat';
  const published = new Map();
  const meta = { source: 'Business Recorder', publishedAt: Date.now(), corroborationCount: 1, link: '' };
  await bounded(loadVariant(url, [], { upstashPipeline: async commands => commands.map(() => ({ result: 'OK' })), extra: {
    buildClassifyCandidateMap: () => new Map([[header, meta], [update, meta]]),
    classifyCacheKey: title => `label:${title}`,
    upstashMGet: async keys => keys.map(() => null),
    classifyFetchLlm: async chunk => chunk.map((_t, i) => ({ i, l: 'critical', c: 'conflict' })),
    publishNotificationEvent: async event => { published.set(event.payload.title, event.severity); },
    threatSummaryCountries: () => [],
    relayComputeImportanceScore: level => (level === 'critical' ? 88 : 70), newsAlertClaimKey: () => 'news-story:realtime:x',
    RELAY_RECENCY_MS: 900_000, recordAlertLatency() {}, alertLatency: () => ({}), observeJevShadow: async () => null,
    CLASSIFY_VALID_LEVELS: ['critical', 'high', 'medium', 'low', 'info'], CLASSIFY_VALID_CATEGORIES: ['conflict'],
    CLASSIFY_BATCH_SIZE: 50, CLASSIFY_SKIP_TTL: 1800, CLASSIFY_CACHE_TTL: 86_400,
  } })('full', new Set()));
  assert.equal(published.get(header), 'high', 'a live-blog header');
  assert.equal(published.get(update), 'critical', 'a live update reporting an attack');
});

test('non-event wrappers (recaps, video clips, archive slugs, opinion URLs) alert as high while new attacks stay critical', async t => {
  const server = http.createServer((_req, response) => response.end('{"categories":{}}'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/digest`;
  const monthlyTally = '17 Children Martyred in Gaza This Month';
  const recap = 'Afternoon recap: Israel kills 9 in Gaza, threatens to displace 1 million';
  const video = 'Watch: Israeli attack on residential building in Gaza City wounds children - Middle East Eye';
  const slug = 'two-oil-tankers-hit-sea-mines-strait-of-hormuz-catch-fire-iran-frees-vessels Archives - TV ONE USA';
  const opinionUrlTitle = 'Why nuclear escalation looms over the strait';
  const attack = 'Missiles strike refinery in southern port, killing 12';
  const published = new Map();
  const baseMeta = { source: 'Jordan News', publishedAt: Date.now(), corroborationCount: 1, link: 'https://www.jordannews.jo/story/1' };
  await bounded(loadVariant(url, [], { upstashPipeline: async commands => commands.map(() => ({ result: 'OK' })), extra: {
    buildClassifyCandidateMap: () => new Map([
      [monthlyTally, baseMeta],
      [recap, baseMeta],
      [video, baseMeta],
      [slug, baseMeta],
      [opinionUrlTitle, { ...baseMeta, link: 'https://example.com/opinion/nuclear-escalation' }],
      [attack, baseMeta],
    ]),
    classifyCacheKey: title => `label:${title}`,
    upstashMGet: async keys => keys.map(() => null),
    classifyFetchLlm: async chunk => chunk.map((_t, i) => ({ i, l: 'critical', c: 'conflict' })),
    publishNotificationEvent: async event => { published.set(event.payload.title, event.severity); },
    threatSummaryCountries: () => [],
    relayComputeImportanceScore: level => (level === 'critical' ? 88 : 70), newsAlertClaimKey: () => 'news-story:realtime:x',
    RELAY_RECENCY_MS: 900_000, recordAlertLatency() {}, alertLatency: () => ({}), observeJevShadow: async () => null,
    CLASSIFY_VALID_LEVELS: ['critical', 'high', 'medium', 'low', 'info'], CLASSIFY_VALID_CATEGORIES: ['conflict'],
    CLASSIFY_BATCH_SIZE: 50, CLASSIFY_SKIP_TTL: 1800, CLASSIFY_CACHE_TTL: 86_400,
  } })('full', new Set()));
  assert.equal(published.get(monthlyTally), 'high', 'monthly casualty tally');
  assert.equal(published.get(recap), 'high', 'afternoon recap');
  assert.equal(published.get(video), 'high', 'video wrapper');
  assert.equal(published.get(slug), 'high', 'URL-slug archive');
  assert.equal(published.get(opinionUrlTitle), 'high', 'opinion URL path');
  assert.equal(published.get(attack), 'critical', 'fresh breaking strike');
});

test('the revocation read keeps a multi-byte URL whole when the network splits it (#10978)', async t => {
  const revokedUrl = 'https://example.com/caf\u00e9';
  const body = Buffer.from(JSON.stringify([{ result: [revokedUrl] }]));
  const split = body.indexOf(0xc3) + 1;
  const server = http.createServer((_req, response) => {
    response.write(body.subarray(0, split));
    setTimeout(() => response.end(body.subarray(split)), 25);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const from = source.indexOf('function upstashPipeline(commands');
  const context = vm.createContext({
    URL, setTimeout, clearTimeout, UPSTASH_ENABLED: true, UPSTASH_HTTP_MODULE: http, UPSTASH_REDIS_REST_TOKEN: 'fixture',
    UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${server.address().port}`,
  });
  vm.runInContext(source.slice(from, source.indexOf('\n}\n', from) + 2), context);
  const rows = await bounded(context.upstashPipeline([['SMEMBERS', 'news:digest:revoked-urls:v1']]));
  assert.equal(rows[0].result[0], revokedUrl);
});

test('an alert SET has a deadline even if Redis keeps sending bytes', async t => {
  const server = http.createServer((_req, response) => {
    response.writeHead(200);
    response.write('{"result":');
    const heartbeat = setInterval(() => response.write(' '), 5);
    response.once('close', () => clearInterval(heartbeat));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const context = vm.createContext({
    URL, setTimeout, clearTimeout, UPSTASH_ENABLED: true, UPSTASH_HTTP_MODULE: http, UPSTASH_REDIS_REST_TOKEN: 'fixture',
    UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${server.address().port}`,
  });
  const from = source.indexOf('function upstashSet(');
  vm.runInContext(source.slice(from, source.indexOf('\n}\n', from) + 2), context);
  assert.equal(await bounded(context.upstashSet('label', { level: 'high' }, 60, { deadlineMs: 100 })), false);
});

test('single and pipelined writes settle when Redis breaks off mid-response (#10978)', async t => {
  const server = http.createServer((_req, response) => {
    response.writeHead(200, { 'Content-Length': 64 });
    response.write('{"result":');
    setTimeout(() => response.socket.destroy(), 25);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const context = vm.createContext({
    URL, setTimeout, clearTimeout, UPSTASH_ENABLED: true, UPSTASH_HTTP_MODULE: http, UPSTASH_REDIS_REST_TOKEN: 'fixture',
    UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${server.address().port}`,
  });
  for (const name of ['upstashSet', 'upstashPipeline']) {
    const from = source.indexOf(`function ${name}(`);
    vm.runInContext(source.slice(from, source.indexOf('\n}\n', from) + 2), context);
  }
  const key = 'classify:sebuf:v6:fixture';
  assert.equal(await bounded(context.upstashSet(key, { level: 'high' }, 60)), false);
  assert.equal(await bounded(context.upstashPipeline([['SET', key, '{"level":"high"}', 'EX', '60']])), null);
});

test('an idle body settles when the existing request timeout destroys the stream', async t => {
  const server = http.createServer((_req, response) => {
    response.writeHead(200);
    response.write('{"categories":');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const errors = [];
  const classify = loadVariant(`http://127.0.0.1:${server.address().port}/digest`, errors, { timeoutMs: 30 });
  assert.equal((await bounded(classify('full', new Set()))).fetchFailed, true);
  assert.ok(errors.includes('ECONNRESET'));
});

test('records classified English alert-pool headlines in the 7-day pre-classifier audit ledger (#11492)', async t => {
  const server = http.createServer((_req, response) => response.end('{"categories":{}}'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/digest`;
  const pipelineCalls = [];
  const auditStarted = Promise.withResolvers();
  const warmKey = 'classify:alert-pool-warm:v3:full';
  const poolMedium = 'Central bank holds rates steady after inflation slows';
  const poolOtherLang = 'La banque centrale maintient ses taux';
  const servedHigh = 'Tanker struck near port';
  const meta = { source: 'Reuters World', publishedAt: Date.now(), corroborationCount: 1, link: '' };
  await bounded(loadVariant(url, [], {
    upstashGet: async () => ({ items: [{ title: poolMedium }, { title: poolOtherLang }] }),
    upstashPipeline: async commands => {
      pipelineCalls.push(commands);
      if (commands[0][0] === 'SET' && commands[0][1].startsWith('label:')) await auditStarted.promise;
      if (commands[0][0] === 'HSET') auditStarted.resolve();
      return commands.map(([cmd, key]) => {
        if (cmd === 'SMEMBERS') return { result: [] };
        if (cmd === 'GET' && key === warmKey) return { result: JSON.stringify({ recordedAt: Date.now() - 8 * 3_600_000, backlog: [] }) };
        return { result: 'OK' };
      });
    },
    extra: {
      upstashSet: async () => true, // The urgent write settles before the independent batch starts.
      buildClassifyCandidateMap: () => new Map([
        [servedHigh, meta],
        [poolMedium, { ...meta, fromPool: true }],
        [poolOtherLang, { ...meta, fromPool: true, otherLanguage: true }],
      ]),
      classifyCacheKey: title => `label:${title}`,
      upstashMGet: async keys => keys.map(() => null),
      classifyFetchLlm: async chunk => chunk.map((t, i) => ({ i, l: t === servedHigh ? 'high' : 'medium', c: 'economic' })),
      threatSummaryCountries: () => [],
      observeJevShadow: async () => null,
      CLASSIFY_VALID_LEVELS: ['critical', 'high', 'medium', 'low', 'info'], CLASSIFY_VALID_CATEGORIES: ['economic'],
      CLASSIFY_BATCH_SIZE: 50, CLASSIFY_SKIP_TTL: 1800, CLASSIFY_CACHE_TTL: 86_400,
    },
  })('full', new Set()));

  const ledgerWrite = pipelineCalls.find(cmds => cmds[0]?.[0] === 'HSET' && String(cmds[0]?.[1]).startsWith('shadow:alert-pool-classified:v1:'));
  assert.ok(ledgerWrite, 'writes pool-classified ledger hash');
  assert.deepEqual([...ledgerWrite[0].slice(2)], [
    poolClassifiedField(poolMedium),
    JSON.stringify({ t: poolMedium, l: 'medium' }),
  ]);
  assert.deepEqual([...ledgerWrite[1]], ['EXPIRE', ledgerWrite[0][1], POOL_CLASSIFIED_TTL_SECONDS]);

  // A null or per-command error result from upstashPipeline must log a warning.
  const warnings = [];
  await bounded(loadVariant(url, [], {
    upstashGet: async () => ({ items: [{ title: poolMedium }] }),
    upstashPipeline: async commands => {
      if (commands[0]?.[0] === 'HSET') return [{ result: 1 }, { error: 'ERR expire failed' }];
      return commands.map(([cmd, key]) => {
        if (cmd === 'SMEMBERS') return { result: [] };
        if (cmd === 'GET' && key === warmKey) return { result: JSON.stringify({ recordedAt: Date.now() - 8 * 3_600_000, backlog: [] }) };
        return { result: 'OK' };
      });
    },
    extra: {
      console: { log() {}, warn: (...args) => warnings.push(args.join(' ')) },
      buildClassifyCandidateMap: () => new Map([[poolMedium, { ...meta, fromPool: true }]]),
      classifyCacheKey: title => `label:${title}`,
      upstashMGet: async keys => keys.map(() => null),
      classifyFetchLlm: async chunk => chunk.map((_t, i) => ({ i, l: 'medium', c: 'economic' })),
      threatSummaryCountries: () => [],
      observeJevShadow: async () => null,
      CLASSIFY_VALID_LEVELS: ['critical', 'high', 'medium', 'low', 'info'], CLASSIFY_VALID_CATEGORIES: ['economic'],
      CLASSIFY_BATCH_SIZE: 50, CLASSIFY_SKIP_TTL: 1800, CLASSIFY_CACHE_TTL: 86_400,
    },
  })('full', new Set()));
  assert.ok(warnings.some(line => line.includes('pool audit ledger write unconfirmed')));
});

test('the page shadow gets the raw label and whether a rule lowered it, for alertable feeds only', async t => {
  const server = http.createServer((_req, response) => response.end('{"categories":{}}'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const recap = "Catch up on the AP's coverage of the US airstrikes on Cuba - AP News";
  const strike = 'US airstrikes hit Havana airport';
  const foreign = 'Frappes américaines sur Cuba';
  const seen = [];
  const published = [];
  const variantWith = pageShadow => bounded(loadVariant(`http://127.0.0.1:${server.address().port}/digest`, [], {
    upstashPipeline: async commands => commands.map(() => ({ result: 'OK' })),
    extra: {
      upstashSet: async () => true,
      buildClassifyCandidateMap: () => new Map([[recap, { source: 'AP News' }], [strike, { source: 'AP News' }], [foreign, { source: 'Le Monde', otherLanguage: true }]]),
      classifyCacheKey: title => `label:${title}`,
      upstashMGet: async keys => keys.map(() => null),
      classifyFetchLlm: async chunk => chunk.map((_t, i) => ({ i, l: 'critical', c: 'conflict' })),
      threatSummaryCountries: () => [],
      RELAY_RECENCY_MS: 900_000, recordAlertLatency() {}, alertLatency: () => ({}), observeJevShadow: async () => null,
      publishNotificationEvent: async event => { published.push([event.payload.title, event.severity]); },
      pageShadow, CLASSIFY_VALID_LEVELS: ['critical', 'high'], CLASSIFY_VALID_CATEGORIES: ['conflict'],
      CLASSIFY_BATCH_SIZE: 2, CLASSIFY_SKIP_TTL: 1800, CLASSIFY_CACHE_TTL: 86_400,
    },
  })('full', new Set()));
  await variantWith({ observe: (variant, rows) => seen.push(variant, ...structuredClone(rows)) });
  assert.deepEqual(published, [[recap, 'high'], [strike, 'critical']]);
  assert.deepEqual(seen, ['full',
    { title: recap, source: 'AP News', llm: 'critical', guarded: true },
    { title: strike, source: 'AP News', llm: 'critical', guarded: false }, 'full']);
  // A shadow that throws costs no later batch its labels or alerts.
  published.length = 0;
  const stats = await variantWith({ observe() { throw new Error('shadow'); } });
  assert.equal(stats.classified, 3);
  assert.equal(published.length, 2);
});

test('relay recency gate honors firstSeen for re-headlined/SWR stories and relay constants avoid 15m SWR drops and 30m skip blackouts', async t => {
  const skipMatch = source.match(/const CLASSIFY_SKIP_TTL = (\d+);/);
  assert.ok(skipMatch, 'CLASSIFY_SKIP_TTL not found');
  assert.ok(Number(skipMatch[1]) <= 300, `CLASSIFY_SKIP_TTL should be <= 300s to avoid long batch-miss blackouts, got ${skipMatch[1]}`);
  const recencyMatch = source.match(/const RELAY_RECENCY_MS = ([^;]+);/);
  assert.ok(recencyMatch, 'RELAY_RECENCY_MS not found');
  const recencyMs = Function(`return (${recencyMatch[1]});`)();
  assert.ok(
    recencyMs >= 45 * 60_000 && recencyMs <= 60 * 60_000,
    `RELAY_RECENCY_MS should cover SWR refresh lag (45-60m) without paging multi-hour backlog, got ${recencyMs}ms`,
  );
  assert.match(
    source,
    /const recencyOf = \(m\) => effectiveCandidateRecencyAt\(m\?\.publishedAt, m\?\.firstSeen\);/,
    'newestFirst representative selection must honor bounded firstSeen recency alongside publishedAt',
  );

  const server = http.createServer((_req, response) => response.end('{"categories":{}}'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const now = Date.now();
  const realMap = buildClassifyCandidateMap(
    {
      categories: {
        middleeast: {
          items: [
            {
              title: 'Reheadlined 12h live blog strike',
              source: 'Gulf News',
              link: 'https://gulfnews.com/live-12h',
              publishedAt: now - 12 * 3600_000,
              storyMeta: { firstSeen: now - 60_000 },
              corroborationCount: 1,
            },
            {
              title: 'Stale 12h unrefreshed strike',
              source: 'Gulf News',
              link: 'https://gulfnews.com/stale-12h',
              publishedAt: now - 12 * 3600_000,
              storyMeta: { firstSeen: now - 12 * 3600_000 },
              corroborationCount: 1,
            },
            {
              title: 'Stale 2h unrefreshed strike',
              source: 'Gulf News',
              link: 'https://gulfnews.com/stale-2h',
              publishedAt: now - 2 * 3600_000,
              storyMeta: { firstSeen: now - 2 * 3600_000 },
              corroborationCount: 1,
            },
            {
              title: 'Multi-day 48h backlog strike newly seen',
              source: 'Gulf News',
              link: 'https://gulfnews.com/backlog-48h',
              publishedAt: now - 48 * 3600_000,
              storyMeta: { firstSeen: now - 60_000 },
              corroborationCount: 1,
            },
          ],
        },
      },
    },
    [],
    'full',
    now,
    6 * 3600_000,
  );
  assert.equal(realMap.has('Reheadlined 12h live blog strike'), true, 'real buildClassifyCandidateMap must retain >6h publishedAt story when storyMeta.firstSeen is fresh');
  assert.equal(realMap.has('Stale 12h unrefreshed strike'), false, 'real buildClassifyCandidateMap must drop >6h story when both publishedAt and firstSeen are stale');
  assert.equal(realMap.has('Stale 2h unrefreshed strike'), true, '2h-old candidate must survive the 6h map filter so the publication recency gate is exercised');
  assert.equal(realMap.has('Multi-day 48h backlog strike newly seen'), false, 'firstSeen must not rescue a >24h backlog article');
  // Also verify the publication gate itself rejects a >24h publishedAt story even if firstSeen is fresh.
  realMap.set('Direct 48h backlog bypass check', {
    source: 'Gulf News',
    sourceLabel: 'Gulf News',
    publishedAt: now - 48 * 3600_000,
    firstSeen: now - 60_000,
    corroborationCount: 1,
    link: 'https://gulfnews.com/backlog-direct',
  });
  const published = [];
  await bounded(loadVariant(`http://127.0.0.1:${server.address().port}/digest`, [], {
    upstashPipeline: async commands => commands.map(() => ({ result: 'OK' })),
    extra: {
      upstashSet: async () => true,
      buildClassifyCandidateMap: () => realMap,
      classifyCacheKey: title => `label:${title}`,
      upstashMGet: async keys => keys.map(() => null),
      classifyFetchLlm: async chunk => chunk.map((_t, i) => ({ i, l: 'critical', c: 'conflict' })),
      threatSummaryCountries: () => [],
      relayComputeImportanceScore: () => 88, newsAlertClaimKey: () => 'news-story:realtime:x',
      RELAY_GATES_READY: true, RELAY_RECENCY_MS: 15 * 60_000,
      recordAlertLatency() {}, alertLatency: () => ({}), observeJevShadow: async () => null,
      publishNotificationEvent: async event => { published.push(event.payload.title); },
      CLASSIFY_VALID_LEVELS: ['critical', 'high'], CLASSIFY_VALID_CATEGORIES: ['conflict'],
      CLASSIFY_BATCH_SIZE: 50, CLASSIFY_SKIP_TTL: 180, CLASSIFY_CACHE_TTL: 86_400,
    },
  })('full', new Set()));
  assert.deepEqual(published, ['Reheadlined 12h live blog strike']);
});

test('an old served headline gets a display-only label that never alerts or changes the threat summary (#13302)', async t => {
  const now = Date.now();
  const oldTitle = 'China nuclear warhead production slows, Pentagon unsure why';
  const server = http.createServer((_req, response) => response.end(JSON.stringify({
    categories: { world: { items: [{ title: oldTitle, source: 'Reuters World', publishedAt: now - 38 * 3_600_000, link: 'https://www.reuters.com/x' }] } },
  })));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const published = [];
  const writes = [];
  const directWrites = [];
  const asked = [];
  const store = new Map();
  const write = (key, value, ttl) => {
    writes.push([key, (typeof value === 'string' ? JSON.parse(value) : value).level, ttl]);
    store.set(key, value);
  };
  const run = (gatesReady) => bounded(loadVariant(`http://127.0.0.1:${server.address().port}/digest`, [], {
    upstashPipeline: async commands => commands.map(([op, key, value, ...rest]) => {
      if (op === 'SET' && key.startsWith('label:')) {
        write(key, value, Number(rest[rest.indexOf('EX') + 1]));
      }
      return { result: 'OK' };
    }),
    extra: {
      buildClassifyCandidateMap: () => new Map(),
      classifyCacheKey: title => `label:${title}`,
      upstashMGet: async keys => keys.map(key => store.get(key) ?? null),
      classifyFetchLlm: async chunk => { asked.push(...chunk); return chunk.map((_t, i) => ({ i, l: 'critical', c: 'conflict' })); },
      upstashSet: async (key, value, ttl) => { directWrites.push(key); write(key, value, ttl); return true; },
      publishNotificationEvent: async event => { published.push(event.payload.title); },
      threatSummaryCountries: () => ['CN'], matchCountryNamesInText: () => [], countriesNamedInHeadline: () => [],
      notifyPolicy: { primaryNewsCountryCode: () => null, resolvePrimaryNewsCountryCode: () => null },
      relayComputeImportanceScore: () => 88, newsAlertClaimKey: () => 'news-story:realtime:x',
      // Isolate display-only: run with and without the recency gate so a leak
      // cannot hide behind the gate's own stale-headline drop.
      RELAY_GATES_READY: gatesReady, RELAY_RECENCY_MS: 45 * 60_000,
      recordAlertLatency() {}, alertLatency: () => ({}), observeJevShadow: async () => null,
      CLASSIFY_VALID_LEVELS: ['critical', 'high', 'medium', 'low', 'info'], CLASSIFY_VALID_CATEGORIES: ['conflict'],
      CLASSIFY_BATCH_SIZE: 50, CLASSIFY_SKIP_TTL: 180, CLASSIFY_CACHE_TTL: 86_400,
      CLASSIFY_DISPLAY_CACHE_TTL: 4 * 86_400,
    },
  })('full', new Set()));
  for (const gatesReady of [true, false]) {
    store.clear();
    published.length = 0;
    writes.length = 0;
    directWrites.length = 0;
    asked.length = 0;
    const stats = await run(gatesReady);
    assert.deepEqual(asked, [oldTitle], `the old headline is asked once (gatesReady=${gatesReady})`);
    assert.deepEqual(published, [], `a display-only label never alerts (gatesReady=${gatesReady})`);
    assert.deepEqual(Object.keys(stats.byCountry), [], `a display-only label leaves the country threat summary alone (gatesReady=${gatesReady})`);
    assert.deepEqual(writes, [[`label:${oldTitle}`, 'critical', 4 * 86_400]], `the label lives through the digest serving window (gatesReady=${gatesReady})`);
    assert.deepEqual(directWrites, [], `a display-only label is batched, not written ahead of an alert (gatesReady=${gatesReady})`);
    // Next build reads the stored critical label; it still never alerts, and is not asked again.
    const second = await run(gatesReady);
    assert.deepEqual(asked, [oldTitle], `the cached display label is not bought twice (gatesReady=${gatesReady})`);
    assert.deepEqual(published, [], `a cached display-only label never alerts (gatesReady=${gatesReady})`);
    assert.deepEqual(Object.keys(second.byCountry), [], `a cached display-only label leaves the summary alone (gatesReady=${gatesReady})`);
  }
});
