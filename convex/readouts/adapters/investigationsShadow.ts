import { internal } from "../../_generated/api";
import type { InvestigationsConvexSnapshot } from "../ledger";
import type { AdapterResult } from "../types";
import {
  AdapterFetchError,
  type FetchLike,
  errorAdapterResult,
  fetchJsonWithPolicy,
  okAdapterResult,
  toAdapterError,
} from "./index";

export const INVESTIGATIONS_INDEX_KEY = "investigations:index:v1";
export const INVESTIGATIONS_SEED_META_KEY = "seed-meta:investigations:index";
const REDIS_UA = "worldmonitor-convex/1.0 (readout-investigations-shadow)";

export interface InvestigationsRedisTelemetry {
  available: boolean;
  shadowMode: boolean | null;
  blindSpotCount: number | null;
  noScoredWithinSla: boolean | null;
  indexNoScoredWithinSla: boolean | null;
  fetchedAt: number | null;
  seedMeta: {
    fetchedAt: number | null;
    recordCount: number | null;
    status: string | null;
    noScoredWithinSla: boolean | null;
  } | null;
  sensorCount: number | null;
  error: string | null;
}

export interface InvestigationsShadowSnapshot {
  convex: InvestigationsConvexSnapshot;
  redis: InvestigationsRedisTelemetry;
}

export interface FetchInvestigationsShadowParams {
  runQuery: (ref: unknown, args: Record<string, unknown>) => Promise<unknown>;
  redisUrl?: string;
  redisToken?: string;
  fetchImpl?: FetchLike;
  budgetMs?: number;
  now?: number;
}

interface UpstashPipelineRow {
  result?: unknown;
  error?: string;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Unwraps the `{ _seed, data }` seed envelope written by `runSeed` (`scripts/_seed-envelope-source.mjs`),
 * falling back to legacy unwrapped payloads when `_seed` is absent.
 */
function unwrapSeedEnvelope(obj: Record<string, unknown> | null): {
  seed: Record<string, unknown> | null;
  payload: Record<string, unknown> | null;
} {
  if (!obj) return { seed: null, payload: null };
  if (isPlainObject(obj._seed) && isPlainObject(obj.data)) {
    return { seed: obj._seed, payload: obj.data };
  }
  return { seed: null, payload: obj };
}

async function fetchInvestigationsRedisTelemetry(opts: {
  redisUrl?: string;
  redisToken?: string;
  fetchImpl?: FetchLike;
  deadlineMs: number;
}): Promise<InvestigationsRedisTelemetry> {
  const redisUrl = opts.redisUrl ?? process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = opts.redisToken ?? process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!redisUrl || !redisToken) {
    return {
      available: false,
      shadowMode: null,
      blindSpotCount: null,
      noScoredWithinSla: null,
      indexNoScoredWithinSla: null,
      fetchedAt: null,
      seedMeta: null,
      sensorCount: null,
      error: "redis credentials missing (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)",
    };
  }

  try {
    const rows = await fetchJsonWithPolicy<UpstashPipelineRow[]>({
      url: `${redisUrl.replace(/\/+$/, "")}/pipeline`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${redisToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([["MGET", INVESTIGATIONS_INDEX_KEY, INVESTIGATIONS_SEED_META_KEY]]),
      label: "redis investigations shadow index",
      fetchImpl: opts.fetchImpl,
      deadlineMs: opts.deadlineMs,
      perRequestTimeoutMs: 10_000,
      userAgent: REDIS_UA,
    });

    if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.error || !Array.isArray(rows[0]?.result)) {
      throw new AdapterFetchError(
        "unexpected_shape",
        rows?.[0]?.error
          ? `redis investigations index error: ${rows[0].error}`
          : "redis investigations index returned unexpected pipeline shape",
        false,
      );
    }

    const [rawIndex, rawMeta] = rows[0].result as [unknown, unknown];
    const { seed: idxSeed, payload: idx } = unwrapSeedEnvelope(parseJsonObject(rawIndex));
    const meta = parseJsonObject(rawMeta);

    const noScoredFromIdx = typeof idx?.noScoredWithinSla === "boolean" ? idx.noScoredWithinSla : null;
    const noScoredFromMeta = typeof meta?.noScoredWithinSla === "boolean" ? meta.noScoredWithinSla : null;
    const noScoredWithinSla =
      noScoredFromIdx === true || noScoredFromMeta === true
        ? true
        : noScoredFromIdx === false || noScoredFromMeta === false
          ? false
          : null;
    const idxFetchedAt =
      typeof idx?.fetchedAt === "number" && Number.isFinite(idx.fetchedAt)
        ? idx.fetchedAt
        : typeof idxSeed?.fetchedAt === "number" && Number.isFinite(idxSeed.fetchedAt)
          ? idxSeed.fetchedAt
          : null;

    return {
      available: idx !== null || meta !== null,
      shadowMode: typeof idx?.shadowMode === "boolean" ? idx.shadowMode : null,
      blindSpotCount: typeof idx?.blindSpotCount === "number" && Number.isFinite(idx.blindSpotCount)
        ? idx.blindSpotCount
        : null,
      noScoredWithinSla,
      indexNoScoredWithinSla: noScoredFromIdx,
      fetchedAt: idxFetchedAt,
      seedMeta: meta
        ? {
            fetchedAt: typeof meta.fetchedAt === "number" && Number.isFinite(meta.fetchedAt) ? meta.fetchedAt : null,
            recordCount: typeof meta.recordCount === "number" && Number.isFinite(meta.recordCount) ? meta.recordCount : null,
            status: typeof meta.status === "string" ? meta.status : null,
            noScoredWithinSla: noScoredFromMeta,
          }
        : null,
      sensorCount: Array.isArray(idx?.sensors) ? idx.sensors.length : null,
      error: null,
    };
  } catch (err) {
    return {
      available: false,
      shadowMode: null,
      blindSpotCount: null,
      noScoredWithinSla: null,
      indexNoScoredWithinSla: null,
      fetchedAt: null,
      seedMeta: null,
      sensorCount: null,
      error: toAdapterError(err, "redis-shadow").message,
    };
  }
}

/**
 * Fetches Living Investigations shadow-mode state from Convex (`investigations`,
 * `investigationSensors`, `investigationTripwires`, `brierCalibrations`) and
 * Upstash Redis (`investigations:index:v1`, `seed-meta:investigations:index`).
 */
export async function fetchInvestigationsShadowSnapshot(
  params: FetchInvestigationsShadowParams,
): Promise<AdapterResult<InvestigationsShadowSnapshot>> {
  const now = params.now ?? Date.now();
  const deadlineMs = Date.now() + (params.budgetMs ?? 18_000);

  try {
    const [convex, redis] = await Promise.all([
      params.runQuery(internal.readouts.ledger.collectInvestigationsShadowSnapshot, { now }) as Promise<InvestigationsConvexSnapshot>,
      fetchInvestigationsRedisTelemetry({
        redisUrl: params.redisUrl,
        redisToken: params.redisToken,
        fetchImpl: params.fetchImpl,
        deadlineMs,
      }),
    ]);

    const notes: string[] = [];
    if (convex.truncated) notes.push("one or more Convex investigations tables hit bounded read cap");
    if (redis.error) notes.push(`Redis shadow index unavailable: ${redis.error}`);
    else if (!redis.available) notes.push("Redis investigations:index:v1 and seed-meta:investigations:index are currently empty");

    const asOfMs = redis.fetchedAt ?? convex.generatedAt;
    return okAdapterResult(
      "convex-table",
      { convex, redis },
      {
        complete: !convex.truncated && redis.error === null,
        partial: convex.truncated || redis.error !== null,
        truncated: convex.truncated,
        notes,
      },
      {
        asOfMs,
        ageMs: Math.max(0, now - asOfMs),
        stale: redis.noScoredWithinSla === true,
      },
    );
  } catch (err) {
    return errorAdapterResult("convex-table", toAdapterError(err, "convex-table"));
  }
}
