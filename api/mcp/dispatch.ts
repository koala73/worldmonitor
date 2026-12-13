import { countryBriefDirectViewSchema, countryPickerViewSchema, countryRiskDirectViewSchema, normalizeCountryDirectRead } from '../../shared/country-brief-host';
import { buildAttributionRider, mergeAttributionRider } from '../../shared/attribution-rider';
import { ECONOMIC_CALENDAR_KEY } from '../../scripts/shared/economic-calendar-seed.mjs';
import { projectEconomicCalendarSeed } from '../../server/worldmonitor/economic/v1/get-economic-calendar';
import { readExistsFlags, readJsonFromUpstash, readRawJsonFromUpstash, redisPipeline } from '../_upstash-json.js';
// @ts-expect-error — Edge-safe JS envelope mirror.
import { unwrapEnvelope } from '../_seed-envelope.js';
import { CHOKEPOINT_DATASET_FRESHNESS_KEYS, chokepointCacheIdentity, chokepointSourcePolicy, type ChokepointPanelRead } from './_chokepoint-snapshot';
import { newsIntelligenceFreshness, newsIntelligenceReuseUntil, type NewsIntelligencePanelRead } from './_news-intelligence-snapshot';
import { resolveCountryArg, resolveCountryFilter } from './_country-args';
import { validateToolArgs } from './_validate-args';
import { filterNaturalDisastersPanelData, naturalDisastersReuseUntil, type NaturalDisastersPanelRead } from './_natural-disasters-reuse';
import { isAppOwnedRedisKey } from '../_redis-key-ownership.js';
// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../_sentry-edge.js';
import { secondsUntilUtcMidnight } from '../../server/_shared/pro-mcp-token';
import { OPERATOR_KEY_DAILY_CEILINGS, reportHighUsageIfCrossed } from '../../server/_shared/high-usage-alarm';
import { hashKeySync } from '../../server/_shared/usage-identity';
import { readAccountAllowance } from './_account-allowance';
import { applyPerMinuteLimit, getMcpBillingVerificationDenial, runContextPreChecks, wwwAuthHeader } from './auth';
import { markMcpEligibleUserInRedis } from '../_mcp-eligible-user';
import { getClientIp } from '../../server/_shared/client-ip';
import { FeedbackRejectedError, REPORT_ISSUE_TOOL } from './registry/feedback-tools';
import { BillingDenialError, RpcValidationError, ToolBackoffError, UpstreamHttpError } from './billing-denial';
import {
  BothSourcesFailedError,
  ToolFetchError,
  createMcpToolExecutionContext,
  downstreamErrorTags,
} from './downstream';
import { mcpErrorFingerprint } from './error-fingerprint';
import { argBool, argStrList, summarizeData } from './filters';
import { evaluateFreshness } from './freshness';
import { applyJmespath } from './jmespath';
import { admitChokepointPanel, admitConflictPanel, admitCountryPanel, admitDisasterPanel, admitForecastPanel, admitMarketPanel, admitNewsIntelligencePanel, admitNewsPanel, admitPredictionPanel, admitWorldBriefPanel, authorizePanelRead, PANEL_READ_LIMIT, PanelRequestError, type PaidPanelAdmission } from './panel-requests';
import { parseNewsDashboardRequest } from '../../shared/plugin-news-view';
import { forecastTheaterReadSchema } from '../../shared/forecast-theaters';
import { chokepointPanelViewSchema, conflictPanelViewSchema, disasterPanelViewSchema, forecastCaseReadSchema, forecastPanelReadSchema, marketPanelViewSchema, newsIntelligencePanelViewSchema, predictionPanelViewSchema, worldBriefPanelViewSchema, type PanelUsage } from '../../shared/panel-admission';
import { isSharedRestCounter, readDailyAllowance, reserveQuota, resolveDailyLimit, type McpBudget } from './quota';
import { reserveFreeAccountAllowance } from './free-account-allowance';
import { buildMcpStructuredDenial, buildMcpToolResultRefusal, type McpDenial } from './upgrade';
import { hostPolicyForRequest } from './host-policy';
import { pointerOnlyNewsResult } from './chatgpt-news';
import { BILLING_PORTAL_URL } from '../../server/_shared/entitlement-coverage';
import { MCP_UPGRADE_URL, mcpFreeUpgradeUrl } from '../../shared/mcp-attribution';
import {
  API_KEY_CHECKOUT_PLANS,
  checkoutProductIdForPlan,
  MCP_CHECKOUT_PLANS,
  paidAccountOmittedPlanRefusal,
  recommendedPlanFor,
  START_UPGRADE_TOOL,
  startUpgradeCheckout,
  type StartUpgradeResult,
} from './checkout';
import { filterConflictPanelEvents, isOrdinaryMarketDefault, presentConflictEvents, presentDefaultMarketData, projectConflictSourceObservation } from './registry/cache-tools';
import { isQuotaExemptMetadataTool, toolAccess, toolWeight, TOOL_ALIASES, TOOL_REGISTRY } from './registry/index';
import { selectOperation } from './registry/_operation-groups';
import { rpcError, rpcOk, withMcpNoStore } from './rpc';
import { McpSourceUnavailableError } from './source-unavailable';
import { buildSpokenEnvelope, recordStaleFreshnessKeys, spokenLanguageOf } from './spoken';
import { applyDeprecationNotice, buildStructuredContent } from './structured-content';
import {
  principalIdForLog,
  telemetryEnabled,
} from './telemetry';
import { recordToolCall, setUsageDescribeMiss, setUsageRefusal, type McpUsage } from './usage';
import type {
  CacheToolDef,
  ConflictSourceObservation,
  McpAuthContext,
  McpHandlerDeps,
  McpToolExecutionContext,
} from './types';
import { utf8ByteLength } from './utils';
// Currently the only stored-contract violation a post-filter can raise; add to this seam
// rather than widening the catch below if another dataset grows one.
import { isPhysicalDivergenceContractError as isMcpStoredContractError } from '../../server/_shared/physical-divergence-snapshot';

// ---------------------------------------------------------------------------
// Tool execution (cache tools — no _execute)
// ---------------------------------------------------------------------------
type CacheToolValue = {
  conflict_source?: ConflictSourceObservation;
  cached_at: string | null;
  stale: boolean;
  activationUnknown?: true;
  freshnessUnknown?: true;
  unreadable?: string[];
  contentFreshnessPendingUntil?: string;
  locked?: string[];
  upgradeUrl?: string;
  data: Record<string, unknown>;
};

// Exported as a test seam (like `evaluateFreshness`) so the `_postFilter`
// throw/fall-back path can be exercised directly — it can't be triggered
// through the public handler for unexpected programming errors. Country
// validation errors are tested through dispatch and must propagate.
export async function executeTool(
  tool: CacheToolDef,
  params: Record<string, unknown> = {},
  now?: number,
  execution?: McpToolExecutionContext,
): Promise<CacheToolValue> {
  return (await executeCacheTool(tool, params, now, undefined, execution)).value;
}

export async function executeNaturalDisastersPanelRead(params: Record<string, unknown>): Promise<NaturalDisastersPanelRead> {
  const tool = TOOL_REGISTRY.find(tool => tool.name === 'get_natural_disasters')! as CacheToolDef;
  return executeCacheTool(tool, params, undefined, 'natural-disasters');
}

export async function executeNewsIntelligencePanelRead(): Promise<NewsIntelligencePanelRead> {
  const tool = TOOL_REGISTRY.find(tool => tool.name === 'get_news_intelligence')! as CacheToolDef;
  return executeCacheTool(tool, {}, undefined, 'news-intelligence');
}

export async function executeChokepointPanelRead(params: Record<string, unknown>): Promise<ChokepointPanelRead> {
  const tool = TOOL_REGISTRY.find(tool => tool.name === 'get_chokepoint_status')! as CacheToolDef;
  return executeCacheTool(tool, params, undefined, 'chokepoints');
}

type CachePanelDomain = 'natural-disasters' | 'news-intelligence' | 'chokepoints';

// Keeps a key unless only unselected datasets own it (see CacheToolDef._datasetKeys).
function datasetKeyFilter(tool: CacheToolDef, params: Record<string, unknown>): (key: string) => boolean {
  const owners = tool._datasetKeys;
  const selected = argStrList(params.dataset);
  if (!owners || selected.length === 0) return () => true;
  const wanted = new Set(selected.flatMap(dataset => owners[dataset] ?? []));
  const owned = new Set(Object.values(owners).flat());
  return key => !owned.has(key) || wanted.has(key);
}

async function executeCacheTool(
  tool: CacheToolDef,
  params: Record<string, unknown>,
  now?: number,
  panel?: CachePanelDomain,
  execution?: McpToolExecutionContext,
): Promise<{ value: CacheToolValue; reuseUntil: number | null }> {
  // Per-key namespace decision (#7674): most _cacheKeys / freshness keys are
  // written by the Railway seeder fleet and are read raw; the route-owned
  // exceptions (temporal anomalies snapshot + its stamp) ride the deployment
  // prefix so a preview deployment classifies its own producer instead of the
  // production rows.
  //
  // Each read is settled on its own. `readJsonFromUpstash` resolves null for a
  // miss but REJECTS when the request fails (AbortSignal.timeout, network
  // tear), and those two must stay apart: under a bare Promise.all one timed-out
  // key failed the whole tool as a raw TimeoutError (WORLDMONITOR-176/ZM/137),
  // while folding the failure into null would read an unreadable seed-meta as
  // "never seeded" and an unreadable data key as an empty section.
  const historyMode = params.changes_since_days !== undefined;
  // get_displacement_data reads, and is judged stale on, only the selected view's dataset.
  const displacementView = tool.name === 'get_displacement_data';
  const selectedView = params.view === 'movements' || params.view === 'events' || params.view === 'regions' ? params.view : 'annual';
  const viewOfKey = (key: string) => key.includes('displacement:summary') ? 'annual'
    : key.includes('displacement:idmc-idu') ? 'events' : key.includes('displacement:dtm') ? 'regions' : 'movements';
  const movementMode = displacementView && selectedView === 'movements';
  const selectedKeys = displacementView ? tool._cacheKeys.filter(key => viewOfKey(key) === selectedView) : tool._cacheKeys;
  const datasetScoped = datasetKeyFilter(tool, params);
  // A free account never reads a subscription dataset or its seed-meta (#7433
  // exception closed); the withheld sections are named in `locked` below.
  const subscriptionKeys = execution?.freeAccountAllowance === true ? tool._subscriptionCacheKeys : undefined;
  const lockedKeys = subscriptionKeys ? tool._cacheKeys.filter(key => Object.prototype.hasOwnProperty.call(subscriptionKeys, key)) : [];
  const lockedFreshnessKeys = new Set(lockedKeys.map(key => `seed-meta:${key.replace(/:v\d+$/, '')}`));
  const cacheKeys = (tool.name === 'get_sanctions_data'
    ? tool._cacheKeys.filter(key => (key === 'sanctions:changes:v1') === historyMode) : selectedKeys)
    .filter(datasetScoped)
    .filter(key => !lockedKeys.includes(key));
  const reads = cacheKeys.map((key) => {
    const needsEnvelope = panel !== undefined || movementMode || key === ECONOMIC_CALENDAR_KEY;
    const read = needsEnvelope ? readRawJsonFromUpstash : readJsonFromUpstash;
    return settleRead(read(key, 3_000, !isAppOwnedRedisKey(key)));
  });
  const selectedChecks = displacementView ? tool._freshnessChecks.filter(check => viewOfKey(check.key) === selectedView) : tool._freshnessChecks;
  const freshnessChecks = (tool.name === 'get_sanctions_data'
    ? tool._freshnessChecks.filter(check => (check.key === 'seed-meta:sanctions:changes') === historyMode) : selectedChecks)
    .filter(check => datasetScoped(check.key) && !lockedFreshnessKeys.has(check.key));
  const metaReads = freshnessChecks.map((check) => settleRead(readJsonFromUpstash(check.key, 3_000, !isAppOwnedRedisKey(check.key))));
  // #6080 deployment-order grace. Only checks declaring a content contract pay
  // for this read, so it is one extra command on get_chokepoint_status and
  // none at all on every other tool.
  const activationKeys = [...new Set(
    freshnessChecks
      .map((check) => check.contentFreshnessActivationKey)
      .filter((key): key is string => typeof key === 'string' && key !== ''),
  )];
  // EXISTS, not GET — the marker's meaning is presence, and both health
  // surfaces read it that way through the shared `readExistsFlags` helper.
  // Reading it as JSON instead would make MCP disagree with them for any marker
  // value that is not valid JSON, which is the same class of cross-surface
  // divergence #6080 exists to close.
  // redisPipeline never rejects — it returns null on any failure — so this
  // cannot turn a freshness hint into a hard tool-execution failure.
  // Activation markers are seeder-written (`seed-activated:*`) and are read
  // raw in every environment (#7674).
  const activationRead = activationKeys.length > 0
    ? redisPipeline(activationKeys.map((key) => ['EXISTS', key]), 5_000, true)
    : Promise.resolve([]);
  const [dataReads, metaOutcomes, activationResults] = await Promise.all([
    Promise.all(reads),
    Promise.all(metaReads),
    activationRead,
  ]);
  const unwrapped: Array<{ _seed: unknown; data: unknown }> = dataReads.map(r => unwrapEnvelope(r.ok ? r.value : null));
  // An unreadable seed-meta enters evaluateFreshness as null, so `stale` fails
  // closed exactly as for an unreadable activation marker; `freshnessUnknown`
  // is what tells the caller the verdict rests on a read that failed.
  const metas = metaOutcomes.map((r) => (r.ok ? r.value : null));
  let freshnessUnknown = metaOutcomes.some((r) => !r.ok);
  const labels = cacheKeys.map((key) => cacheKeyLabel(tool, key));
  let unreadable = labels.filter((_, i) => !dataReads[i]!.ok);
  // Three-valued on purpose: only a marker we actually read and found ABSENT
  // earns the deployment-order grace. An unreadable marker stays out of the
  // map, so evaluateFreshness evaluates the block and fails closed rather than
  // granting a grace that would never expire.
  const activationStates = readExistsFlags(activationResults, activationKeys);
  // A marker this tool needed could not be read, so `stale` below was computed
  // WITHOUT knowing whether the producer has ever published. Both health
  // surfaces publish exactly this as `activationUnknown` (api/health.js,
  // api/seed-health.js) for a reason api/health.js states outright: otherwise a
  // verdict resting on an unreadable marker is byte-identical to one resting on
  // evidence, and the two need different remediations. MCP alarmed on this but
  // told its CALLER nothing — `stale: true` looked the same whether the marker
  // was unreadable, the producer regressed, or the grace window closed. One
  // boolean drives both the alarm and the wire field so they cannot drift.
  let activationUnknown = activationKeys.length > 0
    && activationStates.size !== activationKeys.length;
  if (activationUnknown) {
    captureSilentError(new Error('mcp activation marker read failed'), {
      tags: { route: 'api/mcp', step: 'activation-marker', tool: tool.name },
      fingerprint: ['api/mcp', 'activation-marker', 'Error'],
    });
  }
  // Sample wall time AFTER the Redis reads, never at function entry. The same
  // rule api/health.js applies via snapshotNow(): a request that begins inside
  // an activation window but finishes after it must not report the grace as
  // still live, or MCP briefly disagrees with the health surfaces at the exact
  // instant the deadline passes. `now` stays injectable as a test seam.
  const evaluatedAt = now ?? Date.now();
  const results = dataReads.map((read, index) => {
    if (!read.ok) return null;
    if (cacheKeys[index] === ECONOMIC_CALENDAR_KEY) return projectEconomicCalendarSeed(read.value, evaluatedAt);
    return panel !== undefined ? unwrapped[index]!.data : read.value;
  });
  const freshnessIndices = freshnessChecks.flatMap((check, index) =>
    movementMode && check.contentFreshnessActivationKey
      && activationStates.get(check.contentFreshnessActivationKey) === false
      && metas[index] == null && results[index] == null && dataReads[index]!.ok
      ? [] : [index]);
  freshnessUnknown = freshnessIndices.some(index => !metaOutcomes[index]!.ok);
  let { cached_at, stale, contentFreshnessPendingUntil } = evaluateFreshness(
    freshnessIndices.map(index => freshnessChecks[index]!),
    freshnessIndices.map(index => metas[index]),
    evaluatedAt,
    activationStates,
  );
  // Per-check verdicts for the spoken narrators (#9722): the bundle verdict
  // above cannot say WHICH key is stale, and a narrator must caveat only the
  // data it reads aloud. Same evaluator, one check at a time.
  const failedFreshnessChecks = (indices: number[]) => indices
    .filter(index => evaluateFreshness([freshnessChecks[index]!], [metas[index]], evaluatedAt, activationStates).stale)
    .map(index => freshnessChecks[index]!.key);
  let staleCheckKeys = failedFreshnessChecks(freshnessIndices);

  if (tool.name === 'get_forecast_predictions') {
    const index = labels.indexOf('predictions');
    if (index < 0 || !dataReads[index]!.ok || results[index] == null) {
      throw new McpSourceUnavailableError('cache_read_failed', [], ['predictions']);
    }
  }

  // F6: if every cache key returned null/undefined AND the tool actually
  // had keys configured, this is a degenerate-empty result (Redis transient
  // / stampede). Throw so dispatchToolsCall reports a normal tool-execution
  // failure; for Pro callers the already-reserved daily slot stays charged
  // because this check runs after the tool has executed.
  //
  // Cache-tools always have at least one key (validated in the registry
  // type). The all-null case is structurally distinguishable from "the
  // upstream returned an empty list" (which is a JSON value, not null).
  if (
    cacheKeys.length > 0 &&
    results.every((v: unknown) => v === null || v === undefined)
  ) {
    // Nothing usable came back. If any of it was a failed read rather than a
    // genuine miss, that is Redis being unreachable, not an empty dataset:
    // report it as the source outage it is (warning level, own error kind).
    if (unreadable.length > 0) {
      throw new McpSourceUnavailableError(
        'cache_read_failed',
        labels.filter((_, i) => dataReads[i]!.ok),
        unreadable,
      );
    }
    throw new Error('cache_all_null');
  }
  if (unreadable.length > 0 || freshnessUnknown) {
    // The call still succeeds with what was readable, so nothing else would
    // record that Redis failed some reads. Warning level: one blip is noise,
    // a brownout escalates by volume under its own fingerprint.
    captureSilentError(new Error('mcp cache read failed'), {
      tags: { route: 'api/mcp', step: 'cache-read', tool: tool.name },
      extra: {
        unreadable,
        freshness_unreadable: freshnessChecks.filter((_, i) => !metaOutcomes[i]!.ok).map((check) => check.key),
      },
      fingerprint: ['api/mcp', 'cache-read', 'Error'],
      level: 'warning',
    });
  }

  let data: Record<string, unknown> = {};
  labels.forEach((label, i) => { data[label] = results[i]; });
  if (tool._project) data = tool._project(data);

  let chokepointPolicy: ReturnType<typeof chokepointSourcePolicy> | undefined;
  if (panel === 'chokepoints') {
    data = filterCacheToolData(tool, data, { limit: 0 });
    const required = chokepointCacheIdentity(params).dataset;
    const indices = labels.flatMap((label, index) => required.includes(label) ? [index] : []);
    const freshness = evaluateFreshness(indices.map(index => freshnessChecks[index]!), indices.map(index => metas[index]), evaluatedAt, activationStates);
    cached_at = freshness.cached_at; stale = freshness.stale; contentFreshnessPendingUntil = freshness.contentFreshnessPendingUntil;
    staleCheckKeys = failedFreshnessChecks(indices);
    freshnessUnknown = indices.some(index => !metaOutcomes[index]!.ok);
    unreadable = indices.filter(index => !dataReads[index]!.ok).map(index => labels[index]!);
    activationUnknown &&= required.includes('_countries');
    chokepointPolicy = chokepointSourcePolicy(data, unwrapped.map(value => value._seed), metas, params, evaluatedAt, activationStates.size === activationKeys.length);
  } else if (tool.name === 'get_chokepoint_status' && argStrList(params.dataset).length > 0) {
    // This tool declares no _datasetKeys (the panel policy reads its six
    // sources by position), so a dataset call still reads and judges every
    // key. `stale` stays the bundle verdict; `cached_at` dates only the
    // returned sections, so a baselines-only read carries the baselines stamp
    // rather than a live seed's.
    const selectedChecks = new Set(chokepointCacheIdentity(params).dataset.map(label => CHOKEPOINT_DATASET_FRESHNESS_KEYS[label]));
    const indices = freshnessChecks.flatMap((check, index) => selectedChecks.has(check.key) ? [index] : []);
    cached_at = evaluateFreshness(indices.map(index => freshnessChecks[index]!), indices.map(index => metas[index]), evaluatedAt, activationStates).cached_at;
  }

  const reuseUntil = panel === 'chokepoints' ? chokepointPolicy!.reuseUntil : panel === 'natural-disasters'
    ? naturalDisastersReuseUntil(data, Object.fromEntries(labels.map((label, index) => [label, unwrapped[index]!._seed])), metas[0], params, evaluatedAt)
    : panel === 'news-intelligence' ? newsIntelligenceReuseUntil(data, unwrapped.map(value => value._seed), metas, evaluatedAt) : null;

  // Optional in-memory post-filter (declared per-tool, mirrors that tool's
  // inputSchema.properties). A filter bug must NEVER break the tool — on throw
  // we fall back to the unfiltered data and report to Sentry, because a
  // narrowing filter failing open is strictly safer than a -32603 to the user.
  //
  // The filter is handed a `structuredClone` of `data`, NOT `data` itself: the
  // helpers (narrowNested, capArrays, mapNested, ...) narrow in place, so a
  // mid-filter throw would otherwise leave `data` partially mutated and the
  // catch below would "fall back" to a half-narrowed object. Cloning keeps the
  // original pristine so the fall-through is genuinely the full payload.
  // Redis output is JSON-safe and the data map is small (tens of KB), so the
  // clone is cheap.
  let result: Record<string, unknown> = data;
  if (panel !== 'news-intelligence' && panel !== 'chokepoints' && tool._postFilter) {
    try {
      result = panel === 'natural-disasters'
        ? filterNaturalDisastersPanelData(structuredClone(data), params)
        : tool._postFilter(structuredClone(data), params, execution);
    } catch (err) {
      // Input validation must reach the caller instead of serving unfiltered data.
      // A stored-contract violation must NOT fall through to `data`: that path serves the
      // raw, unvalidated blob the filter just refused, which is the opposite of failing
      // closed (#6448 — an unknown state "must surface as an error, never silently map to
      // normal"). Let it out so the tool call errors instead.
      if (isMcpStoredContractError(err) || err instanceof RpcValidationError || execution?.panelScope === 'forecasts') throw err;
      // Same minified-frame over-grouping guard as the tool-execution catch
      // below — key on step + tool + error type so a post-filter bug in one
      // tool doesn't merge into the shared api/mcp catch-all (WORLDMONITOR-T8).
      captureSilentError(err, {
        tags: { route: 'api/mcp', step: 'post-filter', tool: tool.name },
        fingerprint: mcpErrorFingerprint('post-filter', tool.name, err),
      });
      result = data;
    }
  }

  // Summary mode (issue #3678) — collapse to counts + samples. Applied AFTER
  // the filter so it composes (`country: "DE", summary: true` → counts/samples
  // for DE). Independent of filter success: a thrown filter still pristine-
  // summarises.
  if (panel !== 'news-intelligence' && panel !== 'chokepoints' && argBool(params.summary)) result = tool._summarize ? tool._summarize(result) : summarizeData(result);

  const intelligenceFreshness = panel === 'news-intelligence' ? newsIntelligenceFreshness(data, unwrapped.map(value => value._seed), metas, evaluatedAt) : undefined;
  const value: CacheToolValue = {
    ...(tool.name === 'get_conflict_events' ? { conflict_source: projectConflictSourceObservation(metas[freshnessChecks.findIndex(check => check.key === 'seed-meta:conflict:ucdp-events')]) } : {}),
    cached_at,
    stale: stale || intelligenceFreshness?.stale === true || chokepointPolicy?.stale === true,
    ...(activationUnknown ? { activationUnknown: true } : {}),
    ...(freshnessUnknown || intelligenceFreshness?.freshnessUnknown || chokepointPolicy?.freshnessUnknown ? { freshnessUnknown: true } : {}),
    ...(unreadable.length > 0 ? { unreadable } : {}),
    ...(contentFreshnessPendingUntil === undefined ? {} : { contentFreshnessPendingUntil }),
    // An inform-only host (ChatGPT) gets the locked list without the plans link.
    ...(lockedKeys.length > 0
      ? {
          locked: lockedKeys.map(key => cacheKeyLabel(tool, key)),
          ...(execution?.informOnly
            ? {}
            : {
                upgradeUrl: execution?.pausedAfterPaymentFailure
                  ? BILLING_PORTAL_URL
                  : execution?.freeAccountAllowance
                    ? mcpFreeUpgradeUrl('locked-cache')
                    : MCP_UPGRADE_URL,
              }),
        }
      : {}),
    data: result,
  };
  recordStaleFreshnessKeys(value, staleCheckKeys);
  return { reuseUntil, value };
}

function filterCacheToolData(tool: CacheToolDef, data: Record<string, unknown>, params: Record<string, unknown>, panel?: CachePanelDomain): Record<string, unknown> {
  if (!tool._postFilter) return data;
  try {
    return panel === 'natural-disasters' ? filterNaturalDisastersPanelData(structuredClone(data), params) : tool._postFilter(structuredClone(data), params);
  } catch (err) {
    if (isMcpStoredContractError(err) || err instanceof RpcValidationError) throw err;
    captureSilentError(err, {
      tags: { route: 'api/mcp', step: 'post-filter', tool: tool.name },
      fingerprint: mcpErrorFingerprint('post-filter', tool.name, err),
    });
    return data;
  }
}

type SettledRead = { ok: true; value: unknown } | { ok: false };

function settleRead(read: Promise<unknown>): Promise<SettledRead> {
  return read.then((value) => ({ ok: true, value }), () => ({ ok: false }));
}

// Walk backward through ':'-delimited segments, skipping non-informative suffixes
// (version tags, bare numbers, internal format names) to produce a readable label.
const NON_LABEL = /^(v\d+|\d+|stale|sebuf)$/;

function cacheKeyLabel(tool: CacheToolDef, key: string): string {
  const parts = key.split(':');
  let label = '';
  for (let idx = parts.length - 1; idx >= 0; idx--) {
    const seg = parts[idx] ?? '';
    if (!NON_LABEL.test(seg)) { label = seg; break; }
  }
  return tool._cacheLabels?.[key] || label || (parts[0] ?? key);
}

/**
 * Structured JSON-RPC denial emitted from the dispatch seam (#6716).
 *
 * One builder for every denial here so the envelope cannot drift per site —
 * the drift that shipped an auth-shaped 401 for a quota state and a 401 with
 * no `WWW-Authenticate`. Callers choose code + status deliberately:
 *   -32001 / 401 — authentication (re-auth may help); MUST pass
 *                  `wwwAuthenticate` so RFC-9728 clients can discover metadata.
 *   -32002 / 403 — terminal entitlement denial (re-auth cannot help).
 *   -32029 / 429 — quota/allowance spent; pass `retryAfter`.
 */
function mcpDenialResponse(
  denial: McpDenial,
  code: number,
  status: number,
  id: unknown,
  corsHeaders: Record<string, string>,
  opts?: { retryAfter?: string; wwwAuthenticate?: string },
): Response {
  const { message, data } = buildMcpStructuredDenial(denial);
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, data } }),
    {
      status,
      headers: withMcpNoStore({
        'Content-Type': 'application/json',
        ...(opts?.retryAfter === undefined ? {} : { 'Retry-After': opts.retryAfter }),
        ...(opts?.wwwAuthenticate === undefined
          ? {}
          : { 'WWW-Authenticate': wwwAuthHeader(opts.wwwAuthenticate) }),
        ...corsHeaders,
      }),
    },
  );
}

/**
 * Reservation backend unreachable. Identical on both metering paths — a single
 * definition so the free branch and the Pro branch cannot answer the same
 * condition differently.
 */
function quotaBackendUnavailableResponse(
  id: unknown,
  corsHeaders: Record<string, string>,
): Response {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Service temporarily unavailable, retry in a moment.' } }),
    { status: 503, headers: withMcpNoStore({ 'Content-Type': 'application/json', 'Retry-After': '5', ...corsHeaders }) },
  );
}

const REGISTERED_TOOL_NAMES: ReadonlySet<string> = new Set(TOOL_REGISTRY.map((tool) => tool.name));

// #8721 phase 7: an error that suggests a bug (an unexpected tool failure) or
// a missing capability (an unknown tool) names the tool that takes a report.
// The handler's exit adds `requestId` beside it (api/mcp/request-id.ts). Known
// states, such as billing denials, rate limits, validation errors, source
// outages and report_issue's own refusals, do not carry it.
const REPORT_GUIDANCE = { reportWith: REPORT_ISSUE_TOOL } as const;
/** Downstream statuses that mean "busy or down", not "broken": no report hint. */
const UPSTREAM_EXPECTED_STATUSES = new Set([429, 502, 503, 504]);

/**
 * Who is calling `report_issue`, from the request and the auth context only
 * (threat model, "Entry paths"). Keyed means a Pro or `wm_` principal that
 * passes the same entitlement pre-check paid tools run, and is not on the
 * free-account allowance (Decision 2). Every other caller, including one whose
 * pre-check fails or is unavailable, reports anonymously: a lapsed key loses
 * the keyed bucket, never the ability to report.
 */
async function resolveFeedbackCaller(
  req: Request,
  context: McpAuthContext,
  deps: McpHandlerDeps,
  resourceMetadataUrl: string,
  corsHeaders: Record<string, string>,
  ctx?: { waitUntil: (p: Promise<unknown>) => void },
): Promise<NonNullable<McpToolExecutionContext['feedbackCaller']>> {
  let principalId: string | undefined;
  if (context.kind === 'pro' || context.kind === 'user_key') {
    // A pre-check that throws (entitlement store unreachable) is "unavailable":
    // the caller reports anonymously rather than failing the report.
    const check = await runContextPreChecks(context, deps, resourceMetadataUrl, corsHeaders, ctx).catch(() => null);
    if (check?.ok && check.freeAccountAllowance !== true) principalId = context.userId;
  }
  return {
    clientIp: getClientIp(req),
    userAgent: req.headers.get('user-agent') ?? '',
    ...(principalId ? { principalId } : {}),
    isKnownTool: (name) => REGISTERED_TOOL_NAMES.has(name),
  };
}

const ELIGIBLE_MARKER_TIMEOUT_MS = 400;

function nextUtcMidnightIso(): string {
  const reset = new Date();
  reset.setUTCHours(24, 0, 0, 0);
  return reset.toISOString();
}

async function markEligibleWithTimeout(
  marker: (userId: string) => Promise<void>,
  userId: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      marker(userId).catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ELIGIBLE_MARKER_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function dispatchToolsCall(
  req: Request,
  context: McpAuthContext,
  deps: McpHandlerDeps,
  body: { id?: unknown; params?: unknown },
  corsHeaders: Record<string, string>,
  ctx?: { waitUntil: (p: Promise<unknown>) => void },
  // Budget resolved by the context pre-check (api/mcp/auth.ts) from the
  // entitlement it already fetched: which counter to charge and its ceiling.
  // Omitted → the dedicated Pro counter at `PRO_DAILY_QUOTA_LIMIT`, so a caller
  // that skips the pre-check inherits the plan default rather than a wider cap.
  budget?: McpBudget,
  // Free-account paid-funnel path (#6716). When set, meters via the idle-gap
  // + call counters instead of reserveQuota.
  freeAccountAllowance?: boolean,
  // Resource-metadata URL for `WWW-Authenticate` on the 401 emitted here.
  // Optional so existing callers keep compiling; omitted → header omitted
  // rather than emitted with a guessed URL.
  resourceMetadataUrl?: string,
  toolBurstPerMinute?: number,
  // The caller's entitlement plan key (#9144), so a denial can name the plan
  // one step up. Omitted → denials carry no checkout hint.
  planKey?: string,
  // The request's wm_api_usage row (#9431). Omitted → only the mcp.toolcall
  // console line is emitted.
  usage?: McpUsage,
  // SEP-1303 (MCP 2025-11-25): report argument validation failures as a tool
  // execution error the model can read and correct, instead of -32602. Only
  // tools/call on 2025-11-25+ opts in; resources/read re-wraps JSON-RPC errors.
  inputErrorsAsToolResults?: boolean,
  // The pre-check read `travelRiskAssessment: true` off the caller's
  // entitlement (#10451). Omitted → tools that require it are refused.
  travelRiskAssessment?: boolean,
  // The free-allowance owner is paused after a failed renewal (#11213).
  // Denials then name the billing portal and carry no checkout hint.
  paymentFailed?: boolean,
): Promise<Response> {
  const id = body.id ?? null;
  // Every argument-validation failure goes through here. Protocol errors (a
  // missing or unknown tool name) keep calling rpcError directly.
  const invalidArguments = (message: string, data?: Record<string, unknown>): Response => inputErrorsAsToolResults
    ? rpcOk(id, {
      content: [{ type: 'text', text: JSON.stringify({ error: message, ...data }) }],
      isError: true,
    }, corsHeaders)
    : rpcError(id, -32602, message, corsHeaders, data);
  // Only a user-bound caller can call start_upgrade, so only they get a
  // checkout hint. The free allowance is upgraded as free even when a lapsed
  // paid row still carries its old plan key — EXCEPT for `user_key` (`wm_`)
  // callers, because `pro_monthly_mcp` has `apiAccess: false` and would lock
  // their `wm_` key out on the next call (matching `_account-allowance.ts`).
  // A paused owner gets none: checkout is blocked until the card is fixed.
  const pausedAfterPaymentFailure = freeAccountAllowance === true && paymentFailed === true;
  const upgradeFrom = pausedAfterPaymentFailure
    ? undefined
    : context.kind === 'pro'
      ? (freeAccountAllowance ? 'free' : planKey)
      : context.kind === 'user_key'
        ? (freeAccountAllowance ? undefined : planKey)
        : undefined;
  const p = body.params as { name?: string; arguments?: Record<string, unknown> } | null;
  const dedicatedPanel = !freeAccountAllowance && budget?.allowance !== 'api'
    && (context.kind === 'pro' || context.kind === 'user_key');
  let deferredBurstPending = toolBurstPerMinute !== undefined && dedicatedPanel && typeof p?.name === 'string' && p.arguments?.panel_request !== undefined
    && p.name !== 'open_country_brief' && p.name !== 'open_news_dashboard' && p.name !== 'get_mcp_allowance';
  const enforceDeferredBurst = async (): Promise<Response | null> => {
    if (!deferredBurstPending || toolBurstPerMinute === undefined) return null;
    deferredBurstPending = false;
    return applyPerMinuteLimit(context, corsHeaders, toolBurstPerMinute, id);
  };
  if (toolBurstPerMinute !== undefined && !deferredBurstPending) {
    // An Enterprise contract member's data calls spend the account's burst,
    // which its REST requests share. The quota-exempt metadata tools fetch no
    // data, so they stay on the per-user limiter (get_mcp_allowance on its
    // protocol bucket).
    const accountBurst = p?.name === 'describe_tool' || p?.name === START_UPGRADE_TOOL ? undefined : budget?.account;
    const limited = await applyPerMinuteLimit(context, corsHeaders, toolBurstPerMinute, id, p?.name === 'get_mcp_allowance' ? { kind: 'protocol' } : undefined, accountBurst);
    if (limited) return limited;
  }
  if (!p || typeof p.name !== 'string') {
    return rpcError(id, -32602, 'Invalid params: missing tool name', corsHeaders);
  }
  const { hiddenTools, informOnly, chatGpt } = hostPolicyForRequest(req, body, context);
  const markEligibleIfCheckoutOffered = async (): Promise<void> => {
    if (informOnly || !freeAccountAllowance || pausedAfterPaymentFailure) return;
    if (context.kind !== 'pro') return;
    const marker = deps.markMcpEligibleUser ?? markMcpEligibleUserInRedis;
    await markEligibleWithTimeout(marker, context.userId);
  };
  const emitToolRefusal = async (
    denial: McpDenial,
    legacyCode: number,
    legacyStatus: number,
    opts?: { retryAfter?: string; resetsAt?: string; retryAfterSeconds?: number; surface?: string },
  ): Promise<Response> => {
    // A free account on a `wm_` key is told to buy an API plan: Pro would
    // leave the key refused (apiAccess: false), as start_upgrade's default says.
    if (context.kind === 'user_key' && freeAccountAllowance && !pausedAfterPaymentFailure
      && (denial.reason === 'allowance-exhausted' || denial.reason === 'upgrade-required')
      && !('paymentFailed' in denial)) {
      denial = { ...denial, apiKey: true };
    }
    await markEligibleIfCheckoutOffered();
    const builtDenial = buildMcpStructuredDenial(denial);
    const offerPlan = informOnly
      ? null
      : ('recommendedPlan' in builtDenial.data && typeof builtDenial.data.recommendedPlan === 'string'
        ? builtDenial.data.recommendedPlan
        : null);
    setUsageRefusal(usage, {
      denialReason: denial.reason,
      offerPlan,
      ...(inputErrorsAsToolResults ? { phase: 'refusal' } : {}),
    });
    if (inputErrorsAsToolResults) {
      if (usage) usage.noReplay = true;
      return rpcOk(
        id,
        buildMcpToolResultRefusal(denial, {
          informOnly,
          resetsAt: opts?.resetsAt,
          retryAfterSeconds: opts?.retryAfterSeconds,
          surface: opts?.surface,
        }),
        corsHeaders,
      );
    }
    return mcpDenialResponse(
      denial,
      legacyCode,
      legacyStatus,
      id,
      corsHeaders,
      opts?.retryAfter === undefined ? undefined : { retryAfter: opts.retryAfter },
    );
  };
  const operation = selectOperation(p.name, p.arguments, TOOL_REGISTRY);
  if ('error' in operation) {
    const limited = await enforceDeferredBurst();
    if (limited) return limited;
    return invalidArguments('Invalid params', { violations: [{ field: operation.field, description: operation.error }] });
  }
  const resolved = hiddenTools?.has(p.name) || hiddenTools?.has(operation.name)
    ? { kind: 'unknown' as const }
    : TOOL_ALIASES.resolve(operation.name, operation.args);
  if (resolved.kind === 'unknown') {
    const limited = await enforceDeferredBurst();
    if (limited) return limited;
    // Cap the echoed tool name — same reflection-amplification class as the
    // handler.ts method echo (see a2a.ts Greptile #4824 precedent).
    return rpcError(id, -32602, `Unknown tool: ${p.name.slice(0, 100)}`, corsHeaders, { ...REPORT_GUIDANCE });
  }
  if (resolved.kind === 'invalid') {
    const limited = await enforceDeferredBurst();
    if (limited) return limited;
    return invalidArguments('Invalid params', { violations: resolved.violations });
  }
  const tool = resolved.tool;
  const notice = resolved.kind === 'alias' ? resolved.notice : null;
  const aliasArguments = resolved.kind === 'alias' ? resolved.arguments : undefined;
  const aliasArgumentsShape = resolved.kind === 'alias' ? resolved.argumentsShape : undefined;
  const telemetryTool = resolved.kind === 'alias' ? p.name : tool.name;

  // U7 fail-closed guard (defence in depth). A `free` principal is minted in
  // exactly one place — the handler's free-tier branch, after matching this
  // same `_freeTier` flag — but a free context reaching any other tool would be
  // an unauthenticated, unquota'd read of gated data. Re-checking here means
  // the promotion and the authorisation are not the same line of code, so a
  // future edit to the handler's matching cannot silently widen what a free
  // caller can reach.
  if (context.kind === 'free' && tool._freeTier !== true) {
    return mcpDenialResponse({ reason: 'no-account' }, -32001, 401, id, corsHeaders, {
      // Every 401 on this surface carries WWW-Authenticate — docs/mcp-error-catalog.mdx
      // states it as an invariant, and RFC-9728 clients discover the OAuth resource
      // metadata through it. `resourceMetadataUrl` is optional only because the
      // resources/read seam predates this parameter; when absent the header is
      // omitted rather than emitted with a wrong URL.
      wwwAuthenticate: resourceMetadataUrl,
    });
  }

  if (tool.name === 'get_mcp_allowance') {
    if (context.kind !== 'pro' && context.kind !== 'user_key') {
      return rpcError(id, -32002, 'Account allowance status requires a user-bound credential.', corsHeaders);
    }
    if (Object.keys(p.arguments ?? {}).some(key => key !== 'jmespath')
      || (p.arguments?.jmespath !== undefined && typeof p.arguments.jmespath !== 'string')) {
      return invalidArguments('Allowance status accepts only the optional jmespath projection.');
    }
  }

  // #9144: quota-exempt like get_mcp_allowance, so it runs here, before any
  // meter. Every refusal returns before the tool executes; only a created
  // session reaches the normal result path.
  let startUpgradeResult: StartUpgradeResult | undefined;
  if (tool.name === START_UPGRADE_TOOL) {
    if (context.kind !== 'pro' && context.kind !== 'user_key') {
      return rpcError(id, -32002, 'Starting an upgrade requires a user-bound credential.', corsHeaders);
    }
    // No jmespath: the session (and a checkout admission) is spent before the
    // projection would run, so a narrowing or broken expression would lose the
    // only copy of checkoutUrl. The result is three small fields anyway.
    const upgradeArgs = p.arguments ?? {};
    if (Object.keys(upgradeArgs).some(key => key !== 'plan')) {
      return invalidArguments('start_upgrade accepts only plan; it takes no jmespath projection.');
    }
    let plan: string;
    if (upgradeArgs.plan === undefined) {
      if (pausedAfterPaymentFailure) {
        return emitToolRefusal({ reason: 'payment-failed' }, -32002, 403);
      }
      if (!freeAccountAllowance) {
        setUsageRefusal(usage, { denialReason: 'already-subscribed', offerPlan: null, phase: 'refusal' });
        return paidAccountOmittedPlanRefusal(planKey, id, corsHeaders);
      }
      // Free `wm_` API-key callers need an API-access plan (pro_monthly_mcp has
      // apiAccess: false and would lock their key out on the next request).
      plan = context.kind === 'user_key'
        ? 'api_starter'
        : (recommendedPlanFor(upgradeFrom) ?? '');
    } else {
      plan = typeof upgradeArgs.plan === 'string' ? upgradeArgs.plan : '';
    }
    // A `wm_` key works only on an API-tier plan; every Pro plan (MCP price
    // included) has apiAccess: false and would lock the key out after payment.
    const allowedPlans = context.kind === 'user_key' ? API_KEY_CHECKOUT_PLANS : MCP_CHECKOUT_PLANS;
    if (context.kind === 'user_key' && MCP_CHECKOUT_PLANS.includes(plan) && !API_KEY_CHECKOUT_PLANS.includes(plan)) {
      return invalidArguments(
        `Plan "${plan}" does not include wm_ API key access. Pass an API plan such as api_starter (listed in ${inputErrorsAsToolResults ? 'plans' : 'data.plans'}), or connect via OAuth to use Pro or the MCP Pro rate.`,
        { plans: allowedPlans },
      );
    }
    const productId = checkoutProductIdForPlan(plan);
    if (!productId) {
      return invalidArguments(
        // The tool-result payload is flat; the -32602 error nests it under data.
        `Unknown plan. Pass one of the self-serve plans listed in ${inputErrorsAsToolResults ? 'plans' : 'data.plans'}.`,
        { plans: allowedPlans },
      );
    }
    await markEligibleIfCheckoutOffered();
    const upgrade = await startUpgradeCheckout(deps.createCheckout, context.userId, plan, productId, id, corsHeaders, ctx, {
      previewSwitch: deps.previewApiStarterSwitch,
      callerPlanKey: planKey,
      onRefusal: (reason) => {
        setUsageRefusal(usage, {
          denialReason: reason,
          offerPlan: null,
          ...(reason === 'checkout-rate-limited' ? {} : { phase: 'refusal' }),
        });
      },
    });
    if (upgrade instanceof Response) return upgrade;
    startUpgradeResult = upgrade;
  }

  // Credentialed INCR-first reservation. Both cache-only AND RPC tools count
  // toward the caller's daily cap — EXCEPT free-tier tools and `describe_tool`
  // (v1.5.0). The latter is metadata-only and is actively encouraged by
  // SERVER_INSTRUCTIONS
  // when the compressed tools/list entry is ambiguous. Charging quota for
  // schema lookups would (a) discourage the LLM from using it, defeating
  // the v1.5.0 compression's UX hedge, and (b) lock out Pro users at the
  // daily cap from even seeing tool definitions. Exempt by name; rate-
  // limiter (60/min) still applies as the abuse guard.
  const isMetadataTool = isQuotaExemptMetadataTool(tool);

  // The free-account allowance covers only eligible cache-backed tools.
  // Explicit subscription tools (including sanctions cache reads) use the
  // same classifier as the advertised catalog and are denied before metering.
  // A tool with `_execute` fans out to server/gateway.ts, which runs its own
  // checkProMcpAccess re-check that this feature deliberately does not relax
  // (see api/mcp/types.ts's `freeAccountAllowance` note). Admitting one would
  // charge a free slot and then hand the caller a gateway 401 — burning the
  // day's allowance on errors it can never convert into data. Refuse BEFORE the
  // reservation so no slot is spent.
  //
  // Metadata and free-tier tools are exempt for the same reason they are exempt
  // from metering below: `describe_tool` has an `_execute`, but it is a purely
  // local registry read that never reaches the gateway, and it is the tool an
  // agent needs most while deciding what it may call.
  //
  // A plan-feature tool (#10451) is refused first, so a free account is told
  // which plans include it rather than the generic Pro copy below.
  if (tool._planFeature === 'travelRiskAssessment' && context.kind !== 'env_key' && travelRiskAssessment !== true) {
    const limited = await enforceDeferredBurst();
    if (limited) return limited;
    if (pausedAfterPaymentFailure) return emitToolRefusal({ reason: 'payment-failed' }, -32002, 403);
    return emitToolRefusal({ reason: 'upgrade-required', planFeature: tool._planFeature, upgradeFrom }, -32002, 403);
  }
  if (freeAccountAllowance && toolAccess(tool) === 'subscription') {
    return emitToolRefusal(
      pausedAfterPaymentFailure ? { reason: 'payment-failed' } : { reason: 'upgrade-required', upgradeFrom },
      -32002,
      403,
      { surface: tool._uiResourceUri ? 'widget' : 'refusal' },
    );
  }
  if (tool._requiresWriteScope === true) {
    const limited = await enforceDeferredBurst();
    if (limited) return limited;
    if (context.kind === 'env_key') {
      return rpcError(
        id,
        -32002,
        'Write tools require a user-bound Pro credential with mcp:write scope; operator API keys cannot mutate account state.',
        corsHeaders,
        { code: 'WRITE_SCOPE_REQUIRED' },
        403,
      );
    }
    if (context.kind === 'free' || freeAccountAllowance) {
      return emitToolRefusal(
        pausedAfterPaymentFailure ? { reason: 'payment-failed' } : { reason: 'upgrade-required', upgradeFrom },
        -32002,
        403,
      );
    }
    const hasWriteScope = typeof context.scope === 'string'
      && context.scope.trim().split(/\s+/).includes('mcp:write');
    // OAuth Pro tokens and all OAuth-issued user_key bearers (which never set
    // context.apiKey, including legacy pre-scope Redis records) MUST carry
    // mcp:write. Only direct X-WorldMonitor-Key header user keys set
    // context.apiKey and are inherently user-bound.
    const needsExplicitScope = context.kind === 'pro' || !context.apiKey || context.scope !== undefined;
    if (needsExplicitScope && !hasWriteScope) {
      return rpcError(
        id,
        -32002,
        'Insufficient OAuth scope: mcp:write is required for this write tool.',
        corsHeaders,
        { code: 'INSUFFICIENT_SCOPE', required_scope: 'mcp:write' },
        403,
      );
    }
  }

  // Panel allocation can also spend quota, so reject caller-input errors
  // before entering either the panel or standalone reservation path.
  try {
    // Legacy-shaped alias arguments only pass the target's refinements; every
    // other call, including a target-shaped alias, meets the full input schema.
    if (aliasArguments && aliasArgumentsShape === 'legacy') {
      tool._validateArgs?.(aliasArguments);
      // A legacy-shaped alias skips the schema walk, which is where an
      // unsupported `response_mode` is otherwise refused (#9722).
      if (p.arguments?.response_mode !== undefined && !tool._spoken) {
        throw new RpcValidationError(tool.name, [{ field: 'response_mode', description: 'This tool has no spoken mode. Only tools that list response_mode in their input schema accept it.' }]);
      }
      if (p.arguments?.spoken_language !== undefined) {
        if (!tool._spoken) {
          throw new RpcValidationError(tool.name, [{ field: 'spoken_language', description: 'This tool has no spoken mode. Only tools that list response_mode in their input schema accept spoken_language.' }]);
        }
        if (p.arguments.response_mode !== 'spoken') {
          throw new RpcValidationError(tool.name, [{ field: 'spoken_language', description: 'Applies only with response_mode "spoken". Add response_mode: "spoken", or omit spoken_language.' }]);
        }
      }
    } else validateToolArgs(tool, aliasArguments ?? (operation.args === undefined ? {} : operation.args));
  } catch (error) {
    if (!(error instanceof RpcValidationError)) throw error;
    const limited = await enforceDeferredBurst();
    if (limited) return limited;
    return invalidArguments('Invalid params', { violations: error.violations });
  }

  let panelRequest: PaidPanelAdmission | undefined;
  let panelUsage: PanelUsage | undefined;
  let freeAccountUsage: {
    used: number;
    limit: number;
    remaining: number;
    resetsAt: string;
    unit: 'calls';
    windowsUsed: number;
    windowsLimit: number;
    windowsRemaining: number;
  } | undefined;
  let panelRead: Awaited<ReturnType<typeof authorizePanelRead>> | undefined;
  const suppliedPanel = p.arguments?.panel_request;
  // `response_mode` (#9722) only shapes the response after execution, like
  // `jmespath`, so neither the tool, the panel admission schemas nor the panel
  // read scope ever see it. Validated above against the tool's narrator.
  // `spoken_language` picks the sentence wording and is stripped the same way.
  const spokenRequested = p.arguments?.response_mode === 'spoken';
  const spokenLanguage = spokenLanguageOf(p.arguments?.spoken_language);
  const callArguments = Object.fromEntries(Object.entries(operation.args ?? {}).filter(([key]) => key !== 'panel_request' && key !== 'response_mode' && key !== 'spoken_language'));
  let sourceArguments = callArguments;
  // An open with no country shows the view's country picker: nothing is admitted or charged.
  const countryPickerOpen = tool.name === 'open_country_brief' && suppliedPanel === undefined
    && countryPickerViewSchema.safeParse(Object.fromEntries(Object.entries(callArguments).filter(([key]) => key !== 'jmespath'))).success;
  // Callers without a dedicated panel allowance (API allowances, operator keys)
  // cannot hold a forecast panel_request; they read original evidence at the
  // tool's own weight instead. Free accounts and keyless callers never reach here.
  const forecastReader = tool.name === 'get_forecast_case' || tool.name === 'get_forecast_theaters';
  const perToolForecastRead = !dedicatedPanel && suppliedPanel === undefined && forecastReader;
  // jmespath only shapes the response after execution (and after any panel save),
  // so the strict reader contracts and the panel read scope must not see it.
  const forecastReaderArguments = forecastReader ? Object.fromEntries(Object.entries(callArguments).filter(([key]) => key !== 'jmespath')) : callArguments;
  // A new panel allocation charges the same daily counter as a standalone call
  // but skips that call's reservation below, so check the Enterprise alarm for
  // it too, including when the request fails after the allocation was charged.
  // A reused allocation charged nothing.
  const reportPanelAllocation = () => {
    if (panelRequest && !panelRequest.reused && budget?.enterprisePlan
      && (context.kind === 'pro' || context.kind === 'user_key')) {
      reportHighUsageIfCrossed({
        meter: 'mcp',
        credential: 'enterprise-plan',
        principal: context.userId,
        newCount: panelRequest.usage.used,
        ceiling: resolveDailyLimit(budget.limit) ?? 0,
        ctx,
      });
    }
  };
  try {
    if (tool.name === 'get_country_brief' || tool.name === 'get_country_risk') {
      if (!dedicatedPanel && ('refresh' in callArguments || 'request_id' in callArguments)) throw new PanelRequestError('Country refresh controls require a paid panel allowance.', 'invalid');
      if (dedicatedPanel) {
        const { summary: _summary, jmespath: _projection, ...view } = callArguments;
        const parsed = (tool.name === 'get_country_brief' ? countryBriefDirectViewSchema : countryRiskDirectViewSchema).safeParse(view);
        if (!parsed.success) throw new PanelRequestError('Supply valid country arguments and a request_id for refresh.', 'invalid');
        const { refresh, request_id, ...filters } = parsed.data;
        const normalized = normalizeCountryDirectRead(tool.name, filters, resolveCountryArg);
        if (!normalized) throw new PanelRequestError('Supply a recognized country and analysis.', 'invalid');
        sourceArguments = normalized;
        if (suppliedPanel !== undefined && refresh) throw new PanelRequestError('Refresh the country without a reader token.', 'invalid');
        if (suppliedPanel === undefined) {
          panelRequest = await admitCountryPanel(context, budget, deps.redisPipeline, { country_code: normalized.country_code, refresh, ...(request_id ? { request_id } : {}) });
          panelUsage = panelRequest.usage;
          panelRead = await authorizePanelRead(context, deps.redisPipeline, tool.name, normalized, panelRequest.token);
        }
      }
    }
    if (tool.name === 'get_world_brief') {
      if (!dedicatedPanel && ('refresh' in callArguments || 'request_id' in callArguments)) throw new PanelRequestError('World Brief refresh controls require a paid panel allowance.', 'invalid');
      if (dedicatedPanel) {
        const { summary: _summary, jmespath: _projection, ...view } = callArguments;
        const parsed = worldBriefPanelViewSchema.safeParse(view);
        if (!parsed.success) throw new PanelRequestError('Supply valid World Brief arguments and a request_id for refresh.', 'invalid');
        const { refresh, request_id: _requestId, ...filters } = parsed.data;
        sourceArguments = filters;
        if (suppliedPanel !== undefined && refresh) throw new PanelRequestError('Refresh the World Brief without a reader token.', 'invalid');
        if (suppliedPanel === undefined) {
          panelRequest = await admitWorldBriefPanel(context, budget, deps.redisPipeline, parsed.data);
          panelUsage = panelRequest.usage;
          panelRead = await authorizePanelRead(context, deps.redisPipeline, tool.name, filters, panelRequest.token);
        }
      }
    }
    if (tool.name === 'get_chokepoint_status') {
      if (!dedicatedPanel && ('refresh' in callArguments || 'request_id' in callArguments)) throw new PanelRequestError('Chokepoint refresh controls require a paid panel allowance.', 'invalid');
      if (dedicatedPanel) {
        const { summary: _summary, jmespath: _projection, ...view } = callArguments;
        const parsed = chokepointPanelViewSchema.safeParse(view);
        if (!parsed.success) throw new PanelRequestError('Supply valid chokepoint filters and a request_id for refresh.', 'invalid');
        const { refresh, request_id: _requestId, ...filters } = parsed.data;
        sourceArguments = filters;
        if (suppliedPanel !== undefined && refresh) throw new PanelRequestError('Refresh chokepoints without a reader token.', 'invalid');
        if (suppliedPanel === undefined) {
          panelRequest = await admitChokepointPanel(context, budget, deps.redisPipeline, parsed.data);
          panelUsage = panelRequest.usage;
          panelRead = await authorizePanelRead(context, deps.redisPipeline, tool.name, filters, panelRequest.token);
        }
      }
    }
    if (tool.name === 'get_news_intelligence') {
      if (!dedicatedPanel && ('refresh' in callArguments || 'request_id' in callArguments)) throw new PanelRequestError('News intelligence refresh controls require a paid panel allowance.', 'invalid');
      if (dedicatedPanel) {
        const { summary: _summary, jmespath: _projection, ...view } = callArguments;
        const parsed = newsIntelligencePanelViewSchema.safeParse(view);
        if (!parsed.success) throw new PanelRequestError('Supply valid news intelligence filters and a request_id for refresh.', 'invalid');
        const { refresh, request_id: _requestId, ...filters } = parsed.data;
        try { resolveCountryFilter(filters.country, 'country'); } catch { throw new PanelRequestError('Supply a recognized country filter.', 'invalid'); }
        sourceArguments = filters;
        if (suppliedPanel !== undefined && refresh) throw new PanelRequestError('Refresh news intelligence without a reader token.', 'invalid');
        if (suppliedPanel === undefined) {
          panelRequest = await admitNewsIntelligencePanel(context, budget, deps.redisPipeline, parsed.data);
          panelUsage = panelRequest.usage;
          panelRead = await authorizePanelRead(context, deps.redisPipeline, tool.name, filters, panelRequest.token);
        }
      }
    }
    if (tool.name === 'get_natural_disasters') {
      if (!dedicatedPanel && ('refresh' in callArguments || 'request_id' in callArguments)) throw new PanelRequestError('Disaster refresh controls require a paid panel allowance.', 'invalid');
      if (dedicatedPanel) {
        const { summary: _summary, jmespath: _projection, ...view } = callArguments;
        const parsed = disasterPanelViewSchema.safeParse(view);
        if (!parsed.success) throw new PanelRequestError('Supply valid disaster filters and a request_id for refresh.', 'invalid');
        const { refresh, request_id: _requestId, ...filters } = parsed.data;
        sourceArguments = suppliedPanel === undefined ? filters : Object.fromEntries(Object.entries(view).filter(([key]) => key !== 'refresh' && key !== 'request_id'));
        if (suppliedPanel !== undefined && refresh) throw new PanelRequestError('Refresh the disaster panel without a reader token.', 'invalid');
        if (suppliedPanel === undefined) {
          panelRequest = await admitDisasterPanel(context, budget, deps.redisPipeline, parsed.data);
          panelUsage = panelRequest.usage;
          panelRead = await authorizePanelRead(context, deps.redisPipeline, tool.name, filters, panelRequest.token);
        }
      }
    }
    if (tool.name === 'get_conflict_events') {
      if (!dedicatedPanel && ('refresh' in callArguments || 'request_id' in callArguments)) throw new PanelRequestError('Conflict refresh controls require a paid panel allowance.', 'invalid');
      if (dedicatedPanel) {
        const { summary: _summary, jmespath: _projection, ...view } = callArguments;
        const parsed = conflictPanelViewSchema.safeParse(view);
        if (!parsed.success) throw new PanelRequestError('Supply valid conflict filters and a request_id for refresh.', 'invalid');
        const { refresh, request_id: _requestId, ...filters } = parsed.data;
        sourceArguments = filters;
        if (suppliedPanel !== undefined && refresh) throw new PanelRequestError('Refresh the conflict panel without a reader token.', 'invalid');
        if (suppliedPanel === undefined) {
          panelRequest = await admitConflictPanel(context, budget, deps.redisPipeline, parsed.data);
          panelUsage = panelRequest.usage;
          panelRead = await authorizePanelRead(context, deps.redisPipeline, tool.name, filters, panelRequest.token);
        }
      }
    }
    if (tool.name === 'get_prediction_markets') {
      if (!dedicatedPanel && ('refresh' in callArguments || 'request_id' in callArguments)) throw new PanelRequestError('Prediction refresh controls require a paid panel allowance.', 'invalid');
      if (dedicatedPanel) {
        const { summary: _summary, jmespath: _projection, ...view } = callArguments;
        const parsed = predictionPanelViewSchema.safeParse(view);
        if (!parsed.success) throw new PanelRequestError('Supply valid prediction filters and a request_id for refresh.', 'invalid');
        const { refresh, request_id: _requestId, ...filters } = parsed.data;
        sourceArguments = filters;
        if (suppliedPanel !== undefined && refresh) throw new PanelRequestError('Refresh the prediction panel without a reader token.', 'invalid');
        if (suppliedPanel === undefined) {
          panelRequest = await admitPredictionPanel(context, budget, deps.redisPipeline, parsed.data);
          panelUsage = panelRequest.usage;
          panelRead = await authorizePanelRead(context, deps.redisPipeline, tool.name, filters, panelRequest.token);
        }
      }
    }
    if (tool.name === 'get_market_data') {
      const { summary: _summary, jmespath: _projection, ...view } = callArguments;
      const parsed = marketPanelViewSchema.safeParse(view);
      if (!parsed.success) throw new PanelRequestError('Supply valid curated market filters and a request_id for refresh.', 'invalid');
      const { refresh, request_id: _requestId, ...filters } = parsed.data;
      sourceArguments = filters;
      if (suppliedPanel !== undefined && refresh) throw new PanelRequestError('Refresh the market panel without a reader token.', 'invalid');
      if (dedicatedPanel && suppliedPanel === undefined) {
        panelRequest = await admitMarketPanel(context, budget, deps.redisPipeline, parsed.data);
        panelUsage = panelRequest.usage;
        panelRead = await authorizePanelRead(context, deps.redisPipeline, tool.name, filters, panelRequest.token);
      }
    }
    if (perToolForecastRead) {
      const schema = tool.name === 'get_forecast_case' ? forecastCaseReadSchema : forecastTheaterReadSchema;
      if (!schema.safeParse(forecastReaderArguments).success) throw new PanelRequestError(tool.name === 'get_forecast_case' ? 'Provide an exact forecast_id and generated_at.' : 'Forecast theaters take no arguments.', 'invalid');
    } else if ((tool.name === 'get_forecast_case' || tool.name === 'get_forecast_theaters') && suppliedPanel === undefined) throw new PanelRequestError('Open a forecast panel before reading original evidence.', 'invalid');
    if (dedicatedPanel && tool.name === 'get_forecast_predictions' && suppliedPanel === undefined) {
      const admissionArgs = Object.fromEntries(Object.entries(callArguments).filter(([key]) => key !== 'jmespath' && key !== 'summary'));
      panelRequest = await admitForecastPanel(context, budget, deps.redisPipeline, admissionArgs);
      panelUsage = panelRequest.usage;
      const readArgs = forecastPanelReadSchema.parse(Object.fromEntries(Object.entries(admissionArgs).filter(([key]) => key !== 'refresh' && key !== 'request_id')));
      panelRead = await authorizePanelRead(context, deps.redisPipeline, tool.name, readArgs, panelRequest.token);
    } else if (dedicatedPanel && tool.name === 'open_country_brief' && !countryPickerOpen) {
      panelRequest = await admitCountryPanel(context, budget, deps.redisPipeline, Object.fromEntries(Object.entries(callArguments).filter(([key]) => key !== 'jmespath')));
    } else if (dedicatedPanel && tool.name === 'open_news_dashboard') {
      if (suppliedPanel !== undefined) throw new PanelRequestError('Open or refresh the dashboard without a reader token.', 'invalid');
      panelRequest = await admitNewsPanel(context, budget, deps.redisPipeline, callArguments);
      panelRead = await authorizePanelRead(context, deps.redisPipeline, tool.name, {}, panelRequest.token);
    } else if (suppliedPanel !== undefined) {
      if (!dedicatedPanel || budget?.limit === 0) throw new PanelRequestError('This allowance does not support panel requests.', 'invalid');
      panelRead = await authorizePanelRead(context, deps.redisPipeline, tool.name,
        tool.name === 'get_forecast_predictions' ? callArguments
          : forecastReader ? forecastReaderArguments
          : Object.fromEntries(Object.entries(sourceArguments).filter(([key]) => key !== 'jmespath')), suppliedPanel);
    }
    if (tool.name === 'get_country_brief_section' && callArguments.section === 'signalsRaw'
      && (!dedicatedPanel || !panelRead || !/^[A-Z]{2}$/.test(panelRead.panel))) {
      throw new PanelRequestError('Raw Signals require a verified paid country panel read.', 'invalid');
    }
    if (deferredBurstPending && panelRead) {
      deferredBurstPending = false;
      const limited = await applyPerMinuteLimit(context, corsHeaders, PANEL_READ_LIMIT, id, { kind: 'panel', key: panelRead.rateLimitKey });
      if (limited) return limited;
    }
    await panelRead?.reserveUncachedRead();
    if ((tool.name === 'get_country_brief' || tool.name === 'get_country_risk' || tool.name === 'get_world_brief' || tool.name === 'get_market_data' || tool.name === 'get_prediction_markets' || tool.name === 'get_conflict_events' || tool.name === 'get_natural_disasters' || tool.name === 'get_news_intelligence' || tool.name === 'get_chokepoint_status') && suppliedPanel !== undefined && panelRead
      && (context.kind === 'pro' || context.kind === 'user_key')) {
      const allowance = await readDailyAllowance(context.userId, deps.redisPipeline, budget);
      if (allowance && allowance.used > 0) panelUsage = { ...allowance, unit: 'requests' };
    }
  } catch (error) {
    reportPanelAllocation();
    if (!(error instanceof PanelRequestError)) throw error;
    if (!panelRead) {
      const limited = await enforceDeferredBurst();
      if (limited) return limited;
    }
    if (error.code === 'quota') {
      setUsageRefusal(usage, {
        denialReason: 'quota-exceeded',
        offerPlan: informOnly ? null : (recommendedPlanFor(upgradeFrom) ?? null),
      });
      return mcpDenialResponse({ reason: 'quota-exceeded', limit: error.limit ?? 0, sharedWithRestApi: false, upgradeFrom }, -32029, 429, id, corsHeaders, { retryAfter: String(secondsUntilUtcMidnight()) });
    }
    if (error.code === 'backend') return quotaBackendUnavailableResponse(id, corsHeaders);
    // Only `reads` carries retryAfter; `invalid` is a panel argument rejection.
    if (error.code === 'invalid') return invalidArguments(error.message);
    return rpcError(id, -32029, error.message, { ...corsHeaders, ...(error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : {}) }, undefined, 429);
  }
  reportPanelAllocation();

  // user_key (#4859) consumes the same per-user daily budget as pro: cache
  // tools read Upstash directly (no downstream gateway metering), so an
  // unquota'd user_key would be an unmetered data loophole bounded only by
  // the 60/min limiter. Both credential classes resolve their budget through
  // the same `resolveMcpBudget`, so an API-tier caller charges its REST budget
  // whichever door it arrives through.
  if (
    (context.kind === 'pro' || context.kind === 'user_key')
    && tool._freeTier !== true
    && !isMetadataTool
    && !panelRequest
    && !panelRead
    && !countryPickerOpen
  ) {
    if (freeAccountAllowance) {
      const reservation = await reserveFreeAccountAllowance(
        context.userId,
        deps.redisPipeline,
      );
      if (!reservation.ok) {
        if (reservation.reason === 'allowance-exhausted') {
          // #6716 F2: a spent allowance is a QUOTA state, so it rides the same
          // envelope as the Pro cap below — -32029 at HTTP 429 with Retry-After
          // on legacy / resources, or HTTP 200 isError:true on 2025-11-25+ tools/call.
          // It must never be -32001/401: docs/mcp-error-catalog.mdx documents that
          // pair as "re-authenticate via OAuth", so an RFC-9728 client would loop
          // (OAuth succeeds, retry, 401 again) on a condition re-auth cannot fix.
          const exhausted = pausedAfterPaymentFailure
            ? { reason: 'allowance-exhausted' as const, paymentFailed: true as const }
            : { reason: 'allowance-exhausted' as const, upgradeFrom };
          const retryAfterSeconds = secondsUntilUtcMidnight();
          return emitToolRefusal(exhausted, -32029, 429, {
            retryAfter: String(retryAfterSeconds),
            resetsAt: nextUtcMidnightIso(),
            retryAfterSeconds,
            surface: tool._uiResourceUri ? 'widget' : 'refusal',
          });
        }
        return quotaBackendUnavailableResponse(id, corsHeaders);
      }
      // Slot charged for good once dispatch begins (same GHSA-hcq5 posture as
      // reserveQuota). No caller-side rollback after this point.
      if (typeof reservation.used === 'number' && typeof reservation.windowsUsed === 'number') {
        freeAccountUsage = {
          used: reservation.used,
          limit: reservation.limit,
          remaining: reservation.remaining ?? Math.max(0, reservation.limit - reservation.used),
          resetsAt: reservation.resetsAt,
          unit: 'calls',
          windowsUsed: reservation.windowsUsed,
          windowsLimit: reservation.windowsLimit,
          windowsRemaining: reservation.windowsRemaining ?? Math.max(0, reservation.windowsLimit - reservation.windowsUsed),
        };
      }
    } else {
      const reservation = await reserveQuota(
        context.userId,
        deps.redisPipeline,
        budget,
        toolWeight(tool),
      );
      if (!reservation.ok) {
        if (reservation.reason === 'cap-exceeded') {
          // `floor` is the limit the reservation actually enforced, so the copy
          // can never quote a different number from the one that rejected.
          // `sharedWithRestApi` is the fact the message alone cannot carry:
          // once REST enforcement is on, an API-tier budget IS the REST meter,
          // so this exhaustion may be traffic the agent never made. It rides
          // `data` like every other denial rather than leaving the agent to
          // string-match, and matches the field the allowance resource reports.
          // A contract account's pool rejects only at its safety limit, and
          // the denial says so with the contract allowance beside it, as the
          // REST 429 does (server/_shared/account-rate-limit.ts).
          const quotaDenial = budget?.account && budget.displayAllowance !== undefined
            ? {
                reason: 'quota-exceeded' as const,
                limit: reservation.floor,
                allowance: budget.displayAllowance,
                sharedWithRestApi: true,
              }
            : {
                reason: 'quota-exceeded' as const,
                limit: reservation.floor,
                sharedWithRestApi: isSharedRestCounter(budget),
                upgradeFrom,
              };
          const quotaBuilt = buildMcpStructuredDenial(quotaDenial);
          setUsageRefusal(usage, {
            denialReason: 'quota-exceeded',
            offerPlan: informOnly
              ? null
              : ('recommendedPlan' in quotaBuilt.data && typeof quotaBuilt.data.recommendedPlan === 'string'
                ? quotaBuilt.data.recommendedPlan
                : null),
          });
          return mcpDenialResponse(
            quotaDenial,
            -32029,
            429,
            id,
            corsHeaders,
            { retryAfter: String(secondsUntilUtcMidnight()) },
          );
        }
        // Hard-cap correctness: NEVER dispatch on reservation failure.
        return quotaBackendUnavailableResponse(id, corsHeaders);
      }
      if (budget?.account && usage) {
        // Attribute the pooled charge for billing: past the contract
        // allowance the call is served and counted as overage.
        usage.accountId = budget.account.id;
        usage.overage = budget.displayAllowance !== undefined && reservation.newCount > budget.displayAllowance;
      }
      if (budget?.enterprisePlan) {
        reportHighUsageIfCrossed({
          meter: 'mcp',
          credential: 'enterprise-plan',
          principal: context.userId,
          newCount: reservation.newCount,
          // reserveQuota prices only an `api` allowance at the tool weight.
          weight: budget.allowance === 'api' ? toolWeight(tool) : 1,
          ceiling: resolveDailyLimit(budget.limit) ?? 0,
          ctx,
        });
      }
      // No caller-side rollback of the reservation: once we pass this point the
      // tool runs and the daily slot is charged for good (GHSA-hcq5). The only
      // rollback is INSIDE reserveQuota, for the pre-dispatch cap-exceeded case.
      if (dedicatedPanel && tool._uiResourceUri) {
        const limit = resolveDailyLimit(budget?.limit);
        const reset = new Date();
        reset.setUTCHours(24, 0, 0, 0);
        panelUsage = { used: reservation.newCount, limit, remaining: limit === null ? null : Math.max(0, limit - reservation.newCount), resetsAt: reset.toISOString(), unit: 'requests' };
      }
    }
  } else if (context.kind === 'env_key' && tool._freeTier !== true && !isMetadataTool && !countryPickerOpen) {
    // Operator keys carry no account and used to skip the daily counter
    // entirely, so one leaked key had no ceiling. They now reserve on their own
    // per-key dedicated counter (one unit per call, as on Pro's) against a
    // circuit breaker far above observed use. Panel admissions need a
    // user-bound context, so none reach this branch.
    //
    // Unlike Pro this fails OPEN when the counter cannot be read, matching the
    // env_key per-minute limiter: the ceiling guards against a leak, not a
    // sold allowance, and these tools read cached data. Provider spend stays
    // fail-closed in the direct-LLM quota the downstream gateway applies.
    const principal = hashKeySync(context.apiKey);
    const ceiling = OPERATOR_KEY_DAILY_CEILINGS.mcpUnits;
    const reservation = deps.redisPipeline
      ? await reserveQuota(`env_key:${principal}`, deps.redisPipeline, { allowance: 'mcp', limit: ceiling })
      : null;
    if (reservation && !reservation.ok && reservation.reason === 'cap-exceeded') {
      return mcpDenialResponse(
        { reason: 'quota-exceeded', limit: reservation.floor, sharedWithRestApi: false },
        -32029,
        429,
        id,
        corsHeaders,
        { retryAfter: String(secondsUntilUtcMidnight()) },
      );
    }
    if (reservation?.ok) {
      reportHighUsageIfCrossed({
        meter: 'mcp',
        credential: 'operator-key',
        principal,
        newCount: reservation.newCount,
        ceiling,
        ctx,
      });
    }
  }

  const jmespathArg = p.arguments?.jmespath;
  const jmespathUsed = typeof jmespathArg === 'string' && jmespathArg.length > 0;
  // tStart is captured AFTER the Pro reservation round-trip — `latency_ms`
  // reports time-in-tool, not time-in-tool-plus-time-in-quota-reservation.
  // TODO(v1.6.x): include `mcpTokenId` in the telemetry payload for Pro
  // contexts so downstream per-tenant aggregation can join on it. Out of
  // scope for v1 since the dashboards we ship next only need `auth_kind`.
  const tStart = Date.now();
  let execution: McpToolExecutionContext | undefined;
  try {
    let result: unknown;
    let forecastSnapshotToSave: Record<string, unknown> | undefined;
    let forecastCompletedBytes = 0;
    let intelligenceRead: NewsIntelligencePanelRead | undefined;
    let chokepointRead: ChokepointPanelRead | undefined;
    let disasterRead: NaturalDisastersPanelRead | undefined;
    if (panelRead?.cached !== undefined) {
      result = panelRead.cached;
    } else if (tool.name === 'get_chokepoint_status' && panelRead) {
      chokepointRead = await executeChokepointPanelRead(sourceArguments);
      result = chokepointRead.value;
    } else if (tool.name === 'get_news_intelligence' && panelRead) {
      intelligenceRead = await executeNewsIntelligencePanelRead();
      result = intelligenceRead.value;
    } else if (tool.name === 'get_natural_disasters' && panelRead) {
      disasterRead = await executeNaturalDisastersPanelRead(sourceArguments);
      result = disasterRead.value;
    } else {
      execution = createMcpToolExecutionContext(req.url);
      if (freeAccountAllowance) execution.freeAccountAllowance = true;
      if (pausedAfterPaymentFailure) execution.pausedAfterPaymentFailure = true;
      execution.panelRequest = panelRequest;
      if (tool.name === 'get_country_brief_section' && panelRead && /^[A-Z]{2}$/.test(panelRead.panel)) execution.countryPanelCode = panelRead.panel;
      if (tool.name === 'get_mcp_allowance' && (context.kind === 'pro' || context.kind === 'user_key')) {
        await markEligibleIfCheckoutOffered();
        execution.readAccountAllowance = async () => {
          const allowance = await readAccountAllowance(
            context,
            deps,
            budget,
            freeAccountAllowance,
            Date.now(),
            { paymentFailed: pausedAfterPaymentFailure, informOnly },
          );
          if (!allowance) throw new Error('Allowance status is temporarily unavailable.');
          return allowance;
        };
      }
      if (startUpgradeResult) execution.startUpgradeResult = startUpgradeResult;
      if (hiddenTools) execution.hiddenTools = hiddenTools;
      if (informOnly) execution.informOnly = true;
      if (panelRead?.panel === 'forecasts') execution.panelScope = 'forecasts';
      if (perToolForecastRead) execution.perToolForecastRead = true;
      if (tool.name === REPORT_ISSUE_TOOL) {
        execution.feedbackCaller = await resolveFeedbackCaller(req, context, deps, resourceMetadataUrl ?? '', corsHeaders, ctx);
      }
      if (tool._execute) result = await tool._execute(
        aliasArguments ?? (dedicatedPanel && (tool.name === 'get_country_brief' || tool.name === 'get_country_risk') ? sourceArguments : forecastReaderArguments),
        execution.downstreamOrigin,
        context,
        execution,
      );
      else {
        const sourceTool = tool.name === 'get_conflict_events' && dedicatedPanel
          ? { ...tool, _postFilter: filterConflictPanelEvents }
          : tool;
        result = await executeTool(sourceTool, aliasArguments ?? (forecastReader ? forecastReaderArguments : execution.panelScope === 'forecasts' ? Object.fromEntries(Object.entries(callArguments).filter(([key]) => key !== 'summary')) : sourceArguments), undefined, execution);
      }
    }
    if (panelRead && panelRead.cached === undefined) {
      if (tool.name === 'get_world_brief') await panelRead.saveWorldBrief(result);
      else if (chokepointRead) await panelRead.saveChokepoints(chokepointRead);
      else if (intelligenceRead) await panelRead.saveNewsIntelligence(intelligenceRead);
      else if (disasterRead) await panelRead.saveNaturalDisasters(disasterRead);
      else if (tool.name === 'open_news_dashboard' && result && typeof result === 'object') {
        const { requestedView: _view, ...snapshot } = result as Record<string, unknown>;
        await panelRead.save(snapshot);
      } else if (tool.name === 'get_forecast_predictions' && result && typeof result === 'object') {
        const { panelRequest: _receipt, ...snapshot } = result as Record<string, unknown>;
        forecastSnapshotToSave = snapshot;
        forecastCompletedBytes = utf8ByteLength(JSON.stringify(panelRequest ? { ...result, panelRequest } : result));
      } else await panelRead.save(result, execution?.countryRiskHistoryReuseUntil);
    }
    if (tool.name === 'get_forecast_predictions' && panelRead?.panel === 'forecasts' && tool._execute === undefined && argBool(callArguments.summary) && result && typeof result === 'object' && 'data' in result) {
      const data = (result as { data: Record<string, unknown> }).data;
      result = { ...result, data: tool._summarize ? tool._summarize(data) : summarizeData(data) };
    }
    if ((tool.name === 'get_world_brief' || tool.name === 'get_country_brief' || tool.name === 'get_country_risk') && panelRequest && result && typeof result === 'object') result = { ...result, panelRequest };
    if (tool.name === 'get_forecast_predictions' && panelRequest && result && typeof result === 'object') result = { ...result, panelRequest };
    if (tool.name === 'open_news_dashboard' && panelRequest && result && typeof result === 'object') {
      const parsed = parseNewsDashboardRequest(callArguments);
      result = { ...result, requestedView: parsed.success ? parsed.data.view : {}, panelRequest };
    }
    if ((tool.name === 'get_market_data' || (tool.name === 'get_prediction_markets' || tool.name === 'get_conflict_events' || tool.name === 'get_natural_disasters' || tool.name === 'get_news_intelligence' || tool.name === 'get_chokepoint_status') && dedicatedPanel) && tool._execute === undefined && result && typeof result === 'object') {
      const original = result as Awaited<ReturnType<typeof executeTool>>;
      const snapshot = tool.name === 'get_news_intelligence' || tool.name === 'get_chokepoint_status'
        ? { ...original, data: filterCacheToolData(tool, original.data, callArguments) }
        : tool.name === 'get_conflict_events' ? { ...original, data: presentConflictEvents(original.data, callArguments) } : original;
      result = snapshot;
      if (argBool(callArguments.summary)) {
        const presented = result as typeof snapshot;
        result = { ...presented, data: tool._summarize ? tool._summarize(presented.data) : summarizeData(presented.data) };
      }
      if (panelRequest) result = { ...result as Record<string, unknown>, panelRequest };
    }
    // Convex `internal-validate-pro-mcp-token` schedules touchProMcpTokenLastUsed
    // itself (convex/http.ts:1035-1040), so no waitUntil needed here.
    //
    // Universal JMESPath projection (v1.4.0). `applyJmespath` never throws
    // — soft-failure modes return a `_jmespath_error` envelope as `text`
    // inside the normal response, so a bad expression is a *user* error after
    // a successful dispatch, not a thrown system error. Genuine tool-execution
    // throws (e.g. `cache_all_null`) still hit the catch below. Single
    // JSON.stringify per request when neither MCP_TELEMETRY nor a usage row
    // is present; otherwise a projected call stringifies once more so we can
    // report `bytes_pre_jmespath` separately from the projected size.
    if (tool.name === 'get_market_data' && tool._execute === undefined && isOrdinaryMarketDefault(p.arguments ?? {})
      && result && typeof result === 'object') {
      result = presentDefaultMarketData(result as Record<string, unknown>, tool._outputBudgetBytes);
    }
    // Spoken mode (#9722): the finished payload becomes the narrator's
    // sentence-and-citations envelope. It sits here, after every filter and
    // presentation step and before the projection, so `jmespath` projects
    // the envelope (`jmespath: "spoken"` returns only the sentence) and the
    // attribution rider below is still built from the full payload.
    // ChatGPT gets news as pointers: no snippets, briefs or publisher body
    // text (chatgpt-news.ts). Before the spoken envelope and the attribution
    // rider, so neither is built from the removed text.
    if (chatGpt) result = pointerOnlyNewsResult(tool.name, result, callArguments);
    const narratedFrom = result;
    if (spokenRequested && tool._spoken && result && typeof result === 'object' && !Array.isArray(result)) {
      result = buildSpokenEnvelope(tool, result as Record<string, unknown>, callArguments, Date.now(), spokenLanguage);
    }
    let { text: projectedText, value: projectedValue, failed } = applyJmespath(result, jmespathArg);
    // A news-panel token reading Natural map data keeps its full geometry.
    const newsMapRead = tool.name === 'get_natural_disasters' && panelRead !== undefined && panelRead.panel !== 'disasters';
    let fitCoverage: unknown;
    if (tool._fitToBudget && !newsMapRead && !spokenRequested
      && result && typeof result === 'object'
      && (failed === 'projection_too_large' || utf8ByteLength(projectedText) > tool._outputBudgetBytes)) {
      const presented = tool._fitToBudget(result as Record<string, unknown>, tool._outputBudgetBytes, callArguments);
      if (presented !== result) {
        result = presented;
        ({ text: projectedText, value: projectedValue, failed } = applyJmespath(result, jmespathArg));
        // A projection can select the trimmed lists and leave the coverage
        // record behind, so it rides outside the projection like the
        // attribution rider below.
        if (jmespathUsed && failed === undefined) fitCoverage = presented.transportCoverage;
      }
    }
    // Attribution accompaniment. A projection can detach a redistribution-
    // permitted value from the licence fields sitting beside it in the
    // unprojected payload, so a licence-bearing tool declares an extraction
    // (`_attribution`) and the sources it names are re-attached here.
    //
    // Two properties carry the whole safety argument:
    //   1. the rider is built from `result` — the payload BEFORE
    //      `jmespath.search` — so an expression cannot narrow what it sees;
    //   2. it is merged AFTER the search, by concatenating bytes around the
    //      projected document, so no expression can name, reach, or displace
    //      it (`mergeAttributionRider`).
    // It rides on the `{_jmespath_error, original_keys}` soft-fail envelope
    // too: that envelope is the response for a projected call, so it carries
    // the same obligation.
    //
    // No `jmespath` argument → no rider and byte-identical output, because the
    // unprojected payload already carries its attribution inline.
    const rider = jmespathUsed && tool._attribution !== undefined
      ? buildAttributionRider(narratedFrom, tool._attribution)
      : null;
    let text = rider === null ? projectedText : mergeAttributionRider(projectedText, rider);
    if (fitCoverage !== undefined) {
      const coverage = JSON.stringify(fitCoverage);
      text = rider === null
        ? `{"projection":${projectedText},"transportCoverage":${coverage}}`
        : `${text.slice(0, -1)},"transportCoverage":${coverage}}`;
    }
    // describe_tool advertises an `outputSchema` for every tool (tools/list
    // leaves it out for size, constants.ts TOOL_LIST_MAX_BYTES), so a strict
    // client that holds one rejects a result without `structuredContent`
    // before the model sees it (#8328). A
    // soft-fail envelope is already an object in its own advertised branch. A
    // payload reshaped by the caller — a `jmespath` projection, or a cache
    // tool's `summary: true`, which turns lists into `{count, sample}` — is no
    // longer the documented shape and is carried under `projection`.
    const summaryUsed = tool._execute === undefined && argBool(p.arguments?.summary);
    let structuredContent = buildStructuredContent(projectedValue, {
      reshaped: failed === undefined && (jmespathUsed || summaryUsed),
      rider,
    });
    if (fitCoverage !== undefined) structuredContent = { ...structuredContent, transportCoverage: fitCoverage };
    if (notice) {
      const applied = applyDeprecationNotice(structuredContent, text, notice);
      structuredContent = applied.structuredContent;
      text = applied.text;
    }
    const latencyMs = Date.now() - tStart;
    // Budget gate: always compute byte length for the budget check. This
    // replaces the previous telemetry-only perf gate for the post-JMESPath
    // measurement — budget enforcement requires the walk unconditionally.
    // Measured on the merged text, so the rider counts toward the budget: it
    // is bytes on the wire, and a projection that only fits by shedding its
    // attribution is not a projection we can serve.
    const textBytes = Math.max(utf8ByteLength(text), forecastCompletedBytes);
    const outputBudget = tool._outputBudgetBytes;
    const budgetExceeded = textBytes > outputBudget;
    if (usage && tool.name === 'describe_tool' && result && typeof result === 'object'
      && (result as { error?: unknown }).error === 'unknown_tool') {
      setUsageDescribeMiss(usage, callArguments.tool_name);
    }
    if (telemetryEnabled() || usage) {
      let bytesPre: number;
      if (jmespathUsed) {
        // Telemetry stringify must never escape into the outer catch — a
        // circular `result` with a clean JMESPath projection would otherwise
        // turn a successful request into a 5xx tool error. On
        // failure, report `bytes_pre_jmespath: -1` (sentinel: measurement
        // unavailable) and keep the response intact.
        try {
          const preStr = JSON.stringify(result);
          bytesPre = utf8ByteLength(preStr === undefined ? 'null' : preStr);
        } catch {
          bytesPre = -1;
        }
      } else {
        bytesPre = textBytes;
      }
      recordToolCall(usage, {
        tool: telemetryTool,
        auth_kind: context.kind,
        user_id: principalIdForLog(context),
        latency_ms: latencyMs,
        bytes_pre_jmespath: bytesPre,
        bytes_post_jmespath: textBytes,
        jmespath_used: jmespathUsed,
        jmespath_failed: failed ?? null,
        ok: true,
        budget_exceeded: budgetExceeded,
      });
    }
    const usageMeta = panelUsage ?? freeAccountUsage;
    if (freeAccountAllowance && result && typeof result === 'object' && Array.isArray((result as { locked?: unknown }).locked)) {
      await markEligibleIfCheckoutOffered();
    }
    if (budgetExceeded) {
      // GHSA-hcq5: do NOT refund the Pro daily slot here. `_execute()` already
      // ran its full upstream fetch/compute before we measured the output, so
      // the cost is sunk — refunding let a Pro token drive unlimited real cost
      // by always exceeding the budget. The user still gets an actionable hint.
      const hint = jmespathUsed
        ? 'Response still exceeds tool output budget after JMESPath projection. Use a more selective expression to project fewer fields, or apply tool-level filters to narrow the result set.'
        : 'Response exceeds tool output budget. Use the jmespath argument to project only the fields you need, or apply filters to narrow the result set.';
      const envelope = {
        _budget_exceeded: true,
        budget_bytes: outputBudget,
        actual_bytes: textBytes,
        hint,
        ...(notice ? { deprecation: notice } : {}),
      };
      return rpcOk(id, { content: [{ type: 'text', text: JSON.stringify(envelope) }], structuredContent: envelope, ...(usageMeta ? { _meta: { 'worldmonitor/usage': usageMeta } } : {}) }, corsHeaders);
    }
    if (forecastSnapshotToSave && panelRead) await panelRead.save(forecastSnapshotToSave);

    return rpcOk(id, { content: [{ type: 'text', text }], structuredContent, ...(usageMeta ? { _meta: { 'worldmonitor/usage': usageMeta } } : {}) }, corsHeaders);
  } catch (err: unknown) {
    // `latency_ms` is time-in-tool (from tStart, captured after the quota
    // reservation) so the P95 error-path dashboard isn't skewed by reservation
    // latency.
    const latencyMs = Date.now() - tStart;
    // GHSA-hcq5: do NOT refund the Pro daily slot on a tool-execution error.
    // `_execute()` above already incurred the upstream cost, so the slot stays
    // charged — refunding let a Pro token bypass the daily cap by driving calls
    // that reliably error after the costly fetch. Pre-execution failures
    // (reservation/validation) are handled before dispatch and never reach here.
    // HTTP 4xx from an internal sibling fetch (e.g. `feed-digest HTTP 401`)
    // is expected-but-trackable: transient HMAC/auth/quota drift, replay-window
    // skew, or a single user's expired context. Report at `warning` so single
    // occurrences don't drown real 5xx bugs in alerts; the pattern still
    // surfaces if it recurs. Non-HTTP errors and 5xx stay at default `error`.
    // Log-drain consumers (Vercel, Datadog) read console severity, so route
    // the `console.*` call to match the Sentry level — otherwise log alerts
    // fire on 4xx while Sentry does not, defeating the downgrade.
    const message = err instanceof Error ? err.message : String(err);
    const isClient4xx = /HTTP 4\d\d\b/.test(message);
    // A typed billing denial (incl. its 503 pending/failed variants) is an
    // expected, handled customer state — warning-level, not error-level, so
    // Sentry/log alerts don't page on ordinary billing churn.
    const isExpectedDenial = err instanceof BillingDenialError;
    const isExpectedSourceOutage = err instanceof McpSourceUnavailableError;
    // A refused report (its own limits, a degraded limiter, a deleted account)
    // is an expected state the feedback buckets exist to produce.
    const isExpectedRefusal = err instanceof FeedbackRejectedError;
    const downstreamTags = downstreamErrorTags(err);
    const isBothFailed = err instanceof BothSourcesFailedError;
    const log = isClient4xx || isExpectedDenial || isExpectedSourceOutage || isExpectedRefusal ? console.warn : console.error;
    log('[mcp] tool execution error:', err);
    captureSilentError(err, {
      tags: {
        route: 'api/mcp',
        step: 'tool-execution',
        tool: tool.name,
        auth_kind: context.kind,
        ...(execution ? {
          inbound_host_class: execution.inboundHostClass,
          downstream_origin: execution.downstreamOriginTag,
        } : {}),
        ...downstreamTags,
      },
      ...(isBothFailed ? {
        extra: {
          civilian_failure_detail: err.civilianFailureDetail,
          military_failure_detail: err.militaryFailureDetail,
        },
      } : {}),
      ctx,
      // Split the api/mcp catch-all (WORLDMONITOR-T8) into per-tool,
      // per-status groups — see api/mcp/error-fingerprint.ts.
      fingerprint: mcpErrorFingerprint('tool-execution', tool.name, err),
      ...(isClient4xx || isExpectedDenial || isExpectedSourceOutage || isExpectedRefusal ? { level: 'warning' as const } : {}),
    });
    recordToolCall(usage, {
      tool: telemetryTool,
      auth_kind: context.kind,
      user_id: principalIdForLog(context),
      latency_ms: latencyMs,
      bytes_pre_jmespath: 0,
      bytes_post_jmespath: 0,
      jmespath_used: jmespathUsed,
      jmespath_failed: null,
      ok: false,
      error_kind: isClient4xx
        ? 'client_4xx'
        : isExpectedSourceOutage
          ? 'source_unavailable'
          : 'server_error',
      budget_exceeded: false,
    });
    // #4770: a mid-request billing denial from the gateway keeps its full
    // contract (status, Retry-After, X-Billing-Verification, data.code)
    // instead of flattening into the generic -32603. The pre-dispatch
    // entitlement gate catches most billing denials; this covers the window
    // between that pre-check and the tool's downstream fetch.
    if (err instanceof BillingDenialError) {
      const denial = getMcpBillingVerificationDenial(
        { billingStatus: err.billingCode, retryAfterSeconds: err.retryAfterSeconds },
        corsHeaders,
        id,
      );
      if (denial) return denial;
    }
    if (err instanceof ToolBackoffError) {
      return rpcError(
        id,
        err.status === 429 ? -32029 : -32603,
        err.status === 429 ? 'Too many requests' : 'Service temporarily unavailable',
        { ...corsHeaders, ...(err.retryAfter === null ? {} : { 'Retry-After': err.retryAfter }) },
        undefined,
        err.status,
      );
    }
    if (err instanceof FeedbackRejectedError) {
      // A security report's refusal keeps the advisory URL (Decision 13).
      const data = err.advisoryUrl ? { advisoryUrl: err.advisoryUrl, notice: err.notice } : undefined;
      if (err.status === 403) return rpcError(id, -32002, err.publicMessage, corsHeaders, data, 403);
      return rpcError(
        id,
        err.status === 429 ? -32029 : -32603,
        err.publicMessage,
        { ...corsHeaders, 'Retry-After': err.status === 429 ? '3600' : '60' },
        data,
        err.status,
      );
    }
    if (err instanceof McpSourceUnavailableError) {
      return rpcError(
        id,
        -32003,
        'Required data inputs are unavailable',
        corsHeaders,
        {
          retryable: true,
          stale: true,
          unavailable_inputs: err.unavailableInputs,
          failed_inputs: err.failedInputs,
        },
      );
    }
    // #6559: proto/sebuf ValidationError 400s keep their field/detail pairs as
    // structured JSON-RPC error data (`error.data.violations`) — agents read
    // `error.code === -32602` and `error.data.violations[]`. A 2025-11-25+
    // tools/call gets the same violations in an `isError` result (SEP-1303).
    if (err instanceof RpcValidationError) {
      return invalidArguments('Invalid params', { violations: err.violations });
    }
    // Only an unexpected failure points at report_issue. An upstream rate limit
    // or outage is an ordinary state; a report would spend the caller's
    // allowance on noise.
    const isExpectedUpstreamState = isBothFailed
      || ((err instanceof ToolFetchError || err instanceof UpstreamHttpError) && UPSTREAM_EXPECTED_STATUSES.has(err.status));
    return rpcError(id, -32603, 'Internal error: data fetch failed', corsHeaders,
      tool.name === REPORT_ISSUE_TOOL || isExpectedUpstreamState ? undefined : { ...REPORT_GUIDANCE });
  }
}
