// Global-tender source adapters must survive a single transient upstream blip.
//
// Bug (found 2026-07-14 in production): /api/health reported
// globalTendersCanadaBuys: SEED_ERROR. The CanadaBuys upstream was perfectly
// healthy — probed 6/6 x HTTP 200, 6.0 MB, 2.1-4.3s against a 60s timeout — so a
// single transient failure on one hourly tick had failed the whole source and
// raised a health warn, then self-healed on the next tick.
//
// None of the six adapters had ANY retry: `fetchResponse` did one fetch and threw.
// One blip => source fails => health warn. That is noise the operator cannot act on
// and it trains them to ignore the channel.
//
// Bounded on purpose: the Global-Tenders bundle section has timeoutMs 180_000
// (scripts/seed-bundle-relay-backup.mjs) and CanadaBuys uses a 60s per-attempt
// timeout, so an unbounded retry chain would BREACH the section budget:
//   maxRetries 2 => 60 + 1 + 60 + 2 + 60 = 183s  > 180s  (breach)
//   maxRetries 1 => 60 + 1 + 60           = 121s  < 180s  (safe)
// Sources run in parallel (Promise.allSettled), so the section cost is the slowest
// source, not the sum.
import test from 'node:test';
import assert from 'node:assert/strict';

import { fetchCanadaBuys, fetchContractsFinder, __testing__ as seeder } from '../scripts/seed-global-tenders.mjs';
import { fetchSouthAfrica } from '../scripts/_global-tender-feeds.mjs';
import { mergeTenderSourceResults } from '../scripts/_global-tenders.mjs';

const CSV = [
  '"title-titre-eng","referenceNumber-numeroReference","noticeURL-URLavis-eng",'
    + '"publicationDate-datePublication","tenderClosingDate-appelOffresDateCloture",'
    + '"tenderStatus-appelOffresStatut-eng"',
  '"Radar maintenance","REF-1","https://canadabuys.canada.ca/n/1","2026-07-01","2099-01-01","Open"',
].join('\n');

function stubFetch(responses) {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const next = responses[calls.length - 1];
    if (!next) throw new Error('unexpected extra fetch');
    if (next.throw) throw Object.assign(new Error(next.throw), { name: 'TimeoutError' });
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      headers: { get: (name) => next.headers?.[name.toLowerCase()] ?? null },
      text: async () => next.body ?? '',
      json: async () => ({}),
    };
  };
  return calls;
}

const realFetch = globalThis.fetch;

test('Contracts Finder accepts a valid response slower than the old 20-second limit', async (t) => {
  // Production query: first byte 23.6s, valid OCDS body at 24.2s. Advance the
  // provider clock without sleeping; use the real adapter and timeout option.
  const timeouts = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    timeouts.push(ms);
    return { timeoutMs: ms };
  });
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    if (signal.timeoutMs < 24_200) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    return new Response(JSON.stringify({ releases: [] }));
  });
  process.env.WM_SEED_RETRY_DELAY_MS = '0';
  t.after(() => { delete process.env.WM_SEED_RETRY_DELAY_MS; });
  const result = await fetchContractsFinder();
  assert.equal(result.status.state, 'ok');
  assert.deepEqual(timeouts, [45_000]);
});

test('Contracts Finder bounds persistent timeouts to two attempts', async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempts++;
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  });
  process.env.WM_SEED_RETRY_DELAY_MS = '0';
  t.after(() => { delete process.env.WM_SEED_RETRY_DELAY_MS; });
  await assert.rejects(fetchContractsFinder(), /timeout/);
  assert.equal(attempts, 2);
});

test('a transient CanadaBuys failure is retried, not surfaced as a source error', async () => {
  // First attempt dies the way a real blip dies (connection reset / timeout),
  // second attempt returns the documented CSV.
  const calls = stubFetch([{ throw: 'socket hang up' }, { status: 200, body: CSV }]);
  try {
    const { records, status } = await fetchCanadaBuys({ now: Date.parse('2026-07-14T00:00:00Z') });
    assert.equal(calls.length, 2, 'the transient failure must be retried');
    assert.equal(status.state, 'ok', 'a blip that succeeds on retry is not a source error');
    assert.equal(records.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a permanent 4xx is NOT retried — it would only burn the section timeout', async () => {
  // A 404/403 will not fix itself. withRetry honours `nonRetryable`, and retrying
  // here would waste the bundle's 180s budget for a guaranteed failure.
  const calls = stubFetch([{ status: 404, body: '' }]);
  try {
    await assert.rejects(
      () => fetchCanadaBuys({ now: Date.parse('2026-07-14T00:00:00Z') }),
      /HTTP 404/,
    );
    assert.equal(calls.length, 1, 'a permanent 4xx must fail fast, not retry');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('HTTP 408 is retried because it is a transient upstream timeout', async () => {
  const calls = stubFetch([{ status: 408, body: '' }, { status: 200, body: CSV }]);
  try {
    const { records, status } = await fetchCanadaBuys({ now: Date.parse('2026-07-14T00:00:00Z') });
    assert.equal(calls.length, 2, '408 must get the configured retry rather than fail as a permanent 4xx');
    assert.equal(status.state, 'ok');
    assert.equal(records.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// eTenders (South Africa) drops about one TCP connect in twenty from Railway
// and answers an occasional HTTP 500; a request one second later succeeds.
// With a single attempt per daily run, three such runs in a row pushed
// globalTendersSouthAfricaEtenders past its 72h budget on 2026-12-14.
const SA_RELEASE = {
  ocid: 'ocds-za-1', date: '2026-12-13T09:00:00Z', buyer: { name: 'Public agency' }, tag: ['tender'],
  tender: { id: '77', title: 'Road maintenance', status: 'active', tenderPeriod: { endDate: '2027-01-20T10:00:00Z' } },
};
const connectTimeout = () => new TypeError('fetch failed', {
  cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
});

for (const [label, firstAttempt] of [
  ['a dropped connect', () => { throw connectTimeout(); }],
  ['an HTTP 500', () => new Response('error', { status: 500 })],
]) {
  test(`South Africa eTenders survives ${label} on the first attempt`, async (t) => {
    let attempts = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      attempts++;
      return attempts === 1 ? firstAttempt() : new Response(JSON.stringify({ releases: [SA_RELEASE] }));
    });
    process.env.WM_SEED_RETRY_DELAY_MS = '0';
    t.after(() => { delete process.env.WM_SEED_RETRY_DELAY_MS; });
    const result = await fetchSouthAfrica({ now: Date.parse('2026-12-14T00:00:00Z'),
      fetchJsonFn: (url, options) => seeder.fetchResponse(url, options).then((response) => response.json()) });
    assert.equal(attempts, 2);
    assert.equal(result.status.state, 'ok');
    assert.deepEqual(result.records.map((record) => record.sourceNoticeId), ['ocds-za-1']);
  });
}

test('a failed source records the transport failure code, not only "fetch failed"', () => {
  const statusFor = (reason) => mergeTenderSourceResults({
    settled: [{ status: 'rejected', reason }], sourceNames: ['south-africa-etenders'],
    attemptedAt: '2026-12-14T00:00:00.000Z',
  }).sourceStatuses[0].error;
  assert.equal(statusFor(connectTimeout()), 'fetch failed (UND_ERR_CONNECT_TIMEOUT)');
  const unlisted = new TypeError('fetch failed', { cause: Object.assign(new Error('secret-host:443'), { code: 'EWHATEVER' }) });
  assert.equal(statusFor(unlisted), 'fetch failed');
  assert.equal(statusFor(Object.assign(new Error('HTTP 500'), { status: 500 })), 'HTTP 500');
});

test('South Africa eTenders does not wait out a Retry-After longer than its request budget', async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempts++;
    return new Response('busy', { status: 503, headers: { 'Retry-After': '100' } });
  });
  process.env.WM_SEED_RETRY_DELAY_MS = '0';
  t.after(() => { delete process.env.WM_SEED_RETRY_DELAY_MS; });
  await assert.rejects(fetchSouthAfrica({ now: Date.parse('2026-12-14T00:00:00Z'),
    fetchJsonFn: (url, options) => seeder.fetchResponse(url, options).then((response) => response.json()) }), /HTTP 503/);
  assert.equal(attempts, 1);
});

test('a retry that runs out of request budget reports the upstream failure, not the budget', async (t) => {
  let clock = Date.parse('2026-12-14T00:00:00Z');
  t.mock.method(Date, 'now', () => clock);
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempts++;
    clock += 76_000;
    return new Response('error', { status: 500 });
  });
  process.env.WM_SEED_RETRY_DELAY_MS = '0';
  t.after(() => { delete process.env.WM_SEED_RETRY_DELAY_MS; });
  await assert.rejects(fetchSouthAfrica({ now: clock,
    fetchJsonFn: (url, options) => seeder.fetchResponse(url, options).then((response) => response.json()) }), /HTTP 500/);
  assert.equal(attempts, 1);
});
