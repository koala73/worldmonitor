import type {
  GetChinaDecisionSignalsRequest,
  GetChinaDecisionSignalsResponse,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/intelligence/v1/service_server';
import {
  composeChinaDecisionSignals,
  isChinaDecisionSignalSnapshot,
  type ChinaDecisionSignalSnapshot,
} from '../../../../shared/china-decision-signals';
import { CHINA_DECISION_SIGNALS_RPC_KEY } from '../../../_shared/cache-keys';
import {
  cachedFetchJsonWithMeta,
  getCachedJson,
  getCachedJsonBatch,
  setCachedJson,
} from '../../../_shared/redis';
import { getUsageScope } from '../../../_shared/usage';
import { getChinaMacroSnapshot } from '../../economic/v1/get-china-macro-snapshot';
import { getChinaActivityNowcast } from '../../economic/v1/get-china-activity-nowcast';
import { resolveChinaCorridorSnapshot } from '../../supply-chain/v1/get-china-corridor-control-towers';

export const CHINA_DECISION_SIGNAL_SOURCE_KEYS = Object.freeze({
  policy: 'china:policy-events:v1',
  crossStrait: 'military:cross-strait-activity:v1',
  corporate: 'market:china:corporate-disclosures:v1',
});

// The gateway's CDN copy (10 min fresh) sits on top of this one. Together they
// must stay inside the 15-minute cadence of seed-china-decision-signals.
export const CHINA_DECISION_SIGNALS_RPC_TTL_SECONDS = 120;

// A slower lookup is treated as a miss, so a stall costs this much and not the
// full Redis timeout. Production requests that make one Redis read finish
// within it 99.8% of the time, including from regions far from Redis.
const STORED_ANSWER_LOOKUP_LIMIT_MS = 400;
const LOOKUP_STALLED = Symbol('lookup stalled');

type BatchReader = (
  keys: string[],
  raw?: boolean,
) => Promise<Map<string, unknown>>;

export interface ChinaDecisionSignalDependencies {
  now: () => string;
  readBatch: BatchReader;
  getMacro: (ctx: ServerContext) => Promise<unknown>;
  getCorridors: (generatedAt: string) => Promise<unknown>;
  getNowcast: (ctx: ServerContext) => Promise<unknown>;
}

async function parseNowcast(
  pending: ReturnType<typeof getChinaActivityNowcast>,
): Promise<unknown> {
  const response = await pending;
  try {
    return JSON.parse(response.payloadJson) as unknown;
  } catch {
    return null;
  }
}

const defaultDependencies: ChinaDecisionSignalDependencies = {
  now: () => new Date().toISOString(),
  readBatch: getCachedJsonBatch,
  getMacro: (ctx) => getChinaMacroSnapshot(ctx, {}),
  getCorridors: (generatedAt) => resolveChinaCorridorSnapshot(generatedAt),
  getNowcast: (ctx) => parseNowcast(getChinaActivityNowcast(ctx, {})),
};

/**
 * `onUnprovenRead` fires for every read that is not known to have succeeded: a
 * failed one, or a corridor or nowcast result that did not come from Redis. A
 * result computed now may be shared with a caller whose failed reads are
 * invisible here.
 */
function createTrackedDependencies(onUnprovenRead: () => void): ChinaDecisionSignalDependencies {
  const readBatch: BatchReader = (keys, raw) => getCachedJsonBatch(keys, raw, onUnprovenRead);
  const readComputed = async <T extends object>(
    key: string,
    ttlSeconds: number,
    fetcher: () => Promise<T | null>,
  ) => {
    const result = await cachedFetchJsonWithMeta<T>(key, ttlSeconds, fetcher);
    if (result.source !== 'cache' || result.localFallback || result.data === null) onUnprovenRead();
    return result;
  };
  return {
    now: defaultDependencies.now,
    readBatch,
    getMacro: (ctx) => getChinaMacroSnapshot(ctx, {}, readBatch),
    getCorridors: (generatedAt) => resolveChinaCorridorSnapshot(
      generatedAt,
      async (...args) => (await readComputed(...args)).data,
      undefined,
      readBatch,
    ),
    getNowcast: (ctx) => parseNowcast(getChinaActivityNowcast(ctx, {}, readComputed)),
  };
}

export async function resolveChinaDecisionSignalSnapshot(
  ctx: ServerContext,
  dependencies: ChinaDecisionSignalDependencies = defaultDependencies,
  onUnprovenRead?: () => void,
): Promise<ChinaDecisionSignalSnapshot> {
  const settledValue = <T>(promise: Promise<T>): Promise<T | null> => promise.catch(() => {
    onUnprovenRead?.();
    return null;
  });
  const generatedAt = dependencies.now();
  const [sourceBatch, macro, corridors, nowcast] = await Promise.all([
    settledValue(dependencies.readBatch(
      Object.values(CHINA_DECISION_SIGNAL_SOURCE_KEYS),
      true,
    )),
    settledValue(dependencies.getMacro(ctx)),
    settledValue(dependencies.getCorridors(generatedAt)),
    settledValue(dependencies.getNowcast(ctx)),
  ]);
  return composeChinaDecisionSignals({
    generatedAt,
    macro,
    policy: sourceBatch?.get(CHINA_DECISION_SIGNAL_SOURCE_KEYS.policy) ?? null,
    crossStrait: sourceBatch?.get(CHINA_DECISION_SIGNAL_SOURCE_KEYS.crossStrait) ?? null,
    corporate: sourceBatch?.get(CHINA_DECISION_SIGNAL_SOURCE_KEYS.corporate) ?? null,
    corridors,
    nowcast,
  });
}

/** A stale group, or one with no data except in a quiet market, must be retried, not held. */
function hasDegradedGroup(snapshot: ChinaDecisionSignalSnapshot): boolean {
  return snapshot.groups.some((group) => group.state === 'stale'
    || (group.state === 'unavailable' && group.metadata.unavailableCause !== 'healthy_quiet_window'));
}

function writeInBackground(snapshot: ChinaDecisionSignalSnapshot): void {
  const write = setCachedJson(
    CHINA_DECISION_SIGNALS_RPC_KEY,
    snapshot,
    CHINA_DECISION_SIGNALS_RPC_TTL_SECONDS,
  );
  getUsageScope()?.ctx?.waitUntil(write);
}

/**
 * Composing reads about 2 MB of source snapshots, so a complete answer is kept
 * briefly. `generatedAt` stays the compose time: a cached answer reports its
 * real age. It is stored only when every read is known to have succeeded and no
 * group is degraded.
 */
async function composeAndStore(ctx: ServerContext): Promise<ChinaDecisionSignalSnapshot> {
  let allReadsProven = true;
  const onUnprovenRead = () => { allReadsProven = false; };
  const snapshot = await resolveChinaDecisionSignalSnapshot(
    ctx,
    createTrackedDependencies(onUnprovenRead),
    onUnprovenRead,
  );
  if (allReadsProven && !hasDegradedGroup(snapshot)) writeInBackground(snapshot);
  return snapshot;
}

async function resolveCachedChinaDecisionSignalSnapshot(
  ctx: ServerContext,
): Promise<ChinaDecisionSignalSnapshot> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stored = await Promise.race([
    getCachedJson(CHINA_DECISION_SIGNALS_RPC_KEY),
    new Promise<typeof LOOKUP_STALLED>((resolve) => {
      timer = setTimeout(() => resolve(LOOKUP_STALLED), STORED_ANSWER_LOOKUP_LIMIT_MS);
    }),
  ]);
  clearTimeout(timer);
  // Compose untracked, and so unstored: tracked reads cannot merge the corridor
  // work with the nowcast's, which costs 5 s more when all of Redis stalls.
  if (stored === LOOKUP_STALLED) return resolveChinaDecisionSignalSnapshot(ctx);
  if (isChinaDecisionSignalSnapshot(stored)) return stored;
  // Not shared between callers: a compose that never settles must hold only its
  // own request, and production composes almost never overlap.
  return composeAndStore(ctx);
}

export function projectChinaDecisionSignalWireResponse(
  snapshot: ChinaDecisionSignalSnapshot,
): GetChinaDecisionSignalsResponse {
  return {
    payloadJson: JSON.stringify(snapshot),
    generatedAt: snapshot.generatedAt,
    upstreamUnavailable: snapshot.groups.every((group) => group.state === 'unavailable'),
  };
}

export async function getChinaDecisionSignals(
  ctx: ServerContext,
  _req: GetChinaDecisionSignalsRequest,
): Promise<GetChinaDecisionSignalsResponse> {
  return projectChinaDecisionSignalWireResponse(
    await resolveCachedChinaDecisionSignalSnapshot(ctx),
  );
}
