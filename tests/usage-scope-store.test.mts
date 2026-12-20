/**
 * The usage scope store is created lazily on the first runWithUsageScope call.
 * Requests that arrive together on a cold worker must share one store, or the
 * earlier ones run inside a store that getUsageScope() no longer reads and lose
 * their scope (issue #12448).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { UsageScope } from '../server/_shared/usage.ts';

type UsageModule = typeof import('../server/_shared/usage.ts');

let freshCount = 0;
async function loadFreshUsageModule(): Promise<UsageModule> {
  // A distinct query string gives a new module instance with no store yet.
  freshCount += 1;
  return import(`../server/_shared/usage.ts?cold=${freshCount}`) as Promise<UsageModule>;
}

function scopeFor(requestId: string): UsageScope {
  return {
    ctx: { waitUntil: () => {} },
    requestId,
    customerId: null,
    route: '/api/test',
    tier: 0,
  };
}

describe('usage scope store on a cold worker', () => {
  it('gives each concurrent first request its own scope', async () => {
    const usage = await loadFreshUsageModule();
    assert.equal(usage.getUsageScope(), undefined);

    const ids = ['req-a', 'req-b', 'req-c', 'req-d'];
    const seen = await Promise.all(ids.map((id) =>
      usage.runWithUsageScope(scopeFor(id), async () => {
        const atStart = usage.getUsageScope()?.requestId;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { atStart, afterAwait: usage.getUsageScope()?.requestId };
      }),
    ));

    assert.deepEqual(seen, ids.map((id) => ({ atStart: id, afterAwait: id })));
    assert.equal(usage.getUsageScope(), undefined);
  });

  it('keeps giving each later request its own scope', async () => {
    const usage = await loadFreshUsageModule();
    await usage.runWithUsageScope(scopeFor('warm-up'), () => undefined);

    const ids = ['req-x', 'req-y'];
    const seen = await Promise.all(ids.map((id) =>
      usage.runWithUsageScope(scopeFor(id), async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return usage.getUsageScope()?.requestId;
      }),
    ));

    assert.deepEqual(seen, ids);
  });
});
