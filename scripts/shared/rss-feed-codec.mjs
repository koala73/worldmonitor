// Shared by the edge digest, its batch readers and the Railway feed consumers.
// Keep parsedAt visible to the Redis 304 compare-and-set script.
import { gzipSync, gunzipSync } from 'fflate/browser';

const MAX_BYTES = 128 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

// fflate's synchronous decoder does not check the gzip trailer.
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});

export function crc32(bytes) {
  let crc = -1;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  return ~crc >>> 0;
}

export function base64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export function encodeFeedEntry(entry) {
  if (!Number.isFinite(entry.parsedAt) || !entry.items?.length) return entry;
  try {
    const json = JSON.stringify(entry);
    if (json.length < 1024 || json.length > MAX_BYTES) return entry;
    const bytes = encoder.encode(json);
    if (bytes.length > MAX_BYTES) return entry;
    const compressed = gzipSync(bytes, { level: 1, mtime: 0 });
    const packed = { parsedAt: entry.parsedAt, rssGzipV1: base64(compressed) };
    return JSON.stringify(packed).length < bytes.length ? packed : entry;
  } catch {
    return entry;
  }
}

export function decodeFeedEntry(value) {
  if (!value || typeof value !== 'object' || !('rssGzipV1' in value)) return value;
  const encoded = value.rssGzipV1;
  if (typeof encoded !== 'string' || encoded.length > MAX_BYTES) return null;
  try {
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    if (bytes.length < 18 || bytes[3] !== 0) return null;
    const trailer = new DataView(bytes.buffer, bytes.length - 8);
    const size = trailer.getUint32(4, true);
    if (!size || size > MAX_BYTES) return null;
    const raw = gunzipSync(bytes, { out: new Uint8Array(size + 1) });
    if (raw.length !== size || crc32(raw) !== trailer.getUint32(0, true)) return null;
    const entry = JSON.parse(decoder.decode(raw));
    return Number.isFinite(entry?.parsedAt) && entry.parsedAt === value.parsedAt && Array.isArray(entry.items) ? entry : null;
  } catch {
    return null;
  }
}
