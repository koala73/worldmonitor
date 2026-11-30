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
  setCachedJson: async (key: string) => {
    redisState.writes.push(key);
    return true;
  },
  cachedFetchJson: async () => {
    throw new Error('cachedFetchJson forbidden in investigations RPCs');
  },
}));

import { investigationsHandler } from '../worldmonitor/investigations/v1/handler';
import {
  createInvestigationsServiceRoutes,
  ValidationError,
} from '../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { PUBLIC_NO_AUTH_RPC_PATHS } from '../gateway';
import { getRpcNoStoreReasonFromPayload } from '../_shared/cache-contract';

const ctx = () => ({
  request: new Request('https://www.worldmonitor.app/api/investigations/v1/list-investigations'),
  headers: {},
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

  it('registers all four read routes in PUBLIC_NO_AUTH_RPC_PATHS and sebuf router', () => {
    const expectedPaths = [
      '/api/investigations/v1/list-investigations',
      '/api/investigations/v1/get-investigation',
      '/api/investigations/v1/list-zero-day-sensors',
      '/api/investigations/v1/get-sensor-health',
    ];
    for (const p of expectedPaths) {
      expect(PUBLIC_NO_AUTH_RPC_PATHS.has(p)).toBe(true);
    }
    const routes = createInvestigationsServiceRoutes(investigationsHandler);
    expect(routes.map((r) => r.path).sort()).toEqual(expectedPaths.sort());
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
});
