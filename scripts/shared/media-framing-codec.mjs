import { gzipSync, gunzipSync } from 'fflate/browser';
import { isValidStoredFramingLabel } from './media-framing.js';
import { base64, crc32 } from './rss-feed-codec.mjs';

const MAX_RAW = 4 * 1024 * 1024;
const MAX_BASE64 = 2 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function isStore(value, allowPartialLabels = false) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && typeof value.promptVersion === 'string' && value.promptVersion.trim()
    && typeof value.method === 'string' && value.method.trim()
    && (value.updatedAt === undefined || Number.isFinite(value.updatedAt))
    && value.labels && typeof value.labels === 'object' && !Array.isArray(value.labels)
    && Object.keys(value).every(key => ['promptVersion', 'method', 'updatedAt', 'labels'].includes(key))
    && (allowPartialLabels || Object.values(value.labels).every(isValidStoredFramingLabel));
}

/** Only the subject SET uses this representation. The index stays plain. */
export function encodeFramingStore(store) {
  try {
    const json = JSON.stringify(store);
    if (json.length < 1024 || json.length > MAX_RAW || !isStore(store)) return store;
    const raw = encoder.encode(json);
    if (raw.length > MAX_RAW) return store;
    const compressed = gzipSync(raw, { level: 1, mtime: 0 });
    if (4 * Math.ceil(compressed.length / 3) > MAX_BASE64) return store;
    // Also cover the gzip header and trailing bytes that gunzipSync can ignore.
    const packed = { framingGzipV1: base64(compressed), gzipCrc32: crc32(compressed) };
    // The ASCII wrapper also needs fewer escaped quotes in the Redis command.
    return JSON.stringify(packed).length < raw.length ? packed : store;
  } catch {
    return store;
  }
}

/** A null result means unreadable. Callers distinguish a missing key before decoding. */
export function decodeFramingStore(value, { allowPartialLegacy = false } = {}) {
  if (!value || typeof value !== 'object') return null;
  if (!('framingGzipV1' in value)) return isStore(value, allowPartialLegacy) ? value : null;
  const encoded = value.framingGzipV1;
  if (Object.keys(value).length !== 2 || typeof encoded !== 'string' || encoded.length > MAX_BASE64) return null;
  try {
    const binary = atob(encoded);
    if (binary.length < 18 || btoa(binary) !== encoded) return null;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
    if (bytes[3] !== 0 || crc32(bytes) !== value.gzipCrc32) return null;
    const trailer = new DataView(bytes.buffer, bytes.length - 8);
    const size = trailer.getUint32(4, true);
    if (!size || size > MAX_RAW) return null;
    // fflate truncates to the supplied buffer and does not verify the trailer.
    const raw = gunzipSync(bytes, { out: new Uint8Array(size + 1) });
    if (raw.length !== size || crc32(raw) !== trailer.getUint32(0, true)) return null;
    const store = JSON.parse(decoder.decode(raw));
    return isStore(store) ? store : null;
  } catch {
    return null;
  }
}
