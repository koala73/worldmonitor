import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TPS_SOURCE_FAILURE_CODE, tpsSeedDefinition, tpsSeedFreshnessPatch } from '../scripts/lib/tps-seed-runner.mjs';
import { fetchTpsCallsAttended } from '../scripts/lib/tps-open-data.mjs';

test('failed TPS fetches retain safe cause evidence without changing last-good handling', async (t) => {
  const events = [];
  t.mock.method(console, 'warn', (line) => events.push(JSON.parse(line)));
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  for (const [kind, reason, status, expected] of [
    ['calls', 'http_503:calls:package', 503, { reason: 'http_503', stage: 'package' }],
    ['calls', 'timeout:calls', null, { reason: 'timeout', stage: 'source' }],
    ['mci', 'upstream_error:mci:private-response-token', 200, { reason: 'upstream_error', stage: 'source' }],
  ]) {
    const fetchResult = async () => {
      now += 32_000;
      return { ok: false, reason, status };
    };
    const definition = tpsSeedDefinition(kind, { fetchCalls: fetchResult, fetchMci: fetchResult });
    const snapshot = await definition.fetchSnapshot();
    assert.equal(snapshot.sourceReason, reason);
    assert.equal(definition.validateFn(snapshot), false);
    assert.deepEqual(events.at(-1), {
      event: 'tps_source_failure', source: kind, ...expected, status, elapsedMs: 32_000,
    });
  }
  assert.equal(events.length, 3);
  assert.ok(!JSON.stringify(events).includes('private-response-token'));
});

test('successful TPS fetches return the original snapshot without failure logs', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const snapshot = { records: [] };
  const definition = tpsSeedDefinition('calls', { fetchCalls: async () => ({ ok: true, snapshot }) });
  assert.equal(await definition.fetchSnapshot(), snapshot);
  assert.equal(warn.mock.callCount(), 0);
});

test('a real package HTTP failure reaches the runner log without response contents', async (t) => {
  const events = [];
  t.mock.method(console, 'warn', (line) => events.push(JSON.parse(line)));
  const definition = tpsSeedDefinition('calls', {
    fetchCalls: () => fetchTpsCallsAttended({
      fetchImpl: async () => new Response('private provider body', { status: 503 }),
    }),
  });
  const snapshot = await definition.fetchSnapshot();
  assert.equal(snapshot.sourceReason, 'http_503:calls:package');
  assert.equal(definition.validateFn(snapshot), false);
  const request = events.find(event => event.event === 'source_request_diagnostic');
  assert.equal(request.stage, 'calls:package');
  assert.equal(request.status, 503);
  assert.equal(request.phase, 'response_headers');
  const failures = events.filter(event => event.event === 'tps_source_failure');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason, 'http_503');
  assert.equal(failures[0].stage, 'package');
  assert.equal(failures[0].status, 503);
  assert.ok(failures[0].elapsedMs >= 0);
  assert.ok(!JSON.stringify(events).includes('private provider body'));
});

test('TPS failure counter increments on consecutive failures, fails closed on history read failure, and preserves unknown streaks', () => {
  const first = tpsSeedFreshnessPatch({ sourceReason: 'timeout:mci' }, 'degraded', null);
  assert.equal(first.freshnessMetaPatch.consecutiveSourceFailures, 1);
  assert.equal(first.freshnessMetaPatch.errorCode, TPS_SOURCE_FAILURE_CODE);

  const second = tpsSeedFreshnessPatch({ sourceReason: 'timeout:mci' }, 'degraded', first.freshnessMetaPatch);
  assert.equal(second.freshnessMetaPatch.consecutiveSourceFailures, 2);

  const readFailed = tpsSeedFreshnessPatch({ sourceReason: 'timeout:mci' }, 'degraded', null, { historyReadFailed: true });
  assert.equal(readFailed.freshnessMetaPatch.consecutiveSourceFailures, null);

  const afterUnknown = tpsSeedFreshnessPatch({ sourceReason: 'timeout:mci' }, 'degraded', readFailed.freshnessMetaPatch);
  assert.equal(afterUnknown.freshnessMetaPatch.consecutiveSourceFailures, null);

  const recovered = tpsSeedFreshnessPatch({ records: [] }, 'ok');
  assert.equal(recovered.freshnessMetaPatch.consecutiveSourceFailures, 0);
  assert.equal(recovered.freshnessMetaPatch.errorCode, null);
});
