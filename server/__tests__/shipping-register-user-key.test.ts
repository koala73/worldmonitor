// @vitest-environment node
import { createHash } from 'node:crypto';
import { beforeEach, afterEach, expect, test, vi } from 'vitest';

const keyA = `wm_${'a'.repeat(40)}`;
const keyB = `wm_${'b'.repeat(40)}`;
const invalidKey = `wm_${'c'.repeat(40)}`;
const hash = (key: string) => createHash('sha256').update(key).digest('hex');
const validateUserApiKey = vi.fn(async (key: string) => key === keyA ? { userId: 'owner-a' } : key === keyB ? { userId: 'owner-b' } : null);
vi.mock('../_shared/user-api-key', async (importOriginal) => ({
  ...await importOriginal<typeof import('../_shared/user-api-key')>(),
  validateUserApiKey: (...args: [string]) => validateUserApiKey(...args),
  // The gateway resolves wm_ keys through the desktop-aware principal (plan
  // 2026-10-25-001 U4). Delegate to the same spy so the call order these tests
  // script (gateway first, handler second) is unchanged; an `api` principal
  // with rank 0 is today's API customer.
  validateUserApiKeyPrincipal: async (key: string) => {
    const result = await validateUserApiKey(key);
    return result ? { ...result, keyId: 'k', keyKind: 'api' as const, keyHash: hash(key), activeKeyRank: 0 } : null;
  },
}));
const active = { planKey: 'api_starter', features: { tier: 2, apiAccess: true, apiRateLimit: 60, apiDailyAllowance: 1000 }, validUntil: Date.now() + 86400000 };
let apiAccess = true;
vi.mock('../_shared/entitlement-check', async (importOriginal) => ({
  ...await importOriginal<typeof import('../_shared/entitlement-check')>(),
  getEntitlements: vi.fn(async () => ({ ...active, features: { ...active.features, apiAccess } })),
  isEntitlementBackendConfigured: () => true,
}));
vi.mock('../_shared/rate-limit', async (importOriginal) => ({
  ...await importOriginal<typeof import('../_shared/rate-limit')>(),
  checkRateLimit: vi.fn().mockResolvedValue(null),
  checkFailClosedScopedIpRateLimit: vi.fn().mockResolvedValue(null),
  checkEndpointRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock('../_shared/api-key-rate-limit', () => ({
  checkBurst: vi.fn().mockResolvedValue({ ok: true }),
  reserveDailyMeter: vi.fn().mockResolvedValue({ count: 1, overLimit: false, metered: true, retryAfterSec: 100, rollback: async () => {} }),
  rateLimitHeaders: () => ({}), ENTERPRISE_API_RATE_LIMIT: 1000,
}));
const records = new Map<string, Record<string, unknown>>();
const getCachedJson = vi.fn(async (key: string) => records.get(key) ?? null);
const setCachedJson = vi.fn(async (key: string, value: Record<string, unknown>, _ttl: number) => { records.set(key, value); });
// Verb whose command the fake store rejects (e.g. OOM), or null for none.
let failVerb: string | null = null;
// Runs once before the next persist EVAL, standing in for a concurrent worker write.
let beforePersist: (() => void) | null = null;
const stored = (key: string) => {
  const value = records.get(key);
  return value == null ? null : typeof value === 'string' ? value : JSON.stringify(value);
};
function persistEval(command: string[]) {
  const [, , , recordKey, ownerKey, allKey, quotaKey, expected, next, ttl, id] = command;
  if (beforePersist) { const hook = beforePersist; beforePersist = null; hook(); }
  expect(ttl).toBe(String(86400 * 30));
  if (stored(recordKey) !== expected) return { result: 0 };
  records.set(recordKey, JSON.parse(next));
  for (const key of [ownerKey, allKey, quotaKey]) {
    const members = (records.get(key) as { members?: string[] } | undefined)?.members ?? [];
    if (!members.includes(id)) members.push(id);
    records.set(key, { members });
  }
  return { result: 1 };
}
function pipelineResult(commands: string[][]) {
  return commands.map(command => {
    if (command[0] === failVerb) return { error: 'OOM command not allowed when used memory > maxmemory' };
    if (command[0] === 'EVAL' && command[1] === REGISTER_WEBHOOK_SCRIPT) {
      const [, , , recordKey, ownerKey, allKey, quotaKey, raw, id] = command;
      records.set(recordKey, JSON.parse(raw));
      for (const key of [ownerKey, allKey, quotaKey]) {
        const members = (records.get(key) as { members?: string[] } | undefined)?.members ?? [];
        if (!members.includes(id)) members.push(id);
        records.set(key, { members });
      }
      return { result: 1 };
    }
    if (command[0] === 'EVAL') return persistEval(command);
    if (command[0] === 'GET') return { result: stored(command[1]) };
    if (command[0] === 'SSCAN') return { result: ['0', []] };
    if (command[0] === 'SET') {
      records.set(command[1], JSON.parse(command[2]));
      return { result: 'OK' };
    }
    if (command[0] === 'SADD') {
      const members = (records.get(command[1]) as { members?: string[] } | undefined)?.members ?? [];
      if (!members.includes(command[2])) members.push(command[2]);
      records.set(command[1], { members });
      return { result: 1 };
    }
    return { result: 1 };
  });
}
const runRedisPipeline = vi.fn(async (commands: string[][]) => pipelineResult(commands));
// MULTI/EXEC: a command rejected at queue time aborts EXEC, so nothing applies
// and the REST helper returns [].
const transactionResult = async (commands: string[][]) => (
  commands.some(command => command[0] === failVerb) ? [] : pipelineResult(commands)
);
const runRedisTransaction = vi.fn(transactionResult);
const registrationCommands = () => {
  const call = runRedisPipeline.mock.calls.find(([commands]) => (
    commands[0]?.[1] === REGISTER_WEBHOOK_SCRIPT
  ));
  expect(call).toBeDefined();
  return call![0];
};
vi.mock('../_shared/redis', async (importOriginal) => ({
  ...await importOriginal<typeof import('../_shared/redis')>(),
  runRedisPipeline: (...args: [string[][]]) => runRedisPipeline(...args),
  runRedisTransaction: (...args: [string[][]]) => runRedisTransaction(...args),
  getCachedJson: (key: string) => getCachedJson(key),
  readCachedJson: async (key: string) => {
    const value = await getCachedJson(key);
    return value == null ? { status: 'miss' } : { status: 'hit', value };
  },
  setCachedJson: (key: string, value: Record<string, unknown>, ttl: number) => setCachedJson(key, value, ttl),
}));

import { createDomainGateway, serverOptions } from '../gateway';
import { createShippingV2ServiceRoutes } from '../../src/generated/server/worldmonitor/shipping/v2/service_server';
import statusHandler from '../../api/v2/shipping/webhooks/[subscriberId]';
import actionHandler from '../../api/v2/shipping/webhooks/[subscriberId]/[action]';
import { registerWebhook, REGISTER_WEBHOOK_SCRIPT } from '../worldmonitor/shipping/v2/register-webhook';
import { checkFailClosedScopedIpRateLimit } from '../_shared/rate-limit';
const registerHandler = vi.fn(registerWebhook);
const routes = createShippingV2ServiceRoutes({ listWebhooks: vi.fn(), registerWebhook: registerHandler, routeIntelligence: vi.fn() }, serverOptions);
const gateway = createDomainGateway(routes);
const payload = { callbackUrl: 'https://93.184.216.34/hook', chokepointIds: ['suez'], alertThreshold: 50 };
const request = (key?: string, extra: Record<string, string> = {}, body = payload) => new Request('https://www.worldmonitor.app/api/v2/shipping/webhooks', {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'X-Api-Key': key } : {}), ...extra }, body: JSON.stringify(body),
});
const context = { waitUntil: () => {} };
beforeEach(() => {
  apiAccess = true; records.clear(); vi.clearAllMocks();
  runRedisPipeline.mockReset();
  runRedisPipeline.mockImplementation(async (commands: string[][]) => pipelineResult(commands));
  runRedisTransaction.mockReset();
  runRedisTransaction.mockImplementation(transactionResult);
  failVerb = null;
  beforePersist = null;
  vi.mocked(checkFailClosedScopedIpRateLimit).mockResolvedValue(null);
  validateUserApiKey.mockReset().mockImplementation(async (key: string) => key === keyA ? { userId: 'owner-a' } : key === keyB ? { userId: 'owner-b' } : null);
  vi.stubEnv('WORLDMONITOR_VALID_KEYS', 'enterprise-test');
});
afterEach(() => vi.unstubAllEnvs());

for (const key of [keyA, keyB]) {
  test(`gateway registration stores the verified credential owner: ${key.slice(-1)}`, async () => {
    const response = await gateway(request(key, { 'x-user-id': 'forged-other-owner' }), context);
    expect(registerHandler).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.subscriberId).toMatch(/^wh_[a-f0-9]{24}$/);
    expect(body.secret).toMatch(/^[a-f0-9]{64}$/);
    const commands = registrationCommands();
    const record = JSON.parse(commands[0][7]);
    expect(record).toMatchObject({ ...payload, ownerTag: hash(key), subscriberId: body.subscriberId, secret: body.secret, active: true });
    expect(commands[0].slice(2, 7)).toEqual([
      '4', `webhook:sub:${body.subscriberId}:v1`, `webhook:owner:${hash(key)}:v1`,
      'webhook:all:v1', `webhook:owner:${hash(`webhook-user:owner-${key.slice(-1)}`)}:v1`,
    ]);
    expect(record.quotaTag).toBe(hash(`webhook-user:owner-${key.slice(-1)}`));
    expect(commands[0].slice(8)).toEqual([body.subscriberId, String(86400 * 30), '5']);
  });
}

test('revoked key cannot register using a forged identity or enterprise cookie', async () => {
  const response = await gateway(request(invalidKey, { 'x-user-id': 'owner-a', Cookie: '__Host-wm-pro-key=enterprise-test' }), context);
  expect(response.status).toBe(401);
  expect(runRedisPipeline).not.toHaveBeenCalled();
});

test('key without API access cannot write registrations', async () => {
  apiAccess = false;
  expect((await gateway(request(keyA), context)).status).toBe(403);
  expect(runRedisPipeline).not.toHaveBeenCalled();
});

test('direct invalid-key registration rejects and sanitizes the internal sentinel', async () => {
  await expect(registerWebhook({ request: request(invalidKey, { 'x-user-id': 'owner-a' }), pathParams: {}, headers: {} }, payload)).rejects.toMatchObject({ statusCode: 401, message: 'Invalid API key' });
  expect(runRedisPipeline).not.toHaveBeenCalled();
});

test('direct no-key registration cannot create an anonymous owner', async () => {
  await expect(registerWebhook({ request: request(undefined, { 'x-user-id': 'owner-a' }), pathParams: {}, headers: {} }, payload)).rejects.toMatchObject({ statusCode: 401 });
  expect(runRedisPipeline).not.toHaveBeenCalled();
});

test('handler validation outage after gateway acceptance fails closed', async () => {
  validateUserApiKey.mockResolvedValueOnce({ userId: 'owner-a' }).mockRejectedValueOnce(new Error('synthetic outage'));
  const response = await gateway(request(keyA), context);
  expect(registerHandler).toHaveBeenCalledOnce();
  expect(response.status).toBe(503);
  expect(runRedisPipeline).not.toHaveBeenCalled();
});

test('validated user key still cannot register a private callback', async () => {
  expect((await gateway(request(keyA, {}, { ...payload, callbackUrl: 'https://127.0.0.1/hook' }), context)).status).toBe(400);
  expect(runRedisPipeline).not.toHaveBeenCalled();
});

test('enterprise cookie keeps its owner with an anonymous header', async () => {
  expect((await gateway(request('wms_anonymous', { Cookie: '__Host-wm-pro-key=enterprise-test' }), context)).status).toBe(200);
  const commands = registrationCommands();
  expect(JSON.parse(commands[0][7]).ownerTag).toBe(hash('enterprise-test'));
  expect(commands[0][4]).toBe(`webhook:owner:${hash('enterprise-test')}:v1`);
});

const manage = (subscriberId: string, action: string, key?: string, extra: Record<string, string> = {}) => {
  const req = new Request(`https://www.worldmonitor.app/api/v2/shipping/webhooks/${subscriberId}${action ? `/${action}` : ''}`, {
    method: action ? 'POST' : 'GET', headers: { ...(key ? { 'X-Api-Key': key } : {}), ...extra },
  });
  return action ? actionHandler(req) : statusHandler(req);
};

test('gateway registrations support owner-only status, rotation and reactivation', async () => {
  const a = await (await gateway(request(keyA), context)).json();
  const b = await (await gateway(request(keyB), context)).json();
  for (const [owner, own, foreign] of [[keyA, a, b], [keyB, b, a]] as const) {
    const status = await manage(own.subscriberId, '', owner);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ subscriberId: own.subscriberId, active: true });
    const before = structuredClone(records);
    for (const action of ['', 'rotate-secret', 'reactivate']) {
      const denied = await manage(foreign.subscriberId, action, owner, { 'x-user-id': 'owner-b' });
      expect(denied.status).toBe(403);
      expect(await denied.text()).not.toContain(foreign.secret);
    }
    expect(records).toEqual(before);
    const rotated = await manage(own.subscriberId, 'rotate-secret', owner);
    expect(rotated.status).toBe(200);
    const body = await rotated.json();
    expect(body.secret).toMatch(/^[a-f0-9]{64}$/);
    expect(body.secret).not.toBe(own.secret);
    const storageKey = `webhook:sub:${own.subscriberId}:v1`;
    expect(records.get(storageKey)?.secret).toBe(body.secret);
    records.set(storageKey, { ...records.get(storageKey), active: false, failureCount: 5, deactivatedAt: '2026-10-01T00:00:00.000Z' });
    expect((await manage(own.subscriberId, 'reactivate', owner)).status).toBe(200);
    expect(records.get(storageKey)).toMatchObject({ active: true, failureCount: 0, secret: body.secret, ownerTag: hash(owner) });
    expect(records.get(storageKey)).not.toHaveProperty('deactivatedAt');
    expect(await (await manage(own.subscriberId, '', owner)).json()).not.toHaveProperty('secret');
  }
});

for (const action of ['', 'rotate-secret', 'reactivate']) {
  test.each([429, 503])(`management ${action || 'status'} stops before key lookup when pre-auth limiter returns %s`, async (status) => {
    vi.mocked(checkFailClosedScopedIpRateLimit).mockResolvedValue(new Response('limited', { status }));
    expect((await manage('wh_test', action, invalidKey)).status).toBe(status);
    expect(checkFailClosedScopedIpRateLimit).toHaveBeenCalledWith(
      expect.any(Request), 'user-api-key:pre-auth-validation', 600, '60 s', expect.any(Object),
    );
    expect(validateUserApiKey).not.toHaveBeenCalled();
    expect(getCachedJson).not.toHaveBeenCalled();
    expect(runRedisPipeline).not.toHaveBeenCalled();
    expect(setCachedJson).not.toHaveBeenCalled();
  });
  test(`management ${action || 'status'} rejects invalid, missing and unentitled keys before storage`, async () => {
    for (const key of [invalidKey, undefined]) {
      const denied = await manage('wh_test', action, key, { 'x-user-id': 'owner-a' });
      expect(denied.status).toBe(401);
      expect(await denied.text()).not.toContain('gateway validation');
    }
    expect((await manage('wh_test', action, invalidKey, { Cookie: '__Host-wm-pro-key=enterprise-test' })).status).toBe(401);
    apiAccess = false;
    expect((await manage('wh_test', action, keyA)).status).toBe(403);
    expect(getCachedJson).not.toHaveBeenCalled();
    expect(runRedisPipeline).not.toHaveBeenCalled();
    expect(setCachedJson).not.toHaveBeenCalled();
  });
  test(`management ${action || 'status'} returns 503 on key lookup outage before storage`, async () => {
    validateUserApiKey.mockRejectedValue(new Error('synthetic outage'));
    const response = await manage('wh_test', action, keyA);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('synthetic outage');
    expect(getCachedJson).not.toHaveBeenCalled();
    expect(runRedisPipeline).not.toHaveBeenCalled();
    expect(setCachedJson).not.toHaveBeenCalled();
  });
  test(`management ${action || 'status'} preserves a premium recheck outage as 503`, async () => {
    validateUserApiKey.mockResolvedValueOnce({ userId: 'owner-a' }).mockRejectedValueOnce(new Error('synthetic outage'));
    expect((await manage('wh_test', action, keyA)).status).toBe(503);
    expect(getCachedJson).not.toHaveBeenCalled();
    expect(runRedisPipeline).not.toHaveBeenCalled();
    expect(setCachedJson).not.toHaveBeenCalled();
  });
  test(`management ${action || 'status'} keeps enterprise cookie credential ownership`, async () => {
    const extra = { Cookie: '__Host-wm-pro-key=enterprise-test' };
    const own = await (await gateway(request('wms_anonymous', extra), context)).json();
    expect((await manage(own.subscriberId, action, 'wms_anonymous', extra)).status).toBe(200);
    expect(records.get(`webhook:sub:${own.subscriberId}:v1`)?.ownerTag).toBe(hash('enterprise-test'));
  });
}

test('management preflight allows POST', async () => {
  const res = await actionHandler(new Request('https://www.worldmonitor.app/api/v2/shipping/webhooks/wh_test/rotate-secret', {
    method: 'OPTIONS',
    headers: { Origin: 'https://worldmonitor.app' },
  }));
  expect(res.status).toBe(204);
  expect(res.headers.get('Access-Control-Allow-Methods')).toBe('POST, OPTIONS');
});

const persistCalls = () => runRedisPipeline.mock.calls
  .map(([commands]) => commands[0])
  .filter((command) => command?.[0] === 'EVAL' && command[1] !== REGISTER_WEBHOOK_SCRIPT);

test('rotate-secret does not echo a secret the store did not confirm', async () => {
  const own = await (await gateway(request(keyA), context)).json();
  failVerb = 'EVAL';
  const rotated = await manage(own.subscriberId, 'rotate-secret', keyA);
  expect(rotated.status).toBe(503);
  const text = await rotated.text();
  expect(text).not.toMatch(/[a-f0-9]{64}/);
  expect(records.get(`webhook:sub:${own.subscriberId}:v1`)?.secret).toBe(own.secret);
});

test('reactivate does not report active when the store write failed', async () => {
  const own = await (await gateway(request(keyA), context)).json();
  records.set(`webhook:sub:${own.subscriberId}:v1`, { ...records.get(`webhook:sub:${own.subscriberId}:v1`), active: false });
  failVerb = 'EVAL';
  const revived = await manage(own.subscriberId, 'reactivate', keyA);
  expect(revived.status).toBe(503);
  expect(await revived.json()).not.toMatchObject({ active: true });
  expect(records.get(`webhook:sub:${own.subscriberId}:v1`)?.active).toBe(false);
});

test('rotate-secret writes the record and both indexes in one compare-and-set', async () => {
  const own = await (await gateway(request(keyA), context)).json();
  const before = stored(`webhook:sub:${own.subscriberId}:v1`);
  const rotated = await manage(own.subscriberId, 'rotate-secret', keyA);
  expect(rotated.status).toBe(200);
  const [command] = persistCalls();
  expect(command.slice(2, 10)).toEqual([
    '4', `webhook:sub:${own.subscriberId}:v1`, `webhook:owner:${hash(keyA)}:v1`, 'webhook:all:v1',
    `webhook:owner:${hash('webhook-user:owner-a')}:v1`,
    before, stored(`webhook:sub:${own.subscriberId}:v1`), String(86400 * 30),
  ]);
  expect(command[10]).toBe(own.subscriberId);
});

for (const action of ['rotate-secret', 'reactivate']) {
  test(`${action} retries against a worker write that landed after the handler read the record`, async () => {
    const own = await (await gateway(request(keyA), context)).json();
    const key = `webhook:sub:${own.subscriberId}:v1`;
    records.set(key, { ...records.get(key), failureCount: 4 });
    beforePersist = () => {
      records.set(key, { ...records.get(key), active: false, failureCount: 5, deactivatedAt: '2026-10-17T12:00:00.000Z' });
    };
    const response = await manage(own.subscriberId, action, keyA);
    expect(response.status).toBe(200);
    expect(persistCalls()).toHaveLength(2);
    const record = records.get(key)!;
    if (action === 'rotate-secret') {
      expect(record).toMatchObject({ active: false, failureCount: 5, secret: (await response.json()).secret });
    } else {
      expect(record).toMatchObject({ active: true, failureCount: 0 });
      expect(record).not.toHaveProperty('deactivatedAt');
    }
  });
}

test('rotate-secret gives up with 503 when the record keeps changing', async () => {
  const own = await (await gateway(request(keyA), context)).json();
  const key = `webhook:sub:${own.subscriberId}:v1`;
  const bump = () => {
    records.set(key, { ...records.get(key), lastDeliveryAt: String(Math.random()) });
    beforePersist = bump;
  };
  beforePersist = bump;
  const rotated = await manage(own.subscriberId, 'rotate-secret', keyA);
  expect(rotated.status).toBe(503);
  expect(await rotated.text()).not.toMatch(/[a-f0-9]{64}/);
  expect(records.get(key)?.secret).toBe(own.secret);
  beforePersist = null;
});

test('rotate-secret answers 404 when the record expires between attempts', async () => {
  const own = await (await gateway(request(keyA), context)).json();
  const key = `webhook:sub:${own.subscriberId}:v1`;
  beforePersist = () => { records.delete(key); };
  expect((await manage(own.subscriberId, 'rotate-secret', keyA)).status).toBe(404);
});
