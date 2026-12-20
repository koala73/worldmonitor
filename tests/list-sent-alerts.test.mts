/**
 * ListSentAlerts returns the alerts the relay delivered to ONE account.
 *
 * The account is the user id the gateway authenticated and stamped on the
 * request; the handler takes it from nowhere else. These tests drive the real
 * generated route with a Redis stub that records every key read, so a read of
 * another user's key fails the suite.
 *
 * Run: node --import tsx --test tests/list-sent-alerts.test.mts
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { newsHandler } from '../server/worldmonitor/news/v1/handler';
import { sentAlertSearchItems, type SentAlertSearchData } from '../src/app/search-alert-source';
import { mapErrorToResponse } from '../server/error-mapper';
import { validateGeneratedRequest } from '../server/request-validator';
import { TRUSTED_USER_ID_HEADER } from '../server/_shared/mcp-internal-hmac';
import { __resetKeyPrefixCacheForTests } from '../server/_shared/redis';
import {
  BLOCKED_NOTIFICATION_LINKS_KEY,
  SENT_ALERTS_KEY_PREFIX,
  SENT_ALERTS_MAX,
  SENT_ALERTS_RETENTION_DAYS,
  sentAlertsKey,
} from '../server/_shared/sent-alert-history';
import {
  createNewsServiceRoutes,
  type ListSentAlertsResponse,
} from '../src/generated/server/worldmonitor/news/v1/service_server';

const require = createRequire(import.meta.url);
const relayHistory = require('../scripts/lib/sent-alert-history.cjs');

const route = createNewsServiceRoutes(newsHandler, { validateRequest: validateGeneratedRequest, onError: mapErrorToResponse })
  .find(entry => entry.path.endsWith('/list-sent-alerts'))!;

const envKeys = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'VERCEL_ENV', 'VERCEL_GIT_COMMIT_SHA', 'LOCAL_API_MODE'] as const;
const oldEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;

let lists: Map<string, string[]>;
let blockedLinks: string[];
let reads: string[][];
let redisFails: boolean;
let blockListFails: boolean;

function record(title: string, extra: Record<string, unknown> = {}) {
  return relayHistory.buildSentAlertRecord({
    title,
    source: 'Reuters',
    link: 'https://www.reuters.com/world/story',
    eventType: 'rss_alert',
    severity: 'critical',
    channels: ['email'],
    sentAt: Date.now() - 60_000,
    ...extra,
  });
}

function seed(userId: string, records: unknown[]) {
  lists.set(relayHistory.sentAlertsKey(userId), records.map(item => (typeof item === 'string' ? item : JSON.stringify(item))));
}

/** The alert-history keys a call read. */
function historyReads(): string[] {
  return reads.filter(command => command[0] === 'LRANGE').map(command => command[1]!);
}

async function call(headers: Record<string, string> = {}): Promise<{ status: number; body: ListSentAlertsResponse & { message?: string } }> {
  const response = await route.handler(new Request('https://worldmonitor.app/api/news/v1/list-sent-alerts', { headers }));
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  lists = new Map();
  blockedLinks = [];
  reads = [];
  redisFails = false;
  blockListFails = false;
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  delete process.env.VERCEL_ENV;
  delete process.env.LOCAL_API_MODE;
  __resetKeyPrefixCacheForTests();
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    // The history is one LRANGE command; the block list is a one-command pipeline.
    const body = JSON.parse(String(init?.body)) as string[] | string[][];
    const isPipeline = Array.isArray(body[0]);
    const commands = (isPipeline ? body : [body]) as string[][];
    reads.push(...commands);
    if (redisFails) return new Response(JSON.stringify({ error: 'ERR down' }), { status: 500 });
    const answers = commands.map(([name, key, start, stop]) => {
      if (name === 'LRANGE') return { result: (lists.get(key!) ?? []).slice(Number(start), Number(stop) + 1) };
      if (name === 'SMEMBERS' && key === BLOCKED_NOTIFICATION_LINKS_KEY) {
        return blockListFails ? { error: 'ERR block list down' } : { result: blockedLinks };
      }
      throw new Error(`unexpected Redis command: ${name} ${key}`);
    });
    return new Response(JSON.stringify(isPipeline ? answers : answers[0]));
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of envKeys) {
    if (oldEnv[key] === undefined) delete process.env[key];
    else process.env[key] = oldEnv[key];
  }
  __resetKeyPrefixCacheForTests();
});

describe('ListSentAlerts', () => {
  it('refuses a request with no authenticated user and reads nothing', async () => {
    seed('user-a', [record('Private headline for user A')]);
    const { status, body } = await call();
    assert.equal(status, 401);
    assert.equal(JSON.stringify(body).includes('Private headline'), false);
    assert.deepEqual(reads, [], 'no Redis read without an identity');
  });

  it('refuses a blank user id', async () => {
    const { status } = await call({ [TRUSTED_USER_ID_HEADER]: '   ' });
    assert.equal(status, 401);
    assert.deepEqual(reads, []);
  });

  it('returns the caller alerts, newest first, with the fields the search shows', async () => {
    const newer = record('Newer headline', { sentAt: Date.now() - 1_000, channels: ['email', 'web_push'] });
    const older = record('Older headline', { sentAt: Date.now() - 3_600_000 });
    seed('user-a', [newer, older]);
    const { status, body } = await call({ [TRUSTED_USER_ID_HEADER]: 'user-a' });
    assert.equal(status, 200);
    assert.equal(body.state, 'ok');
    assert.deepEqual(body.alerts, [
      { title: 'Newer headline', source: 'Reuters', link: 'https://www.reuters.com/world/story', sentAt: newer.sentAt },
      { title: 'Older headline', source: 'Reuters', link: 'https://www.reuters.com/world/story', sentAt: older.sentAt },
    ]);
  });

  // A quiet-hours batch and a realtime delivery run side by side and each
  // stores its records when it ends, so the stored order is the order the
  // passes finished in, not the order the alerts were delivered in.
  it('lists by delivery time when a slower pass stored an older delivery in front', async () => {
    const olderDelivery = record('Repeated headline', { sentAt: Date.now() - 3_600_000 });
    const between = record('Another headline', { sentAt: Date.now() - 60_000, link: 'https://www.reuters.com/world/another' });
    const newerDelivery = record('Repeated headline', { sentAt: Date.now() - 1_000 });
    seed('user-a', [olderDelivery, between, newerDelivery]);

    const { body } = await call({ [TRUSTED_USER_ID_HEADER]: 'user-a' });
    assert.deepEqual(body.alerts.map(alert => alert.sentAt), [newerDelivery.sentAt, between.sentAt, olderDelivery.sentAt]);

    // The search keeps the first of two rows with one title and link, so the
    // row it shows must be the newer delivery.
    const repeated = sentAlertSearchItems(body.alerts, () => '').filter(item => item.title === 'Repeated headline');
    assert.equal(repeated.length, 1);
    assert.equal((repeated[0]!.data as SentAlertSearchData).sentAt, newerDelivery.sentAt);
  });

  it('keeps the stored order for alerts delivered in the same millisecond', async () => {
    const sentAt = Date.now() - 5_000;
    seed('user-a', [record('Stored first', { sentAt }), record('Stored second', { sentAt })]);
    const { body } = await call({ [TRUSTED_USER_ID_HEADER]: 'user-a' });
    assert.deepEqual(body.alerts.map(alert => alert.title), ['Stored first', 'Stored second']);
  });

  it('reads only the key of the authenticated user', async () => {
    seed('user-a', [record('Headline sent to A')]);
    seed('user-b', [record('Headline sent to B')]);

    const a = await call({ [TRUSTED_USER_ID_HEADER]: 'user-a' });
    assert.deepEqual(a.body.alerts.map(alert => alert.title), ['Headline sent to A']);
    const b = await call({ [TRUSTED_USER_ID_HEADER]: 'user-b' });
    assert.deepEqual(b.body.alerts.map(alert => alert.title), ['Headline sent to B']);

    assert.deepEqual(historyReads(), [sentAlertsKey('user-a'), sentAlertsKey('user-b')]);
  });

  it('ignores a user id sent as a query parameter or body field', async () => {
    seed('user-a', [record('Headline sent to A')]);
    seed('user-b', [record('Headline sent to B')]);
    const response = await route.handler(new Request(
      'https://worldmonitor.app/api/news/v1/list-sent-alerts?user_id=user-b&userId=user-b',
      { headers: { [TRUSTED_USER_ID_HEADER]: 'user-a' } },
    ));
    const body = await response.json() as ListSentAlertsResponse;
    assert.deepEqual(body.alerts.map(alert => alert.title), ['Headline sent to A']);
    assert.deepEqual(historyReads(), [sentAlertsKey('user-a')]);
  });

  it('reads the unprefixed key the relay writes, also on a preview deployment', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_GIT_COMMIT_SHA = 'abcdef1234567890';
    __resetKeyPrefixCacheForTests();
    seed('user-a', [record('Headline sent to A')]);
    const { body } = await call({ [TRUSTED_USER_ID_HEADER]: 'user-a' });
    assert.equal(body.alerts.length, 1);
    assert.deepEqual(reads.map(command => command[1]).sort(), ['notif:blocked-links:v1', 'wm:notif:sent:v1:user-a']);
  });

  it('answers ok with no alerts for an account that has none', async () => {
    const { status, body } = await call({ [TRUSTED_USER_ID_HEADER]: 'user-new' });
    assert.equal(status, 200);
    assert.deepEqual(body.alerts, []);
    assert.equal(body.state, 'ok');
  });

  it('reports unavailable, not empty, when the record cannot be read', async () => {
    redisFails = true;
    const { status, body } = await call({ [TRUSTED_USER_ID_HEADER]: 'user-a' });
    assert.equal(status, 200);
    assert.deepEqual(body.alerts, []);
    assert.equal(body.state, 'unavailable');
  });

  it('drops unreadable rows, rows past the retention window and unsafe links', async () => {
    const eightDays = 8 * 24 * 60 * 60 * 1000;
    // One delivery time for the two kept rows, so their order is the stored one.
    const sentAt = Date.now() - 60_000;
    seed('user-a', [
      'not json',
      { title: '', sentAt: Date.now() },
      { title: 'No timestamp' },
      record('Expired headline', { sentAt: Date.now() - eightDays }),
      { ...record('Unsafe link headline', { sentAt }), link: 'javascript:alert(1)' },
      record('Kept headline', { sentAt }),
    ]);
    const { body } = await call({ [TRUSTED_USER_ID_HEADER]: 'user-a' });
    assert.deepEqual(body.alerts.map(alert => [alert.title, alert.link]), [
      ['Unsafe link headline', ''],
      ['Kept headline', 'https://www.reuters.com/world/story'],
    ]);
  });

  it('asks Redis for at most the list cap', async () => {
    await call({ [TRUSTED_USER_ID_HEADER]: 'user-a' });
    assert.deepEqual(reads.find(command => command[0] === 'LRANGE'), ['LRANGE', sentAlertsKey('user-a'), '0', String(SENT_ALERTS_MAX - 1)]);
  });

  it('leaves out an alert whose link an operator blocked after it was sent', async () => {
    // One sent time, so the newest-first sort keeps the stored order.
    const sentAt = Date.now() - 60_000;
    seed('user-a', [
      record('Blocked by exact link', { link: 'https://bad.example/phish?id=1', sentAt }),
      record('Blocked by host rule', { link: 'https://www.evil.example/story', sentAt }),
      record('Still listed', { link: 'https://www.reuters.com/world/ok', sentAt }),
      record('No link, still listed', { link: '', sentAt }),
    ]);
    blockedLinks = ['https://bad.example/phish?id=1', 'host:evil.example'];
    const { body } = await call({ [TRUSTED_USER_ID_HEADER]: 'user-a' });
    assert.equal(body.state, 'ok');
    assert.deepEqual(body.alerts.map(alert => alert.title), ['Still listed', 'No link, still listed']);
  });

  it('leaves out an alert whose feed link an operator blocked after it was sent (#12377)', async () => {
    const sentAt = Date.now() - 60_000;
    const google = 'https://news.google.com/rss/articles/CBMiExampleArticleId01?oc=5';
    seed('user-a', [
      record('Resolved from a blocked Google link', { link: 'https://www.reuters.com/world/a', sourceLink: google, sentAt }),
      record('Resolved from a feed whose host is blocked', { link: 'https://www.reuters.com/world/b', sourceLink: 'https://news.google.com/rss/articles/CBMiAnotherArticleId02', sentAt }),
      record('Still listed', { link: 'https://www.reuters.com/world/ok', sentAt }),
    ]);
    blockedLinks = [google];
    let { body } = await call({ [TRUSTED_USER_ID_HEADER]: 'user-a' });
    assert.deepEqual(body.alerts.map(alert => alert.title), ['Resolved from a feed whose host is blocked', 'Still listed']);
    blockedLinks = ['host:news.google.com'];
    ({ body } = await call({ [TRUSTED_USER_ID_HEADER]: 'user-a' }));
    assert.deepEqual(body.alerts.map(alert => alert.title), ['Still listed']);
    assert.equal(JSON.stringify(body).includes('news.google.com'), false, 'the feed link is never returned');
  });

  it('reports unavailable instead of an unchecked list when the link block list cannot be read', async () => {
    seed('user-a', [record('Headline sent to A')]);
    blockListFails = true;
    const { status, body } = await call({ [TRUSTED_USER_ID_HEADER]: 'user-a' });
    assert.equal(status, 200);
    assert.deepEqual(body.alerts, []);
    assert.equal(body.state, 'unavailable');
  });
});

describe('sent-alert history contract between the relay and the server', () => {
  it('uses one key, one cap and one retention window', () => {
    assert.equal(SENT_ALERTS_KEY_PREFIX, relayHistory.SENT_ALERTS_KEY_PREFIX);
    assert.equal(sentAlertsKey('user_2abc'), relayHistory.sentAlertsKey('user_2abc'));
    assert.equal(SENT_ALERTS_MAX, relayHistory.SENT_ALERTS_MAX);
    assert.equal(SENT_ALERTS_RETENTION_DAYS * 24 * 60 * 60, relayHistory.SENT_ALERTS_TTL_SECONDS);
  });

  it('account deletion removes the same key', () => {
    const deletionSource = readFileSync(new URL('../convex/accountDeletion/sideEffects.ts', import.meta.url), 'utf8');
    assert.ok(deletionSource.includes(`\`${SENT_ALERTS_KEY_PREFIX}\${args.userId}\``));
  });

  // The relay refuses a history write while this marker exists. Convex cannot
  // import the relay module, so the key and its TTL are compared as source.
  // convex/__tests__/accountDeletionRetries.test.ts covers the command order.
  it('account deletion sets the marker the relay write checks, for the same time', () => {
    const deletionSource = readFileSync(new URL('../convex/accountDeletion/sideEffects.ts', import.meta.url), 'utf8');
    assert.ok(deletionSource.includes(`key: \`${relayHistory.SENT_ALERTS_ERASED_KEY_PREFIX}\${args.userId}\`, value: "1", ttlSeconds: SENT_ALERTS_ERASED_TTL_SECONDS`));
    const ttl = deletionSource.match(/const SENT_ALERTS_ERASED_TTL_SECONDS = (\d+) \* (\d+) \* (\d+) \* (\d+);/);
    assert.ok(ttl, 'the marker TTL constant must be declared as a product of integers');
    assert.equal(ttl.slice(1).reduce((product, factor) => product * Number(factor), 1), relayHistory.SENT_ALERTS_ERASED_TTL_SECONDS);
  });

  it('reads the link block list the relay consults before delivery', () => {
    const relaySource = readFileSync(new URL('../scripts/notification-relay.cjs', import.meta.url), 'utf8');
    assert.ok(relaySource.includes(`const BLOCKED_LINKS_KEY = '${BLOCKED_NOTIFICATION_LINKS_KEY}';`));
  });
});
