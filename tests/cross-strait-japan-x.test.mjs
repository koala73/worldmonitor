import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import xPostBudget from '../scripts/lib/x-post-budget.cjs';
import { parseJapanXPosts, fetchJapanXOutcome, JAPAN_X_ACCOUNT_ID, JAPAN_X_SLOT_MS } from '../scripts/cross-strait-activity/japan-x.mjs';
import { fetchCrossStraitActivitySnapshot, buildCrossStraitActivitySnapshot, parseTaiwanMndDetail, validateCrossStraitActivitySnapshot } from '../scripts/cross-strait-activity/adapters.mjs';
import { isCrossStraitActivitySnapshot, buildCrossStraitActivityPanelModel } from '../src/components/cross-strait-activity-summary.ts';
import { projectCrossStraitActivityBootstrap, writeSourceHealth } from '../scripts/seed-cross-strait-activity.mjs';
import { __testing__ as health } from '../api/health.js';

const now = Date.parse('2026-10-24T12:00:00Z');
const payload = () => ({
  data: [{ id: '2112200180078645347', author_id: JAPAN_X_ACCOUNT_ID,
    created_at: '2026-10-23T16:00:00Z', text: 'Short aircraft report',
    note_tweet: { text: 'BZK-005 × 1\nY-9 × 1\nTB-001 × 1' },
    attachments: { media_keys: ['3_map'] } }],
  includes: { media: [{ media_key: '3_map', type: 'photo', url: 'https://pbs.twimg.com/media/map.png' }] },
  meta: { result_count: 1 },
});
function budget() {
  let calls = 0;
  return xPostBudget.createXPostBudget({ ...xPostBudget.X_SHARED_COVERAGE_MODEL, now: () => now, idFactory: () => 'japan-test',
    evalCommand: async () => ++calls % 2 === 1 ? [1, 50, 50, 0, 0] : [1, 1, 1, 50, 1, 0] });
}
const fetchOutcome = (options = {}) => fetchJapanXOutcome({ token: 'test-only', now,
  budget: budget(), fetchFn: async () => Response.json(payload()), ...options });

test('keeps full text and official photo evidence as review candidates using Japan publication day', () => {
  const [candidate] = parseJapanXPosts(payload());
  assert.equal(candidate.text, payload().data[0].note_tweet.text);
  assert.equal(candidate.publicationDay, '2026-10-24');
  assert.equal(candidate.sourceUrl, 'https://x.com/jointstaffpa/status/2112200180078645347');
  assert.deepEqual(candidate.images, [{ url: 'https://pbs.twimg.com/media/map.png' }]);
  assert.equal(candidate.admission, 'manual_review_required');
});

test('rejects partial results, wrong authors, missing media and unsafe image URLs', () => {
  for (const mutate of [
    b => { b.meta.next_token = 'more'; }, b => { b.errors = [{ detail: 'partial' }]; },
    b => { b.meta.result_count = 2; }, b => { b.data[0].author_id = 'other'; },
    b => { b.includes.media = []; }, b => { b.includes.media[0].url = 'https://other.example/map.png'; },
  ]) {
    const body = payload(); mutate(body);
    assert.throws(() => parseJapanXPosts(body), /JMOD_X_/);
  }
});

test('requests a bounded full-text media timeline with budget admission and refreshes existing candidates', async () => {
  const old = { ...parseJapanXPosts(payload())[0], text: 'old' };
  const outcome = await fetchOutcome({ previousSource: { candidates: [old] }, fetchFn: async (input, init) => {
    const url = new URL(input);
    assert.equal(url.pathname, `/2/users/${JAPAN_X_ACCOUNT_ID}/tweets`);
    assert.equal(url.searchParams.get('max_results'), '25');
    assert.equal(url.searchParams.get('start_time'), '2026-10-21T12:00:00.000Z');
    assert.match(url.searchParams.get('tweet.fields'), /note_tweet/);
    assert.equal(url.searchParams.get('expansions'), 'attachments.media_keys');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer test-only');
    return Response.json(payload());
  } });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.requestCount, 1);
  assert.equal(outcome.candidates.length, 1);
  assert.equal(outcome.candidates[0].text, payload().data[0].note_tweet.text);
});

test('cache avoids another request and preserves acquisition time through snapshot and public projection', async () => {
  const first = await fetchOutcome();
  const snapshot = buildCrossStraitActivitySnapshot({ generatedAt: new Date(now).toISOString(),
    mndOutcome: { ok: false, observations: [] }, japanOutcome: first });
  const source = snapshot.sources.find(s => s.id === 'japan-mod');
  const cached = await fetchOutcome({ now: now + 3600000, previousSource: source,
    fetchFn: () => assert.fail('cache must not fetch') });
  const next = buildCrossStraitActivitySnapshot({ generatedAt: new Date(now + 3600000).toISOString(),
    previousSnapshot: snapshot, mndOutcome: { ok: false, observations: [] }, japanOutcome: cached });
  const nextSource = next.sources.find(s => s.id === 'japan-mod');
  assert.equal(nextSource.lastSuccessAt, source.lastSuccessAt);
  assert.equal(nextSource.requestCount, 0);
  assert.equal(nextSource.admittedDocumentCount, 2);
  assert.equal(next.observations.filter(row => row.sourceId === 'japan-mod').length, 2);
  const publicSource = projectCrossStraitActivityBootstrap(next).sources.find(s => s.id === 'japan-mod');
  assert.equal(publicSource.candidates, undefined);
  assert.equal(publicSource.xDiscovery, undefined);
});

test('failure preserves previous candidates and acquisition time; failed checks wait for the next UTC slot', async () => {
  const previousSource = { candidates: parseJapanXPosts(payload()), lastSuccessAt: '2026-10-23T12:00:00.000Z' };
  const failed = await fetchOutcome({ previousSource, fetchFn: async () => Response.json({ title: 'Unauthorized' }, { status: 401 }) });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.errorCodes, ['JMOD_X_HTTP_401']);
  assert.equal(failed.acquiredAt, previousSource.lastSuccessAt);
  assert.deepEqual(failed.candidates, previousSource.candidates);
  const cached = await fetchOutcome({ previousSource: { ...previousSource, xDiscovery: failed.xDiscovery },
    now: now + JAPAN_X_SLOT_MS - 1, fetchFn: () => assert.fail('failure cooldown must not fetch') });
  assert.equal(cached.ok, false);
  assert.equal(cached.requestCount, 0);
  const retried = await fetchOutcome({ previousSource: { ...previousSource, xDiscovery: failed.xDiscovery },
    now: now + JAPAN_X_SLOT_MS });
  assert.equal(retried.ok, true);
  assert.equal(retried.requestCount, 1);
});

test('spends the reserved read for the current 12-hour UTC slot', async () => {
  const requests = [];
  const recording = { withReturnedPosts: (request) => { requests.push(request); return budget().withReturnedPosts(request); } };
  for (const at of ['2026-10-24T11:59:59Z', '2026-10-24T12:00:00Z']) {
    const outcome = await fetchOutcome({ now: Date.parse(at), budget: recording });
    assert.equal(outcome.ok, true, at);
  }
  assert.deepEqual(requests.map(({ coverageId, coverageUnitPosts, requestedPosts, previousModelCoverageUnit }) =>
    ({ coverageId, coverageUnitPosts, requestedPosts, previousModelCoverageUnit })), [
    { coverageId: 'japan-mod:slot-0', coverageUnitPosts: 25, requestedPosts: 25, previousModelCoverageUnit: false },
    { coverageId: 'japan-mod:slot-1', coverageUnitPosts: 25, requestedPosts: 25, previousModelCoverageUnit: false },
  ]);
  assert.equal(xPostBudget.JAPAN_MOD_X_SLOT_POSTS, 25);
});

test('valid empty recent window succeeds but pagination and API partial errors fail', async () => {
  const empty = await fetchOutcome({ fetchFn: async () => Response.json({ meta: { result_count: 0 } }) });
  assert.equal(empty.ok, true);
  assert.equal(empty.xDiscovery.postCount, 0);
  const partial = payload(); partial.meta.next_token = 'more';
  const failed = await fetchOutcome({ fetchFn: async () => Response.json(partial) });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.errorCodes, ['JMOD_X_COVERAGE_PARTIAL']);
});

test('budget denial and failed settlement cannot publish success', async () => {
  const denied = await fetchOutcome({ budget: xPostBudget.createXPostBudget({ ...xPostBudget.X_SHARED_COVERAGE_MODEL, evalCommand: async () => null }),
    fetchFn: () => assert.fail('budget denial must not fetch') });
  assert.equal(denied.ok, false);
  assert.equal(denied.requestCount, 0);
  assert.deepEqual(denied.errorCodes, ['JMOD_X_BUDGET_UNAVAILABLE']);
  let calls = 0;
  const unsettled = await fetchOutcome({ budget: xPostBudget.createXPostBudget({ ...xPostBudget.X_SHARED_COVERAGE_MODEL,
    evalCommand: async () => ++calls === 1 ? [1, 50, 50, 0, 0] : null }) });
  assert.equal(unsettled.ok, false);
  assert.deepEqual(unsettled.errorCodes, ['JMOD_X_BUDGET_UNSETTLED']);
});

test('budget denial retries after one hour in the same slot and preserves the genuine clock until success', async () => {
  const previousSource = { candidates: parseJapanXPosts(payload()), lastSuccessAt: '2026-10-23T12:00:00.000Z' };
  const deniedBudget = { withReturnedPosts: async () => ({ allowed: false, reason: 'budget_unavailable' }) };
  const failed = await fetchOutcome({ previousSource, budget: deniedBudget });
  const retained = { ...previousSource, xDiscovery: failed.xDiscovery };
  const cached = await fetchOutcome({ previousSource: retained, now: now + 3600000 - 1,
    fetchFn: () => assert.fail('cooldown must not fetch') });
  assert.equal(cached.ok, false);
  assert.equal(cached.acquiredAt, previousSource.lastSuccessAt);
  assert.deepEqual(cached.xDiscovery, failed.xDiscovery);
  const deniedAgain = await fetchOutcome({ previousSource: retained, now: now + 3600000, budget: deniedBudget });
  assert.equal(deniedAgain.ok, false);
  assert.equal(deniedAgain.acquiredAt, previousSource.lastSuccessAt);
  assert.equal(deniedAgain.xDiscovery.checkedAt, new Date(now + 3600000).toISOString());
  const recovered = await fetchOutcome({ previousSource: retained, now: now + 3600000 });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.requestCount, 1);
  assert.equal(recovered.acquiredAt, new Date(now + 3600000).toISOString());
});

test('only a first transient budget failure with retained evidence can wait for the next bundle', async () => {
  const minute = 60000;
  const name = 'crossStraitActivityJapanMod';
  const key = health.STANDALONE_KEYS[name];
  const metaKey = health.SEED_META[name].key;
  const japan = snapshot => snapshot.sources.find(source => source.id === 'japan-mod');
  const classify = async (snapshot, at = now, bytes = 1024) => {
    const writes = new Map();
    await writeSourceHealth({ ...snapshot, sources: [japan(snapshot)] }, async (k, v) => writes.set(k, v));
    return health.classifyKey(name, key, { allowOnDemand: true }, {
      keyStrens: new Map([[key, bytes]]), keyErrors: new Map(), keyMetaErrors: new Map(),
      keyMetaValues: new Map([[metaKey, JSON.stringify(writes.get(metaKey))]]), now: at,
    });
  };
  const previous = publishableSnapshot(await fetchOutcome({ now: now - JAPAN_X_SLOT_MS }));
  assert.equal((await classify(previous)).status, 'OK');
  const deny = (snapshot, at, reason = 'budget_unavailable') => fetchOutcome({
    previousSource: japan(snapshot), now: at, budget: { withReturnedPosts: async () => ({ allowed: false, reason }) },
    fetchFn: () => assert.fail('no paid read'),
  }).then(result => publishableSnapshot(result, snapshot));
  const first = await deny(previous, now);
  const noEvidence = structuredClone(previous);
  japan(noEvidence).xDiscovery.postCount = 0;
  assert.equal((await classify(await deny(noEvidence, now))).sourceFailurePendingUntil, undefined);
  const pending = await classify(first);
  assert.equal(pending.status, 'SEED_ERROR');
  assert.equal(pending.records, 2);
  assert.equal(pending.seedAgeMin, 720);
  assert.equal(pending.sourceFailurePendingUntil, new Date(now + 210 * minute).toISOString());
  assert.equal(health.healthStatusBucket(pending, now), 'ok');
  const cached = await deny(first, now + minute);
  assert.deepEqual(await classify(cached), pending);
  assert.equal(health.healthStatusBucket(await classify(first, now + 210 * minute), now + 210 * minute), 'warn');
  assert.equal((await classify(first, now, 0)).status, 'EMPTY');
  const late = await deny(previous, now + 300 * minute);
  assert.equal((await classify(late, now + 300 * minute)).sourceFailurePendingUntil,
    new Date(now + 360 * minute).toISOString());
  const retryAt = now + 180 * minute;
  const repeated = await classify(await deny(first, retryAt), retryAt);
  assert.equal(repeated.consecutiveSourceFailures, 2);
  assert.equal(health.healthStatusBucket(repeated, retryAt), 'warn');
  for (const reason of ['already_run', 'daily_limit', 'monthly_limit', 'coverage_model_mismatch']) {
    const denied = await classify(await deny(previous, now, reason));
    assert.equal(denied.errorCode, 'JMOD_X_BUDGET_' + reason.toUpperCase());
    assert.equal(health.healthStatusBucket(denied, now), 'warn');
  }
  const empty = publishableSnapshot(await fetchOutcome({ previousSource: japan(first), now: retryAt,
    fetchFn: async () => Response.json({ meta: { result_count: 0 } }) }), first);
  assert.equal((await classify(empty, retryAt)).errorCode, 'JMOD_X_EMPTY_AFTER_FAILURE');
  assert.deepEqual(japan(empty).candidates, japan(previous).candidates);
  assert.equal(japan(empty).lastSuccessAt, japan(previous).lastSuccessAt);
  const recovered = publishableSnapshot(await fetchOutcome({ previousSource: japan(empty), now: now + JAPAN_X_SLOT_MS }), empty);
  assert.equal((await classify(recovered, now + JAPAN_X_SLOT_MS)).status, 'OK');
  assert.equal(japan(recovered).lastSuccessAt, new Date(now + JAPAN_X_SLOT_MS).toISOString());
});

test('public Japan coverage distinguishes discovery from reviewed reports without exposing candidates', async () => {
  const snapshot = projectCrossStraitActivityBootstrap(publishableSnapshot(await fetchOutcome()));
  const model = buildCrossStraitActivityPanelModel(snapshot);
  assert.match(model.japanCoverageLabel, /X discovery: last success/);
  const japanSource = snapshot.sources.find(row => row.id === 'japan-mod');
  japanSource.lastSuccessAt = '2026-01-01T00:00:00.000Z';
  const oldLabel = buildCrossStraitActivityPanelModel(snapshot).japanCoverageLabel;
  assert.match(oldLabel, /last success 2026-01-01T00:00:00.000Z/);
  assert.doesNotMatch(oldLabel, /current/);
  japanSource.lastSuccessAt = null;
  assert.match(buildCrossStraitActivityPanelModel(snapshot).japanCoverageLabel, /last success not recorded/);
  assert.match(model.japanCoverageLabel, /2 reviewed reports/);
  assert.match(model.japanCoverageLabel, /New posts require review/);
  snapshot.observations = snapshot.observations.filter(row => row.sourceId !== 'japan-mod');
  assert.match(buildCrossStraitActivityPanelModel(snapshot).japanCoverageLabel, /0 reviewed reports/);
  snapshot.sources.find(row => row.id === 'japan-mod').transportStatus = 'error';
  assert.match(buildCrossStraitActivityPanelModel(snapshot).japanCoverageLabel, /Latest check unavailable/);
  snapshot.sources.find(row => row.id === 'japan-mod').transportPath = 'proxy';
  assert.equal(buildCrossStraitActivityPanelModel(snapshot).japanCoverageLabel, null);
});

test('configured X source skips MOD indices and PDFs and admits no unreviewed observations', async () => {
  const requests = [];
  const snapshot = await fetchCrossStraitActivitySnapshot({ now, japanXToken: 'test-only', japanXBudget: budget(),
    mndListUrl: 'https://invalid.example/list', proxyUrl: '', mndProxyUrl: '', sleepFn: async () => {},
    fetchFn: async input => { requests.push(String(input)); return Response.json(payload()); } });
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0]).hostname, 'api.x.com');
  const source = snapshot.sources.find(s => s.id === 'japan-mod');
  assert.equal(source.transportStatus, 'fresh');
  assert.equal(source.transportPath, 'x_api');
  assert.equal(source.candidates[0].images.length, 1);
  assert.equal(source.admittedDocumentCount, 2);
});

test('captured official aircraft post retains all three types and four images', () => {
  const body = JSON.parse(readFileSync(new URL('./fixtures/cross-strait-activity/jmod-x-aircraft.json', import.meta.url), 'utf8'));
  const [candidate] = parseJapanXPosts(body);
  assert.notEqual(candidate.text, body.data[0].text);
  for (const type of ['ＢＺＫ－００５', 'Ｙ－９', 'ＴＢ－００１']) assert.ok(candidate.text.includes(type));
  assert.equal(candidate.images.length, 4);
});

test('expired cache fetches once, bounds the candidate queue, and rejects oversized responses', async () => {
  const previousSource = { lastSuccessAt: '2026-10-23T12:00:00.000Z',
    xDiscovery: { checkedAt: new Date(now - JAPAN_X_SLOT_MS).toISOString(), ok: true },
    candidates: [{ sourceUrl: 'https://x.com/jointstaffpa/status/1', publicationDay: '2026-10-22' }] };
  const refreshed = await fetchOutcome({ previousSource, maxCandidates: 1 });
  assert.equal(refreshed.requestCount, 1);
  assert.equal(refreshed.candidates.length, 1);
  assert.equal(refreshed.acquiredAt, new Date(now).toISOString());
  const oversized = await fetchOutcome({ fetchFn: async () => new Response('x'.repeat(1024 * 1024 + 1)) });
  assert.equal(oversized.ok, false);
  assert.deepEqual(oversized.errorCodes, ['JMOD_X_RESPONSE_TOO_LARGE']);
});

function publishableSnapshot(japanOutcome, previousSnapshot = null) {
  const observation = parseTaiwanMndDetail(readFileSync(new URL('./fixtures/cross-strait-activity/mnd-detail.html', import.meta.url), 'utf8'), {
    sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
    retrievedAt: new Date(now).toISOString(), expectedPublicationDay: '2026-07-25',
  });
  return buildCrossStraitActivitySnapshot({ generatedAt: new Date(now).toISOString(), previousSnapshot,
    mndOutcome: { ok: true, observations: [observation] }, japanOutcome });
}

test('projected X snapshot passes the browser contract and preserves reviewed MOD evidence', async () => {
  const previous = publishableSnapshot({ ok: false });
  assert.equal(isCrossStraitActivitySnapshot(projectCrossStraitActivityBootstrap(previous)), true);
  for (const row of previous.observations.filter(row => row.sourceId === 'japan-mod')) {
    row.indexPresence = 'present';
    row.indexCoverage = 'covered_by_current_index';
  }
  const snapshot = publishableSnapshot(await fetchOutcome(), previous);
  assert.equal(isCrossStraitActivitySnapshot(projectCrossStraitActivityBootstrap(snapshot)), true);
  for (const row of snapshot.observations.filter(row => row.sourceId === 'japan-mod')) {
    assert.equal(row.indexPresence, 'present');
    assert.equal(row.indexCoverage, 'covered_by_current_index');
  }
  const cold = publishableSnapshot(await fetchOutcome());
  assert.ok(cold.observations.filter(row => row.sourceId === 'japan-mod').every(row => row.indexPresence === 'unknown'));
});

test('publication accepts bounded X text without loosening unrelated strings or total size', async () => {
  const body = payload(); body.data[0].note_tweet.text = 'あ'.repeat(16000);
  const snapshot = publishableSnapshot(await fetchOutcome({ fetchFn: async () => Response.json(body) }));
  assert.equal(validateCrossStraitActivitySnapshot(snapshot), true);
  const source = snapshot.sources.find(row => row.id === 'japan-mod');
  source.candidates[0].text += 'x';
  assert.equal(validateCrossStraitActivitySnapshot(snapshot), false);
  source.candidates[0].text = 'short'; source.candidates[0].title = 'x'.repeat(2049);
  assert.equal(validateCrossStraitActivitySnapshot(snapshot), false);
  source.candidates[0].title = 'short';
  source.candidates[0].text = 'x'.repeat(2049);
  source.candidates[0].sourceUrl = 'https://example.com/not-official';
  assert.equal(validateCrossStraitActivitySnapshot(snapshot), false);
  source.candidates[0].text = 'short'; snapshot.extra = Array(5000).fill('x'.repeat(1024));
  assert.equal(validateCrossStraitActivitySnapshot(snapshot), false);
});

const DAY = 24 * 60 * 60 * 1000;
const postsAt = (times) => {
  const body = payload();
  body.data = times.map((at, index) => ({ ...body.data[0], id: String(900 - index), created_at: new Date(at).toISOString() }));
  body.meta.result_count = body.data.length;
  return body;
};
const outage = (errorCode, days = 10) => ({ candidates: parseJapanXPosts(payload()),
  lastSuccessAt: new Date(now - days * DAY).toISOString(),
  xDiscovery: { checkedAt: new Date(now - JAPAN_X_SLOT_MS).toISOString(), ok: false, errorCodes: [errorCode] } });
const requestedStart = async (previousSource) => {
  let start;
  await fetchOutcome({ previousSource, fetchFn: async input => {
    start = new URL(input).searchParams.get('start_time');
    return Response.json(payload());
  } });
  return start;
};

test('the first read after an outage starts from the last success, not the three-day window', async () => {
  const catchUpStart = new Date(now - 10 * DAY - 3600000).toISOString();
  for (const code of ['JMOD_X_HTTP_402', 'JMOD_X_HTTP_401', 'JMOD_X_AUTH_MISSING', 'JMOD_X_BUDGET_MONTHLY_LIMIT',
    'JMOD_X_REQUEST_FAILED', 'JMOD_X_EMPTY_AFTER_FAILURE']) {
    assert.equal(await requestedStart(outage(code)), catchUpStart, code);
  }
  // A seeder that did not run at all leaves a successful, old check behind.
  const stopped = outage('unused');
  stopped.xDiscovery = { checkedAt: stopped.lastSuccessAt, ok: true, errorCodes: [] };
  assert.equal(await requestedStart(stopped), catchUpStart);
});

test('normal reads and short outages keep the three-day window', async () => {
  const normal = new Date(now - 3 * DAY).toISOString();
  assert.equal(await requestedStart(null), normal);
  assert.equal(await requestedStart({ candidates: [], lastSuccessAt: null }), normal);
  assert.equal(await requestedStart(outage('JMOD_X_HTTP_402', 2)), normal);
});

test('a rejected catch-up falls back to the three-day window, even after a budget denial', async () => {
  const normal = new Date(now - 3 * DAY).toISOString();
  const catchUp = new Date(now - 10 * DAY - 3600000).toISOString();
  const nextSource = (source, outcome) => ({ ...source,
    xDiscovery: { ...outcome.xDiscovery, checkedAt: new Date(now - JAPAN_X_SLOT_MS).toISOString() } });
  const reply = (body, init) => async () => Response.json(body, init);
  const badMedia = payload(); badMedia.includes.media = [];
  const partial = payload(); partial.meta.next_token = 'more';
  const deny = { withReturnedPosts: async () => ({ allowed: false, reason: 'monthly_limit' }) };
  for (const [code, fetchFn] of [
    ['JMOD_X_MISSING_MEDIA', reply(badMedia)], ['JMOD_X_COVERAGE_PARTIAL', reply(partial)],
    ['JMOD_X_INVALID_RESPONSE', reply({ ...payload(), errors: [{ detail: 'partial' }] })], ['JMOD_X_HTTP_400', reply({}, { status: 400 })],
    ['JMOD_X_RESPONSE_TOO_LARGE', async () => new Response('x'.repeat(1024 * 1024 + 1))],
  ]) {
    const source = outage('JMOD_X_HTTP_402');
    const rejected = await fetchOutcome({ previousSource: source, fetchFn });
    assert.deepEqual(rejected.errorCodes, [code]);
    const afterRejection = nextSource(source, rejected);
    assert.equal(await requestedStart(afterRejection), normal, code);
    const denied = await fetchOutcome({ previousSource: afterRejection, budget: deny });
    assert.deepEqual(denied.errorCodes, ['JMOD_X_BUDGET_MONTHLY_LIMIT']);
    assert.equal(await requestedStart(nextSource(source, denied)), normal, `${code} then budget denial`);
  }
  // A later outage is a new gap, so it gets its own catch-up read.
  const source = outage('JMOD_X_HTTP_402');
  const rejected = await fetchOutcome({ previousSource: source, fetchFn: reply(badMedia) });
  const newOutage = await fetchOutcome({ previousSource: nextSource(source, rejected), fetchFn: reply({}, { status: 402 }) });
  assert.equal(await requestedStart(nextSource(source, newOutage)), catchUp);
});

test('a full catch-up page is kept and marked truncated only when it still covers the three-day window', async () => {
  const read = (times) => {
    const body = postsAt(times); body.meta.next_token = 'more';
    return fetchOutcome({ previousSource: outage('JMOD_X_HTTP_402'), fetchFn: async () => Response.json(body) });
  };
  const kept = await read([now - DAY, now - 5 * DAY]);
  assert.equal(kept.ok, true);
  assert.equal(kept.xDiscovery.truncated, true);
  assert.equal(kept.xDiscovery.coveredFrom, new Date(now - 5 * DAY).toISOString());
  const short = await read([now - DAY, now - 2 * DAY]);
  assert.equal(short.ok, false);
  assert.deepEqual(short.errorCodes, ['JMOD_X_COVERAGE_PARTIAL']);
  const complete = await fetchOutcome({ previousSource: outage('JMOD_X_HTTP_402') });
  assert.equal(complete.xDiscovery.truncated, undefined);
});

test('integrated X discovery retains a full catch-up page beside the newest 15 candidates', async () => {
  const body = payload(); body.data = Array.from({ length: 25 }, (_, index) => ({ ...body.data[0], id: String(100 + index),
    created_at: new Date(now - (index + 1) * 60000).toISOString() })); body.meta.result_count = 25;
  const retained = Array.from({ length: 16 }, (_, index) => ({ ...parseJapanXPosts(payload())[0], documentId: `x-${900 - index}`,
    sourceUrl: `https://x.com/jointstaffpa/status/${900 - index}`, publicationTime: new Date(now - DAY - index * 60000).toISOString() }));
  const snapshot = await fetchCrossStraitActivitySnapshot({ now, japanXToken: 'test-only', japanXBudget: budget(),
    previousSourceHealth: { id: 'japan-mod', candidates: retained },
    mndListUrl: 'https://invalid.example/list', proxyUrl: '', mndProxyUrl: '', sleepFn: async () => {},
    fetchFn: async () => Response.json(body) });
  const source = snapshot.sources.find(row => row.id === 'japan-mod');
  assert.equal(source.candidates.length, 40);
  assert.equal(source.candidates.at(-1).documentId, 'x-886');
});
