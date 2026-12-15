import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { it } from 'node:test';
import {
  deliverIncidentWebhookEvent,
  type IncidentWebhookEnvelope,
  type IncidentWebhookSubscription,
} from '../server/worldmonitor/incidents/v1/webhooks.ts';

const event = { timestamp: 1, payload: { eventId: 'event', incidentId: 'incident' } } as IncidentWebhookEnvelope;
const subscription = {
  webhookUrl: 'https://receiver.example/hook',
  signingSecret: 'test-secret',
  state: { enabled: true, revoked: false, consecutiveFailures: 0, firstFailureAtMs: null },
} as IncidentWebhookSubscription;

for (const stage of ['reservation', 'signing', 'transport']) {
  it(`releases only unused quota when the deadline passes during ${stage}`, async () => {
    let clock = 1;
    let releases = 0;
    let sends = 0;
    const result = await deliverIncidentWebhookEvent(event, subscription, {
      now: () => clock,
      stopAt: 10,
      retryPolicy: { maxAttempts: 1 },
      reserveDelivery: async () => {
        if (stage === 'reservation') clock = 10;
        return { allowed: true, release: async () => { releases++; } };
      },
      randomId: () => {
        if (stage === 'signing') clock = 10;
        return 'delivery';
      },
      fetchImpl: async () => {
        sends++;
        clock = 10;
        return new Response(null, { status: 503 });
      },
    });
    assert.equal(releases, stage === 'transport' ? 0 : 1);
    assert.equal(sends, stage === 'transport' ? 1 : 0);
    assert.equal(result.attempts, sends);
    assert.equal(result.lastError, sends ? 'HTTP 503' : 'deadline_exceeded');
  });
}

it('releases the original UTC-day counter only once even after an ambiguous Redis response', async t => {
  const previous = process.env;
  process.env = {
    ...previous, UPSTASH_REDIS_REST_URL: 'https://redis.example', UPSTASH_REDIS_REST_TOKEN: 'test',
    CONVEX_URL: 'https://fixture.convex.cloud', CONVEX_NOTIFICATION_RELAY_SECRET: 'test',
  };
  t.after(() => { process.env = previous; });
  const require = createRequire(import.meta.url);
  const Module = require('node:module');
  const load = Module._load;
  t.mock.method(Module, '_load', function (this: unknown, name: string, ...args: unknown[]) {
    if (name === 'resend') return { Resend: class {} };
    return load.call(this, name, ...args);
  });
  const commands: string[][] = [];
  const budget = new AbortController();
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    signals.push(init.signal!);
    init.signal!.throwIfAborted();
    if (!init.body) return Response.json({ result: '25' });
    commands.push(JSON.parse(String(init.body)));
    if (commands.length > 1) throw new Error('timeout');
    return Response.json({ result: 3 });
  });
  const relay = require('../scripts/notification-relay.cjs');
  const slot = await relay.tryReserveRelayWebhookSlot('user', 1, Date.UTC(2026, 0, 1), budget.signal);
  budget.abort();
  await Promise.all([slot.release(), slot.release()]);
  await slot.release();
  assert.equal(signals.length, 3);
  assert.ok(signals[0]!.aborted && signals[1]!.aborted);
  assert.equal(signals[2]!.aborted, false, 'refund can reach Redis after the rule deadline');
  assert.equal(commands.length, 2);
  assert.match(commands[0]![3]!, /:2026-01-01$/);
  assert.equal(commands[1]![3], commands[0]![3]);
  assert.match(commands[1]![1]!, /DECR/);
});
