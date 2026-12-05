import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SortedSets, embedQueryCount, recordedMatcher, type Incident } from './helpers/alert-replay-harness.mts';
import { cosineSimilarity, normalizeForEmbedding } from '../scripts/lib/brief-embedding.mjs';

function filled(count: number) {
  const store = new SortedSets();
  for (let i = 0; i < count; i++) store.run(['ZADD', 'k', String(i), `m${i}`]);
  return store;
}

test('the replay store trims by rank as Redis does when the stop lands before the start', () => {
  const store = filled(501);
  assert.equal(store.run(['ZREMRANGEBYRANK', 'k', 0, -1001]), 0);
  assert.equal((store.run(['ZRANGEBYSCORE', 'k', '-inf', '+inf']) as string[]).length, 501);
});

test('the replay store trims the oldest members past the cap', () => {
  const store = filled(1005);
  assert.equal(store.run(['ZREMRANGEBYRANK', 'k', 0, -1001]), 5);
  assert.deepEqual((store.run(['ZRANGEBYSCORE', 'k', '-inf', '+inf']) as string[]).slice(0, 1), ['m5']);
});

test('embedQueryCount only treats a batch as multi-query when clauses follow the compound title', () => {
  const title = normalizeForEmbedding('Middle East War: Riyadh targeted for third straight night; US fighter jet crashes near Iran');
  const c1 = normalizeForEmbedding('Middle East War: Riyadh targeted for third straight night');
  const c2 = normalizeForEmbedding('US fighter jet crashes near Iran');
  const a1 = normalizeForEmbedding('Iran war live: Houthis target Riyadh');
  const a2 = normalizeForEmbedding('Pilot rescued after US fighter jet downed');
  assert.equal(embedQueryCount([title, a1, a2]), 1, 'cross-wording batch without clauses has 1 query');
  assert.equal(embedQueryCount([title, c1, c2, a1, a2]), 3, 'compound rewrite batch with clauses has 3 queries');
});

test('recordedMatcher preserves high cosines across multiple correlated anchors on a compound batch', async () => {
  const title = normalizeForEmbedding('Middle East War: Riyadh targeted for third straight night; US fighter jet crashes near Iran');
  const c1 = normalizeForEmbedding('Middle East War: Riyadh targeted for third straight night');
  const c2 = normalizeForEmbedding('US fighter jet crashes near Iran');
  const anchors = ['anchor one', 'anchor two', 'anchor three'];
  const expected = [
    [0.7, 0.7, 0.7],
    [0.8, 0.8, 0.8],
    [0.2, 0.2, 0.2],
  ];
  const incident: Incident = {
    id: 'correlated-anchors',
    expected: 'alert',
    wordings: [],
    matches: [title, c1, c2].flatMap((candidate, q) =>
      anchors.map((earlier, a) => ({ candidate, earlier, similarity: expected[q]![a]! })),
    ),
  };
  const matcher = recordedMatcher(incident);
  const vectors = await matcher.embed([title, c1, c2, ...anchors]);
  assert.deepEqual(matcher.missing, []);
  for (let q = 0; q < 3; q++) {
    for (let a = 0; a < 3; a++) {
      assert.ok(Math.abs(cosineSimilarity(vectors[q], vectors[3 + a]) - expected[q]![a]!) < 1e-4);
    }
  }
});
