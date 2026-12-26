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

function createDefaultDependencies(onReadError?: () => void): ChinaDecisionSignalDependencies {
  // One reader for every input, so the corridor and nowcast lanes still share
  // an in-flight corridor resolution.
  const readBatch: BatchReader = (keys, raw) => getCachedJsonBatch(keys, raw, onReadError);
  return {
    now: () => new Date().toISOString(),
    readBatch,
    getMacro: (ctx) => getChinaMacroSnapshot(ctx, {}, readBatch),
    getCorridors: (generatedAt) =>
      resolveChinaCorridorSnapshot(generatedAt, undefined, undefined, readBatch),
    getNowcast: async (ctx) => {
      const response = await getChinaActivityNowcast(ctx, {}, readBatch, onReadError);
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
  onReadError?: () => void,
): Promise<ChinaDecisionSignalSnapshot> {
  const settledValue = <T>(promise: Promise<T>): Promise<T | null> => promise.catch(() => {
    onReadError?.();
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

/** A group with no data for any reason but a quiet market must be retried, not held. */
function hasFailedGroup(snapshot: ChinaDecisionSignalSnapshot): boolean {
  return snapshot.groups.some((group) => group.state === 'unavailable'
    && group.metadata.unavailableCause !== 'healthy_quiet_window');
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
 * real age. An answer built with a failed read or a failed group is returned
 * but never stored.
 */
async function resolveCachedChinaDecisionSignalSnapshot(
  ctx: ServerContext,
): Promise<ChinaDecisionSignalSnapshot> {
  let readFailed = false;
  const onReadError = () => { readFailed = true; };
  const compose = () => resolveChinaDecisionSignalSnapshot(
    ctx,
    createDefaultDependencies(onReadError),
    onReadError,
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
        if (!readFailed && !hasFailedGroup(snapshot)) writeInBackground(snapshot);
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
