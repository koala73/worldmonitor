import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const cryptoMod = require('../scripts/lib/crypto.cjs');
const {
  NOTION_API_BASE,
  NOTION_API_VERSION,
  buildNotionAlertDocument,
  buildNotionNoticeDocument,
  buildNotionDigestDocument,
  createNotionPage,
  replaceNotionPageMarkdown,
  deliverNotionDocument,
} = require('../scripts/lib/notification-notion.cjs');

const TEST_KEY = Buffer.alloc(32, 7).toString('base64');
const PAGE_ID = '11111111-1111-1111-1111-111111111111';
const DS_ID = '22222222-2222-2222-2222-222222222222';
const LATEST_PAGE_ID = '33333333-3333-3333-3333-333333333333';
const CREATED_PAGE_ID = '44444444-4444-4444-4444-444444444444';

function withKey(fn) {
  const saved = { NOTIFICATION_ENCRYPTION_KEY: process.env.NOTIFICATION_ENCRYPTION_KEY };
  for (const key of Object.keys(process.env)) {
    if (/^ENCRYPTION_KEY_V\d+$/.test(key)) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  }
  process.env.NOTIFICATION_ENCRYPTION_KEY = TEST_KEY;
  try {
    return fn();
  } finally {
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

describe('notification-notion document builders', () => {
  it('escapes untrusted markdown links in alert titles and discloses off-origin hosts', () => {
    const doc = buildNotionAlertDocument({
      title: 'Click [verify](https://evil.example) now',
      severity: 'critical',
      countryCode: 'TW',
      source: 'Reuters',
      coverage: '3 independent publishers',
      description: 'Details with [spoof](https://phish.example)',
      link: 'https://www.reuters.com/world/story',
      impact: 'Shipping lanes may face delays.',
    });
    assert.ok(doc.title.startsWith('[CRITICAL] '));
    assert.ok(!doc.markdown.includes('[verify](https://evil.example)'));
    assert.ok(!doc.markdown.includes('[spoof](https://phish.example)'));
    assert.ok(doc.markdown.includes('Taiwan (TW)'));
    assert.ok(doc.markdown.includes('3 independent publishers'));
    assert.ok(doc.markdown.includes('Open original report (www.reuters.com)'));
    assert.ok(doc.markdown.includes('## Impact'));
  });

  it('builds dated title for create_page digests and stable title for update_latest_brief', () => {
    const base = {
      title: 'WorldMonitor Daily Brief — Dec 12',
      summary: 'Key regional tensions escalated.\n- Strait traffic slowed.',
      stories: [
        {
          title: 'Naval exercise begins',
          severity: 'high',
          phase: 'escalating',
          sources: ['Reuters', 'AP'],
          link: 'https://apnews.com/article/1',
          corroboration: { state: 'corroborated', publishers: 2 },
        },
      ],
      briefUrl: 'https://www.worldmonitor.app/brief/abc',
      updatedAt: '2026-12-12T08:00:00.000Z',
    };
    const created = buildNotionDigestDocument({ ...base, updateMode: false });
    const updated = buildNotionDigestDocument({ ...base, updateMode: true });
    assert.equal(created.title, 'WorldMonitor Daily Brief — Dec 12');
    assert.equal(updated.title, 'WorldMonitor — Latest Brief');
    assert.ok(updated.markdown.includes('Updated 2026-12-12T08:00:00.000Z'));
    assert.ok(updated.markdown.includes('Naval exercise begins'));
    assert.ok(updated.markdown.includes('https://www.worldmonitor.app/brief/abc'));
  });

  it('builds notice documents for welcome and quiet-hours batches', () => {
    const doc = buildNotionNoticeDocument({
      title: 'WorldMonitor connected',
      lines: ['Alerts will arrive here.'],
      link: 'https://worldmonitor.app/',
      linkTitle: 'Open WorldMonitor',
    });
    assert.equal(doc.title, 'WorldMonitor connected');
    assert.ok(doc.markdown.includes('- Alerts will arrive here.'));
    assert.ok(doc.markdown.includes('Open WorldMonitor'));
  });

  it('neutralises escaped-bracket, reference-style, image, autolink, and protocol-relative links in AI impact and summary', () => {
    const hostile = [
      '**Assessment:** Key risk.',
      '- See [a\\]b](https://evil.example)',
      '- Pixel ![a\\]b](https://evil.example/p.png)',
      '- Ref [verify][1] and [proto](//evil.example/path)',
      '- Auto <https://evil.example>',
      '[1]: https://evil.example',
    ].join('\n');

    const alertDoc = buildNotionAlertDocument({ title: 'Test', impact: hostile });
    const digestDoc = buildNotionDigestDocument({ title: 'Daily', summary: hostile, stories: [] });

    for (const md of [alertDoc.markdown, digestDoc.markdown]) {
      assert.ok(md.includes('**Assessment:** Key risk.'));
      // Every `[` and `<` in the untrusted AI block must be escaped so no link/image/autolink forms.
      const block = md.includes('## Impact') ? md.split('## Impact')[1] : md.split('## Executive summary')[1].split('---')[0];
      assert.ok(!/(?<!\\)\[/.test(block), `unescaped [ remained in:\n${block}`);
      assert.ok(!/(?<!\\)</.test(block), `unescaped < remained in:\n${block}`);
      assert.ok(block.includes('\\[a\\\\]b](https://evil.example)'));
      assert.ok(block.includes('!\\[a\\\\]b](https://evil.example/p.png)'));
      assert.ok(block.includes('\\[verify]\\[1]'));
      assert.ok(block.includes('\\<https://evil.example>'));
    }
  });
});

describe('notification-notion API operations', () => {
  it('creates a page under a data_source using the stable title property ID and markdown v2', async () => {
    const calls = [];
    const res = await createNotionPage({
      accessToken: 'secret-token',
      targetId: DS_ID,
      targetType: 'data_source',
      titleProperty: 'Renamed Column',
      title: 'Daily Brief',
      markdown: '# Daily Brief\n\nBody text.',
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return Response.json({ id: CREATED_PAGE_ID }, { status: 200 });
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.pageId, CREATED_PAGE_ID);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${NOTION_API_BASE}/pages`);
    assert.equal(calls[0].init.headers['Notion-Version'], NOTION_API_VERSION);
    const body = JSON.parse(calls[0].init.body);
    assert.deepEqual(body.parent, { data_source_id: DS_ID });
    assert.equal(body.properties.title.title[0].text.content, 'Daily Brief');
    assert.equal(body.markdown_version, 'v2');
  });

  it('retries once on HTTP 429 honoring Retry-After', async () => {
    let attempts = 0;
    const sleeps = [];
    const res = await createNotionPage({
      accessToken: 'secret-token',
      targetId: PAGE_ID,
      targetType: 'page',
      title: 'Alert',
      markdown: '# Alert',
      sleepFn: async (ms) => { sleeps.push(ms); },
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response('rate limited', { status: 429, headers: { 'Retry-After': '2' } });
        }
        return Response.json({ id: CREATED_PAGE_ID }, { status: 200 });
      },
    });
    assert.equal(res.ok, true);
    assert.equal(attempts, 2);
    assert.deepEqual(sleeps, [2000]);
  });

  it('replaces page markdown via PATCH and marks 404/archived as missingPage', async () => {
    const missing = await replaceNotionPageMarkdown({
      accessToken: 'secret-token',
      pageId: LATEST_PAGE_ID,
      markdown: '# Updated',
      fetchImpl: async () => Response.json({ code: 'object_not_found' }, { status: 404 }),
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.missingPage, true);

    const archived = await replaceNotionPageMarkdown({
      accessToken: 'secret-token',
      pageId: LATEST_PAGE_ID,
      markdown: '# Updated',
      fetchImpl: async () => Response.json({ message: 'Can\'t edit block that is archived' }, { status: 400 }),
    });
    assert.equal(archived.ok, false);
    assert.equal(archived.missingPage, true);
  });
});

describe('deliverNotionDocument orchestration', () => {
  it('skips cleanly when no destination target is configured yet', async () => {
    const channel = withKey(() => ({
      tokenEnvelope: cryptoMod.encrypt('tok'),
      linkedAt: 100,
    }));
    const res = await deliverNotionDocument({
      userId: 'u1',
      channel,
      mode: 'create_page',
      document: { title: 'Test', markdown: '# Test' },
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
    });
    assert.equal(res.ok, false);
    assert.equal(res.skipped, true);
  });

  it('update_latest_brief patches existing page and recreates + persists on 404', async () => {
    const channel = withKey(() => ({
      tokenEnvelope: cryptoMod.encrypt('access-1'),
      notionTargetId: PAGE_ID,
      notionTargetType: 'page',
      notionLatestBriefPageId: LATEST_PAGE_ID,
      linkedAt: 100,
    }));
    const requests = [];
    const persisted = [];

    // Happy path: PATCH succeeds with type: replace_content without creating a new page.
    const okRes = await deliverNotionDocument({
      userId: 'u1',
      channel,
      mode: 'update_latest_brief',
      document: { title: 'WorldMonitor — Latest Brief', markdown: '# Brief 1' },
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      persistState: async (state) => { persisted.push(state); return { ok: true, updated: true }; },
      fetchImpl: async (url, init) => {
        requests.push({ method: init.method, url, body: JSON.parse(init.body) });
        return Response.json({ id: LATEST_PAGE_ID }, { status: 200 });
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'PATCH');
    assert.equal(requests[0].body.type, 'replace_content');
    assert.equal(requests[0].body.markdown_version, 'v2');
    assert.equal(requests[0].body.replace_content?.new_str, '# Brief 1');
    assert.equal(persisted.length, 0);

    // 404 fallback: PATCH returns 404 → POST creates new page and persists new ID.
    requests.length = 0;
    const fallbackRes = await deliverNotionDocument({
      userId: 'u1',
      channel,
      mode: 'update_latest_brief',
      document: { title: 'WorldMonitor — Latest Brief', markdown: '# Brief 2' },
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      persistState: async (state) => { persisted.push(state); return { ok: true, updated: true }; },
      fetchImpl: async (url, init) => {
        requests.push({ method: init.method, url });
        if (init.method === 'PATCH') return Response.json({ code: 'object_not_found' }, { status: 404 });
        return Response.json({ id: CREATED_PAGE_ID }, { status: 200 });
      },
    });
    assert.equal(fallbackRes.ok, true);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].method, 'PATCH');
    assert.equal(requests[1].method, 'POST');
    assert.deepEqual(persisted, [{ notionLatestBriefPageId: CREATED_PAGE_ID, expectedTargetId: PAGE_ID }]);
  });

  it('reuses credentials rotated by another worker after acquiring refresh lock', async () => {
    const channel = withKey(() => ({
      tokenEnvelope: cryptoMod.encrypt('stale-access'),
      refreshTokenEnvelope: cryptoMod.encrypt('stale-refresh'),
      notionTargetId: PAGE_ID,
      notionTargetType: 'page',
      linkedAt: 200,
    }));
    const rotatedChannel = withKey(() => ({
      ...channel,
      tokenEnvelope: cryptoMod.encrypt('already-rotated-access'),
      refreshTokenEnvelope: cryptoMod.encrypt('already-rotated-refresh'),
    }));
    let tokenEndpointCalls = 0;
    let pageCalls = 0;

    const res = await deliverNotionDocument({
      userId: 'u1',
      channel,
      mode: 'create_page',
      document: { title: 'Alert', markdown: '# Alert' },
      clientId: 'cid',
      clientSecret: 'csec',
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      acquireRefreshLock: async () => 'lock-reuse',
      releaseRefreshLock: async () => {},
      reloadChannel: async () => rotatedChannel,
      fetchImpl: async (url, init) => {
        if (url === `${NOTION_API_BASE}/oauth/token`) {
          tokenEndpointCalls += 1;
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        pageCalls += 1;
        if (pageCalls === 1) return Response.json({ code: 'unauthorized' }, { status: 401 });
        assert.equal(init.headers.Authorization, 'Bearer already-rotated-access');
        return Response.json({ id: CREATED_PAGE_ID }, { status: 200 });
      },
    });
    assert.equal(res.ok, true);
    assert.equal(tokenEndpointCalls, 0);
    assert.equal(pageCalls, 2);
  });

  it('returns Delivery failed when persisting latestBriefPageId or rotated credentials fails', async () => {
    const channel = withKey(() => ({
      tokenEnvelope: cryptoMod.encrypt('access-1'),
      notionTargetId: PAGE_ID,
      notionTargetType: 'page',
      linkedAt: 100,
    }));
    let persistAttempts = 0;
    const res = await deliverNotionDocument({
      userId: 'u1',
      channel,
      mode: 'update_latest_brief',
      document: { title: 'WorldMonitor — Latest Brief', markdown: '# Brief' },
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      sleepFn: async () => {},
      persistState: async () => {
        persistAttempts += 1;
        return { ok: false };
      },
      fetchImpl: async () => Response.json({ id: CREATED_PAGE_ID }, { status: 200 }),
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorClass, 'Delivery failed');
    assert.equal(persistAttempts, 2);
  });

  it('refreshes rotated OAuth token under lock on 401 and retries write', async () => {
    const channel = withKey(() => ({
      tokenEnvelope: cryptoMod.encrypt('expired-access'),
      refreshTokenEnvelope: cryptoMod.encrypt('old-refresh'),
      notionTargetId: PAGE_ID,
      notionTargetType: 'page',
      linkedAt: 200,
    }));
    const persisted = [];
    const lockEvents = [];
    let pageAttempts = 0;

    const res = await deliverNotionDocument({
      userId: 'u1',
      channel,
      mode: 'create_page',
      document: { title: 'Alert', markdown: '# Alert' },
      clientId: 'cid',
      clientSecret: 'csec',
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      persistState: async (state) => { persisted.push(state); return { ok: true, updated: true }; },
      acquireRefreshLock: async () => { lockEvents.push('acquire'); return 'lock-1'; },
      releaseRefreshLock: async (_u, tok) => { lockEvents.push(`release:${tok}`); },
      fetchImpl: async (url, init) => {
        if (url === `${NOTION_API_BASE}/oauth/token`) {
          assert.ok(init.headers.Authorization.startsWith('Basic '));
          return Response.json({
            access_token: 'fresh-access',
            refresh_token: 'fresh-refresh',
            expires_in: 3600,
          });
        }
        pageAttempts += 1;
        if (pageAttempts === 1) {
          assert.equal(init.headers.Authorization, 'Bearer expired-access');
          return Response.json({ code: 'unauthorized' }, { status: 401 });
        }
        assert.equal(init.headers.Authorization, 'Bearer fresh-access');
        return Response.json({ id: CREATED_PAGE_ID }, { status: 200 });
      },
    });
    assert.equal(res.ok, true);
    assert.equal(pageAttempts, 2);
    assert.deepEqual(lockEvents, ['acquire', 'release:lock-1']);
    assert.equal(persisted.length, 1);
    assert.equal(withKey(() => cryptoMod.decrypt(persisted[0].tokenEnvelope)), 'fresh-access');
    assert.equal(withKey(() => cryptoMod.decrypt(persisted[0].refreshTokenEnvelope)), 'fresh-refresh');
  });

  it('returns non-terminal Delivery failed when refresh lock is contended, and HTTP 401 on invalid_grant', async () => {
    const channel = withKey(() => ({
      tokenEnvelope: cryptoMod.encrypt('expired-access'),
      refreshTokenEnvelope: cryptoMod.encrypt('old-refresh'),
      notionTargetId: PAGE_ID,
      notionTargetType: 'page',
      linkedAt: 200,
    }));

    const contended = await deliverNotionDocument({
      userId: 'u1',
      channel,
      mode: 'create_page',
      document: { title: 'Alert', markdown: '# Alert' },
      clientId: 'cid',
      clientSecret: 'csec',
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      acquireRefreshLock: async () => null,
      fetchImpl: async () => Response.json({ code: 'unauthorized' }, { status: 401 }),
    });
    assert.equal(contended.ok, false);
    assert.equal(contended.errorClass, 'Delivery failed');

    const revoked = await deliverNotionDocument({
      userId: 'u1',
      channel,
      mode: 'create_page',
      document: { title: 'Alert', markdown: '# Alert' },
      clientId: 'cid',
      clientSecret: 'csec',
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      acquireRefreshLock: async () => 'lock-2',
      releaseRefreshLock: async () => {},
      fetchImpl: async (url) => {
        if (url === `${NOTION_API_BASE}/oauth/token`) {
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        return Response.json({ code: 'unauthorized' }, { status: 401 });
      },
    });
    assert.equal(revoked.ok, false);
    assert.equal(revoked.errorClass, 'HTTP 401');
  });

  it('aborts in-flight delivery instead of redirecting when reload shows a replacement workspace or changed target', async () => {
    const channelA = withKey(() => ({
      tokenEnvelope: cryptoMod.encrypt('access-a'),
      refreshTokenEnvelope: cryptoMod.encrypt('refresh-a'),
      notionWorkspaceId: 'ws_a',
      notionTargetId: PAGE_ID,
      notionTargetType: 'page',
      linkedAt: 200,
      verified: true,
    }));
    const channelB = withKey(() => ({
      tokenEnvelope: cryptoMod.encrypt('access-b'),
      refreshTokenEnvelope: cryptoMod.encrypt('refresh-b'),
      notionWorkspaceId: 'ws_b',
      notionTargetId: DS_ID,
      notionTargetType: 'data_source',
      linkedAt: 300,
      verified: true,
    }));
    let writesToB = 0;
    const res = await deliverNotionDocument({
      userId: 'u1',
      channel: channelA,
      mode: 'create_page',
      document: { title: 'Alert', markdown: '# Alert' },
      clientId: 'cid',
      clientSecret: 'csec',
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      acquireRefreshLock: async () => 'lock-1',
      releaseRefreshLock: async () => {},
      reloadChannel: async () => channelB,
      fetchImpl: async (_url, init) => {
        if (init.headers.Authorization === 'Bearer access-b') writesToB += 1;
        return Response.json({ code: 'unauthorized' }, { status: 401 });
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.skipped, true);
    assert.equal(writesToB, 0);
  });

  it('treats Convex updated:false as stale without retrying, and retains + reconciles created page IDs across transient save failures', async () => {
    const channel = withKey(() => ({
      tokenEnvelope: cryptoMod.encrypt('access-1'),
      notionTargetId: PAGE_ID,
      notionTargetType: 'page',
      linkedAt: 100,
      verified: true,
    }));

    // 1. updated: false → stale, no retry, skipped: true.
    let stalePersistCalls = 0;
    const staleRes = await deliverNotionDocument({
      userId: 'u1',
      channel,
      mode: 'update_latest_brief',
      document: { title: 'WorldMonitor — Latest Brief', markdown: '# Brief' },
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      sleepFn: async () => {},
      persistState: async () => {
        stalePersistCalls += 1;
        return { ok: true, updated: false };
      },
      fetchImpl: async () => Response.json({ id: CREATED_PAGE_ID }, { status: 200 }),
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.skipped, true);
    assert.equal(stalePersistCalls, 1);

    // 2. Transient save failure retains pageId in pending store; next run PATCHes it and persists to Convex.
    let pendingStore = null;
    const failedSaveRes = await deliverNotionDocument({
      userId: 'u1',
      channel,
      mode: 'update_latest_brief',
      document: { title: 'WorldMonitor — Latest Brief', markdown: '# Brief 1' },
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      sleepFn: async () => {},
      persistState: async () => ({ ok: false }),
      loadPendingLatestPage: async () => pendingStore,
      savePendingLatestPage: async (p) => { pendingStore = p; },
      clearPendingLatestPage: async () => { pendingStore = null; },
      fetchImpl: async () => Response.json({ id: CREATED_PAGE_ID }, { status: 200 }),
    });
    assert.equal(failedSaveRes.ok, false);
    assert.deepEqual(pendingStore, { pageId: CREATED_PAGE_ID });

    const methods = [];
    const persistedAfterRecovery = [];
    const recoveredRes = await deliverNotionDocument({
      userId: 'u1',
      channel,
      mode: 'update_latest_brief',
      document: { title: 'WorldMonitor — Latest Brief', markdown: '# Brief 2' },
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      sleepFn: async () => {},
      persistState: async (state) => { persistedAfterRecovery.push(state); return { ok: true, updated: true }; },
      loadPendingLatestPage: async () => pendingStore,
      savePendingLatestPage: async (p) => { pendingStore = p; },
      clearPendingLatestPage: async () => { pendingStore = null; },
      fetchImpl: async (_url, init) => {
        methods.push(init.method);
        return Response.json({ id: CREATED_PAGE_ID }, { status: 200 });
      },
    });
    assert.equal(recoveredRes.ok, true);
    assert.deepEqual(methods, ['PATCH']);
    assert.deepEqual(persistedAfterRecovery, [{ notionLatestBriefPageId: CREATED_PAGE_ID, expectedTargetId: PAGE_ID }]);
    assert.equal(pendingStore, null);

    // 3. Unreadable POST response body (missing pageId) never reports ok: true and never guesses by title.
    let searchCalls = 0;
    const missingIdRes = await deliverNotionDocument({
      userId: 'u1',
      channel,
      mode: 'update_latest_brief',
      document: { title: 'WorldMonitor — Latest Brief', markdown: '# Brief 3' },
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      persistState: async () => ({ ok: true, updated: true }),
      fetchImpl: async (url) => {
        if (url === `${NOTION_API_BASE}/pages`) return new Response('not-json', { status: 200 });
        searchCalls += 1;
        return Response.json({ results: [] }, { status: 200 });
      },
    });
    assert.equal(missingIdRes.ok, false);
    assert.equal(missingIdRes.errorClass, 'Delivery failed');
    assert.equal(searchCalls, 0);

    // 4. Notion HTTP 503 with additional_data.committed_resource_id persists the confirmed page ID.
    const committedPersisted = [];
    const committedRes = await deliverNotionDocument({
      userId: 'u1',
      channel: { ...channel, notionTargetGeneration: 2 },
      mode: 'update_latest_brief',
      document: { title: 'WorldMonitor — Latest Brief', markdown: '# Brief 4' },
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      persistState: async (state) => { committedPersisted.push(state); return { ok: true, updated: true }; },
      fetchImpl: async () => Response.json(
        { code: 'service_unavailable', additional_data: { committed_resource_id: CREATED_PAGE_ID } },
        { status: 503 },
      ),
    });
    assert.equal(committedRes.ok, true);
    assert.equal(committedRes.pageId, CREATED_PAGE_ID);
    assert.deepEqual(committedPersisted, [{
      notionLatestBriefPageId: CREATED_PAGE_ID,
      expectedTargetId: PAGE_ID,
      expectedTargetGeneration: 2,
    }]);

    // 5. Archived page P replaced by pending Q in Redis → next run sees P 404, PATCHes Q, persists Q (no duplicate POST).
    const replacementPending = { pageId: CREATED_PAGE_ID };
    const replacementCalls = [];
    const replacementPersisted = [];
    const replacementRes = await deliverNotionDocument({
      userId: 'u1',
      channel: { ...channel, notionLatestBriefPageId: LATEST_PAGE_ID, notionTargetGeneration: 3 },
      mode: 'update_latest_brief',
      document: { title: 'WorldMonitor — Latest Brief', markdown: '# Brief 5' },
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      persistState: async (state) => { replacementPersisted.push(state); return { ok: true, updated: true }; },
      loadPendingLatestPage: async () => replacementPending,
      clearPendingLatestPage: async () => { replacementPending.pageId = null; },
      fetchImpl: async (url, init) => {
        replacementCalls.push({ method: init.method, url });
        if (url.includes(LATEST_PAGE_ID)) return Response.json({ code: 'object_not_found' }, { status: 404 });
        return Response.json({ id: CREATED_PAGE_ID }, { status: 200 });
      },
    });
    assert.equal(replacementRes.ok, true);
    assert.equal(replacementCalls.length, 2);
    assert.equal(replacementCalls[0].method, 'PATCH');
    assert.equal(replacementCalls[1].method, 'PATCH');
    assert.ok(replacementCalls[1].url.includes(CREATED_PAGE_ID));
    assert.deepEqual(replacementPersisted, [{
      notionLatestBriefPageId: CREATED_PAGE_ID,
      expectedTargetId: PAGE_ID,
      expectedTargetGeneration: 3,
    }]);
    assert.equal(replacementPending.pageId, null);

    // 6. Contended refresh lock waits briefly and reloads credentials rotated by another worker.
    const contendedChannel = withKey(() => ({
      tokenEnvelope: cryptoMod.encrypt('stale-access'),
      refreshTokenEnvelope: cryptoMod.encrypt('stale-refresh'),
      notionTargetId: PAGE_ID,
      notionTargetType: 'page',
      linkedAt: 200,
      verified: true,
    }));
    const rotatedByPeer = withKey(() => ({
      ...contendedChannel,
      tokenEnvelope: cryptoMod.encrypt('peer-rotated-access'),
    }));
    let peerReloads = 0;
    const waitedRes = await deliverNotionDocument({
      userId: 'u1',
      channel: contendedChannel,
      mode: 'create_page',
      document: { title: 'Realtime Alert', markdown: '# Alert' },
      clientId: 'cid',
      clientSecret: 'csec',
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      sleepFn: async () => {},
      acquireRefreshLock: async () => null,
      reloadChannel: async () => {
        peerReloads += 1;
        return peerReloads === 1 ? contendedChannel : rotatedByPeer;
      },
      fetchImpl: async (_url, init) => {
        if (init.headers.Authorization === 'Bearer stale-access') {
          return Response.json({ code: 'unauthorized' }, { status: 401 });
        }
        assert.equal(init.headers.Authorization, 'Bearer peer-rotated-access');
        return Response.json({ id: CREATED_PAGE_ID }, { status: 200 });
      },
    });
    assert.equal(waitedRes.ok, true);
    assert.equal(peerReloads, 2);

    // 7. Failed pending lookup ({ ok: false }) defers creation instead of duplicating.
    let createAttempted = false;
    const lookupFailedRes = await deliverNotionDocument({
      userId: 'u1',
      channel: { ...channel, notionLatestBriefPageId: LATEST_PAGE_ID },
      mode: 'update_latest_brief',
      document: { title: 'WorldMonitor — Latest Brief', markdown: '# Brief 6' },
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      loadPendingLatestPage: async () => ({ ok: false, pending: null }),
      fetchImpl: async (_url, init) => {
        if (init.method === 'POST') createAttempted = true;
        return Response.json({ code: 'object_not_found' }, { status: 404 });
      },
    });
    assert.equal(lookupFailedRes.ok, false);
    assert.equal(createAttempted, false);

    // 8. Rotated token pair retained via savePendingTokens on Convex outage is recovered on next run without reusing old refresh token.
    let pendingTokensStore = null;
    let tokenEndpointHits = 0;
    const oldTokenCh = withKey(() => ({
      tokenEnvelope: cryptoMod.encrypt('expired-access-1'),
      refreshTokenEnvelope: cryptoMod.encrypt('single-use-refresh-1'),
      notionTargetId: PAGE_ID,
      notionTargetType: 'page',
      linkedAt: 500,
      verified: true,
    }));
    const failedTokenPersist = await deliverNotionDocument({
      userId: 'u1',
      channel: oldTokenCh,
      mode: 'create_page',
      document: { title: 'Alert 1', markdown: '# Alert 1' },
      clientId: 'cid',
      clientSecret: 'csec',
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      sleepFn: async () => {},
      acquireRefreshLock: async () => 'lock-a',
      releaseRefreshLock: async () => {},
      reloadChannel: async () => oldTokenCh,
      persistState: async () => ({ ok: false }),
      loadPendingTokens: async () => pendingTokensStore,
      savePendingTokens: async (p) => { pendingTokensStore = p; },
      clearPendingTokens: async () => { pendingTokensStore = null; },
      fetchImpl: async (url) => {
        if (url === `${NOTION_API_BASE}/oauth/token`) {
          tokenEndpointHits += 1;
          return Response.json({ access_token: 'rotated-access-2', refresh_token: 'rotated-refresh-2', expires_in: 3600 });
        }
        return Response.json({ code: 'unauthorized' }, { status: 401 });
      },
    });
    assert.equal(failedTokenPersist.ok, false);
    assert.equal(tokenEndpointHits, 1);
    assert.ok(pendingTokensStore?.tokenEnvelope);

    const recoveredPersisted = [];
    const recoveredTokenRun = await deliverNotionDocument({
      userId: 'u1',
      channel: oldTokenCh,
      mode: 'create_page',
      document: { title: 'Alert 2', markdown: '# Alert 2' },
      clientId: 'cid',
      clientSecret: 'csec',
      decrypt: (v) => withKey(() => cryptoMod.decrypt(v)),
      encrypt: (v) => withKey(() => cryptoMod.encrypt(v)),
      sleepFn: async () => {},
      acquireRefreshLock: async () => 'lock-b',
      releaseRefreshLock: async () => {},
      reloadChannel: async () => oldTokenCh,
      persistState: async (state) => { recoveredPersisted.push(state); return { ok: true, updated: true }; },
      loadPendingTokens: async () => pendingTokensStore,
      savePendingTokens: async (p) => { pendingTokensStore = p; },
      clearPendingTokens: async () => { pendingTokensStore = null; },
      fetchImpl: async (url, init) => {
        if (url === `${NOTION_API_BASE}/oauth/token`) {
          tokenEndpointHits += 1;
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        if (init.headers.Authorization === 'Bearer expired-access-1') {
          return Response.json({ code: 'unauthorized' }, { status: 401 });
        }
        assert.equal(init.headers.Authorization, 'Bearer rotated-access-2');
        return Response.json({ id: CREATED_PAGE_ID }, { status: 200 });
      },
    });
    assert.equal(recoveredTokenRun.ok, true);
    assert.equal(tokenEndpointHits, 1);
    assert.equal(recoveredPersisted.length, 1);
    assert.equal(pendingTokensStore, null);
  });
});
