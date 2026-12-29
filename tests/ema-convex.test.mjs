/**
 * Tests for `server/_shared/ema-convex.ts` — Edge-runtime HTTP client for the
 * Enterprise Managed Auth internal routes in `convex/http.ts` (/api/internal-ema-*).
 */

import { strict as assert } from 'node:assert';
import { afterEach, beforeEach, describe, it } from 'node:test';

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

const FAKE_CONVEX = 'https://fake.convex.site';
const FAKE_SECRET = 'ema-shared-secret-xyz';
const ISSUER = 'https://identity.anthropic.com/issuers/acme';
const CLAUDE_CLIENT = 'https://claude.ai/oauth/mcp-oauth-client-metadata';

let mod;

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    const headers = new Headers(init?.headers ?? {});
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ url, method: init?.method, headers, body, signal: init?.signal });
    return handler(url, init, body);
  };
  return calls;
}

describe('server/_shared/ema-convex', () => {
  beforeEach(async () => {
    process.env.CONVEX_SITE_URL = FAKE_CONVEX;
    process.env.CONVEX_SERVER_SHARED_SECRET = FAKE_SECRET;
    mod = await import(`../server/_shared/ema-convex.ts?cachebust=${Math.random()}`);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k];
    }
    Object.assign(process.env, originalEnv);
  });

  describe('resolveEmaWorkspace', () => {
    it('returns found and sends the shared-secret and user-agent headers', async () => {
      const calls = stubFetch(() => Response.json({ accountId: 'acct_1' }));
      const res = await mod.resolveEmaWorkspace(ISSUER, 'acct_1');
      assert.deepEqual(res, { kind: 'found', accountId: 'acct_1' });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, `${FAKE_CONVEX}/api/internal-ema-resolve`);
      assert.equal(calls[0].method, 'POST');
      assert.equal(calls[0].headers.get('x-convex-shared-secret'), FAKE_SECRET);
      assert.equal(calls[0].headers.get('content-type'), 'application/json');
      assert.equal(calls[0].headers.get('user-agent'), 'worldmonitor-gateway/1.0');
      assert.deepEqual(calls[0].body, { issuer: ISSUER, audTenant: 'acct_1' });
      assert.ok(calls[0].signal instanceof AbortSignal);
    });

    it('admits a shared issuer for post-signature member matching', async () => {
      stubFetch(() => Response.json({ memberMatchRequired: true }));
      assert.deepEqual(await mod.resolveEmaWorkspace(ISSUER, undefined), { kind: 'found' });
    });

    it('returns not_found for null or empty accountId', async () => {
      for (const payload of [{ accountId: null }, { accountId: '' }]) {
        stubFetch(() => Response.json(payload));
        assert.deepEqual(await mod.resolveEmaWorkspace(ISSUER, undefined), { kind: 'not_found' });
      }
    });

    it('returns transient on missing env, non-2xx, malformed body, or network failure', async () => {
      for (const responder of [
        () => new Response('error', { status: 503 }),
        () => new Response('not json', { status: 200 }),
        () => Response.json([]),
        () => Response.json({}),
        () => Promise.reject(new Error('network down')),
      ]) {
        stubFetch(responder);
        assert.deepEqual(await mod.resolveEmaWorkspace(ISSUER, undefined), { kind: 'transient' });
      }

      delete process.env.CONVEX_SERVER_SHARED_SECRET;
      const calls = stubFetch(() => assert.fail('must not fetch without shared secret'));
      assert.deepEqual(await mod.resolveEmaWorkspace(ISSUER, undefined), { kind: 'transient' });
      assert.equal(calls.length, 0);
    });
  });

  describe('exchangeEmaAssertion', () => {
    const args = {
      issuer: ISSUER,
      audTenant: 'acct_1',
      email: 'member@acme.com',
      clientId: CLAUDE_CLIENT,
      name: 'Claude',
    };

    it('maps ok, refusal, and transient responses', async () => {
      const calls = stubFetch(() => Response.json({ ok: true, userId: 'user_1', tokenId: 'tok_1' }));
      assert.deepEqual(await mod.exchangeEmaAssertion(args), { kind: 'ok', userId: 'user_1', tokenId: 'tok_1' });
      assert.equal(calls[0].url, `${FAKE_CONVEX}/api/internal-ema-exchange`);
      assert.deepEqual(calls[0].body, args);

      for (const reason of ['no_member', 'unverified_email', 'not_entitled']) {
        stubFetch(() => Response.json({ ok: false, reason }));
        assert.deepEqual(await mod.exchangeEmaAssertion(args), { kind: 'refused', reason });
      }

      for (const responder of [
        () => Response.json({ ok: false, reason: 'transient' }),
        () => Response.json({ ok: true, userId: 'user_1' }),
        () => Response.json({ ok: false }),
        () => new Response('down', { status: 500 }),
        () => Promise.reject(new Error('timeout')),
      ]) {
        stubFetch(responder);
        assert.deepEqual(await mod.exchangeEmaAssertion(args), { kind: 'transient' });
      }
    });
  });

  describe('getEmaSetupContext', () => {
    it('maps admin, not_admin, and transient responses', async () => {
      const calls = stubFetch(() => Response.json({ context: { accountId: 'acct_1', accountName: 'Acme' } }));
      assert.deepEqual(await mod.getEmaSetupContext('admin_1'), {
        kind: 'admin',
        accountId: 'acct_1',
        accountName: 'Acme',
      });
      assert.equal(calls[0].url, `${FAKE_CONVEX}/api/internal-ema-setup-context`);
      assert.deepEqual(calls[0].body, { userId: 'admin_1' });

      for (const payload of [{ context: null }, { context: {} }]) {
        stubFetch(() => Response.json(payload));
        assert.deepEqual(await mod.getEmaSetupContext('member_1'), { kind: 'not_admin' });
      }

      for (const responder of [
        () => Response.json({}),
        () => new Response('bad gateway', { status: 502 }),
        () => new Response('not json', { status: 200 }),
        () => Promise.reject(new Error('offline')),
      ]) {
        stubFetch(responder);
        assert.deepEqual(await mod.getEmaSetupContext('admin_1'), { kind: 'transient' });
      }
    });
  });

  describe('applyEmaSetup', () => {
    it('maps ok, documented refusals, and transient responses', async () => {
      const calls = stubFetch(() => Response.json({ ok: true, audTenant: 'acct_1' }));
      assert.deepEqual(await mod.applyEmaSetup('admin_1', 'acct_1', ISSUER), {
        kind: 'ok',
        audTenant: 'acct_1',
      });
      assert.equal(calls[0].url, `${FAKE_CONVEX}/api/internal-ema-apply-setup`);
      assert.deepEqual(calls[0].body, { userId: 'admin_1', accountId: 'acct_1', issuer: ISSUER });

      for (const error of ['access_denied', 'invalid_issuer']) {
        stubFetch(() => Response.json({ ok: false, error }));
        assert.deepEqual(await mod.applyEmaSetup('admin_1', 'acct_1', ISSUER), { kind: 'refused', error });
      }

      for (const responder of [
        () => Response.json({ ok: false, error: 'unexpected_error' }),
        () => Response.json({ ok: false, error: 'issuer_in_use' }),
        () => Response.json({ ok: true }),
        () => new Response('error', { status: 500 }),
        () => new Response('not json', { status: 200 }),
        () => Promise.reject(new Error('aborted')),
      ]) {
        stubFetch(responder);
        assert.deepEqual(await mod.applyEmaSetup('admin_1', 'acct_1', ISSUER), { kind: 'transient' });
      }

      delete process.env.CONVEX_SITE_URL;
      const skipped = stubFetch(() => assert.fail('must not fetch without CONVEX_SITE_URL'));
      assert.deepEqual(await mod.applyEmaSetup('admin_1', 'acct_1', ISSUER), { kind: 'transient' });
      assert.equal(skipped.length, 0);
    });
  });
});
