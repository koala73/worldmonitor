import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import Module, { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { DIGEST_EMAIL_MAX_HTML_BYTES } from '../scripts/lib/digest-email-html.mjs';
import { selectDigestChannelContent } from '../scripts/lib/digest-channel-content.mjs';
import { fetchDigestRules } from '../scripts/lib/digest-rules-fetch.mjs';
import { claimDigestDelivery } from '../scripts/lib/digest-redis-batch.mjs';

const require = createRequire(import.meta.url);
const savedEnv = { ...process.env };
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

const source = readFileSync(new URL('../scripts/seed-digest-notifications.mjs', import.meta.url), 'utf8');
const parsed = ts.createSourceFile('digest.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function productionFunction(name: string) {
  const fn = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  assert.ok(fn, `production function ${name} must exist`);
  return fn.getText(parsed);
}

// 'refused' is a verified link whose chat blocked the bot.
for (const proof of ['legacy', 'unverified', 'verified', 'refused'] as const) {
  const trusted = proof === 'verified' || proof === 'refused';
  const link = { channelId: 'channel-1', linkedAt: 1000 };
  const refusal = { userId: 'owner', channelType: 'telegram', ...link };
  const telegramReply = () => (proof === 'refused'
    ? Response.json({ ok: false, description: 'Forbidden: bot was blocked by the user' }, { status: 403 })
    : Response.json({ ok: true }));
  const channel = {
    _id: link.channelId, linkedAt: link.linkedAt,
    channelType: 'telegram', chatId: '12345', verified: proof !== 'unverified',
    ...(proof === 'legacy' ? {} : { telegramOwnership: 'verified_callback' }),
  };
  test(`realtime Telegram transport requires callback proof: ${proof}`, async () => {
    Object.assign(process.env, {
      UPSTASH_REDIS_REST_URL: 'https://upstash.test', UPSTASH_REDIS_REST_TOKEN: 'fake',
      CONVEX_URL: 'https://convex.test', CONVEX_SITE_URL: 'https://convex.test',
      CONVEX_NOTIFICATION_RELAY_SECRET: 'fake', TELEGRAM_BOT_TOKEN: 'fake', AI_IMPACT_ENABLED: '0',
    });
    const loader = Module as unknown as { _load: (...args: any[]) => any };
    const originalLoad = loader._load;
    loader._load = function (name, ...args) {
      if (name === 'resend') return { Resend: class {} };
      return originalLoad.call(this, name, ...args);
    };
    const relayPath = require.resolve('../scripts/notification-relay.cjs');
    delete require.cache[relayPath];
    let relay: any;
    try { relay = require(relayPath); } finally { loader._load = originalLoad; }
    const sends: any[] = [];
    const deactivated: any[] = [];
    let reads = 0;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/relay/enabled-rules')) return Response.json([{
        userId: 'owner', variant: 'full', sensitivity: 'critical', eventTypes: ['market_alert'], channels: ['telegram'],
      }]);
      if (url.endsWith('/relay/channels')) { reads++; return Response.json([channel]); }
      if (url.endsWith('/relay/deactivate')) { deactivated.push(JSON.parse(String(init?.body))); return Response.json({ ok: true }); }
      if (url.includes('/GET/relay%3Aentitlement')) return Response.json({ result: '1' });
      if (url.includes('/SET/')) return Response.json({ result: 'OK' });
      if (url.includes('/LLEN/')) return Response.json({ result: 1 });
      if (url.includes('/LRANGE/')) return Response.json({ result: [JSON.stringify({ eventType: 'market_alert', payload: { title: 'Held alert' } })] });
      if (url.includes('/DEL/') || url.includes('/LREM/')) return Response.json({ result: 1 });
      assert.equal(url, 'https://api.telegram.org/botfake/sendMessage');
      sends.push(JSON.parse(String(init?.body)));
      return telegramReply();
    };
    // A market-wide move is a global event (#10873), so it reaches this unscoped rule.
    await relay.processEvent({ eventType: 'market_alert', severity: 'critical', payload: { title: 'Synthetic alert', assetClass: 'commodity', symbol: 'CL=F' } });
    assert.equal(reads, 1);
    assert.equal(sends.length, trusted ? 1 : 0);
    if (sends.length) assert.equal(sends[0].chat_id, '12345');
    await relay.processWelcome({ userId: 'owner', channelType: 'telegram' });
    assert.equal(sends.length, trusted ? 1 : 0, 'Telegram welcome belongs only to the trusted Convex callback');
    await relay.processEvent({ eventType: 'flush_quiet_held', userId: 'owner', variant: 'full' });
    assert.equal(reads, 2);
    assert.equal(sends.length, trusted ? 2 : 0, 'held alerts must require the same recipient proof');
    assert.deepEqual(deactivated, proof === 'refused' ? [refusal, refusal] : [], 'a refusal names the link it was for');
  });

  test(`digest Telegram transport requires callback proof: ${proof}`, async () => {
    // Run the real orchestration, selection and Telegram transport. Only
    // unrelated story composition/storage dependencies are fixture providers.
    const sends: any[] = [];
    const deactivated: any[] = [];
    let reads = 0;
    const metadata: any[] = [];
    const run = runInNewContext([
      'main', 'sendTelegram', 'deactivateChannel', 'sanitizeTelegramHtml', 'truncateTelegramHtml',
    ].map(productionFunction).join('\n') + '\nmain', {
      Date, Map, Set, Intl, AbortSignal, process: { env: {}, exit: (code: number) => assert.equal(code, 1) }, console: { log() {}, warn() {} },
      flushPendingLlmEvents: async () => {},
      DIGEST_EMAIL_MAX_HTML_BYTES,
      withDeliveryReports: async (deliver: () => Promise<unknown>) => deliver(),
      CONVEX_SITE_URL: 'https://convex.test', RELAY_SECRET: 'fake', DIGEST_LOOKBACK_MS: 86400000,
      TELEGRAM_BOT_TOKEN: 'fake', TELEGRAM_MAX_LEN: 4096, AI_DIGEST_ENABLED: false,
      scanAndEnqueueWatchlistStoryEvents: async () => {},
      fetch: async (url: string, init?: RequestInit) => {
        if (url.endsWith('/relay/digest-rules')) return Response.json([{ userId: 'owner', variant: 'full', channels: ['telegram'] }]);
        if (url.endsWith('/relay/channels')) { reads++; return Response.json([channel]); }
        if (url.endsWith('/relay/deactivate')) { deactivated.push(JSON.parse(String(init?.body))); return Response.json({ ok: true }); }
        assert.equal(url, 'https://api.telegram.org/botfake/sendMessage');
        sends.push(JSON.parse(String(init?.body)));
        return telegramReply();
      },
      fetchDigestRules, parseDigestOnlyUser: () => ({ kind: 'unset' }),
      claimDigestDelivery, redisPipeline: async () => [{ result: 1 }],
      fetchBriefOnlyUserIds: async () => [], buildBriefOnlyRules: () => [],
      composeBriefsForRun: async () => ({ briefByUser: new Map(), composeSuccess: 0, composeFailed: 0 }),
      readCooldownConfig: () => ({ invalidRaw: null, mode: 'off' }),
      getLastSentAt: async () => 0, isDue: () => true, getDigestDeliveryAccess: async () => ({ eligible: true, isPro: true, trialDay: null }),
      digestWindowStartMs: () => 0, buildDigest: async () => [{ title: 'Synthetic alert' }],
      selectDigestChannelContent,
      buildDigestDeliveryPlan: ({ rawStories }: any) => ({ formatterStories: rawStories, canonicalFormatterStories: rawStories, cooldownIterableStories: [], sourceCountByClusterId: new Map() }),
      formatDigest: () => 'Synthetic alert',
      renderDigestEmailHtml: () => ({ html: '<p>Synthetic alert</p>', bytes: 0, truncated: false, shownStories: 1 }),
      buildChannelBodies: (lists: any) => ({ text: lists.plain, telegramText: lists.telegram }),
      subjectForBrief: () => 'Synthetic alert', issueSlotInTz: () => 'test-slot',
      emitCooldownShadowLog: () => {}, upstashRest: async () => 'OK',
      shouldExitOnBriefFailures: () => false,
      writeDigestLastRunMeta: async (meta: unknown) => { metadata.push(meta); },
    });
    await run();
    assert.equal(reads, 1);
    assert.equal(sends.length, trusted ? 1 : 0);
    assert.deepEqual(deactivated, proof === 'refused' ? [refusal] : [], 'a refusal names the link it was for');
    assert.equal(metadata[0].sentCount, proof === 'verified' ? 1 : 0);
    // A legacy row is skipped and counted, but only its owner can repair it, so the run stays healthy.
    assert.equal(metadata[0].status, undefined);
    assert.equal(metadata[0].ownershipMissingRules, proof === 'legacy' ? 1 : 0);
    if (sends.length) assert.equal(sends[0].chat_id, '12345');
  });
}
