import type {
  LookupSanctionEntityRequest,
  LookupSanctionEntityResponse,
  SanctionsServiceHandler,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/sanctions/v1/service_server';
import { getCachedEnvelopeJson, REDIS_OP_TIMEOUT_MS, runRedisPipeline } from '../../../_shared/redis';
import { unwrapEnvelope, type SeedMeta } from '../../../_shared/seed-envelope';
import { sanctionsIndexRecords, screenSanctions, type SanctionsIndexRecord } from '../../../_shared/sanctions-screen';
import { authoritiesForSourceLists, normalizeSanctionsAuthority } from '../../../../shared/sanctions-attribution';

const ENTITY_INDEX_KEY = 'sanctions:entities:v1';
// Allow one reader's GETRANGE and fallback GET. After admission the caller
// still needs its own proof, with separate Redis operation timeouts.
const INDEX_QUEUE_WAIT_MS = 2 * REDIS_OP_TIMEOUT_MS;
const GROUP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INDEX_FIELDS = new Set(['id', 'name', 'et', 'cc', 'pr', 'al', 'ids', 'sl']);

// Bound both the number of objects and the text retained by this isolate.
// Larger or extended indexes still screen in full on the request that read them.
function fitsInMemory(index: SanctionsIndexRecord[]): boolean {
  if (index.length > 50_000) return false;
  let items = 0;
  let characters = 0;
  for (const row of index) {
    if (Object.keys(row).some(key => !INDEX_FIELDS.has(key))) return false;
    characters += row.id.length + row.name.length + row.et.length;
    for (const values of [row.cc, row.pr, row.al, row.ids, row.sl]) {
      if (!values) continue;
      items += values.length;
      if (items > 500_000) return false;
      for (const value of values) characters += value.length;
    }
    if (characters > 7_000_000) return false;
  }
  return true;
}

function publicationHeader(seed: SeedMeta, count: number): string | null {
  if (Object.keys(seed).length !== 6 || !Number.isSafeInteger(seed.fetchedAt) || seed.fetchedAt <= 0
    || seed.schemaVersion !== 1 || seed.recordCount !== count || seed.state !== (count ? 'OK' : 'OK_ZERO')
    || typeof seed.groupId !== 'string' || !GROUP_ID.test(seed.groupId)
    || typeof seed.sourceVersion !== 'string' || !/^[\x20-\x7e]{1,160}$/.test(seed.sourceVersion)) return null;
  // buildEnvelope writes ASCII metadata first. Include the start of the data
  // array so a partial header or a changed payload type cannot prove a hit.
  return `{"_seed":${JSON.stringify(seed)},"data":[`;
}

type Generation = { header: string; index: SanctionsIndexRecord[] };
let retained: Generation | null = null;
let reading = false;
const waiters = new Set<() => void>();

async function verify(generation: Generation): Promise<SanctionsIndexRecord[] | null> {
  const replies = await runRedisPipeline([
    ['GETRANGE', ENTITY_INDEX_KEY, 0, generation.header.length - 1],
  ], true, REDIS_OP_TIMEOUT_MS);
  const reply = replies[0];
  return replies.length === 1 && reply && typeof reply === 'object' && !('error' in reply)
    && reply.result === generation.header ? generation.index : null;
}

async function readIndex(signal?: AbortSignal): Promise<SanctionsIndexRecord[]> {
  const sidecar = process.env.LOCAL_API_MODE === 'tauri-sidecar';
  if (!sidecar && retained) {
    const verified = await verify(retained);
    if (verified) return verified;
  }
  retained = null;
  if (signal?.aborted) return [];
  const raw = await getCachedEnvelopeJson(ENTITY_INDEX_KEY, true);
  // The getter already decoded JSON. Only arrays and envelopes are indexes.
  if (raw === null || typeof raw !== 'object') return [];
  const { _seed, data } = unwrapEnvelope(raw);
  const index = sanctionsIndexRecords(data);
  if (!sidecar && _seed && Array.isArray(data) && index.length === data.length) {
    const header = publicationHeader(_seed, index.length);
    if (header && fitsInMemory(index)) retained = { header, index };
  }
  return index;
}

// Serialize full decodes without sharing proofs. Waiters can remove themselves
// even when the active Redis operation has not settled.
async function currentIndex(signal?: AbortSignal): Promise<SanctionsIndexRecord[]> {
  if (signal?.aborted) return [];
  let deadline: { wall: number; elapsed: number } | undefined;
  if (reading) {
    deadline = { wall: Date.now() + INDEX_QUEUE_WAIT_MS, elapsed: performance.now() + INDEX_QUEUE_WAIT_MS };
    const admitted = await new Promise<boolean>(resolve => {
      const wake = () => finish(true);
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, INDEX_QUEUE_WAIT_MS);
      function finish(acquired: boolean) {
        waiters.delete(wake);
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        resolve(acquired);
      }
      waiters.add(wake);
      signal?.addEventListener('abort', cancel, { once: true });
    });
    if (!admitted) return [];
  } else {
    reading = true;
  }
  try {
    // A busy isolate can transfer the slot before running the expiry timer.
    if (signal?.aborted || (deadline && (Date.now() >= deadline.wall || performance.now() >= deadline.elapsed))) return [];
    return await readIndex(signal);
  } finally {
    const next = waiters.values().next().value;
    if (next) next();
    else reading = false;
  }
}

export const lookupSanctionEntity: SanctionsServiceHandler['lookupSanctionEntity'] = async (
  ctx: ServerContext,
  req: LookupSanctionEntityRequest,
): Promise<LookupSanctionEntityResponse> => {
  const q = (req.q ?? '').trim();
  if (q.length < 2 || q.length > 200) return { results: [], total: 0, source: 'seeded' };
  const rawAuthority = (req.authority ?? '').trim();
  const authorityFilter = rawAuthority ? normalizeSanctionsAuthority(rawAuthority) : null;
  if (rawAuthority && !authorityFilter) return { results: [], total: 0, source: 'seeded' };
  const maxResults = Number.isFinite(req.maxResults) && req.maxResults > 0
    ? Math.min(Math.max(Math.trunc(req.maxResults), 1), 50) : 10;
  const signal = ctx.request?.signal;
  const index = await currentIndex(signal);
  if (!index.length || signal?.aborted) return { results: [], total: 0, source: 'unavailable' };
  const lists = [...new Set(index.flatMap(entry => entry.sl?.length ? entry.sl : [entry.id.split(':')[0] ?? 'OFAC']))].sort();
  const allMatches = screenSanctions(index, q);
  const matches = authorityFilter
    ? allMatches.filter((entry) => {
      const sourceLists = entry.sl?.length ? entry.sl : [entry.id.split(':')[0] ?? ''];
      return authoritiesForSourceLists(sourceLists).includes(authorityFilter);
    })
    : allMatches;
  return {
    results: matches.slice(0, maxResults).map(entry => {
      const sourceLists = entry.sl?.length ? entry.sl : [entry.id.split(':')[0] ?? ''].filter(Boolean);
      return {
        id: entry.id,
        name: entry.name,
        entityType: entry.et,
        countryCodes: [...entry.cc],
        programs: [...entry.pr],
        sourceLists: [...sourceLists],
        authorities: authoritiesForSourceLists(sourceLists),
      };
    }),
    total: matches.length,
    source: lists.join(', ') || 'seeded',
  };
};
