import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const DEFAULT_LOCK_TTL_MS = 240_000;

function deadlineFromLock(lockTtlMs) {
  return Math.max(120_000, lockTtlMs - 30_000);
}

describe('conflict-intel fetch deadline & lock TTL invariants', () => {
  it('GDELT/HAPI fallback worst case fits inside the Redis lock and seeder deadline', async () => {
    const {
      GDELT_SWEEP_BUDGET_MS,
      GDELT_COUNTRY_FETCH_OPTS,
      ACLED_INTEL_LOCK_TTL_MS,
      HAPI_FALLBACK_BUDGET_MS,
    } = await import('../scripts/seed-conflict-intel.mjs');
    const {
      HAPI_HDX_METADATA_TIMEOUT_MS,
      HAPI_HDX_SNAPSHOT_TIMEOUT_MS,
      HAPI_MAX_PAGES,
    } = await import('../scripts/_conflict-hapi.mjs');
    const { GDELT_BULK_WORST_NETWORK_MS } = await import('../scripts/_conflict-gdelt-bulk.mjs');

    assert.equal(
      GDELT_COUNTRY_FETCH_OPTS.maxRetries,
      0,
      'direct same-route retries must remain disabled',
    );

    const DIRECT_LEG_MS = 15_000;
    const PROXY_CURL_CEILING_MS = 20_000;
    const SWEEP_CONCURRENCY = 4;
    const worstBatch = Math.max(
      DIRECT_LEG_MS,
      SWEEP_CONCURRENCY * GDELT_COUNTRY_FETCH_OPTS.proxyMaxAttempts * PROXY_CURL_CEILING_MS,
    );

    const HAPI_DIRECT_REQUEST_MS = 15_000;
    const HAPI_GLOBAL_SWEEPS = 2;
    const HAPI_SNAPSHOT_WORST_MS = HAPI_HDX_METADATA_TIMEOUT_MS
      + 2 * HAPI_HDX_SNAPSHOT_TIMEOUT_MS;
    const HAPI_DEMOTED_API_WINDOW_MS = HAPI_FALLBACK_BUDGET_MS + HAPI_DIRECT_REQUEST_MS;
    const HAPI_DEMOTED_WORST_MS = HAPI_FALLBACK_BUDGET_MS + HAPI_DEMOTED_API_WINDOW_MS;
    const HAPI_WORST_MS = Math.max(HAPI_SNAPSHOT_WORST_MS, HAPI_DEMOTED_WORST_MS);

    const HAPI_ENVELOPE_MS = 315_000;
    assert.ok(
      HAPI_SNAPSHOT_WORST_MS <= HAPI_ENVELOPE_MS,
      `snapshot route ${HAPI_SNAPSHOT_WORST_MS}ms must fit the ${HAPI_ENVELOPE_MS}ms envelope`,
    );
    assert.ok(
      HAPI_DEMOTED_WORST_MS <= HAPI_ENVELOPE_MS,
      `demoted route ${HAPI_DEMOTED_WORST_MS}ms must fit the ${HAPI_ENVELOPE_MS}ms envelope`,
    );
    const HAPI_UNGATED_STACK_MS = HAPI_SNAPSHOT_WORST_MS
      + HAPI_GLOBAL_SWEEPS * HAPI_MAX_PAGES * HAPI_DIRECT_REQUEST_MS
      + HAPI_DIRECT_REQUEST_MS;
    assert.ok(
      HAPI_UNGATED_STACK_MS > HAPI_ENVELOPE_MS,
      'ungated stack must exceed envelope for the demotion gate invariant to remain meaningful',
    );

    const EXTRA_KEY_WRITE_SLACK_MS = 30_000;
    const worstFetchAttempt = Math.max(HAPI_WORST_MS, GDELT_SWEEP_BUDGET_MS + worstBatch)
      + GDELT_BULK_WORST_NETWORK_MS
      + EXTRA_KEY_WRITE_SLACK_MS;

    assert.ok(
      ACLED_INTEL_LOCK_TTL_MS > DEFAULT_LOCK_TTL_MS,
      'conflict-intel lock TTL must exceed the default 240s lock',
    );
    assert.ok(
      worstFetchAttempt <= ACLED_INTEL_LOCK_TTL_MS,
      `worstFetchAttempt (${worstFetchAttempt}ms) must not exceed ACLED_INTEL_LOCK_TTL_MS (${ACLED_INTEL_LOCK_TTL_MS}ms)`,
    );
    assert.ok(
      worstFetchAttempt <= deadlineFromLock(ACLED_INTEL_LOCK_TTL_MS),
      `worstFetchAttempt (${worstFetchAttempt}ms) must fit inside deadlineFromLock (${deadlineFromLock(ACLED_INTEL_LOCK_TTL_MS)}ms)`,
    );
  });
});
