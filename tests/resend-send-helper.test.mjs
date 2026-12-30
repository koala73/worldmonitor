// Shared Resend send path. Two layers:
// 1. scripts/lib/resend-send.cjs (Railway digest + relay workers): default
//    Reply-To and treating resend@4's resolved `{ error }` as a failure.
// 2. A static guard: every Convex POST to Resend's /emails endpoint goes
//    through convex/lib/resendEmail.ts (suppression check + Reply-To), and
//    the Railway workers never call `resend.emails.send` directly.
import { strict as assert } from 'node:assert';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { DEFAULT_REPLY_TO, buildResendEmailPayload, sendResendEmail, setResendRetrySleepForTests } = require('../scripts/lib/resend-send.cjs');

function fakeClient(result) {
  const calls = [];
  return {
    calls,
    emails: {
      send: async (payload) => {
        calls.push(payload);
        if (result instanceof Error) throw result;
        return result;
      },
    },
  };
}

function quiet(fn) {
  const warn = console.warn;
  console.warn = () => {};
  return Promise.resolve(fn()).finally(() => { console.warn = warn; });
}

describe('scripts/lib/resend-send.cjs', () => {
  it('defaults Reply-To to support@ for brief@ and alerts@ senders', () => {
    assert.equal(DEFAULT_REPLY_TO, 'support@worldmonitor.app');
    for (const from of ['WorldMonitor Brief <brief@worldmonitor.app>', 'WorldMonitor <alerts@worldmonitor.app>']) {
      const payload = buildResendEmailPayload({ from, to: 'a@example.com', subject: 's', text: 't' });
      assert.equal(payload.replyTo, 'support@worldmonitor.app');
    }
  });

  it('an explicit replyTo wins, null omits it, and empty html is not sent', () => {
    const base = { from: 'x <x@worldmonitor.app>', to: 'a@example.com', subject: 's', text: 't' };
    assert.equal(buildResendEmailPayload({ ...base, replyTo: 'elie@worldmonitor.app' }).replyTo, 'elie@worldmonitor.app');
    assert.equal('replyTo' in buildResendEmailPayload({ ...base, replyTo: null }), false);
    assert.equal('html' in buildResendEmailPayload({ ...base, html: undefined }), false);
  });

  it('passes headers through when provided', () => {
    const payload = buildResendEmailPayload({
      from: 'x <x@worldmonitor.app>', to: 'a@example.com', subject: 's', text: 't',
      headers: { 'X-Test': '1' },
    });
    assert.deepEqual(payload.headers, { 'X-Test': '1' });
  });

  it('passes valid send tags through and drops the whole set when one is invalid', async () => {
    const base = { from: 'x <x@worldmonitor.app>', to: 'a@example.com', subject: 's', text: 't' };
    const tags = [{ name: 'wm_uid', value: 'user_2abcDEF-9' }, { name: 'wm_kind', value: 'brief' }];
    assert.deepEqual(buildResendEmailPayload({ ...base, tags }).tags, tags);
    assert.equal('tags' in buildResendEmailPayload(base), false);
    assert.equal('tags' in buildResendEmailPayload({ ...base, tags: [] }), false);
    // Resend rejects the whole email for a tag outside [A-Za-z0-9_-]{1,256};
    // losing the record is better than losing the brief.
    for (const bad of ['user|x', 'a b', 'a@b', '', 'x'.repeat(257)]) {
      const payload = await quiet(() => buildResendEmailPayload({ ...base, tags: [{ name: 'wm_uid', value: bad }, tags[1]] }));
      assert.equal('tags' in payload, false, bad);
    }
    const client = fakeClient({ data: { id: 'email_t' }, error: null });
    await sendResendEmail(client, { ...base, tags });
    assert.deepEqual(client.calls[0].tags, tags);
  });

  it('reports success with the Resend id', async () => {
    const client = fakeClient({ data: { id: 'email_1' }, error: null });
    const result = await sendResendEmail(client, { from: 'x', to: 'a@example.com', subject: 's', text: 't' });
    assert.deepEqual(result, { ok: true, id: 'email_1' });
    assert.equal(client.calls[0].replyTo, 'support@worldmonitor.app');
  });

  it('treats a resolved { error } as a failed send (resend@4 does not throw)', async () => {
    const client = fakeClient({ data: null, error: { name: 'validation_error', message: 'bad to' } });
    const result = await quiet(() => sendResendEmail(client, { from: 'x', to: 'bad', subject: 's', text: 't' }));
    assert.deepEqual(result, { ok: false, reason: 'rejected' });
  });

  describe('429 retry (#11550)', () => {
    const input = { from: 'x', to: 'a@example.com', subject: 's', text: 't' };
    const rateLimited = { data: null, error: { statusCode: 429, name: 'rate_limit_exceeded', message: 'Too many requests' } };

    function scriptedClient(results) {
      const calls = [];
      return {
        calls,
        emails: {
          send: async (payload, options) => {
            calls.push({ payload, options });
            return results[Math.min(calls.length - 1, results.length - 1)];
          },
        },
      };
    }

    async function withSleeps(fn) {
      const waits = [];
      const restore = setResendRetrySleepForTests(async (ms) => { waits.push(ms); });
      try {
        return { result: await quiet(fn), waits };
      } finally {
        restore();
      }
    }

    it('a 429 followed by a 200 delivers once, reusing the idempotency key', async () => {
      const client = scriptedClient([rateLimited, { data: { id: 'email_2' }, error: null }]);
      const { result, waits } = await withSleeps(() => sendResendEmail(client, input, { idempotencyKey: 'k1' }));
      assert.deepEqual(result, { ok: true, id: 'email_2' });
      assert.equal(client.calls.length, 2);
      assert.equal(waits.length, 1);
      assert.ok(client.calls.every((c) => c.options.idempotencyKey === 'k1'));
      assert.notEqual(client.calls[0].options.signal, client.calls[1].options.signal, 'each attempt gets a fresh timeout');
    });

    it('repeated 429s give up after three attempts and log it', async () => {
      const client = scriptedClient([rateLimited]);
      const logged = [];
      const warn = console.warn;
      const restore = setResendRetrySleepForTests(async () => {});
      console.warn = (msg) => logged.push(String(msg));
      let result;
      try {
        result = await sendResendEmail(client, input, { logPrefix: '[digest]' });
      } finally {
        console.warn = warn;
        restore();
      }
      assert.deepEqual(result, { ok: false, reason: 'rate_limited' });
      assert.equal(client.calls.length, 3);
      assert.ok(logged.some((m) => m.startsWith('[digest]') && /429/.test(m) && /3 attempts/.test(m)), logged.join('\n'));
    });

    it('does not retry other errors, including a 429 for a used-up quota', async () => {
      for (const error of [
        { statusCode: 422, name: 'validation_error', message: 'bad to' },
        { statusCode: 429, name: 'daily_quota_exceeded', message: 'quota' },
        { name: 'application_error', message: 'Internal server error' },
      ]) {
        const client = scriptedClient([{ data: null, error }]);
        const { result, waits } = await withSleeps(() => sendResendEmail(client, input));
        assert.deepEqual(result, { ok: false, reason: 'rejected' }, error.name);
        assert.equal(client.calls.length, 1, error.name);
        assert.equal(waits.length, 0, error.name);
      }
    });

    it('waits a bounded, growing delay between attempts', async () => {
      const client = scriptedClient([rateLimited]);
      const { waits } = await withSleeps(() => sendResendEmail(client, input));
      assert.equal(waits.length, 2);
      assert.ok(waits[0] >= 600 && waits[0] <= 720, String(waits[0]));
      assert.ok(waits[1] >= 1_200 && waits[1] <= 1_440, String(waits[1]));
    });
  });

  it('treats a thrown error and a missing client as failures', async () => {
    const thrown = await quiet(() => sendResendEmail(fakeClient(new Error('socket hang up')), { from: 'x', to: 'a', subject: 's' }));
    assert.deepEqual(thrown, { ok: false, reason: 'error' });
    const missing = await quiet(() => sendResendEmail(null, { from: 'x', to: 'a', subject: 's' }));
    assert.deepEqual(missing, { ok: false, reason: 'no_client' });
  });
});

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === '_generated' || name === '__tests__' || name === 'node_modules') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|js|mjs|cjs)$/.test(name) && !/\.test\./.test(name)) out.push(full);
  }
  return out;
}

describe('every send goes through a shared helper', () => {
  it('Convex code posts to Resend /emails only from convex/lib/resendEmail.ts or batchTransport.ts', () => {
    const allowed = new Set([
      join('convex', 'lib', 'resendEmail.ts'),
      join('convex', 'broadcast', 'batchTransport.ts'),
    ]);
    const offenders = walk(join(root, 'convex'))
      .filter((file) => /api\.resend\.com\/emails/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file))
      .filter((file) => !allowed.has(file));
    assert.deepEqual(offenders, [],
      'Route Convex email sends through sendResendEmail (convex/lib/resendEmail.ts) or ResendBatchTransport (convex/broadcast/batchTransport.ts).');
    const batchSrc = readFileSync(join(root, 'convex', 'broadcast', 'batchTransport.ts'), 'utf8');
    assert.match(batchSrc, /DEFAULT_REPLY_TO/, 'batchTransport must reuse DEFAULT_REPLY_TO from resendEmail');
    assert.match(batchSrc, /fetchResendWithRateLimitRetry/, 'batchTransport must reuse fetchResendWithRateLimitRetry from resendEmail');
  });

  it('Railway mail workers never call resend.emails.send directly', () => {
    for (const file of ['scripts/seed-digest-notifications.mjs', 'scripts/notification-relay.cjs']) {
      const src = readFileSync(join(root, file), 'utf8');
      assert.equal(/\bresend\.emails\.send\s*\(/.test(src), false,
        `${file} must send through scripts/lib/resend-send.cjs`);
      assert.match(src, /require\('\.\/lib\/resend-send\.cjs'\)/, `${file} must import the shared helper`);
    }
  });
});

it('forwards a stable idempotency key alongside the send deadline', async () => {
  const attempts = [];
  const client = { emails: { send: async (_payload, options) => {
    attempts.push(options);
    return { data: { id: 'same-email' } };
  } } };
  const payload = { from: 'alerts@worldmonitor.app', to: 'fixture@example.com', subject: 'held', text: 'same batch' };
  await sendResendEmail(client, payload, { idempotencyKey: 'quiet-held-fixture' });
  await sendResendEmail(client, payload, { idempotencyKey: 'quiet-held-fixture' });
  assert.deepEqual(attempts.map(options => options.idempotencyKey), ['quiet-held-fixture', 'quiet-held-fixture']);
  assert.ok(attempts.every(options => options.signal instanceof AbortSignal));
});
