import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import {
  decryptNotificationSecret,
  encryptNotificationSecret,
  parseNotionTargetFromObject,
  searchNotionTargets,
} from '../server/_shared/notion-oauth';
import { createChannelOAuthState } from '../server/_shared/channel-oauth-state';

const require = createRequire(import.meta.url);
const cryptoCjs = require('../scripts/lib/crypto.cjs');

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

const KEY_B64 = Buffer.alloc(32, 3).toString('base64');
const PAGE_ID = '11111111-1111-1111-1111-111111111111';
const DS_ID = '22222222-2222-2222-2222-222222222222';

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
}

beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (/^ENCRYPTION_KEY_V\d+$/.test(key)) delete process.env[key];
  }
  delete process.env.NOTIFICATION_ENCRYPTION_KEY;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  restoreEnv();
});

describe('server/_shared/notion-oauth helpers', () => {
  it('Web Crypto encrypt/decrypt round-trips cleanly with scripts/lib/crypto.cjs', async () => {
    process.env.NOTIFICATION_ENCRYPTION_KEY = KEY_B64;
    const edgeCipher = await encryptNotificationSecret('ntn_secret_token_123');
    assert.equal(cryptoCjs.decrypt(edgeCipher), 'ntn_secret_token_123');

    const nodeCipher = cryptoCjs.encrypt('ntn_refresh_token_456');
    assert.equal(await decryptNotificationSecret(nodeCipher), 'ntn_refresh_token_456');
  });

  it('parses Notion pages and data sources while skipping archived items', () => {
    const page = parseNotionTargetFromObject({
      object: 'page',
      id: PAGE_ID,
      archived: false,
      url: 'https://www.notion.so/Brief-Hub',
      properties: {
        title: { type: 'title', title: [{ plain_text: 'Brief Hub' }] },
      },
    });
    assert.deepEqual(page, {
      id: PAGE_ID,
      type: 'page',
      title: 'Brief Hub',
      url: 'https://www.notion.so/Brief-Hub',
    });

    const ds = parseNotionTargetFromObject({
      object: 'data_source',
      id: DS_ID,
      title: [{ plain_text: 'Intel Briefs' }],
      properties: {
        Headline: { id: 'title', type: 'title' },
        Date: { type: 'date' },
      },
    });
    assert.deepEqual(ds, {
      id: DS_ID,
      type: 'data_source',
      title: 'Intel Briefs',
      titleProperty: 'title',
    });

    assert.equal(parseNotionTargetFromObject({ object: 'page', id: PAGE_ID, archived: true }), null);
  });

  it('paginates searchNotionTargets across next_cursor batches and fails on unreadable page JSON', async () => {
    const cursors: Array<string | undefined> = [];
    const res = await searchNotionTargets('tok', (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { start_cursor?: string };
      cursors.push(body.start_cursor);
      if (!body.start_cursor) {
        return Response.json({
          results: [{ object: 'page', id: PAGE_ID, properties: { title: { type: 'title', title: [{ plain_text: 'Page 1' }] } } }],
          has_more: true,
          next_cursor: 'cur-2',
        });
      }
      return Response.json({
        results: [{ object: 'data_source', id: DS_ID, title: [{ plain_text: 'DB 2' }], properties: { Name: { type: 'title' } } }],
        has_more: false,
        next_cursor: null,
      });
    }) as typeof fetch);
    assert.equal(res.ok, true);
    assert.deepEqual(cursors, [undefined, 'cur-2']);
    assert.equal(res.targets.length, 2);
    assert.equal(res.targets[1]?.id, DS_ID);
    assert.equal(res.hasMore, false);

    // Unreadable JSON on page 1 must fail rather than returning an empty success list.
    const badFirst = await searchNotionTargets('tok', (async () => new Response('not-json', { status: 200 })) as typeof fetch);
    assert.equal(badFirst.ok, false);

    // Unreadable JSON on page 2 preserves page 1 targets with hasMore: true + nextCursor.
    let pageCalls = 0;
    const badSecond = await searchNotionTargets('tok', (async () => {
      pageCalls += 1;
      if (pageCalls === 1) {
        return Response.json({
          results: [{ object: 'page', id: PAGE_ID, properties: { title: { type: 'title', title: [{ plain_text: 'Page 1' }] } } }],
          has_more: true,
          next_cursor: 'cur-2',
        });
      }
      return new Response('truncated', { status: 200 });
    }) as typeof fetch);
    assert.equal(badSecond.ok, true);
    assert.equal(badSecond.hasMore, true);
    assert.equal(badSecond.nextCursor, 'cur-2');
    assert.equal(badSecond.targets.length, 1);
  });
});

describe('api/notion/oauth/callback', () => {
  it('exchanges code with Basic auth, auto-selects duplicated_template_id, stores tokens, and queues welcome', async () => {
    process.env.NOTION_CLIENT_ID = 'notion-cid';
    process.env.NOTION_CLIENT_SECRET = 'notion-csec';
    process.env.NOTION_REDIRECT_URI = 'https://worldmonitor.app/api/notion/oauth/callback';
    process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash-token';
    process.env.CONVEX_SITE_URL = 'https://convex.test';
    process.env.CONVEX_TENANT_RELAY_SECRET = 'relay-secret';
    process.env.NOTIFICATION_ENCRYPTION_KEY = KEY_B64;

    const startReq = new Request('https://worldmonitor.app/api/notion/oauth/start', {
      method: 'POST',
      headers: { Origin: 'https://worldmonitor.app', Host: 'worldmonitor.app' },
    });
    const oauthState = await createChannelOAuthState('notion', startReq, 'user_notion_1');
    const cookieName = JSON.parse(oauthState.record).cookieName as string;

    const convexPayloads: Record<string, unknown>[] = [];
    let welcomeQueued = false;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith('https://upstash.test') && String(init?.body ?? '').includes('notion-oauth-callback')) {
        const parsed = JSON.parse(String(init?.body ?? '[]'));
        return Array.isArray(parsed[0])
          ? Response.json(parsed.map(() => ({ result: [29, 30] })))
          : Response.json({ result: [29, 30] });
      }
      if (url.startsWith('https://upstash.test/getdel/')) {
        return Response.json({ result: oauthState.record });
      }
      if (url.startsWith('https://upstash.test/lpush/wm:events:queue/')) {
        welcomeQueued = true;
        return Response.json({ result: 1 });
      }
      if (url === 'https://api.notion.com/v1/oauth/token') {
        const auth = new Headers(init?.headers).get('Authorization') ?? '';
        assert.ok(auth.startsWith('Basic '));
        return Response.json({
          access_token: 'ntn_access_abc',
          refresh_token: 'ntn_refresh_xyz',
          expires_in: 28800,
          workspace_name: 'Mosaik Team',
          workspace_id: 'ws_123',
          bot_id: 'bot_456',
          duplicated_template_id: PAGE_ID,
        });
      }
      if (url === `https://api.notion.com/v1/data_sources/${PAGE_ID}`) {
        return new Response('not found', { status: 404 });
      }
      if (url === `https://api.notion.com/v1/pages/${PAGE_ID}`) {
        return Response.json({
          object: 'page',
          id: PAGE_ID,
          properties: { title: { type: 'title', title: [{ plain_text: 'WorldMonitor Briefs' }] } },
        });
      }
      if (url === 'https://convex.test/relay/notification-channels') {
        convexPayloads.push(JSON.parse(String(init?.body ?? '{}')));
        return Response.json({ ok: true, isNew: true, hasTarget: true });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const mod = await import(`../api/notion/oauth/callback.ts?test=${Date.now()}`);
    const waited: Promise<unknown>[] = [];
    const req = new Request('https://worldmonitor.app/api/notion/oauth/callback?code=auth_code&state=state123456789012345678901', {
      headers: {
        Cookie: `${cookieName}=${oauthState.bindValue}`,
        'x-forwarded-for': '203.0.113.10',
      },
    });
    const res = await mod.default(req, { waitUntil: (p: Promise<unknown>) => { waited.push(p); } });
    await Promise.all(waited);

    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('wm:notion_connected'));
    assert.ok(html.includes('"needsTarget":false'));
    assert.equal(convexPayloads.length, 1);
    assert.equal(convexPayloads[0]!.action, 'set-notion-oauth');
    assert.equal(convexPayloads[0]!.notionWorkspaceName, 'Mosaik Team');
    assert.equal(convexPayloads[0]!.notionTargetId, PAGE_ID);
    assert.equal(await decryptNotificationSecret(String(convexPayloads[0]!.tokenEnvelope)), 'ntn_access_abc');
    assert.equal(await decryptNotificationSecret(String(convexPayloads[0]!.refreshTokenEnvelope)), 'ntn_refresh_xyz');
    assert.equal(welcomeQueued, true);
  });

  it('uses ENCRYPTION_KEY_V1 over legacy NOTIFICATION_ENCRYPTION_KEY and does not auto-select without a resolved template', async () => {
    const V1_KEY = Buffer.alloc(32, 9).toString('base64');
    process.env.NOTION_CLIENT_ID = 'notion-cid';
    process.env.NOTION_CLIENT_SECRET = 'notion-csec';
    process.env.NOTION_REDIRECT_URI = 'https://worldmonitor.app/api/notion/oauth/callback';
    process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash-token';
    process.env.CONVEX_SITE_URL = 'https://convex.test';
    process.env.CONVEX_TENANT_RELAY_SECRET = 'relay-secret';
    process.env.NOTIFICATION_ENCRYPTION_KEY = KEY_B64;
    process.env.ENCRYPTION_KEY_V1 = V1_KEY;

    const startReq = new Request('https://worldmonitor.app/api/notion/oauth/start', {
      method: 'POST',
      headers: { Origin: 'https://worldmonitor.app', Host: 'worldmonitor.app' },
    });
    const oauthState = await createChannelOAuthState('notion', startReq, 'user_notion_v1');
    const cookieName = JSON.parse(oauthState.record).cookieName as string;

    const convexPayloads: Record<string, unknown>[] = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith('https://upstash.test') && String(init?.body ?? '').includes('notion-oauth-callback')) {
        const parsed = JSON.parse(String(init?.body ?? '[]'));
        return Array.isArray(parsed[0])
          ? Response.json(parsed.map(() => ({ result: [29, 30] })))
          : Response.json({ result: [29, 30] });
      }
      if (url.startsWith('https://upstash.test/getdel/')) return Response.json({ result: oauthState.record });
      if (url === 'https://api.notion.com/v1/oauth/token') {
        return Response.json({
          access_token: 'ntn_v1_access',
          refresh_token: 'ntn_v1_refresh',
          workspace_name: 'V1 Desk',
          duplicated_template_id: PAGE_ID,
        });
      }
      // Trashed duplicated_template_id resolves to null and must NOT be saved.
      if (url === `https://api.notion.com/v1/data_sources/${PAGE_ID}`) {
        return new Response('not found', { status: 404 });
      }
      if (url === `https://api.notion.com/v1/pages/${PAGE_ID}`) {
        return Response.json({ object: 'page', id: PAGE_ID, in_trash: true });
      }
      if (url === 'https://convex.test/relay/notification-channels') {
        convexPayloads.push(JSON.parse(String(init?.body ?? '{}')));
        return Response.json({ ok: true, isNew: true, hasTarget: false });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const mod = await import(`../api/notion/oauth/callback.ts?test=${Date.now()}-v1`);
    const req = new Request('https://worldmonitor.app/api/notion/oauth/callback?code=auth_code&state=state123456789012345678902', {
      headers: { Cookie: `${cookieName}=${oauthState.bindValue}`, 'x-forwarded-for': '203.0.113.11' },
    });
    const res = await mod.default(req, { waitUntil: () => {} });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('"needsTarget":true'));
    assert.equal(convexPayloads.length, 1);
    assert.equal(convexPayloads[0]!.notionTargetId, undefined);
    // Both Web Crypto and scripts/lib/crypto.cjs decrypt using ENCRYPTION_KEY_V1 cleanly with a v1: envelope.
    assert.ok(String(convexPayloads[0]!.tokenEnvelope).startsWith('v1:'));
    assert.equal(await decryptNotificationSecret(String(convexPayloads[0]!.tokenEnvelope)), 'ntn_v1_access');
    assert.equal(cryptoCjs.decrypt(String(convexPayloads[0]!.tokenEnvelope)), 'ntn_v1_access');
  });
});

describe('api/notification-channels Notion actions', () => {
  async function importFresh() {
    process.env.CONVEX_SITE_URL = 'https://convex.test';
    process.env.CONVEX_TENANT_RELAY_SECRET = 'relay-secret';
    process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash-token';
    process.env.NOTIFICATION_ENCRYPTION_KEY = KEY_B64;
    return import(`../api/notification-channels.ts?test=${Date.now()}-${Math.random()}`);
  }

  function makeReq(body: Record<string, unknown>): Request {
    return new Request('https://worldmonitor.app/api/notification-channels', {
      method: 'POST',
      headers: {
        Origin: 'https://worldmonitor.app',
        Authorization: 'Bearer clerk-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  }

  it('lists shared targets, saves config, and queues test sends for Pro callers while blocking Free callers', async () => {
    const mod = await importFresh();
    const tokenEnvelope = await encryptNotificationSecret('ntn_live_tok');
    const relayCalls: Record<string, unknown>[] = [];
    let queuedWelcome = '';

    // Free caller is denied with 403 pro_required for list-notion-targets, set-notion-config, and send-test.
    mod.__setNotificationChannelsDepsForTests({
      validateBearerToken: mock.fn(async () => ({ valid: true, userId: 'user_free' })),
      getEntitlements: mock.fn(async () => ({
        planKey: 'free',
        features: { tier: 0 },
        validUntil: null,
      })),
      checkScopedRateLimit: mock.fn(async () => ({ allowed: true, degraded: false })),
      fetch: async () => { throw new Error('should not call downstream for free user'); },
      captureSilentError: mock.fn(async () => {}),
    });

    for (const body of [
      { action: 'list-notion-targets' },
      { action: 'set-notion-config', notionTargetId: PAGE_ID, notionTargetType: 'page', notionWriteMode: 'create_page' },
      { action: 'send-test', channelType: 'notion' },
    ]) {
      const res = await mod.default(makeReq(body), { waitUntil: () => {} });
      assert.equal(res.status, 403);
      const data = await res.json();
      assert.equal(data.error, 'pro_required');
      assert.equal(data.channel, 'notion');
    }

    // Pro caller succeeds on all three actions (and send-test rejects before a target is configured).
    let configuredTarget = false;
    mod.__setNotificationChannelsDepsForTests({
      validateBearerToken: mock.fn(async () => ({ valid: true, userId: 'user_pro' })),
      getEntitlements: mock.fn(async () => ({
        planKey: 'pro',
        features: { tier: 1 },
        validUntil: Date.now() + 86_400_000,
      })),
      checkScopedRateLimit: mock.fn(async () => ({ allowed: true, degraded: false })),
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === 'https://convex.test/relay/notification-channels') {
          const payload = JSON.parse(String(init?.body ?? '{}'));
          relayCalls.push(payload);
          if (payload.action === 'get-notion-raw') {
            return Response.json({
              channel: {
                channelType: 'notion',
                verified: true,
                tokenEnvelope,
                linkedAt: 123,
                ...(configuredTarget ? { notionTargetId: DS_ID } : {}),
              },
            });
          }
          if (payload.action === 'set-notion-config') {
            configuredTarget = true;
          }
          return Response.json({ ok: true });
        }
        if (url === 'https://api.notion.com/v1/search') {
          return Response.json({
            results: [
              {
                object: 'data_source',
                id: DS_ID,
                title: [{ plain_text: 'Intelligence Briefs' }],
                properties: { Title: { id: 'title', type: 'title' } },
              },
            ],
            has_more: false,
            next_cursor: null,
          });
        }
        if (url.startsWith('https://upstash.test/lpush/wm:events:queue/')) {
          queuedWelcome = decodeURIComponent(url.split('/wm:events:queue/')[1] ?? '');
          return Response.json({ result: 1 });
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      captureSilentError: mock.fn(async () => {}),
    });

    const listRes = await mod.default(makeReq({ action: 'list-notion-targets' }), { waitUntil: () => {} });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.deepEqual(listBody.targets, [
      { id: DS_ID, type: 'data_source', title: 'Intelligence Briefs', titleProperty: 'title' },
    ]);
    assert.equal(listBody.hasMore, false);
    assert.equal(listBody.linkedAt, 123);

    // send-test before choosing a destination is rejected with 400.
    const unconfiguredTestRes = await mod.default(makeReq({ action: 'send-test', channelType: 'notion' }), { waitUntil: () => {} });
    assert.equal(unconfiguredTestRes.status, 400);

    const invalidSave = await mod.default(
      makeReq({ action: 'set-notion-config', notionTargetId: 'bad-id', notionTargetType: 'page', notionWriteMode: 'create_page' }),
      { waitUntil: () => {} },
    );
    assert.equal(invalidSave.status, 400);

    const saveRes = await mod.default(makeReq({
      action: 'set-notion-config',
      notionTargetId: DS_ID,
      notionTargetType: 'data_source',
      notionTargetTitle: 'Intelligence Briefs',
      notionTitleProperty: 'title',
      notionWriteMode: 'update_latest_brief',
    }), { waitUntil: () => {} });
    assert.equal(saveRes.status, 200);
    assert.equal(relayCalls.at(-1)?.action, 'set-notion-config');
    assert.equal(relayCalls.at(-1)?.notionWriteMode, 'update_latest_brief');

    const testRes = await mod.default(makeReq({ action: 'send-test', channelType: 'notion' }), { waitUntil: () => {} });
    assert.equal(testRes.status, 200);
    assert.deepEqual(JSON.parse(queuedWelcome), {
      eventType: 'channel_welcome',
      userId: 'user_pro',
      channelType: 'notion',
    });

    mod.__setNotificationChannelsDepsForTests(null);
  });

  it('reuses concurrently rotated token after awaiting timingSafeEqual and returns 503 on refresh lock contention', async () => {
    process.env.NOTION_CLIENT_ID = 'notion-cid';
    process.env.NOTION_CLIENT_SECRET = 'notion-csec';
    const mod = await importFresh();
    const oldTokenEnvelope = await encryptNotificationSecret('ntn_old_tok');
    const rotatedTokenEnvelope = await encryptNotificationSecret('ntn_rotated_tok');
    const refreshEnvelope = await encryptNotificationSecret('ntn_refresh_tok');

    // 1. Concurrent worker rotated token while lock was acquired → reuse rotated token, release exact lock key/value.
    let getRawCalls = 0;
    let tokenEndpointCalls = 0;
    let acquiredLockKey = '';
    let acquiredLockVal = '';
    const releasedLocks: Array<{ key: string; val: string }> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === 'https://upstash.test' || url.startsWith('https://upstash.test/')) {
        const parsed = JSON.parse(String(init?.body ?? '[]')) as unknown[];
        if (parsed[0] === 'EVAL') {
          releasedLocks.push({ key: String(parsed[3] ?? ''), val: String(parsed[4] ?? '') });
          return Response.json({ result: 1 });
        }
      }
      throw new Error(`unexpected global fetch: ${url}`);
    }) as typeof fetch;

    mod.__setNotificationChannelsDepsForTests({
      validateBearerToken: mock.fn(async () => ({ valid: true, userId: 'user_pro' })),
      getEntitlements: mock.fn(async () => ({ planKey: 'pro', features: { tier: 1 }, validUntil: Date.now() + 86_400_000 })),
      checkScopedRateLimit: mock.fn(async () => ({ allowed: true, degraded: false })),
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === 'https://convex.test/relay/notification-channels') {
          getRawCalls += 1;
          return Response.json({
            channel: {
              channelType: 'notion',
              verified: true,
              tokenEnvelope: getRawCalls === 1 ? oldTokenEnvelope : rotatedTokenEnvelope,
              refreshTokenEnvelope: refreshEnvelope,
              linkedAt: 123,
            },
          });
        }
        if (url === 'https://upstash.test/pipeline') {
          const cmds = JSON.parse(String(init?.body ?? '[]')) as string[][];
          acquiredLockKey = cmds[0]?.[1] ?? '';
          acquiredLockVal = cmds[0]?.[2] ?? '';
          return Response.json([{ result: 'OK' }]);
        }
        if (url === 'https://api.notion.com/v1/oauth/token') {
          tokenEndpointCalls += 1;
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        if (url === 'https://api.notion.com/v1/search') {
          const auth = new Headers(init?.headers).get('Authorization');
          if (auth === 'Bearer ntn_old_tok') return Response.json({ code: 'unauthorized' }, { status: 401 });
          assert.equal(auth, 'Bearer ntn_rotated_tok');
          return Response.json({ results: [], has_more: false, next_cursor: null });
        }
        return Response.json({ result: 1 });
      },
      captureSilentError: mock.fn(async () => {}),
    });

    const reusedRes = await mod.default(makeReq({ action: 'list-notion-targets' }), { waitUntil: () => {} });
    assert.equal(reusedRes.status, 200);
    assert.equal(tokenEndpointCalls, 0);
    assert.equal(releasedLocks.length, 1);
    assert.equal(releasedLocks[0]?.key, acquiredLockKey);
    assert.equal(releasedLocks[0]?.val, acquiredLockVal);

    // 2. Refresh lock contention returns 503 retryable error and makes NO lock release request.
    releasedLocks.length = 0;
    mod.__setNotificationChannelsDepsForTests({
      validateBearerToken: mock.fn(async () => ({ valid: true, userId: 'user_pro' })),
      getEntitlements: mock.fn(async () => ({ planKey: 'pro', features: { tier: 1 }, validUntil: Date.now() + 86_400_000 })),
      checkScopedRateLimit: mock.fn(async () => ({ allowed: true, degraded: false })),
      fetch: async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === 'https://convex.test/relay/notification-channels') {
          return Response.json({
            channel: {
              channelType: 'notion',
              verified: true,
              tokenEnvelope: oldTokenEnvelope,
              refreshTokenEnvelope: refreshEnvelope,
              linkedAt: 123,
            },
          });
        }
        if (url === 'https://upstash.test/pipeline') {
          return Response.json([{ result: null }]);
        }
        if (url === 'https://api.notion.com/v1/search') {
          return Response.json({ code: 'unauthorized' }, { status: 401 });
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      captureSilentError: mock.fn(async () => {}),
    });

    const contendedRes = await mod.default(makeReq({ action: 'list-notion-targets' }), { waitUntil: () => {} });
    assert.equal(contendedRes.status, 503);
    assert.equal(releasedLocks.length, 0);

    // 3. Under-lock Convex 503 reload returns 503 without submitting stale refresh_token to Notion.
    let reloadAttempt = 0;
    mod.__setNotificationChannelsDepsForTests({
      validateBearerToken: mock.fn(async () => ({ valid: true, userId: 'user_pro' })),
      getEntitlements: mock.fn(async () => ({ planKey: 'pro', features: { tier: 1 }, validUntil: Date.now() + 86_400_000 })),
      checkScopedRateLimit: mock.fn(async () => ({ allowed: true, degraded: false })),
      fetch: async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === 'https://convex.test/relay/notification-channels') {
          reloadAttempt += 1;
          if (reloadAttempt === 1) {
            return Response.json({
              channel: {
                channelType: 'notion',
                verified: true,
                tokenEnvelope: oldTokenEnvelope,
                refreshTokenEnvelope: refreshEnvelope,
                linkedAt: 123,
              },
            });
          }
          return new Response('unavailable', { status: 503 });
        }
        if (url === 'https://upstash.test/pipeline') return Response.json([{ result: 'OK' }]);
        if (url === 'https://api.notion.com/v1/search') return Response.json({ code: 'unauthorized' }, { status: 401 });
        throw new Error(`unexpected fetch: ${url}`);
      },
      captureSilentError: mock.fn(async () => {}),
    });

    const reloadErrRes = await mod.default(makeReq({ action: 'list-notion-targets' }), { waitUntil: () => {} });
    assert.equal(reloadErrRes.status, 503);
    assert.equal(releasedLocks.length, 1);

    mod.__setNotificationChannelsDepsForTests(null);
  });
});
