import assert from 'node:assert/strict';
import { test } from 'node:test';
import digest, { config } from '../api/news/v1/list-feed-digest.ts';
import news, { config as newsConfig } from '../api/news/v1/[rpc].ts';

test('only the exact digest route pins the existing news gateway to Virginia', () => {
  assert.equal(digest, news);
  assert.equal(config.runtime, newsConfig.runtime);
  assert.deepEqual(config.regions, ['iad1']);
  assert.ok(newsConfig.regions.length > 1);
});
