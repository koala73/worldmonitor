import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeFeedEntry, encodeFeedEntry } from '../scripts/shared/rss-feed-codec.mjs';

test('small, negative, oversized and legacy parses stay plain', () => {
  for (const entry of [
    { parsedAt: 1, items: [{ title: 'Small' }] },
    { parsedAt: 1, items: [], parsedTotal: 0 },
    { parsedAt: 1, items: [{ title: '東京'.repeat(30000) }] },
    { items: [{ title: 'large'.repeat(1000) }] },
  ]) {
    assert.equal(encodeFeedEntry(entry), entry);
    assert.equal(decodeFeedEntry(entry), entry);
  }
});

test('compressed parses retain metadata and reject damaged or oversized payloads', () => {
  const entry = { parsedAt: 1, items: [{ title: 'Новости 世界'.repeat(200) }], regionalEligibilityVersion: 2 };
  const packed = encodeFeedEntry(entry);
  assert.ok(packed.rssGzipV1);
  assert.deepEqual(decodeFeedEntry(packed), entry);
  assert.equal(decodeFeedEntry({ ...packed, parsedAt: 2 }), null);
  for (const offset of [8, 4]) {
    const bytes = Buffer.from(packed.rssGzipV1, 'base64');
    bytes.writeUInt32LE(0xffffffff, bytes.length - offset);
    assert.equal(decodeFeedEntry({ ...packed, rssGzipV1: bytes.toString('base64') }), null);
  }
});
