import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import Module, { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import notify, { __setNotifyDepsForTests } from '../api/notify.ts';
import { DIGEST_EMAIL_MAX_HTML_BYTES, renderDigestEmailHtml } from '../scripts/lib/digest-email-html.mjs';
import { selectDigestChannelContent } from '../scripts/lib/digest-channel-content.mjs';
import { briefIntlLocale, briefPlural, briefT, formatBriefDate } from '../shared/brief-strings.js';
import { truncateForDisplay } from '../shared/brief-text.js';
import { fetchDigestRules } from '../scripts/lib/digest-rules-fetch.mjs';
import { claimDigestDelivery } from '../scripts/lib/digest-redis-batch.mjs';

const require = createRequire(import.meta.url);
const { appendUnsubscribeText, engagementTagsFor, injectUnsubscribeFooterHtml, listUnsubscribeHeaders, unsubscribeUrlFor } = require('../scripts/lib/email-unsubscribe.cjs');
const originalFetch = globalThis.fetch;
const savedEnv = { ...process.env };
afterEach(() => {
  globalThis.fetch = originalFetch;
  __setNotifyDepsForTests(null);
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

for (const proof of ['legacy', 'unverified', 'verified'] as const) {
  test(`/api/notify through relay and mocked Resend: ${proof}`, async () => {
    Object.assign(process.env, {
      UPSTASH_REDIS_REST_URL: 'https://upstash.test', UPSTASH_REDIS_REST_TOKEN: 'fake',
      CONVEX_URL: 'https://convex.test', CONVEX_SITE_URL: 'https://convex.test',
      CONVEX_NOTIFICATION_RELAY_SECRET: 'fake', RESEND_API_KEY: 'fake', AI_IMPACT_ENABLED: 'false',
    });
    const sends: Array<{ to: string; subject: string; text: string }> = [];
    const loader = Module as unknown as { _load: (...args: any[]) => any };
    const originalLoad = loader._load;
    loader._load = function (name, ...args) {
      if (name === 'resend') return { Resend: class { emails = { send: async (message: any) => { sends.push(message); return { data: { id: 'fake' } }; } }; } };
      return originalLoad.call(this, name, ...args);
    };
    const relayPath = require.resolve('../scripts/notification-relay.cjs');
    delete require.cache[relayPath];
    let relay: any;
    try { relay = require(relayPath); } finally { loader._load = originalLoad; }
    const queued: any[] = [];
    const channelReads: string[] = [];
    let heldDeleted = false;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/lpush/')) {
        queued.push(JSON.parse(decodeURIComponent(url.split('/').at(-1)!)));
        return Response.json({ result: 1 });
      }
      if (url.includes('/relay/enabled-rules')) return Response.json(['owner', 'other'].map(userId => ({
        userId, variant: 'full', enabled: true, sensitivity: 'critical', digestMode: 'realtime', eventTypes: ['market_alert'], channels: ['email'],
      })));
      if (url.includes('/relay/channels')) {
        channelReads.push(JSON.parse(String(init?.body)).userId);
        return Response.json([{
          _id: 'channel', channelType: 'email', email: 'owner@example.com',
          verified: proof !== 'unverified', ...(proof === 'legacy' ? {} : { emailOwnership: 'verified_account' }),
        }]);
      }
      if (url.includes('/GET/relay%3Aentitlement')) return Response.json({ result: '1' });
      if (url.includes('/LLEN/')) return Response.json({ result: 1 });
      if (url.includes('/LRANGE/')) return Response.json({ result: [JSON.stringify(queued[0])] });
      if (url.includes('/DEL/')) { heldDeleted = true; return Response.json({ result: 1 }); }
      if (url.endsWith('/pipeline')) {
        const cmds = JSON.parse(String(init?.body ?? '[]')) as string[][];
        if (cmds.some((cmd) => cmd[0] === 'LREM')) heldDeleted = true;
        return Response.json(cmds.map(() => ({ result: 1 })));
      }
      if (url.includes('/SET/')) return Response.json({ result: 'OK' });
      throw new Error(`Unexpected transport: ${url}`);
    };
    __setNotifyDepsForTests({
      validateBearerToken: async () => ({ valid: true, userId: 'owner' }),
      checkTierProEntitlement: async () => ({ allowed: true }),
      checkScopedRateLimit: async () => ({ allowed: true, limit: 30, remaining: 29, reset: 0, degraded: false }),
    });
    const response = await notify(new Request('https://worldmonitor.app/api/notify', {
      method: 'POST', headers: { Authorization: 'Bearer fake', Origin: 'https://worldmonitor.app', 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventType: 'market_alert', severity: 'critical', variant: 'full', payload: { title: 'Synthetic market alert', link: 'https://example.com/alert' } }),
    }));
    assert.equal(response.status, 200);
    assert.equal(queued.length, 1);
    await relay.processEvent(queued[0]);
    assert.deepEqual(channelReads, ['owner'], 'caller event cannot fan out to another user');
    assert.equal(sends.length, proof === 'verified' ? 1 : 0);
    if (proof === 'verified') {
      assert.equal(sends[0].to, 'owner@example.com');
      assert.equal(sends[0].subject, 'Community alert: Synthetic market alert');
      // A caller's off-origin article link is delivered, but only with its
      // destination host disclosed inline — that disclosure is the control,
      // not collapsing the link (which destroyed real article links on the
      // platform's own RSS alerts). The push click target is still
      // first-party-only; see tests/notify-field-validation.test.mts.
      assert.match(sends[0].text, /https:\/\/example\.com\/alert \(source: example\.com\)/);
    }
    await relay.processWelcome({ userId: 'owner', channelType: 'email', welcomeId: 'channel' });
    assert.equal(sends.length, proof === 'verified' ? 2 : 0);
    await relay.processEvent({ eventType: 'flush_quiet_held', userId: 'owner', variant: 'full' });
    assert.equal(sends.length, proof === 'verified' ? 3 : 0);
    assert.equal(heldDeleted, proof === 'verified', 'held alerts remain queued until an owned channel receives them');
  });
}

for (const proof of ['legacy', 'unverified', 'verified'] as const) {
  test(`digest main sends only owned email within the final HTML cap: ${proof}`, async () => {
    // Execute the production orchestration function without starting the cron.
    // Mock story/provider dependencies, not the channel selection or send loop.
    const source = readFileSync(new URL('../scripts/seed-digest-notifications.mjs', import.meta.url), 'utf8');
    const main = source.slice(source.indexOf('async function main() {'), source.lastIndexOf('\nmain().catch'));
    const sendStart = source.indexOf('async function sendEmail(');
    const sendEmail = source.slice(sendStart, source.indexOf('\n}\n', sendStart) + 2);
    const metadata: any[] = [];
    let channelReads = 0;
    let sends = 0;
    const unsubscribeUrl = `https://convex.test/email/unsubscribe?t=${'x'.repeat(4000)}`;
    const stories = Array.from({ length: 120 }, (_, i) => ({
      severity: 'critical', phase: 'developing', title: `Synthetic alert ${i}`, description: 'Synthetic details. '.repeat(15),
      link: `https://example.com/${i}`, sources: ['Synthetic wire'],
    }));
    const fillFooter = (html: string) => injectUnsubscribeFooterHtml(html, unsubscribeUrl, 'Unsubscribe from the daily brief');
    const unreserved = renderDigestEmailHtml({ stories, nowMs: Date.now() });
    assert.ok(Buffer.byteLength(fillFooter(unreserved.html)) > DIGEST_EMAIL_MAX_HTML_BYTES, 'fixture exceeds the cap without footer reservation');
    const run = runInNewContext(`${sendEmail}\n${main}\nmain`, {
      Date, Map, Set, AbortSignal, Buffer, createHash, process: { env: {}, exit: (code: number) => assert.equal(code, 1) }, console: { log() {}, warn() {} },
      flushPendingLlmEvents: async () => {},
      DIGEST_EMAIL_MAX_HTML_BYTES, injectUnsubscribeFooterHtml, unsubscribeUrlFor, engagementTagsFor,
      appendUnsubscribeText, listUnsubscribeHeaders, resend: {}, RESEND_FROM: 'brief@example.com',
      withDeliveryReports: async (deliver: () => Promise<unknown>) => deliver(),
      CONVEX_SITE_URL: 'https://convex.test', RELAY_SECRET: 'fake', DIGEST_LOOKBACK_MS: 86400000,
      scanAndEnqueueWatchlistStoryEvents: async () => {},
      fetch: async (url: string) => {
        if (url.endsWith('/relay/digest-rules')) return Response.json([{ userId: 'owner', variant: 'full', channels: ['email'] }]);
        assert.ok(url.endsWith('/relay/channels'));
        channelReads++;
        return Response.json([{ channelType: 'email', email: 'owner@example.com', userId: 'owner', unsubscribeUrls: { brief: unsubscribeUrl }, verified: proof !== 'unverified', ...(proof === 'legacy' ? {} : { emailOwnership: 'verified_account' }) }]);
      },
      fetchDigestRules, parseDigestOnlyUser: () => ({ kind: 'unset' }),
      claimDigestDelivery, redisPipeline: async () => [{ result: 1 }],
      fetchBriefOnlyUserIds: async () => [], buildBriefOnlyRules: () => [],
      composeBriefsForRun: async () => ({ briefByUser: new Map(), composeSuccess: 0, composeFailed: 0 }),
      readCooldownConfig: () => ({ invalidRaw: null, mode: 'off' }),
      getLastSentAt: async () => 0, isDue: () => true, getDigestDeliveryAccess: async () => ({ eligible: true, isPro: true, trialDay: null }),
      digestWindowStartMs: () => 0, buildDigest: async () => stories,
      shouldExitOnBriefFailures: () => false,
      AI_DIGEST_ENABLED: false,
      selectDigestChannelContent,
      buildDigestDeliveryPlan: ({ rawStories }: any) => ({ formatterStories: rawStories, canonicalFormatterStories: rawStories, cooldownIterableStories: [], sourceCountByClusterId: new Map() }),
      formatDigest: () => 'Synthetic digest',
      renderDigestEmailHtml,
      briefIntlLocale, briefPlural, briefT, formatBriefDate, truncateForDisplay,
      buildChannelBodies: (lists: { plain: string }) => ({ text: lists.plain }),
      subjectForBrief: () => 'Synthetic digest', issueSlotInTz: () => 'slot',
      emitCooldownShadowLog: () => {}, upstashRest: async () => 'OK',
      sendResendEmail: async (_client: unknown, message: { to: string; html: string; text: string }, options: { idempotencyKey?: string }) => {
        assert.equal(message.to, 'owner@example.com');
        // A late-accepted send replays on the next tick; the payload-bound key lets Resend drop it.
        assert.match(options.idempotencyKey ?? '', /^digest-[0-9a-f]{64}$/);
        assert.ok(message.text.startsWith('Synthetic digest'), 'plain-text part carries the plain story list');
        const deliveredHtml = message.html;
        assert.ok(Buffer.byteLength(deliveredHtml) <= DIGEST_EMAIL_MAX_HTML_BYTES);
        assert.ok(deliveredHtml.includes(`href="${unsubscribeUrl}"`));
        assert.ok(!deliveredHtml.includes('<!--wm-unsubscribe-slot-->'));
        sends++;
        return { ok: true };
      },
      writeDigestLastRunMeta: async (meta: unknown) => { metadata.push(meta); },
    });
    await run();
    assert.equal(channelReads, 1);
    assert.equal(sends, proof === 'verified' ? 1 : 0);
    assert.equal(metadata[0].sentCount, proof === 'verified' ? 1 : 0);
    // A legacy row is skipped and counted, but only its owner can repair it, so the run stays healthy.
    assert.equal(metadata[0].status, undefined);
    assert.equal(metadata[0].ownershipMissingRules, proof === 'legacy' ? 1 : 0);
  });
}
