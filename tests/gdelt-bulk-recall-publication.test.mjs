import assert from 'node:assert/strict';
import { test } from 'node:test';
import { materializeGdeltBulk, toArticle } from '../scripts/_gdelt-bulk-materializer.mjs';
import { serializeExtraKeyValue } from '../scripts/_seed-utils.mjs';
import {
  afterPublish, GDELT_BULK_ARTICLES_KEY, GDELT_BULK_STATE_KEY,
} from '../scripts/seed-gdelt-bulk-materializer.mjs';
import {
  materializedReferenceItems, requireFreshMaterializedReference,
} from '../scripts/seed-recall-benchmark.mjs';

test('a rejected recall write holds the cursor and replays without trimming rolling state', async () => {
  const fetchedAt = Date.parse('2026-07-30T12:05:00Z');
  const articles = ['Rail services resume in Bogotá', 'Coastal towns prepare for storms'].map((title, i) =>
    toArticle({
      title, url: `https://example.org/${i}`, date: '2026-07-30T12:00:00Z',
      source: 'example.org', image: 'https://example.org/photo.jpg', tone: -1,
    }));
  const reference = { articles, fetchedAt };
  const state = { reference, cursor: { gkg: '20260730120000' } };
  const original = structuredClone(state);
  const writes = [];
  const attempts = [];
  const publish = () => afterPublish({
    _reference: reference, _state: state, _dyads: { tensionPairs: [] }, _positive: { events: [] },
  }, undefined, {
    _writeExtraKey: async (key, value, ttl, meta, options) => {
      if (key === GDELT_BULK_ARTICLES_KEY) {
        attempts.push({ json: serializeExtraKeyValue(key, value, meta, options), ttl });
        if (attempts.length === 1) throw new Error('article SET rejected');
      }
      writes.push({ key, value });
    },
    _writeExtraKeyWithMeta: async () => true,
    _writeActivationMarker: async () => {},
    _writeDyadActivationMarker: async () => {},
    _writeCountryEventsActivationMarker: async () => {},
    _readExistingSeedMeta: async () => null,
  });

  const failed = await publish();
  assert.equal(failed.completionState, 'DEGRADED');
  assert.equal(failed.freshnessMetaPatch.errorCode, 'GDELT_BULK_OUTPUTS_INCOMPLETE');
  assert.equal(failed.freshnessMetaPatch.failedOutputs, 1);
  assert.ok(!writes.some(({ key }) => key === GDELT_BULK_STATE_KEY));
  assert.deepEqual(state, original);

  const replay = await publish();
  assert.equal(replay.completionState, 'OK');
  assert.equal(replay.freshnessMetaPatch.consecutiveSourceFailures, 0);
  assert.deepEqual(writes.at(-1), { key: GDELT_BULK_STATE_KEY, value: original });
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.equal(attempts[1].ttl, 48 * 3600);
  const stored = JSON.parse(attempts[1].json);
  assert.deepEqual(stored, {
    articles: articles.map(({ title, url }) => ({ title, url })), fetchedAt,
  });
  const nowMs = fetchedAt + 15 * 60_000;
  assert.deepEqual(materializedReferenceItems(requireFreshMaterializedReference(stored, nowMs)),
    materializedReferenceItems(original.reference));
  const next = materializeGdeltBulk({ batches: [], previous: state, nowMs });
  assert.deepEqual(next.reference.articles, original.reference.articles);
});
