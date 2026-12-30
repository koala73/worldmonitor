import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { renderDigestEmailHtml, DIGEST_EMAIL_MAX_HTML_BYTES } from '../scripts/lib/digest-email-html.mjs';
import { buildBriefOnlyRules, orderBriefOnlyRulesByStaleness } from '../scripts/lib/brief-compose.mjs';
import { selectDigestChannelContent } from '../scripts/lib/digest-channel-content.mjs';
import { briefIntlLocale, briefPlural, briefT, formatBriefDate } from '../shared/brief-strings.js';
import { truncateForDisplay } from '../shared/brief-text.js';
import { fetchDigestRules } from '../scripts/lib/digest-rules-fetch.mjs';
import { claimDigestDelivery } from '../scripts/lib/digest-redis-batch.mjs';
import { buildDigestDeliveryPlan } from '../scripts/lib/digest-delivery-plan.mjs';
import { aggregateResults, buildDeliveredCommand, writeDeliveredCommands } from '../scripts/lib/digest-delivered-log.mjs';

// A transient Upstash timeout in one user's send path used to reach
// main().catch and end the whole cron tick, so every user after it in the
// rule list got no digest (Railway crash, 2026-10-17 13:28Z). Each rule's
// send now fails on its own.

const require = createRequire(import.meta.url);
const { appendUnsubscribeText, engagementTagsFor, injectUnsubscribeFooterHtml, listUnsubscribeHeaders, unsubscribeUrlFor } = require('../scripts/lib/email-unsubscribe.cjs');

const source = readFileSync(new URL('../scripts/seed-digest-notifications.mjs', import.meta.url), 'utf8');
const mainSource = source.slice(source.indexOf('async function main() {'), source.lastIndexOf('\nmain().catch'));
const sendStart = source.indexOf('async function sendEmail(');
const sendEmailSource = source.slice(sendStart, source.indexOf('\n}\n', sendStart) + 2);

function timeoutError() {
  return new DOMException('The operation was aborted due to timeout', 'TimeoutError');
}

function runDigest({ failingUsers, channelResponse, rejectedEmails = new Set(), deliveryClaims = new Map(), rulesResponse, exitError, briefOnlyUserIds = [], synthesizedAt = new Map(), issueSlot = '2026-11-05-0800', localizedLangByUser = new Map(), briefGateTrips = false }: {
  /** The brief-compose failure gate fires at the end of the run. */
  briefGateTrips?: boolean;
  channelResponse?: (user: string, starting: boolean) => Response | undefined;
  failingUsers: Set<string>;
  /** Users whose email Resend refuses, returning ok: false without throwing. */
  rejectedEmails?: Set<string>;
  deliveryClaims?: Map<string, number | null>;
  issueSlot?: string;
  /** Users whose compose pass produced a localized brief, and its language. */
  localizedLangByUser?: Map<string, string>;
  rulesResponse?: Response;
  exitError?: Error;
  briefOnlyUserIds?: string[];
  synthesizedAt?: Map<string, number>;
}) {
  const users = ['first', 'second', 'third'];
  const composedRules: any[][] = [];
  const delivered: string[] = [];
  const metadata: any[] = [];
  const exits: number[] = [];
  const warnings: string[] = [];
  const lifecycle: string[] = [];
  const idempotencyKeys: string[] = [];
  const formatLangs: string[] = [];
  const formatLangsByUser = new Map<string, string[]>();
  const emailHtmlByUser = new Map<string, string>();
  const emailMessages: any[] = [];
  let sendingUser = '';
  const stories = [{
    severity: 'critical', phase: 'developing', title: 'Synthetic alert', description: 'Synthetic details.',
    link: 'https://example.com/1', sources: ['Synthetic wire'],
  }];
  const run = runInNewContext(`${sendEmailSource}\n${mainSource}\nmain`, {
    Date, Map, Set, AbortSignal, Buffer, createHash,
    withDeliveryReports: async (deliver: () => Promise<unknown>) => deliver(),
    process: { env: {}, exit: (code: number) => {
      exits.push(code);
      lifecycle.push('exit');
      if (exitError) throw exitError;
    } },
    console: { log() {}, warn: (...args: unknown[]) => { warnings.push(args.join(' ')); }, error() {} },
    DIGEST_EMAIL_MAX_HTML_BYTES, injectUnsubscribeFooterHtml, unsubscribeUrlFor, engagementTagsFor,
    appendUnsubscribeText, listUnsubscribeHeaders, resend: {}, RESEND_FROM: 'brief@example.com',
    CONVEX_SITE_URL: 'https://convex.test', RELAY_SECRET: 'fake', DIGEST_LOOKBACK_MS: 86400000,
    scanAndEnqueueWatchlistStoryEvents: async () => {},
    fetch: async (url: string, init: { body?: string }) => {
      if (url.endsWith('/relay/digest-rules')) {
        return rulesResponse ?? Response.json(users.map((userId) => ({ userId, variant: 'full', channels: ['email'] })));
      }
      assert.ok(url.endsWith('/relay/channels'));
      const { userId, deliveryChannels } = JSON.parse(String(init.body));
      return channelResponse?.(userId, deliveryChannels !== undefined) ?? Response.json([{
        userId, channelType: 'email', email: `${userId}@example.com`, verified: true, emailOwnership: 'verified_account',
      }]);
    },
    fetchDigestRules, parseDigestOnlyUser: () => ({ kind: 'unset' }),
    fetchBriefOnlyUserIds: async () => briefOnlyUserIds, buildBriefOnlyRules, orderBriefOnlyRulesByStaleness,
    fetchBriefComposeTimes: async () => synthesizedAt,
    BRIEF_ONLY_COMPOSE_BUDGET_MS: 60_000,
    composeBriefsForRun: async (rules: any[], _nowMs: number, opts?: { deadlineMs?: number }) => {
      composedRules.push(rules);
      lifecycle.push(opts?.deadlineMs ? 'compose:bounded' : 'compose');
      // The entry shape composeAndStoreBriefForUser returns for a localized brief.
      const briefByUser = new Map([...localizedLangByUser].map(([userId, lang]) => [userId, {
        envelope: { version: 4, data: { stories: [] } },
        magazineUrl: null,
        synthesisLevel: 3,
        synthesis: null,
        lang,
        localizedEnvelope: { version: 5, lang, data: { stories: [] } },
        localizedSynthesis: null,
      }]));
      return { briefByUser, composeSuccess: briefByUser.size, composeFailed: 0 };
    },
    selectCanonicalSendRule: (_brief: unknown, userRules: unknown[]) => userRules[0] ?? null,
    readCooldownConfig: () => ({ invalidRaw: null, mode: 'off' }),
    getLastSentAt: async () => 0, isDue: () => true,
    claimDigestDelivery,
    redisPipeline: async ([[, , , key]]: string[][]) => {
      const result = deliveryClaims.has(key!) ? deliveryClaims.get(key!) : 1;
      return result === null ? null : [{ result }];
    },
    getDigestDeliveryAccess: async () => ({ eligible: true, isPro: true, trialDay: null }),
    digestWindowStartMs: () => 0,
    buildDigest: async (rule: { userId: string }) => {
      if (failingUsers.has(rule.userId)) throw timeoutError();
      sendingUser = rule.userId;
      return stories;
    },
    shouldExitOnBriefFailures: () => briefGateTrips,
    flushPendingLlmEvents: async () => { lifecycle.push('flush'); },
    AI_DIGEST_ENABLED: false,
    selectDigestChannelContent,
    buildDigestDeliveryPlan: ({ rawStories }: any) => ({ formatterStories: rawStories, canonicalFormatterStories: rawStories, cooldownIterableStories: [], sourceCountByClusterId: new Map() }),
    formatDigest: (_stories: unknown, _nowMs: number, _target: string, lang = 'en') => {
      formatLangs.push(lang);
      formatLangsByUser.set(sendingUser, [...(formatLangsByUser.get(sendingUser) ?? []), lang]);
      return 'Synthetic digest';
    },
    renderDigestEmailHtml,
    briefIntlLocale, briefPlural, briefT, formatBriefDate, truncateForDisplay,
    buildChannelBodies: (lists: { plain: string }) => ({ text: lists.plain }),
    subjectForBrief: () => 'Synthetic digest', issueSlotInTz: () => issueSlot,
    emitCooldownShadowLog: () => {}, upstashRest: async () => 'OK',
    sendResendEmail: async (_client: unknown, message: { to: string; html: string }, options: { idempotencyKey?: string }) => {
      if (rejectedEmails.has(message.to.split('@')[0]!)) return { ok: false };
      delivered.push(message.to);
      emailMessages.push(message);
      emailHtmlByUser.set(message.to.split('@')[0]!, message.html);
      idempotencyKeys.push(options.idempotencyKey ?? '');
      lifecycle.push('deliver');
      return { ok: true };
    },
    writeDigestLastRunMeta: async (meta: unknown) => { metadata.push(meta); lifecycle.push('metadata'); },
  });
  return { run, delivered, metadata, exits, warnings, lifecycle, composedRules, idempotencyKeys, formatLangs, formatLangsByUser, emailHtmlByUser, emailMessages };
}

test('a stale prefetch or an unconfirmed claim cannot dispatch, and the next user still sends', async () => {
  const { run, delivered, warnings } = runDigest({
    failingUsers: new Set(),
    deliveryClaims: new Map([
      ['digest:last-sent:v1:first:full', 0],
      ['digest:last-sent:v1:second:full', null],
    ]),
  });
  await run();
  assert.deepEqual(delivered, ['third@example.com']);
  assert.ok(warnings.some(line => line.includes('send failed user=second')));
});

// A paid user with no digest rule got no brief, and the dashboard said
// "composing" forever (2026-10-27). They get a default compose-only rule, which
// must reach compose and never reach any channel.
// Array.from copies out of the VM realm so deepStrictEqual compares values, not prototypes.
const ids = (rules: any[]) => Array.from(rules, (r: { userId: string; briefOnly?: boolean }) => `${r.userId}${r.briefOnly ? ':brief-only' : ''}`);

test('paid users without a digest rule are composed but never sent anything', async () => {
  const { run, delivered, composedRules, lifecycle } = runDigest({ failingUsers: new Set(), briefOnlyUserIds: ['brief_only', 'second'] });
  await run();
  // 'second' already has a digest rule, so it gets no duplicate default.
  assert.deepEqual(composedRules.map(ids), [['first', 'second', 'third'], ['brief_only:brief-only']]);
  assert.deepEqual(delivered, ['first@example.com', 'second@example.com', 'third@example.com']);
  // Default briefs are composed after every delivery, under a deadline, so they
  // never delay a scheduled digest (#9758 review).
  const events = Array.from(lifecycle).filter((e) => e !== 'metadata');
  assert.deepEqual(events, ['compose', 'deliver', 'deliver', 'deliver', 'compose:bounded']);
});

// The pass runs under a time budget, so its order decides who gets a brief.
// First production run (2026-10-27): 99 composed, 152 deferred.
test('the default-brief pass composes users with no brief first, then the stalest', async () => {
  const { run, composedRules } = runDigest({
    failingUsers: new Set(),
    briefOnlyUserIds: ['fresh', 'never', 'stale'],
    synthesizedAt: new Map([['fresh', 2_000], ['stale', 1_000]]),
  });
  await run();
  assert.deepEqual(ids(composedRules[1]), ['never:brief-only', 'stale:brief-only', 'fresh:brief-only']);
});

test('a run with no digest rules still composes the brief-only users', async () => {
  const { run, delivered, composedRules, metadata } = runDigest({
    failingUsers: new Set(), rulesResponse: Response.json([]), briefOnlyUserIds: ['brief_only'],
  });
  await run();
  assert.deepEqual(composedRules.map(ids), [[], ['brief_only:brief-only']]);
  assert.deepEqual(delivered, []);
  assert.equal(metadata.at(-1).sentCount, 0);
});

test('a non-array rules response fails after recording metadata and flushing events', async (t) => {
  for (const body of [{}, { rules: [] }, null, 'rules', 1, false]) {
    await t.test(JSON.stringify(body), async () => {
      const exitError = new Error('process exited');
      const { run, delivered, metadata, exits, lifecycle } = runDigest({
        failingUsers: new Set(), rulesResponse: Response.json(body), exitError,
      });
      await assert.rejects(run, (err) => err === exitError);
      assert.deepEqual(exits, [1]);
      assert.equal(metadata.length, 1);
      assert.equal(metadata[0].status, 'error');
      assert.equal(metadata[0].errorReason, 'fetch_rules_malformed');
      assert.deepEqual(lifecycle, ['metadata', 'flush', 'exit']);
      assert.deepEqual(delivered, []);
    });
  }
});

test('an empty rules array remains a healthy zero-work run', async () => {
  const { run, delivered, metadata, exits } = runDigest({
    failingUsers: new Set(), rulesResponse: Response.json([]),
  });
  await run();
  assert.deepEqual(exits, []);
  assert.deepEqual(delivered, []);
  assert.equal(metadata.length, 1);
  assert.equal(metadata[0].status, undefined);
  assert.equal(metadata[0].sentCount, 0);
});

test('a timeout in one user\'s send does not stop the digests of later users', async () => {
  const { run, delivered, metadata, exits, warnings } = runDigest({ failingUsers: new Set(['first']) });
  await run();
  assert.deepEqual(delivered, ['second@example.com', 'third@example.com']);
  // The send-phase heartbeat and the end-of-run one carry the same outcome.
  assert.equal(metadata.length, 2);
  for (const meta of metadata) {
    assert.equal(meta.status, 'error');
    assert.equal(meta.sentCount, 2);
    assert.equal(meta.errorReason, 'send_failed:1:sent:2');
  }
  assert.deepEqual(exits, [], 'a partial failure keeps the run green; the failed user is retried while still due');
  assert.ok(warnings.some((line) => line.includes('send failed user=first') && line.includes('TimeoutError')));
});

test('a tick where every send fails still exits non-zero', async () => {
  const { run, delivered, metadata, exits } = runDigest({ failingUsers: new Set(['first', 'second', 'third']) });
  await run();
  assert.deepEqual(delivered, []);
  assert.equal(metadata.length, 2);
  for (const meta of metadata) {
    assert.equal(meta.status, 'error');
    assert.equal(meta.errorReason, 'send_failed:3:sent:0');
  }
  assert.deepEqual(exits, [1]);
});

test('channel lookup failures reach both health writes and fail an entirely missed tick', async () => {
  const result = runDigest({ failingUsers: new Set(), channelResponse: (user, starting) => {
    if (user === 'first') return new Response(null, { status: 503 });
    if (user === 'second') return Response.json([{ channelType: 'email', verified: true }]);
    return starting ? Response.json([]) : undefined;
  } });
  await result.run();
  assert.deepEqual(result.delivered, []);
  assert.deepEqual(result.exits, [1]);
  // The unmasked legacy row for `second` is missing ownership, not a lookup failure.
  assert.deepEqual(result.metadata.map(m => [m.errorReason, m.ownershipMissingRules]), [['send_failed:2:sent:0', 1], ['send_failed:2:sent:0', 1]]);
});

test('confirmed empty inventory is a normal skip and a malformed lookup does not block later sends', async () => {
  const result = runDigest({ failingUsers: new Set(), channelResponse: user =>
    user === 'first' ? Response.json([]) : user === 'second' ? Response.json({}) : undefined });
  await result.run();
  assert.deepEqual(result.delivered, ['third@example.com']);
  assert.deepEqual(result.exits, []);
  assert.equal(result.metadata[0].errorReason, 'send_failed:1:sent:1');
});

test('reports a downgraded ownership flag but skips unverified and newly linked channels', async () => {
  const result = runDigest({ failingUsers: new Set(), channelResponse: (user, starting) => {
    if (user === 'first') return Response.json([{ channelType: 'email', verified: false, ownershipMissing: true }]);
    if (user === 'second') return Response.json([{ channelType: 'email', verified: false }]);
    return Response.json(starting ? [] : [{ channelType: 'email', verified: true, emailOwnership: 'verified_account', linkedAt: Number.MAX_SAFE_INTEGER }]);
  } });
  await result.run();
  assert.deepEqual(result.delivered, []);
  // Missing ownership is stored user data that only the owner can repair by
  // reconnecting (docs/operations/notification-email-ownership.md). It is
  // counted on its own, never as a send failure, and never crashes the cron.
  assert.deepEqual(result.metadata.map(m => [m.status, m.errorReason, m.ownershipMissingRules]), [[undefined, undefined, 1], [undefined, undefined, 1]]);
  assert.deepEqual(result.exits, []);
});

test('a tick whose only skipped rule lacks ownership proof stays healthy and counts it', async () => {
  const result = runDigest({ failingUsers: new Set(), channelResponse: user =>
    user === 'first'
      ? Response.json([{ channelType: 'email', verified: false, ownershipMissing: true }])
      : Response.json([]) });
  await result.run();
  assert.deepEqual(result.delivered, []);
  assert.deepEqual(result.exits, []);
  assert.deepEqual(result.metadata.map(m => [m.status, m.errorReason, m.ownershipMissingRules]), [[undefined, undefined, 1], [undefined, undefined, 1]]);
});

test('an unproven channel beside an owned one still delivers and does not fail the run', async () => {
  const result = runDigest({
    failingUsers: new Set(),
    rulesResponse: Response.json(['first', 'second'].map(userId => ({ userId, variant: 'full', channels: ['email', 'telegram'] }))),
    channelResponse: user => user === 'first'
      ? Response.json([
        { userId: user, channelType: 'email', email: `${user}@example.com`, verified: true, emailOwnership: 'verified_account' },
        { userId: user, channelType: 'telegram', chatId: '1', verified: false, ownershipMissing: true },
      ])
      : undefined,
  });
  await result.run();
  assert.deepEqual(result.delivered, ['first@example.com', 'second@example.com']);
  assert.deepEqual(result.exits, []);
  assert.deepEqual(result.metadata.map(m => [m.status, m.errorReason, m.ownershipMissingRules]), [[undefined, undefined, 1], [undefined, undefined, 1]]);
});

test('a real send failure beside missing ownership still reports only the real failure', async () => {
  const result = runDigest({ failingUsers: new Set(['second']), channelResponse: user =>
    user === 'first'
      ? Response.json([{ channelType: 'email', verified: false, ownershipMissing: true }])
      : undefined });
  await result.run();
  assert.deepEqual(result.delivered, ['third@example.com']);
  assert.deepEqual(result.exits, []);
  assert.deepEqual(result.metadata.map(m => [m.status, m.errorReason, m.ownershipMissingRules]), [['error', 'send_failed:1:sent:1', 1], ['error', 'send_failed:1:sent:1', 1]]);
});

test('email refused for every user is a channel outage that fails a tick with nothing sent', async () => {
  const result = runDigest({ failingUsers: new Set(), rejectedEmails: new Set(['first', 'second', 'third']) });
  await result.run();
  assert.deepEqual(result.delivered, []);
  assert.deepEqual(result.metadata.map(m => m.status), ['error', 'error']);
  assert.deepEqual(result.metadata.map(m => m.errorReason), ['channel_outage:email', 'channel_outage:email']);
  assert.deepEqual(result.exits, [1]);
});

test('one destination that keeps refusing mail does not mark the run unhealthy', async () => {
  const result = runDigest({ failingUsers: new Set(), rejectedEmails: new Set(['first']) });
  await result.run();
  assert.deepEqual(result.delivered, ['second@example.com', 'third@example.com']);
  assert.deepEqual(result.metadata.map(m => m.status), [undefined, undefined]);
  assert.deepEqual(result.exits, []);
});

test('two refused destinations on a quiet tick stay below the outage threshold', async () => {
  const result = runDigest({ failingUsers: new Set(), rejectedEmails: new Set(['first', 'second']),
    channelResponse: (user, starting) => user === 'third' ? Response.json(starting ? [] : []) : undefined });
  await result.run();
  assert.deepEqual(result.delivered, []);
  assert.deepEqual(result.metadata.map(m => m.status), [undefined, undefined]);
  assert.deepEqual(result.exits, []);
});

test('a channel type that still delivers to someone is not an outage', async () => {
  const result = runDigest({ failingUsers: new Set(), rejectedEmails: new Set(['first', 'second', 'third']),
    rulesResponse: Response.json(['first', 'second', 'third', 'fourth'].map(userId => ({ userId, variant: 'full', channels: ['email'] }))) });
  await result.run();
  assert.deepEqual(result.delivered, ['fourth@example.com']);
  assert.deepEqual(result.metadata.map(m => m.status), [undefined, undefined]);
  assert.deepEqual(result.exits, []);
});

test('a channel the send loop cannot address is not counted as refused', async () => {
  // A verified email row without an address takes no send branch.
  const result = runDigest({ failingUsers: new Set(), channelResponse: (userId) => Response.json([{
    userId, channelType: 'email', verified: true, emailOwnership: 'verified_account',
  }]) });
  await result.run();
  assert.deepEqual(result.delivered, []);
  assert.deepEqual(result.metadata.map(m => m.status), [undefined, undefined]);
  assert.deepEqual(result.exits, []);
});

test('a channel outage and a thrown send are both reported', async () => {
  const result = runDigest({ failingUsers: new Set(['first']), rejectedEmails: new Set(['second', 'third', 'fourth']),
    rulesResponse: Response.json(['first', 'second', 'third', 'fourth'].map(userId => ({ userId, variant: 'full', channels: ['email'] }))) });
  await result.run();
  assert.equal(result.metadata[0].errorReason, 'send_failed:1:sent:0;channel_outage:email');
  assert.deepEqual(result.exits, [1]);
});

test('a clean tick records a healthy run', async () => {
  const { run, delivered, metadata, exits } = runDigest({ failingUsers: new Set() });
  await run();
  assert.equal(delivered.length, 3);
  assert.equal(metadata.length, 2);
  for (const meta of metadata) {
    assert.equal(meta.status, undefined);
    assert.equal(meta.sentCount, 3);
  }
  assert.deepEqual(exits, []);
});

// A deploy stopped the container during the default-brief pass of a run that
// had already sent its digests. The heartbeat was written only at the end of
// the run, so none landed, and the next lost one crossed health's 90-minute
// budget (#11970, WORLDMONITOR-1FD).
test('the heartbeat lands after the sends, before the default-brief pass', async () => {
  const { run, metadata, lifecycle } = runDigest({ failingUsers: new Set(), briefOnlyUserIds: ['brief_only'] });
  await run();
  assert.deepEqual(Array.from(lifecycle), ['compose', 'deliver', 'deliver', 'deliver', 'metadata', 'compose:bounded', 'metadata']);
  assert.equal(metadata[0].sentCount, 3);
  assert.equal(metadata[0].status, undefined);
});

// Digest bodies carry only the date, so the morning and evening sends of a
// twice_daily rule can render byte-identical. A payload-only Resend key made
// the evening send a duplicate of the morning one (#10189 review). Retries in
// the same scheduled hour must still share a key.
test('the Resend key separates scheduled occurrences but not retries within an hour', async () => {
  const keysFor = async (issueSlot: string) => {
    const { run, idempotencyKeys } = runDigest({ failingUsers: new Set(), issueSlot });
    await run();
    return Array.from(idempotencyKeys);
  };
  const morning = await keysFor('2026-11-05-0800');
  const morningRetry = await keysFor('2026-11-05-0814');
  const evening = await keysFor('2026-11-05-2000');
  assert.equal(morning.length, 3);
  assert.deepEqual(morningRetry, morning);
  for (let i = 0; i < morning.length; i++) assert.notEqual(evening[i], morning[i]);
});

// l10n PR 3 (#10884): a compose miss has no brief entry, so no localized
// copy exists and the raw English stories ship.
test('a compose miss sends English', async () => {
  const { run, delivered, formatLangs } = runDigest({ failingUsers: new Set() , briefOnlyUserIds: [] });
  await run();
  assert.ok(delivered.length > 0);
  assert.ok(formatLangs.length > 0);
  assert.deepEqual([...new Set(formatLangs)], ['en']);
});

// The send loop reads the language off each user's own brief entry. One
// localized user must not change the language of the users after them.
test('a localized brief sends in its language, and the next user still gets English', async () => {
  const { run, delivered, formatLangsByUser, emailHtmlByUser } = runDigest({
    failingUsers: new Set(),
    localizedLangByUser: new Map([['second', 'fr']]),
  });
  await run();
  assert.deepEqual(delivered, ['first@example.com', 'second@example.com', 'third@example.com']);
  const langsOf = (user: string) => [...new Set(formatLangsByUser.get(user))];
  assert.ok((formatLangsByUser.get('second') ?? []).length >= 4, 'plain, Telegram, Slack and Discord lists');
  assert.deepEqual(langsOf('first'), ['en']);
  assert.deepEqual(langsOf('second'), ['fr']);
  assert.deepEqual(langsOf('third'), ['en']);
  // The same language reaches the rendered email body.
  const french = briefT('fr', 'email.openDashboard');
  assert.notEqual(french, 'Open Dashboard');
  assert.ok(emailHtmlByUser.get('second')?.includes(french), 'second gets French email chrome');
  for (const user of ['first', 'third']) {
    assert.ok(emailHtmlByUser.get(user)?.includes('Open Dashboard'), `${user} gets English email chrome`);
    assert.ok(!emailHtmlByUser.get(user)?.includes(french), `${user} must not get French email chrome`);
  }
});

test('every brief is tagged with its user and carries no recording notice', async () => {
  const harness = runDigest({ failingUsers: new Set(), localizedLangByUser: new Map([['first', 'fr']]) });
  await harness.run();
  assert.equal(harness.emailMessages.length, 3);
  for (const message of harness.emailMessages) {
    const user = message.to.split('@')[0];
    assert.deepEqual(Array.from(message.tags, (t: any) => [t.name, t.value]), [['wm_uid', user], ['wm_kind', 'brief']]);
    assert.ok(!message.html.includes('We record'));
    assert.ok(!message.text.includes('We record'));
  }
});

test('sendWebhook is called with canonicalFormatterStories and the canonical lead', () => {
  assert.match(mainSource, /sendWebhook\(rule\.userId, ch\.webhookEnvelope, canonicalFormatterStories, briefLead,/);
});

test('the parity block compares briefLead, not channelLead', () => {
  assert.match(mainSource, /channelsEqual = hasChannelSynthesis \? \(briefLead === envLead\)/);
  const parityStart = mainSource.indexOf('const hasChannelSynthesis');
  assert.ok(parityStart > 0);
  assert.equal(mainSource.slice(parityStart, parityStart + 600).includes('channelLead'), false);
});

test('each successful channel writes the canonical stories in one ordered pipeline', async () => {
  const start = mainSource.indexOf('await withDeliveryReports(');
  const end = mainSource.indexOf('emitCooldownShadowLog(', start);
  assert.ok(start > 0 && end > start);
  const batches: unknown[][][] = [];
  const warnings: string[] = [];
  const nowMs = 1_800_000_000_000;
  const briefStories = [
    { clusterId: 'b', headline: 'First', threatLevel: 'high' },
    { clusterId: '', headline: 'Missing ID' },
    { clusterId: 'a', headline: 'Second', threatLevel: 'critical' },
  ];
  const samples = [0, 0.5, 0.25, 0.75];
  const channelOutcomes = new Map<string, { delivered: Set<string>; refused: Set<string> }>();
  await runInNewContext(`(async () => { ${mainSource.slice(start, end)} })()`, {
    ...buildDigestDeliveryPlan({
      rawStories: [{ hash: 'b', sources: ['BBC World', 'BBC Africa', 'Reuters'] }],
      briefStories,
      localizedBriefStories: briefStories.map(story => ({ ...story, headline: 'Localized' })),
    }),
    rule: { userId: 'test' }, ruleIdComposite: 'full:en:high', nowMs,
    deliverableChannels: [
      ...['slack', 'discord', 'webhook'].map(channelType => ({ channelType, webhookEnvelope: 'test' })),
      { channelType: 'notion', tokenEnvelope: 'test', notionTargetId: 'test' },
    ],
    withDeliveryReports: (deliver: () => Promise<void>) => deliver(),
    channelOutcomes,
    anyDelivered: false, slackText: '', discordText: '', briefLead: null,
    sendSlack: async () => true, sendDiscord: async () => false, sendWebhook: async () => true,
    // A Notion send skipped because the connection changed mid-delivery.
    sendNotion: async () => null,
    buildNotionDigestDocument: () => ({}), stripSourceSuffix: (title: string) => title, teamsDigestLabels: () => ({}),
    storyListPlain: 'Synthetic', channelLead: '', magazineUrl: null, channelLang: 'en',
    deliveredLogResults: [], aggregateDeliveredResults: aggregateResults,
    buildDeliveredCommand: (args: Parameters<typeof buildDeliveredCommand>[0]) => buildDeliveredCommand(args, () => samples.shift()!),
    writeDeliveredCommands: (commands: string[][]) => writeDeliveredCommands(commands, async batch => {
      batches.push(Array.from(batch));
      return [{ result: 'OK' }, { error: 'ERR', result: null }];
    }),
    console: { warn: (line: string) => warnings.push(line) },
  });
  const expected = (channel: string, firstTtl: string, secondTtl: string) => [
    ['SET', `digest:sent:v1:test:${channel}:full:en:high:b`, JSON.stringify({ sentAt: nowMs, sourceCount: 2, severity: 'high', headline: 'First' }), 'EX', firstTtl],
    ['SET', `digest:sent:v1:test:${channel}:full:en:high:a`, JSON.stringify({ sentAt: nowMs, sourceCount: 0, severity: 'critical', headline: 'Second' }), 'EX', secondTtl],
  ];
  assert.deepEqual(batches, [
    expected('slack', '2592000', '2721600'),
    expected('webhook', '2656800', '2786400'),
  ]);
  assert.match(warnings.at(-1)!, /written=2 conflicts=0 errors=2 total=4/);
  assert.deepEqual([...channelOutcomes].map(([type, o]) => [type, [...o.delivered], [...o.refused]]), [
    ['slack', ['test'], []],
    ['discord', [], ['test']],
    ['webhook', ['test'], []],
  ]);
});

test('delivered-log failures count each submitted key once, including missing replies', async () => {
  const commands = ['a', 'b', 'c', 'd', 'e', 'f'].map(clusterId => buildDeliveredCommand({
    userId: 'test', channel: 'email', ruleId: 'full:en:high', clusterId, sentAt: 123,
    severity: 'high', sourceCount: 1,
  }));
  const partial = await writeDeliveredCommands(commands, async () => [
    { result: 'OK' }, { result: 'OK', error: 'ERR' }, null, { result: null }, { result: 'OK' },
  ]);
  assert.deepEqual(partial.map(row => row.key), commands.map(command => command[1]));
  assert.deepEqual(partial.map(row => row.errors), [0, 1, 1, 1, 0, 1]);
  assert.deepEqual(aggregateResults(partial), { written: 2, conflicts: 0, errors: 4 });
  for (const pipeline of [async () => null, async () => ({ result: 'OK' }), async () => { throw new Error('timeout'); }]) {
    assert.deepEqual(aggregateResults(await writeDeliveredCommands(commands, pipeline)),
      { written: 0, conflicts: 0, errors: 6 });
  }
  let calls = 0;
  assert.deepEqual(await writeDeliveredCommands([], async () => { calls++; return []; }), []);
  assert.equal(calls, 0);
});

test('the l10n call site sits after deriveThreadsFromOrderedStories and before the brief is stored', () => {
  const threadsIdx = source.indexOf('deriveThreadsFromOrderedStories(finalEnvelope.data.stories)');
  const l10nIdx = source.indexOf('await localizeBrief(');
  const storeIdx = source.indexOf('await storeBrief(');
  assert.ok(threadsIdx > 0 && l10nIdx > threadsIdx && storeIdx > l10nIdx);
});

test('a channel outage survives a brief-compose failure in the same tick', async () => {
  const exitError = new Error('process exited');
  const { run, metadata, exits } = runDigest({
    failingUsers: new Set(), rejectedEmails: new Set(['first', 'second', 'third']), briefGateTrips: true, exitError,
  });
  await assert.rejects(run, (err) => err === exitError);
  assert.deepEqual(exits, [1]);
  assert.equal(metadata.at(-1).status, 'error');
  assert.equal(metadata.at(-1).errorReason, 'channel_outage:email;brief_compose_failed:0:success:0');
});

test('a Notion send skipped because the connection changed is neither delivered nor refused', async () => {
  const start = source.indexOf('async function sendNotion(');
  const sendNotionSource = source.slice(start, source.indexOf('\n}\n', start) + 2);
  const recorded: unknown[] = [];
  for (const [result, expected] of [
    [{ ok: false, skipped: true }, null],
    [{ ok: false, errorClass: 'rate_limited' }, false],
    [{ ok: true }, true],
  ] as const) {
    const sendNotion = runInNewContext(`${sendNotionSource}\nsendNotion`, {
      deliverNotionDocument: async () => result,
      ...Object.fromEntries(['decrypt', 'encrypt', 'persistNotionState', 'reloadNotionChannel', 'acquireNotionRefreshLock',
        'releaseNotionRefreshLock', 'loadPendingNotionLatestPage', 'savePendingNotionLatestPage', 'clearPendingNotionLatestPage',
        'loadPendingNotionTokens', 'savePendingNotionTokens', 'clearPendingNotionTokens', 'deliveryErrorClass'].map(name => [name, () => {}])),
      recordDelivery: async (_userId: string, _type: string, _channel: unknown, error: string | null) => {
        recorded.push(error);
        return error === null;
      },
    });
    assert.equal(await sendNotion('test', {}, { channelType: 'notion' }), expected);
  }
  assert.deepEqual(recorded, ['rate_limited', null], 'a skipped send records no delivery result');
});
