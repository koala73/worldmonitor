import { gunzipSync } from 'fflate/browser';
import type {
  ServerContext,
  ListUcdpEventsRequest,
  ListUcdpEventsResponse,
  UcdpViolenceEvent,
} from '../../../../src/generated/server/worldmonitor/conflict/v1/service_server';
import { getCachedJson, getLargeRawJson, REDIS_OP_TIMEOUT_MS, runRedisPipeline } from '../../../_shared/redis';
import { markNoStoreFallbackResponse } from '../../../_shared/response-headers';
import { unwrapEnvelope } from '../../../_shared/seed-envelope';
import { resolveCountryCode } from '../../../../shared/country-code-resolve';

const CACHE_KEY = 'conflict:ucdp-events:v1';
const RPC_KEY = 'conflict:ucdp-events-rpc:v1';
const UCDP_L1_TTL_MS = 30_000;
const MAX_DECODED_BYTES = 4 * 1024 * 1024;
const PUBLICATION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

type UcdpSeed = { events: UcdpViolenceEvent[]; candidateVersion?: string | null };

// The Edge VM can lack DecompressionStream. As in rss-feed-codec.mjs,
// fflate needs a fixed output buffer and an explicit gzip checksum check.
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});

async function decodeProjection(encoded: string): Promise<string | null> {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (bytes.length < 18 || bytes[3] !== 0) return null;
  const trailer = new DataView(bytes.buffer, bytes.length - 8);
  const size = trailer.getUint32(4, true);
  if (!size || size > MAX_DECODED_BYTES) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  if (typeof DecompressionStream === 'undefined') {
    const raw = gunzipSync(bytes, { out: new Uint8Array(size + 1) });
    if (raw.length !== size) return null;
    let crc = -1;
    for (let i = 0; i < raw.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ raw[i]!) & 255]!;
    return (~crc >>> 0) === trailer.getUint32(0, true) ? decoder.decode(raw) : null;
  }

  const reader = new Response(bytes).body!.pipeThrough(new DecompressionStream('gzip')).getReader();
  const raw = new Uint8Array(size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break; // Drain to EOF for gzip CRC and length validation.
      raw.set(value, offset); // Throws before copying past the declared size.
      offset += value.length;
    }
  } finally {
    await reader.cancel();
  }
  return offset === size ? decoder.decode(raw) : null;
}

async function readProjection(timeoutMs: number): Promise<UcdpSeed | null> {
  const [header, body] = await runRedisPipeline([
    ['GETRANGE', CACHE_KEY, 0, 191],
    ['GET', RPC_KEY],
  ], true, timeoutMs);
  if (header?.error || body?.error || typeof header?.result !== 'string' || typeof body?.result !== 'string') return null;
  // As in _bundle-runner.mjs, closing the prefix must produce an object
  // containing only _seed. A nested or quoted data boundary cannot do that.
  const prefix = header.result;
  const end = prefix.indexOf(',"data":{');
  if (end < 0 || !prefix.startsWith('{"_seed":{')) return null;
  const parsed = JSON.parse(prefix.slice(0, end) + '}') as Record<string, unknown>;
  const { _seed: meta } = unwrapEnvelope(parsed);
  if (Object.keys(parsed).length !== 1 || meta?.sourceVersion !== 'ucdp' || meta.schemaVersion !== 1 || meta.state !== 'OK') return null;
  const age = Date.now() - meta.fetchedAt;
  if (!Number.isSafeInteger(meta.fetchedAt) || age < 0 || age >= 86_400_000) return null;
  if (!Number.isSafeInteger(meta.recordCount) || meta.recordCount <= 0) return null;
  if (typeof meta.groupId !== 'string' || !PUBLICATION_ID.test(meta.groupId)) return null;

  if (body.result.length > 1024 * 1024 + 2) return null;
  const encoded: unknown = JSON.parse(body.result);
  if (typeof encoded !== 'string' || !encoded.length || encoded.length % 4 !== 0) return null;
  const json = await decodeProjection(encoded);
  if (!json) return null;
  const data = JSON.parse(json) as UcdpSeed & { groupId: string };
  if (data?.groupId !== meta.groupId || typeof data.candidateVersion !== 'string'
    || !Array.isArray(data.events) || data.events.length !== meta.recordCount
    || !data.events.every(e => typeof e?.id === 'string' && typeof e.country === 'string')) return null;
  return { events: data.events, candidateVersion: data.candidateVersion };
}

async function readUcdpSeed(): Promise<UcdpSeed | null> {
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar') return await getCachedJson(CACHE_KEY, true) as UcdpSeed | null;
  // Give the pipeline one third of the original GET budget. Use the time
  // left after the probe and decode for a full raw GET if needed.
  const deadline = performance.now() + REDIS_OP_TIMEOUT_MS;
  const projection = await readProjection(REDIS_OP_TIMEOUT_MS / 3).catch(() => null);
  if (projection) return projection;
  const remaining = deadline - performance.now();
  if (remaining <= 0) return null;
  return await getLargeRawJson(CACHE_KEY, remaining) as UcdpSeed | null;
}

interface UcdpSeedIndex {
  events: UcdpViolenceEvent[];
  candidateVersion: string;
  byIso2: Map<string, UcdpViolenceEvent[]>;
  expiresAt: number;
}

let ucdpSeedL1: UcdpSeedIndex | null = null;
let ucdpSeedInFlight: Promise<UcdpSeedIndex | null> | null = null;

function isUcdpL1Enabled(): boolean {
  if (process.env.WM_TEST_ENABLE_L1_CACHE === '1') return true;
  return !process.env.NODE_TEST_CONTEXT && !process.env.VITEST;
}

function buildUcdpSeedIndex(
  raw: UcdpSeed,
  expiresAt: number,
): UcdpSeedIndex {
  const byIso2 = new Map<string, UcdpViolenceEvent[]>();
  for (const e of raw.events) {
    const iso2 = resolveCountryCode(e.country);
    if (!iso2) continue;
    let bucket = byIso2.get(iso2);
    if (!bucket) {
      bucket = [];
      byIso2.set(iso2, bucket);
    }
    bucket.push(e);
  }
  return {
    events: raw.events,
    candidateVersion: raw.candidateVersion ?? '',
    byIso2,
    expiresAt,
  };
}

async function loadUcdpSeedIndex(): Promise<UcdpSeedIndex | null> {
  const l1Enabled = isUcdpL1Enabled();
  if (l1Enabled && ucdpSeedL1 && ucdpSeedL1.expiresAt > Date.now()) {
    return ucdpSeedL1;
  }
  if (l1Enabled && ucdpSeedInFlight) return ucdpSeedInFlight;

  const load = (async (): Promise<UcdpSeedIndex | null> => {
    const raw = await readUcdpSeed();
    if (!raw?.events?.length) return null;
    const index = buildUcdpSeedIndex(
      { events: raw.events, candidateVersion: raw.candidateVersion },
      Date.now() + UCDP_L1_TTL_MS,
    );
    if (l1Enabled) ucdpSeedL1 = index;
    return index;
  })();

  if (!l1Enabled) return load;
  ucdpSeedInFlight = load;
  try {
    return await load;
  } finally {
    if (ucdpSeedInFlight === load) ucdpSeedInFlight = null;
  }
}

export function __resetUcdpL1ForTests(): void {
  ucdpSeedL1 = null;
  ucdpSeedInFlight = null;
}

// All UCDP fetching happens on Railway (ais-relay.cjs seedUcdpEvents loop).
// This handler reads pre-seeded data from Redis only.
// Gold standard: Vercel reads, Railway writes.

export async function listUcdpEvents(
  ctx: ServerContext,
  req: ListUcdpEventsRequest,
): Promise<ListUcdpEventsResponse> {
  try {
    const indexed = await loadUcdpSeedIndex();
    if (!indexed) return markNoStoreFallbackResponse(ctx.request, { events: [], pagination: undefined, candidateVersion: '' });
    let events = indexed.events;
    if (req.country) {
      const country = resolveCountryCode(req.country);
      events = country ? (indexed.byIso2.get(country) ?? []) : [];
    }
    return { events, pagination: undefined, candidateVersion: indexed.candidateVersion };
  } catch {
    return markNoStoreFallbackResponse(ctx.request, { events: [], pagination: undefined, candidateVersion: '' });
  }
}
