// Issue #13287: a long X outage must not read as a slightly incomplete feed,
// and an exhausted upstream account must reach the operator as an action.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { xFeedStatusNotice, X_FEED_MAX_STALE_MS } from '../src/services/x-intel-hydration.ts';
import { __testing__ } from '../api/health.js';

const NOW = 1_700_000_000_000;
const MIN = 60_000;
const HEALTH_META_KEY = 'seed-meta:intelligence:x-feed:v1';
const HEALTH_CACHE_KEY = 'intelligence:x-feed:v1';

test('xFeedStatusNotice switches from incomplete to paused past the freshness limit', () => {
  const fresh = new Date(NOW - 5 * MIN).toISOString();
  const stale = new Date(NOW - 10 * 24 * 60 * MIN).toISOString();

  // Coverage incomplete but fresh: ordinary incomplete copy.
  assert.deepEqual(
    xFeedStatusNotice({ degraded: true, updatedAt: fresh }, NOW),
    { kind: 'incomplete', lastUpdate: xFeedStatusNotice({ updatedAt: fresh }, NOW).lastUpdate },
  );
  // Past the freshness limit: paused, carrying the last update time.
  const paused = xFeedStatusNotice({ degraded: true, updatedAt: stale }, NOW);
  assert.equal(paused.kind, 'paused');
  assert.match(paused.lastUpdate, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);

  // Exactly at the boundary is not yet stale; one ms past it is.
  const edge = new Date(NOW - X_FEED_MAX_STALE_MS).toISOString();
  assert.equal(xFeedStatusNotice({ degraded: true, updatedAt: edge }, NOW).kind, 'incomplete');
  assert.equal(
    xFeedStatusNotice({ degraded: true, updatedAt: new Date(Date.parse(edge) - 1).toISOString() }, NOW).kind,
    'paused',
  );

  // Healthy fresh feed renders no notice; a stale one without degraded flag still pauses.
  assert.equal(xFeedStatusNotice({ updatedAt: fresh }, NOW).kind, 'none');
  assert.equal(xFeedStatusNotice({ updatedAt: stale }, NOW).kind, 'paused');
  // A relay that restarts during an outage can lose the last update time, and
  // its coverage with it. That is still an outage, not a slightly short page.
  for (const updatedAt of [null, undefined, '', 'not a date']) {
    for (const degraded of [true, false]) {
      assert.deepEqual(xFeedStatusNotice({ degraded, updatedAt, lastHealthyAt: null }, NOW), { kind: 'paused', lastUpdate: null });
    }
  }
});

test('exhausted X credits surface as an operator action, not only a warning', () => {
  const meta = {
    fetchedAt: NOW - 10 * 24 * 60 * MIN,
    recordCount: 200,
    sourceState: 'degraded',
    errorCode: 'X_CREDITS_EXHAUSTED',
  };
  const entry = __testing__.classifyKey('xFeed', HEALTH_CACHE_KEY, { allowOnDemand: false }, {
    now: NOW,
    keyStrens: new Map([[HEALTH_CACHE_KEY, 1024]]),
    keyErrors: new Map(),
    keyMetaValues: new Map([[HEALTH_META_KEY, JSON.stringify(meta)]]),
    keyMetaErrors: new Map(),
  });
  assert.equal(entry.status, 'SEED_ERROR');
  assert.equal(entry.errorCode, 'X_CREDITS_EXHAUSTED');
  assert.match(entry.operatorAction, /X API plan/i);

  const compact = __testing__.healthResponseBody({ checks: { xFeed: entry } }, true);
  assert.deepEqual(compact.operatorActions, [{
    source: 'xFeed',
    action: entry.operatorAction,
    errorCode: 'X_CREDITS_EXHAUSTED',
  }]);

  // Every other failure only the owner can clear names its own fix.
  for (const [errorCode, action] of [
    ['X_AUTH_FAILED', /X_BEARER_TOKEN/], ['X_MEMBERSHIP_DRIFT', /verify-x-accounts/],
    ['JMOD_X_AUTH_MISSING', /X_BEARER_TOKEN/], ['JMOD_X_HTTP_401', /X_BEARER_TOKEN/], ['JMOD_X_HTTP_403', /X_BEARER_TOKEN/],
  ]) {
    const failed = __testing__.classifyKey('xFeed', HEALTH_CACHE_KEY, { allowOnDemand: false }, {
      now: NOW,
      keyStrens: new Map([[HEALTH_CACHE_KEY, 1024]]),
      keyErrors: new Map(),
      keyMetaValues: new Map([[HEALTH_META_KEY, JSON.stringify({ ...meta, errorCode })]]),
      keyMetaErrors: new Map(),
    });
    assert.match(failed.operatorAction ?? '', action, errorCode);
  }

  // A transient failure carries no operator action.
  const transient = __testing__.classifyKey('xFeed', HEALTH_CACHE_KEY, { allowOnDemand: false }, {
    now: NOW,
    keyStrens: new Map([[HEALTH_CACHE_KEY, 1024]]),
    keyErrors: new Map(),
    keyMetaValues: new Map([[HEALTH_META_KEY, JSON.stringify({
      fetchedAt: NOW - 60 * MIN, recordCount: 200, sourceState: 'degraded', errorCode: 'X_HTTP_TRANSIENT',
    })]]),
    keyMetaErrors: new Map(),
  });
  assert.equal(transient.operatorAction, undefined);
  assert.equal(
    __testing__.healthResponseBody({ checks: { xFeed: transient } }, true).operatorActions,
    undefined,
  );
});

test('an operator-action incident pages as an error with its own fingerprint', async () => {
  const capture = async (_error, opts) => { captured = opts; return true; };
  let captured;
  await __testing__.reportSourceIncident('xFeed:SEED_ERROR', {
    xFeed: { status: 'SEED_ERROR', errorCode: 'X_CREDITS_EXHAUSTED', operatorAction: 'Top up the X API plan' },
  }, undefined, capture);
  assert.equal(captured.level, 'error');
  assert.equal(captured.tags.health_action_required, 'true');
  assert.deepEqual(captured.fingerprint, ['health-source-incident', 'xFeed', 'SEED_ERROR', 'action-required', 'X_CREDITS_EXHAUSTED']);
  assert.equal(captured.extra.operatorAction, 'Top up the X API plan');

  await __testing__.reportSourceIncident('xFeed:SEED_ERROR', {
    xFeed: { status: 'SEED_ERROR', errorCode: 'X_HTTP_TRANSIENT' },
  }, undefined, capture);
  assert.equal(captured.level, 'warning');
  assert.equal(captured.tags.health_action_required, undefined);
  assert.deepEqual(captured.fingerprint, ['health-source-incident', 'xFeed', 'SEED_ERROR']);
});
