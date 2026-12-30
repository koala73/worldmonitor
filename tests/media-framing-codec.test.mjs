import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, gzipSync } from 'node:zlib';
import { decodeFramingStore, encodeFramingStore } from '../scripts/shared/media-framing-codec.mjs';

const label = { link: 'https://example.org/news', publishedAt: 1, titleHash: 'a', model: 'model', framing: 'neutral' };
const small = { promptVersion: 'v1', method: 'test', updatedAt: 1, labels: { a: label } };
const large = { ...small, labels: { a: { ...label, model: '測試'.repeat(1024) } } };
const wrap = bytes => ({ framingGzipV1: bytes.toString('base64'), gzipCrc32: crc32(bytes) });

test('plain fallback remains readable even above the inflation cap', () => {
  // Printable noise expands once the gzip payload is base64 encoded.
  let seed = 144;
  const noise = Array.from({ length: 4096 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return String.fromCharCode(32 + seed % 95);
  }).join('');
  const largerPacked = { ...small, labels: { a: { ...label, model: noise } } };
  const oversized = { ...large, labels: { a: { ...label, model: '界'.repeat(1_400_000) } } };
  for (const store of [small, largerPacked, oversized]) {
    assert.equal(encodeFramingStore(store), store);
    assert.equal(decodeFramingStore(store), store);
  }
  assert.equal(decodeFramingStore(wrap(gzipSync(JSON.stringify(oversized)))), null);
});

test('requires a canonical, bounded V1 wrapper and one valid store', () => {
  const packed = encodeFramingStore(large);
  assert.ok(packed.framingGzipV1);
  assert.deepEqual(decodeFramingStore(packed), large);
  assert.ok(Buffer.byteLength(JSON.stringify(packed)) < Buffer.byteLength(JSON.stringify(large)));
  for (const bad of [
    { ...packed, framingGzipV1: ' ' + packed.framingGzipV1 },
    { ...packed, framingGzipV1: 'A'.repeat(2 ** 21 + 4) },
    { ...packed, gzipCrc32: -1 },
    { ...packed, ...small },
    { framingGzipV2: packed.framingGzipV1 },
    wrap(gzipSync(JSON.stringify(packed))),
    wrap(gzipSync(JSON.stringify({ ...small, labels: [] }))),
    wrap(gzipSync(JSON.stringify({ ...small, labels: { a: {} } }))),
    wrap(gzipSync('invalid JSON')),
    wrap(gzipSync(Buffer.from([0xff]))),
  ]) assert.equal(decodeFramingStore(bad), null);
});

test('rejects forged gzip flags, CRC and output size even with a matching outer checksum', () => {
  const gzip = gzipSync(JSON.stringify(large));
  for (const offset of [3, gzip.length - 8, gzip.length - 4]) {
    const corrupt = Buffer.from(gzip);
    corrupt[offset] ^= 1;
    assert.equal(decodeFramingStore(wrap(corrupt)), null);
  }
  gzip.writeUInt32LE(8, gzip.length - 4);
  assert.equal(decodeFramingStore(wrap(gzip)), null);
});
