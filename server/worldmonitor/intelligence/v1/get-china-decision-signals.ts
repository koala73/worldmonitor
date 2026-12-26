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
import { cachedFetchJsonWithMeta, getCachedJsonBatch, setCachedJson } from '../../../_shared/redis';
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

/**
 * `onUnprovenRead` fires for every read that is not known to have succeeded: a
 * failed one, or a corridor or nowcast result that was not already cached. A
 * result computed now may be shared with a caller whose failed reads are
 * invisible here.
 */
function createDefaultDependencies(onUnprovenRead?: () => void): ChinaDecisionSignalDependencies {
  const readBatch: BatchReader = (keys, raw) => getCachedJsonBatch(keys, raw, onUnprovenRead);
  const readComputed = async <T extends object>(
    key: string,
    ttlSeconds: number,
    fetcher: () => Promise<T | null>,
  ) => {
    const cached = (await readBatch([key])).get(key) as T | undefined;
    if (cached != null) return { data: cached, source: 'cache' as const, leader: false };
    onUnprovenRead?.();
    return cachedFetchJsonWithMeta<T>(key, ttlSeconds, fetcher);
  };
  return {
    now: () => new Date().toISOString(),
    readBatch,
    getMacro: (ctx) => getChinaMacroSnapshot(ctx, {}, readBatch),
    getCorridors: (generatedAt) => resolveChinaCorridorSnapshot(
      generatedAt,
      async (...args) => (await readComputed(...args)).data,
      undefined,
      readBatch,
    ),
    getNowcast: async (ctx) => {
      const response = await getChinaActivityNowcast(ctx, {}, readComputed);
      try {
        return JSON.parse(response.payloadJson) as unknown;
      } catch {
        return null;
      }
    },
  };
}

export async function resolveChinaDecisionSignalSnapshot(
  ctx: ServerContext,
  dependencies: ChinaDecisionSignalDependencies = createDefaultDependencies(),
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
async function resolveCachedChinaDecisionSignalSnapshot(
  ctx: ServerContext,
): Promise<ChinaDecisionSignalSnapshot> {
  let allReadsProven = true;
  const onUnprovenRead = () => { allReadsProven = false; };
  const compose = () => resolveChinaDecisionSignalSnapshot(
    ctx,
    createDefaultDependencies(onUnprovenRead),
    onUnprovenRead,
  );
  const { data, source } = await cachedFetchJsonWithMeta<ChinaDecisionSignalSnapshot>(
    CHINA_DECISION_SIGNALS_RPC_KEY,
    CHINA_DECISION_SIGNALS_RPC_TTL_SECONDS,
    compose,
    undefined,
    {
      cacheFailures: false,
      cachePositiveResult: false,
      onPositiveResult: async (snapshot) => {
        if (allReadsProven && !hasDegradedGroup(snapshot)) writeInBackground(snapshot);
      },
    },
  );
  if (data !== null && (source === 'fresh' || isChinaDecisionSignalSnapshot(data))) return data;
  return compose();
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
