import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redisState = vi.hoisted(() => ({
  rows: new Map<string, unknown>(),
  reads: [] as Array<{ key: string; raw: unknown }>,
  writes: [] as string[],
}));

vi.mock('../_shared/redis', () => ({
  getCachedJson: async (key: string, raw = false) => {
    redisState.reads.push({ key, raw });
    return redisState.rows.get(key) ?? null;
  },
  setCachedJson: async (key: string, value?: unknown) => {
    redisState.writes.push(key);
    if (value !== undefined) redisState.rows.set(key, value);
    return true;
  },
  cachedFetchJson: async () => {
    throw new Error('cachedFetchJson forbidden in investigations RPCs');
  },
}));

import { investigationsHandler } from '../worldmonitor/investigations/v1/handler';
import {
  ApiError,
  createInvestigationsServiceRoutes,
  ValidationError,
  type ServerContext,
} from '../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { ACCOUNT_PRIVATE_RPC_PATHS, PUBLIC_NO_AUTH_RPC_PATHS } from '../gateway';
import { getRpcNoStoreReasonFromPayload } from '../_shared/cache-contract';
import { getRequiredTier } from '../_shared/entitlement-check';
import {
  INTERNAL_MCP_VERIFIED_HEADER,
  TRUSTED_USER_ID_HEADER,
  getInternalMcpVerifiedNonce,
} from '../_shared/mcp-internal-hmac';
import { PREMIUM_RPC_PATHS } from '../../src/shared/premium-paths';

const ctx = (headers: Record<string, string> = {}): ServerContext => ({
  request: new Request('https://www.worldmonitor.app/api/investigations/v1/list-investigations', {
    headers,
  }),
  headers,
  pathParams: {},
});

const SAMPLE_INVESTIGATION = {
  investigationId: 'inv-red-sea-ais-2026',
  domain: 'maritime',
  title: 'Bab el-Mandeb dark transit surge',
  countryIso2: 'YE',
  region: 'middle-east',
  thesisSummary: 'Dark AIS transits rose 42% over 48 hours while port queue dwell dropped 18%.',
  nullHypothesisSummary: 'Scheduled telemetry maintenance could explain 12% of missing transponders.',
  status: 'active',
  gateVerdicts: {
    gate1Status: 'verified',
    gate2Status: 'passed',
    gate3NoveltyDistance: 0.91,
    gate4TripwireReady: true,
    rejectionReason: '',
  },
  evidenceItems: [
    {
      evidenceId: 'ev-1',
      kind: 'sensor',
      publisherFamily: 'ukmto',
      value: '42',
      unit: '%',
      factText: 'AIS gaps increased 42% in sector 4',
      sourceUrl: 'https://example.org/advisories/sec4',
      observedAt: 1_796_000_000_000,
      verdict: 'verified',
    },
  ],
  sensorId: 'ukmto-advisory-rss',
  forecastProbability: 0.72,
  baseRateBaseline: 0.2,
  tripwireDeadline: 1_796_604_800_000,
  tripwireCondition: 'Daily AIS dark transits stay above 30 for 72h',
  retractionReason: '',
  createdAt: 1_796_000_000_000,
  updatedAt: 1_796_003_600_000,
};

const SAMPLE_SENSOR_RAW = {
  sensorId: 'ukmto-advisory-rss',
  sourceUrl: 'https://feeds.example.org/private-path?token=secret-query-should-never-leak',
  format: 'rss',
  status: 'shadow_running',
  pollIntervalMin: 30,
  consecutiveFailures: 0,
  quarantineReason: '',
  lastRunAt: 1_796_003_000_000,
  lastSuccessAt: 1_796_003_000_000,
  lastErrorCode: '',
  updatedAt: 1_796_003_000_000,
};

describe('InvestigationsService handlers and health contract', () => {
  const originalFetch = globalThis.fetch;
  const originalSiteUrl = process.env.CONVEX_SITE_URL;
  const originalSecret = process.env.CONVEX_SERVER_SHARED_SECRET;

  beforeEach(() => {
    redisState.rows.clear();
    redisState.reads = [];
    redisState.writes = [];
    delete process.env.CONVEX_SITE_URL;
    delete process.env.CONVEX_SERVER_SHARED_SECRET;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalSiteUrl !== undefined) process.env.CONVEX_SITE_URL = originalSiteUrl;
    else delete process.env.CONVEX_SITE_URL;
    if (originalSecret !== undefined) process.env.CONVEX_SERVER_SHARED_SECRET = originalSecret;
    else delete process.env.CONVEX_SERVER_SHARED_SECRET;
  });

  it('registers read routes publicly and write/user-state routes as account-private Pro endpoints', () => {
    const readPaths = [
      '/api/investigations/v1/list-investigations',
      '/api/investigations/v1/get-investigation',
      '/api/investigations/v1/list-zero-day-sensors',
      '/api/investigations/v1/get-sensor-health',
    ];
    const accountPrivatePaths = [
      '/api/investigations/v1/subscribe-investigation-tripwire',
      '/api/investigations/v1/vote-investigation',
      '/api/investigations/v1/pin-investigation',
      '/api/investigations/v1/get-investigation-user-state',
    ];
    for (const p of readPaths) {
      expect(PUBLIC_NO_AUTH_RPC_PATHS.has(p)).toBe(true);
      expect(ACCOUNT_PRIVATE_RPC_PATHS.has(p)).toBe(false);
    }
    for (const p of accountPrivatePaths) {
      expect(PUBLIC_NO_AUTH_RPC_PATHS.has(p)).toBe(false);
      expect(ACCOUNT_PRIVATE_RPC_PATHS.has(p)).toBe(true);
      expect(PREMIUM_RPC_PATHS.has(p)).toBe(true);
      expect(getRequiredTier(p)).toBe(1);
    }
    const routes = createInvestigationsServiceRoutes(investigationsHandler);
    expect(routes.map((r) => r.path).sort()).toEqual([...readPaths, ...accountPrivatePaths].sort());
  });

  it('reads investigations:index:v1 with raw = true and filters by status, countryIso2, and limit', async () => {
    redisState.rows.set('investigations:index:v1', {
      investigations: [
        SAMPLE_INVESTIGATION,
        { ...SAMPLE_INVESTIGATION, investigationId: 'inv-other-eu', countryIso2: 'DE', status: 'shadow_only' },
      ],
      fetchedAt: 1_796_004_000_000,
    });

    const res = await investigationsHandler.listInvestigations(ctx(), {
      status: 'active',
      countryIso2: 'YE',
      limit: 10,
    });

    expect(redisState.reads).toEqual([{ key: 'investigations:index:v1', raw: true }]);
    expect(res.dataAvailable).toBe(true);
    expect(res.unavailable).toBe(false);
    expect(res.investigations).toHaveLength(1);
    expect(res.investigations[0]?.investigationId).toBe('inv-red-sea-ais-2026');

    const shadowFiltered = await investigationsHandler.listInvestigations(ctx(), {
      status: 'shadow_only',
      countryIso2: '',
      limit: 10,
    });
    expect(shadowFiltered.investigations).toEqual([]);
  });

  it('falls back to Convex on Redis miss without overwriting seed-owned key and marks unavailable when unconfigured', async () => {
    const emptyUnconfigured = await investigationsHandler.listInvestigations(ctx(), {
      status: '',
      countryIso2: '',
      limit: 20,
    });
    expect(emptyUnconfigured.dataAvailable).toBe(false);
    expect(emptyUnconfigured.unavailable).toBe(true);
    expect(getRpcNoStoreReasonFromPayload(emptyUnconfigured)).toBe('unavailable');
    expect(redisState.writes).toEqual([]);

    process.env.CONVEX_SITE_URL = 'https://convex.example.cloud';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'shared-secret';
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      investigations: [SAMPLE_INVESTIGATION],
    }), { status: 200 })) as unknown as typeof fetch;

    const fromConvex = await investigationsHandler.listInvestigations(ctx(), {
      status: 'active',
      countryIso2: '',
      limit: 10,
    });
    expect(fromConvex.dataAvailable).toBe(true);
    expect(fromConvex.unavailable).toBe(false);
    expect(fromConvex.investigations).toHaveLength(1);
    expect(redisState.writes).toEqual([]);

    // Shadow-origin resolved rows remain hidden from public reads
    redisState.rows.set('investigations:detail:v1:inv-shadow-done', {
      investigation: { ...SAMPLE_INVESTIGATION, investigationId: 'inv-shadow-done', status: 'resolved_true', shadowOnly: true },
    });
    const shadowDetail = await investigationsHandler.getInvestigation(ctx(), {
      investigationId: 'inv-shadow-done',
    });
    expect(shadowDetail.dataAvailable).toBe(false);
    expect(shadowDetail.investigation).toBeUndefined();
  });

  it('reads detail and sensor telemetry with raw = true and never leaks raw sourceUrl query/credentials', async () => {
    redisState.rows.set('investigations:detail:v1:inv-red-sea-ais-2026', {
      investigation: SAMPLE_INVESTIGATION,
      tripwire: {
        investigationId: 'inv-red-sea-ais-2026',
        deadlineAt: 1_796_604_800_000,
        condition: 'Daily AIS dark transits stay above 30 for 72h',
        status: 'armed',
        coalesceKey: 'tripwire:inv-red-sea-ais-2026:1796604800000',
        deferralCount: 0,
        lastCheckedAt: 1_796_003_600_000,
        updatedAt: 1_796_003_600_000,
      },
      sensor: SAMPLE_SENSOR_RAW,
    });
    redisState.rows.set('investigations:sensor:v1:ukmto-advisory-rss', SAMPLE_SENSOR_RAW);

    const detail = await investigationsHandler.getInvestigation(ctx(), {
      investigationId: 'inv-red-sea-ais-2026',
    });
    expect(detail.dataAvailable).toBe(true);
    expect(detail.unavailable).toBe(false);
    expect(detail.sensor?.sourceDomain).toBe('feeds.example.org');
    expect(JSON.stringify(detail)).not.toContain('secret-query-should-never-leak');
    expect(JSON.stringify(detail)).not.toContain('private-path');

    const health = await investigationsHandler.getSensorHealth(ctx(), {
      sensorId: 'ukmto-advisory-rss',
    });
    expect(health.dataAvailable).toBe(true);
    expect(health.sensor?.sourceDomain).toBe('feeds.example.org');
    expect(JSON.stringify(health)).not.toContain('secret-query-should-never-leak');
  });

  it('rejects invalid getInvestigation and getSensorHealth identifiers with ValidationError', async () => {
    await expect(
      investigationsHandler.getInvestigation(ctx(), { investigationId: 'bad id with spaces' }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      investigationsHandler.getSensorHealth(ctx(), { sensorId: '../escape' }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(redisState.reads).toEqual([]);
  });

  it('registers investigationsIndex in api/health.js with pre-activation grace and outcome-stall warning', async () => {
    const healthMod = await import('../../api/health.js');
    const {
      STANDALONE_KEYS,
      SEED_META,
      ON_DEMAND_KEYS,
      ACTIVATION_MARKERS,
      classifyKey,
      composeInvestigationsIndexHealth,
    } = healthMod.__testing__;

    expect(STANDALONE_KEYS.investigationsIndex).toBe('investigations:index:v1');
    expect(ON_DEMAND_KEYS.has('investigationsIndex')).toBe(true);
    expect(ACTIVATION_MARKERS.investigationsIndex).toBe('seed-activated:investigations:index');
    expect(SEED_META.investigationsIndex?.activationKey).toBe('seed-activated:investigations:index');

    const now = 1_796_010_000_000;
    const preActivation = classifyKey('investigationsIndex', STANDALONE_KEYS.investigationsIndex, { allowOnDemand: true }, {
      keyStrens: new Map([[STANDALONE_KEYS.investigationsIndex, 0]]),
      keyErrors: new Map(),
      keyMetaValues: new Map(),
      keyMetaErrors: new Map(),
      activationStates: new Map([['investigationsIndex', false]]),
      now,
    });
    expect(preActivation.status).toBe('EMPTY_ON_DEMAND');

    const baseFresh = classifyKey('investigationsIndex', STANDALONE_KEYS.investigationsIndex, { allowOnDemand: true }, {
      keyStrens: new Map([[STANDALONE_KEYS.investigationsIndex, 256]]),
      keyErrors: new Map(),
      keyMetaValues: new Map([[SEED_META.investigationsIndex.key, JSON.stringify({
        fetchedAt: now - 60_000,
        recordCount: 2,
        noScoredWithinSla: true,
      })]]),
      keyMetaErrors: new Map(),
      activationStates: new Map([['investigationsIndex', true]]),
      now,
    });
    const stalled = composeInvestigationsIndexHealth(
      baseFresh,
      JSON.stringify({ fetchedAt: now - 60_000, recordCount: 2, noScoredWithinSla: true }),
    );
    expect(stalled.status).toBe('COVERAGE_DEGRADED');
    expect(stalled.errorCode).toBe('no_scored_within_sla');
  });

  it('requires trusted x-user-id and forwards subscribe, pin, vote, and user-state to Convex tenant relay', async () => {
    await expect(
      investigationsHandler.subscribeInvestigationTripwire(ctx(), {
        investigationId: 'inv-red-sea-ais-2026',
        subscribed: true,
        clientRequestId: '',
      }),
    ).rejects.toBeInstanceOf(ApiError);

    process.env.CONVEX_SITE_URL = 'https://convex.example.cloud';
    process.env.CONVEX_TENANT_RELAY_SECRET = 'tenant-relay-secret';
    const seenBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('Authorization');
      expect(auth).toBe('Bearer tenant-relay-secret');
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenBodies.push(body);
      if (body.action === 'subscribe_tripwire') {
        return new Response(JSON.stringify({
          investigationId: body.investigationId,
          subscribed: true,
          activeSubscriptionCount: 1,
          maxSubscriptions: 25,
          idempotent: false,
        }), { status: 200 });
      }
      if (body.action === 'vote') {
        return new Response(JSON.stringify({
          investigationId: body.investigationId,
          verdict: body.verdict,
          voterKind: body.voterKind,
          tallies: { humanSignal: 1, humanSlop: 0, agentSignal: body.voterKind === 'agent' ? 1 : 0, agentSlop: 0 },
          idempotent: false,
        }), { status: 200 });
      }
      if (body.action === 'pin') {
        return new Response(JSON.stringify({
          investigationId: body.investigationId,
          pinned: true,
          pinnedInvestigationIds: [body.investigationId],
          idempotent: false,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        pinnedInvestigationIds: ['inv-red-sea-ais-2026'],
        subscribedInvestigationIds: ['inv-red-sea-ais-2026'],
        maxSubscriptions: 25,
        votes: [{ investigationId: 'inv-red-sea-ais-2026', verdict: 'signal', voterKind: 'human', updatedAt: 1_796_004_000_000 }],
      }), { status: 200 });
    }) as unknown as typeof fetch;

    const authedCtx = ctx({ [TRUSTED_USER_ID_HEADER]: 'user_pro_42' });
    const sub = await investigationsHandler.subscribeInvestigationTripwire(authedCtx, {
      investigationId: 'inv-red-sea-ais-2026',
      subscribed: true,
      clientRequestId: 'req-1',
    });
    expect(sub.subscribed).toBe(true);
    expect(sub.activeSubscriptionCount).toBe(1);

    const humanVote = await investigationsHandler.voteInvestigation(authedCtx, {
      investigationId: 'inv-red-sea-ais-2026',
      verdict: 'signal',
      reasonCode: '',
      clientRequestId: 'vote-1',
    });
    expect(humanVote.voterKind).toBe('human');
    expect(seenBodies.at(-1)?.voterKind).toBe('human');

    const mcpCtx = ctx({
      [TRUSTED_USER_ID_HEADER]: 'user_pro_42',
      [INTERNAL_MCP_VERIFIED_HEADER]: getInternalMcpVerifiedNonce(),
    });
    const agentVote = await investigationsHandler.voteInvestigation(mcpCtx, {
      investigationId: 'inv-red-sea-ais-2026',
      verdict: 'signal',
      reasonCode: '',
      clientRequestId: 'vote-2',
    });
    expect(agentVote.voterKind).toBe('agent');
    expect(seenBodies.at(-1)?.voterKind).toBe('agent');

    const pinRes = await investigationsHandler.pinInvestigation(authedCtx, {
      investigationId: 'inv-red-sea-ais-2026',
      pinned: true,
      variant: 'full',
      clientRequestId: 'pin-1',
    });
    expect(pinRes.pinnedInvestigationIds).toEqual(['inv-red-sea-ais-2026']);

    const stateRes = await investigationsHandler.getInvestigationUserState(authedCtx, {
      variant: 'full',
    });
    expect(stateRes.pinnedInvestigationIds).toEqual(['inv-red-sea-ais-2026']);
    expect(stateRes.subscribedInvestigationIds).toEqual(['inv-red-sea-ais-2026']);
    expect(stateRes.votes).toHaveLength(1);
    delete process.env.CONVEX_TENANT_RELAY_SECRET;
  });

  it('maps 400 domain rejections to ValidationError, 409/403 to error envelope, updates tally cache on vote, and allows WebMCP agent downgrade', async () => {
    process.env.CONVEX_SITE_URL = 'https://convex.example.cloud';
    process.env.CONVEX_TENANT_RELAY_SECRET = 'tenant-relay-secret';
    const authedCtx = ctx({ [TRUSTED_USER_ID_HEADER]: 'user_pro_42' });

    // Seed detail in Redis without voteTallies
    redisState.rows.set('investigations:detail:v1:inv-red-sea-ais-2026', {
      investigation: {
        investigationId: 'inv-red-sea-ais-2026',
        title: 'Red Sea AIS dark transit',
        domain: 'maritime',
        status: 'active',
        thesisSummary: 'Elevated dark transit.',
        nullHypothesisSummary: 'Transponder outage.',
        forecastProbability: 0.72,
        baseRateBaseline: 0.2,
        createdAt: 1_796_000_000_000,
        updatedAt: 1_796_004_000_000,
      },
    });

    // 400 domain rejection -> ValidationError
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'INVESTIGATION_NOT_SUBSCRIBABLE',
      message: 'Investigation is retracted',
    }), { status: 400 })) as unknown as typeof fetch;
    await expect(
      investigationsHandler.subscribeInvestigationTripwire(authedCtx, {
        investigationId: 'inv-red-sea-ais-2026',
        subscribed: true,
        clientRequestId: '',
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    // 409 cap error carries public error envelope metadata
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'SUBSCRIPTION_LIMIT_REACHED',
      message: 'Maximum 25 active subscriptions reached',
    }), { status: 409 })) as unknown as typeof fetch;
    const capErr = await investigationsHandler.subscribeInvestigationTripwire(authedCtx, {
      investigationId: 'inv-red-sea-ais-2026',
      subscribed: true,
      clientRequestId: '',
    }).catch((err: unknown) => err);
    expect(capErr).toBeInstanceOf(ApiError);
    expect((capErr as { statusCode?: number }).statusCode).toBe(409);
    expect((capErr as { httpResponseMetadata?: { envelope?: string } }).httpResponseMetadata?.envelope).toBe('error');

    // WebMCP voterKind downgrade header -> voterKind 'agent' + updates Redis tally cache visible to getInvestigation
    let capturedVoterKind: unknown = null;
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedVoterKind = body.voterKind;
      return new Response(JSON.stringify({
        investigationId: body.investigationId,
        verdict: body.verdict,
        voterKind: body.voterKind,
        tallies: { humanSignal: 2, humanSlop: 0, agentSignal: 1, agentSlop: 0 },
        idempotent: false,
      }), { status: 200 });
    }) as unknown as typeof fetch;

    const webMcpCtx = ctx({
      [TRUSTED_USER_ID_HEADER]: 'user_pro_42',
      'x-worldmonitor-voter-kind': 'agent',
    });
    const voteRes = await investigationsHandler.voteInvestigation(webMcpCtx, {
      investigationId: 'inv-red-sea-ais-2026',
      verdict: 'signal',
      reasonCode: 'Confirmed_Signal',
      clientRequestId: 'webmcp-vote-1',
    });
    expect(capturedVoterKind).toBe('agent');
    expect(voteRes.voterKind).toBe('agent');

    const detail = await investigationsHandler.getInvestigation(ctx(), {
      investigationId: 'inv-red-sea-ais-2026',
    });
    expect(detail.voteTallies).toEqual({
      humanSignal: 2,
      humanSlop: 0,
      agentSignal: 1,
      agentSlop: 0,
    });
    delete process.env.CONVEX_TENANT_RELAY_SECRET;
  });
});
