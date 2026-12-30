/**
 * Individual ship positions (MMSI + coordinates) stay inside the World Monitor
 * apps (#11665). The licence of the incoming AIS feed forbids making position
 * reports available to third parties through an interface, so the gateway
 * removes `include_candidates` and `include_tankers` from every request that
 * is not an anonymous app session or a desktop-scope key. Density zones,
 * disruptions and counts stay for every caller, and the reply says
 * `positionsWithheld: true` so a client can tell "withheld" from "none".
 *
 * Harness: the REAL gateway, the REAL generated maritime routes and the REAL
 * get-vessel-snapshot handler, over the fake Upstash Redis, a stubbed Convex
 * (key validation + entitlements) and a stubbed AIS relay that always returns
 * reports, whatever the request asks for. The relay URL is recorded so each
 * case proves what the handler asked for, not only what came back.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, before, beforeEach, describe, it } from 'node:test';

import { createDomainGateway, serverOptions } from '../server/gateway.ts';
import { createMaritimeServiceRoutes } from '../src/generated/server/worldmonitor/maritime/v1/service_server.ts';
import { maritimeHandler } from '../server/worldmonitor/maritime/v1/handler.ts';
import { __resetEntitlementNegativeCacheForTests } from '../server/_shared/entitlement-check.ts';
import { __clearLocalUnavailableBackoffForTests, __resetKeyPrefixCacheForTests } from '../server/_shared/redis.ts';
import { getEntitlementFeatures } from '../convex/config/productCatalog.ts';
import {
  signInternalMcpRequest,
  INTERNAL_MCP_SIG_HEADER,
  INTERNAL_MCP_USER_ID_HEADER,
  INTERNAL_MCP_NONCE_HEADER,
} from '../server/_shared/mcp-internal-hmac.ts';
import { issueSessionToken } from '../api/_session.js';
import { installRedis } from './helpers/fake-upstash-redis.mts';

const PATH = '/api/maritime/v1/get-vessel-snapshot';
const RELAY = 'https://relay.test';
const OPERATOR_KEY = 'operator_key_for_vessel_positions_test';
const HMAC_SECRET = 'vessel-positions-internal-hmac-secret-32bytes-xxxxxxxx';

const ENV_KEYS = [
  'CONVEX_SITE_URL', 'CONVEX_SERVER_SHARED_SECRET', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN',
  'VERCEL_ENV', 'WORLDMONITOR_VALID_KEYS', 'API_RATE_LIMIT_ENFORCE', 'DODO_PAYMENTS_ENVIRONMENT',
  'LOCAL_API_MODE', 'WS_RELAY_URL', 'RELAY_SHARED_SECRET', 'WM_SESSION_SECRET', 'MCP_INTERNAL_HMAC_SECRET',
] as const;
const ORIGINAL_ENV = new Map<string, string | undefined>();
const ORIGINAL_FETCH = globalThis.fetch;

const gateway = createDomainGateway(createMaritimeServiceRoutes(maritimeHandler, serverOptions));
const ctx = { waitUntil: () => {} };

// ── Relay stub: always answers with reports ─────────────────────────────────
const relayUrls: URL[] = [];
const REPORT = { mmsi: '211000001', name: 'TEST SHIP', lat: 54.1, lon: 7.9, shipType: 35, heading: 90, speed: 12, course: 91, timestamp: Date.now() };
function relayBody() {
  return {
    sequence: 7,
    status: { connected: true, vessels: 1234, messages: 99, currentPositionReady: true },
    density: [{ id: 'z1', name: 'North Sea', lat: 55, lon: 3, intensity: 0.7, deltaPct: 4, shipsPerDay: 310, note: '' }],
    disruptions: [{ id: 'd1', name: 'Gap', type: 'gap_spike', lat: 26.5, lon: 56.3, severity: 'high', changePct: 40, windowHours: 6, darkShips: 3, vesselCount: 20, region: 'Gulf', description: 'AIS gap spike' }],
    candidateReports: [{ ...REPORT, timestamp: Date.now() }],
    tankerReports: [{ ...REPORT, mmsi: '211000002', shipType: 82, timestamp: Date.now() }],
  };
}

// ── Convex stub ─────────────────────────────────────────────────────────────
type KeyRow = { id: string; userId: string; name: string; keyKind: 'api' | 'desktop'; activeKeyRank?: number };
const keysByHash = new Map<string, KeyRow>();
const entitlementsByUser = new Map<string, Record<string, unknown>>();
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
let keySeq = 0;
function mintKey(row: Omit<KeyRow, 'id'>): string {
  keySeq += 1;
  const key = `wm_${(0xa000 + keySeq).toString(16).padStart(40, '0')}`;
  keysByHash.set(sha256(key), { id: `key_${keySeq}`, activeKeyRank: 0, ...row });
  return key;
}
function grant(userId: string, planKey: string) {
  entitlementsByUser.set(userId, { planKey, validUntil: Date.now() + 86_400_000, features: getEntitlementFeatures(planKey) });
}

// Each test reads its own 1° bbox: the handler's in-process cache is keyed by
// (candidates, tankers, quantized bbox) and outlives a test, so a shared slot
// would make relay-URL assertions depend on test order.
let boxSeq = 0;
function freshBox(): string {
  boxSeq += 1;
  const lat = 10 + boxSeq;
  return `sw_lat=${lat}.2&sw_lon=10.2&ne_lat=${lat}.8&ne_lon=10.8`;
}
const POSITION_QUERY = 'include_candidates=true&include_tankers=true';

type Snapshot = {
  snapshot?: { candidateReports?: unknown[]; tankerReports?: unknown[]; densityZones?: unknown[]; disruptions?: unknown[]; status?: { vessels?: number } };
  dataAvailable?: boolean;
  positionsWithheld?: boolean;
};

async function read(res: Response) {
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return JSON.parse(text) as Snapshot;
}

function assertWithheld(body: Snapshot, label: string) {
  assert.equal(body.dataAvailable, true, `${label}: snapshot still served`);
  assert.deepEqual(body.snapshot?.candidateReports ?? [], [], `${label}: no candidate positions`);
  assert.deepEqual(body.snapshot?.tankerReports ?? [], [], `${label}: no tanker positions`);
  assert.equal(body.snapshot?.densityZones?.length, 1, `${label}: density kept`);
  assert.equal(body.snapshot?.disruptions?.length, 1, `${label}: disruptions kept`);
  assert.equal(body.snapshot?.status?.vessels, 1234, `${label}: counts kept`);
  assert.equal(body.positionsWithheld, true, `${label}: reply says positions were withheld`);
}

function assertPositions(body: Snapshot, label: string) {
  assert.equal(body.snapshot?.candidateReports?.length, 1, `${label}: candidate positions served`);
  assert.equal(body.snapshot?.tankerReports?.length, 1, `${label}: tanker positions served`);
  assert.notEqual(body.positionsWithheld, true, `${label}: not marked withheld`);
}

function lastRelayAsked() {
  const url = relayUrls.at(-1);
  assert.ok(url, 'the handler reached the relay');
  return { candidates: url.searchParams.get('candidates'), tankers: url.searchParams.get('tankers') };
}

function assertNoSharedCacheEntry(res: Response, label: string) {
  assert.equal(res.headers.get('Cache-Control'), 'no-store', `${label}: Cache-Control must be no-store`);
  assert.equal(res.headers.get('CDN-Cache-Control'), null, `${label}: no CDN entry`);
  assert.equal(res.headers.get('Vercel-CDN-Cache-Control'), null, `${label}: no Vercel CDN entry`);
}

let session: string;
const get = (query: string, headers: Record<string, string>) =>
  gateway(new Request(`https://api.worldmonitor.app${PATH}?${query}`, { headers: { 'x-real-ip': '192.0.2.44', ...headers } }), ctx);

before(() => {
  for (const name of ENV_KEYS) ORIGINAL_ENV.set(name, process.env[name]);
});

beforeEach(async () => {
  process.env.CONVEX_SITE_URL = 'https://convex.test';
  process.env.CONVEX_SERVER_SHARED_SECRET = 'vessel-positions-shared-secret';
  process.env.WORLDMONITOR_VALID_KEYS = OPERATOR_KEY;
  process.env.WS_RELAY_URL = RELAY;
  process.env.WM_SESSION_SECRET = 'vessel-positions-session-secret-at-least-32-chars';
  process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
  delete process.env.API_RATE_LIMIT_ENFORCE;
  delete process.env.DODO_PAYMENTS_ENVIRONMENT;
  delete process.env.LOCAL_API_MODE;
  keysByHash.clear();
  entitlementsByUser.clear();
  relayUrls.length = 0;
  __resetEntitlementNegativeCacheForTests();
  __resetKeyPrefixCacheForTests();
  __clearLocalUnavailableBackoffForTests();
  installRedis({});
  const redisFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(`${RELAY}/ais/snapshot`)) {
      relayUrls.push(new URL(url));
      return Response.json(relayBody());
    }
    if (url.endsWith('/api/internal-validate-api-key')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { keyHash?: string };
      return Response.json(keysByHash.get(body.keyHash ?? '') ?? null);
    }
    if (url.endsWith('/api/internal-entitlements')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { userId?: string };
      return Response.json(entitlementsByUser.get(body.userId ?? '') ?? null);
    }
    return redisFetch(input, init);
  }) as typeof fetch;
  session = (await issueSessionToken()).token;
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  for (const name of ENV_KEYS) {
    const value = ORIGINAL_ENV.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('vessel positions stay in the World Monitor apps (#11665)', { concurrency: 1 }, () => {
  it('an anonymous app session still gets candidate and tanker positions', async () => {
    const res = await get(`${POSITION_QUERY}&${freshBox()}`, { 'X-WorldMonitor-Key': session, Origin: 'https://www.worldmonitor.app' });
    assertPositions(await read(res), 'session');
    assert.deepEqual(lastRelayAsked(), { candidates: 'true', tankers: 'true' });
    assertNoSharedCacheEntry(res, 'session');
  });

  it('a desktop-scope key still gets positions', async () => {
    grant('pro_owner', 'pro_monthly');
    const key = mintKey({ userId: 'pro_owner', name: 'laptop', keyKind: 'desktop' });
    const res = await get(`${POSITION_QUERY}&${freshBox()}`, { 'X-Api-Key': key });
    assertPositions(await read(res), 'desktop key');
    assert.deepEqual(lastRelayAsked(), { candidates: 'true', tankers: 'true' });
    assertNoSharedCacheEntry(res, 'desktop key');
  });

  it('an api-scope user key gets density, disruptions and counts but no positions', async () => {
    grant('api_owner', 'api_starter');
    const key = mintKey({ userId: 'api_owner', name: 'server', keyKind: 'api' });
    const res = await get(`${POSITION_QUERY}&${freshBox()}`, { 'X-Api-Key': key });
    assertWithheld(await read(res), 'api key');
    assert.deepEqual(lastRelayAsked(), { candidates: 'false', tankers: null }, 'the handler never asks the relay for positions');
    assertNoSharedCacheEntry(res, 'api key');
  });

  it('an operator (enterprise) key gets no positions', async () => {
    const res = await get(`${POSITION_QUERY}&${freshBox()}`, { 'X-WorldMonitor-Key': OPERATOR_KEY });
    assertWithheld(await read(res), 'enterprise key');
    assertNoSharedCacheEntry(res, 'enterprise key');
  });

  it('a tester or widget key cookie outranks the session it travels with and gets no positions', async () => {
    for (const cookie of ['__Host-wm-widget-key', '__Host-wm-pro-key']) {
      const res = await get(`${POSITION_QUERY}&${freshBox()}`, {
        'X-WorldMonitor-Key': session,
        Cookie: `${cookie}=${OPERATOR_KEY}`,
        Origin: 'https://www.worldmonitor.app',
      });
      assertWithheld(await read(res), cookie);
    }
  });

  it('an internal MCP call gets no positions, and its reply is never a shared cache entry', async () => {
    grant('mcp_user', 'pro_monthly');
    const url = `https://api.worldmonitor.app${PATH}?${POSITION_QUERY}&${freshBox()}`;
    const signed = await signInternalMcpRequest({ method: 'GET', url, body: null, userId: 'mcp_user', secret: HMAC_SECRET });
    const res = await gateway(new Request(url, {
      headers: {
        'x-real-ip': '192.0.2.45',
        [INTERNAL_MCP_SIG_HEADER]: signed.signature,
        [INTERNAL_MCP_USER_ID_HEADER]: signed.userId,
        [INTERNAL_MCP_NONCE_HEADER]: signed.nonce,
      },
    }), ctx);
    assertWithheld(await read(res), 'internal MCP');
    assertNoSharedCacheEntry(res, 'internal MCP');
  });

  it('a POST-to-GET body cannot ask for positions with a key', async () => {
    grant('api_owner', 'api_starter');
    const key = mintKey({ userId: 'api_owner', name: 'server', keyKind: 'api' });
    for (const body of [
      { include_candidates: true, include_tankers: true },
      { include_candidates: ['true', 'true'], include_tankers: ['false', 'true'] },
    ]) {
      const box = Object.fromEntries(new URLSearchParams(freshBox()));
      const payload = JSON.stringify({ ...box, ...body });
      const res = await gateway(new Request(`https://api.worldmonitor.app${PATH}`, {
        method: 'POST',
        headers: { 'X-Api-Key': key, 'Content-Type': 'application/json', 'Content-Length': String(payload.length), 'x-real-ip': '192.0.2.46' },
        body: payload,
      }), ctx);
      assertWithheld(await read(res), `POST ${JSON.stringify(body)}`);
      assert.deepEqual(lastRelayAsked(), { candidates: 'false', tankers: null });
    }
  });

  it('repeated or percent-encoded parameter names cannot slip past the strip', async () => {
    const queries = [
      'include_candidates=false&include_candidates=true&include_tankers=false&include_tankers=true',
      'include%5Fcandidates=true&include%5Ftankers=true',
      'include_candidates=true&include_tankers=true&include_candidates=true',
    ];
    for (const query of queries) {
      const res = await get(`${query}&${freshBox()}`, { 'X-WorldMonitor-Key': OPERATOR_KEY });
      assertWithheld(await read(res), query);
      assert.deepEqual(lastRelayAsked(), { candidates: 'false', tankers: null }, query);
    }
  });

  it('a keyed request after a session request for the same URL is not served the session\'s cached positions', async () => {
    const query = `${POSITION_QUERY}&${freshBox()}`;
    const first = await get(query, { 'X-WorldMonitor-Key': session, Origin: 'https://www.worldmonitor.app' });
    assertPositions(await read(first), 'session first');
    const second = await get(query, { 'X-WorldMonitor-Key': OPERATOR_KEY });
    assertWithheld(await read(second), 'key second');
    assertNoSharedCacheEntry(first, 'session first');
    assertNoSharedCacheEntry(second, 'key second');
  });

  it('a session request after a keyed request for the same URL still gets positions', async () => {
    const query = `${POSITION_QUERY}&${freshBox()}`;
    assertWithheld(await read(await get(query, { 'X-WorldMonitor-Key': OPERATOR_KEY })), 'key first');
    assertPositions(await read(await get(query, { 'X-WorldMonitor-Key': session, Origin: 'https://www.worldmonitor.app' })), 'session second');
  });

  // Browser cache entries are keyed by URL and Origin, not by credential. A
  // browser that switches between a session and a tester cookie must not reuse
  // a reply made for the other one, so a reply to a position request is never
  // stored, whichever way the gateway decided.
  it('a reply to a position request is never stored by the browser, allowed or withheld', async () => {
    const query = () => `${POSITION_QUERY}&${freshBox()}`;
    const allowed = await get(query(), { 'X-WorldMonitor-Key': session, Origin: 'https://www.worldmonitor.app' });
    assertPositions(await read(allowed), 'session');
    assertNoSharedCacheEntry(allowed, 'session reply');
    const withheld = await get(query(), { 'X-WorldMonitor-Key': OPERATOR_KEY });
    assertWithheld(await read(withheld), 'operator key');
    assertNoSharedCacheEntry(withheld, 'withheld reply');
    const density = await get(freshBox(), { 'X-WorldMonitor-Key': session, Origin: 'https://www.worldmonitor.app' });
    await read(density);
    assert.notEqual(density.headers.get('Cache-Control'), 'no-store', 'a density-only poll keeps its cache tier');
  });

  it('a request that never asked for positions is not marked withheld', async () => {
    const res = await get(freshBox(), { 'X-WorldMonitor-Key': OPERATOR_KEY });
    const body = await read(res);
    assert.notEqual(body.positionsWithheld, true);
    assert.equal(body.snapshot?.densityZones?.length, 1);
  });

  for (const mode of ['docker', 'tauri-sidecar']) {
    it(`a ${mode} deployment serves its own relay to its operator keys unchanged`, async () => {
      process.env.LOCAL_API_MODE = mode;
      const res = await get(`${POSITION_QUERY}&${freshBox()}`, { 'X-WorldMonitor-Key': OPERATOR_KEY });
      assertPositions(await read(res), mode);
    });
  }

  it('an unreachable relay still says positions were withheld', async () => {
    const stubbed = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return url.startsWith(RELAY) ? new Response('down', { status: 503 }) : stubbed(input, init);
    }) as typeof fetch;
    const body = await read(await get(`${POSITION_QUERY}&${freshBox()}`, { 'X-WorldMonitor-Key': OPERATOR_KEY }));
    assert.equal(body.dataAvailable, false);
    assert.equal(body.positionsWithheld, true);
  });
});
