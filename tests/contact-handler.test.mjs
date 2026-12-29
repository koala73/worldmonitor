/**
 * Functional tests for LeadsService.SubmitContact handler.
 * Tests the typed handler directly (not the HTTP gateway).
 */

import { strict as assert } from 'node:assert';
import { describe, it, beforeEach, afterEach } from 'node:test';

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

function makeCtx(headers = {}) {
  const req = new Request('https://worldmonitor.app/api/leads/v1/submit-contact', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
  });
  return { request: req, pathParams: {}, headers };
}

function validReq(overrides = {}) {
  return {
    email: 'test@example.com',
    name: 'Test User',
    organization: 'TestCorp',
    phone: '+1 555 123 4567',
    message: 'Hello',
    source: 'enterprise-contact',
    website: '',
    turnstileToken: 'valid-token',
    ...overrides,
  };
}

let submitContact;
let ValidationError;
let ApiError;
let EdgeFreeEmailDomains;

describe('LeadsService.submitContact', () => {
  beforeEach(async () => {
    process.env.CONVEX_URL = 'https://fake-convex.convex.cloud';
    delete process.env.CONVEX_SITE_URL;
    process.env.CONVEX_SERVER_SHARED_SECRET = 'synthetic-contact-secret';
    process.env.TURNSTILE_SECRET_KEY = 'test-secret';
    process.env.RESEND_API_KEY = 'test-resend-key';
    process.env.VERCEL_ENV = 'production';

    // Handler + error classes share one module instance so `instanceof` works.
    const mod = await import('../server/worldmonitor/leads/v1/submit-contact.ts');
    submitContact = mod.submitContact;
    EdgeFreeEmailDomains = mod.FREE_EMAIL_DOMAINS;
    const gen = await import('../src/generated/server/worldmonitor/leads/v1/service_server.ts');
    ValidationError = gen.ValidationError;
    ApiError = gen.ApiError;

  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.keys(process.env).forEach((k) => {
      if (!(k in originalEnv)) delete process.env[k];
    });
    Object.assign(process.env, originalEnv);
  });

  describe('validation', () => {
    it('rejects missing email with ValidationError', async () => {
      globalThis.fetch = async (url) => {
        if (typeof url === 'string' && url.includes('turnstile')) return new Response(JSON.stringify({ success: true }));
        return new Response('{}');
      };
      await assert.rejects(
        () => submitContact(makeCtx(), validReq({ email: '' })),
        (err) => err instanceof ValidationError && err.violations[0].field === 'email',
      );
    });

    it('rejects invalid email format', async () => {
      globalThis.fetch = async (url) => {
        if (typeof url === 'string' && url.includes('turnstile')) return new Response(JSON.stringify({ success: true }));
        return new Response('{}');
      };
      await assert.rejects(
        () => submitContact(makeCtx(), validReq({ email: 'not-an-email' })),
        (err) => err instanceof ValidationError,
      );
    });

    it('rejects an over-long email before the format regex runs', async () => {
      globalThis.fetch = async (url) => {
        if (typeof url === 'string' && url.includes('turnstile')) return new Response(JSON.stringify({ success: true }));
        return new Response('{}');
      };
      // 'a@' + dots + '@' backtracks super-linearly in the format regex.
      const email = 'a@' + '.'.repeat(64 * 1024) + '@';
      const started = performance.now();
      await assert.rejects(
        () => submitContact(makeCtx(), validReq({ email })),
        (err) => err instanceof ValidationError && err.violations[0].field === 'email',
      );
      assert.ok(performance.now() - started < 250, `took ${performance.now() - started}ms`);
      await assert.rejects(
        () => submitContact(makeCtx(), validReq({ email: `${'a'.repeat(243)}@example.com` })),
        (err) => err instanceof ValidationError && err.violations[0].field === 'email',
      );
    });

    it('rejects missing name', async () => {
      globalThis.fetch = async (url) => {
        if (typeof url === 'string' && url.includes('turnstile')) return new Response(JSON.stringify({ success: true }));
        return new Response('{}');
      };
      await assert.rejects(
        () => submitContact(makeCtx(), validReq({ name: '' })),
        (err) => err instanceof ValidationError && err.violations[0].field === 'name',
      );
    });

    it('rejects free email domains with 422 ApiError', async () => {
      globalThis.fetch = async (url) => {
        if (typeof url === 'string' && url.includes('turnstile')) return new Response(JSON.stringify({ success: true }));
        return new Response('{}');
      };
      await assert.rejects(
        () => submitContact(makeCtx(), validReq({ email: 'test@gmail.com' })),
        (err) => err instanceof ApiError && err.statusCode === 422 && /work email/i.test(err.message),
      );
    });

    it('keeps the edge and Convex free-email policies aligned', async () => {
      const { FREE_EMAIL_DOMAINS: ConvexFreeEmailDomains } =
        await import('../convex/lib/emailDomain.ts');

      assert.deepEqual(
        [...EdgeFreeEmailDomains].sort(),
        [...ConvexFreeEmailDomains].sort(),
      );
    });

    it('rejects missing organization', async () => {
      globalThis.fetch = async (url) => {
        if (typeof url === 'string' && url.includes('turnstile')) return new Response(JSON.stringify({ success: true }));
        return new Response('{}');
      };
      await assert.rejects(
        () => submitContact(makeCtx(), validReq({ organization: '' })),
        (err) => err instanceof ValidationError && err.violations[0].field === 'organization',
      );
    });

    it('accepts a missing phone and omits it from the Convex lead and the ops email', async () => {
      let convexBody;
      let resendBody;
      globalThis.fetch = async (url, init) => {
        if (typeof url === 'string' && url.includes('turnstile')) return new Response(JSON.stringify({ success: true }));
        if (typeof url === 'string' && url.includes('fake-convex')) {
          convexBody = JSON.parse(init.body);
          return new Response(JSON.stringify({ status: 'sent' }));
        }
        if (typeof url === 'string' && url.includes('resend')) {
          resendBody = JSON.parse(init.body);
          return new Response(JSON.stringify({ id: 'msg_123' }));
        }
        return new Response('{}');
      };
      const withoutPhone = validReq();
      delete withoutPhone.phone;
      for (const req of [withoutPhone, validReq({ phone: '' }), validReq({ phone: '   ' })]) {
        const res = await submitContact(makeCtx(), req);
        assert.equal(res.status, 'sent');
        assert.equal('phone' in convexBody, false, 'an empty phone must not reach Convex');
        assert.equal(resendBody.html.includes('>Phone<'), false, 'the ops email must not show an empty Phone row');
      }
    });

    it('forwards a provided phone to Convex and the ops email', async () => {
      let convexBody;
      let resendBody;
      globalThis.fetch = async (url, init) => {
        if (typeof url === 'string' && url.includes('turnstile')) return new Response(JSON.stringify({ success: true }));
        if (typeof url === 'string' && url.includes('fake-convex')) {
          convexBody = JSON.parse(init.body);
          return new Response(JSON.stringify({ status: 'sent' }));
        }
        if (typeof url === 'string' && url.includes('resend')) {
          resendBody = JSON.parse(init.body);
          return new Response(JSON.stringify({ id: 'msg_123' }));
        }
        return new Response('{}');
      };
      await submitContact(makeCtx(), validReq({ phone: '  +1 555 123 4567 ' }));
      assert.equal(convexBody.phone, '+1 555 123 4567');
      assert.ok(resendBody.html.includes('>Phone<'));
      // The ops email uses the WorldMonitor frame (shared/email-frame.ts).
      assert.match(resendBody.html, /^<!DOCTYPE html>/);
      assert.ok(resendBody.html.includes('WORLD MONITOR'));
      assert.ok(resendBody.html.includes('android-chrome-192x192.png'));
      assert.ok(resendBody.html.includes('>Enterprise lead</span>'));
      assert.ok(resendBody.html.includes('+1 555 123 4567'));
    });

    it('rejects invalid phone format', async () => {
      globalThis.fetch = async (url) => {
        if (typeof url === 'string' && url.includes('turnstile')) return new Response(JSON.stringify({ success: true }));
        return new Response('{}');
      };
      await assert.rejects(
        () => submitContact(makeCtx(), validReq({ phone: '(((((' })),
        (err) => err instanceof ValidationError,
      );
    });

    it('silently accepts honeypot submissions without calling upstreams', async () => {
      let fetchCalled = false;
      globalThis.fetch = async () => { fetchCalled = true; return new Response('{}'); };
      const res = await submitContact(makeCtx(), validReq({ website: 'http://spam.com' }));
      assert.equal(res.status, 'sent');
      assert.equal(res.emailSent, false);
      assert.equal(fetchCalled, false);
    });
  });

  describe('Turnstile handling', () => {
    it('rejects when Turnstile verification fails', async () => {
      globalThis.fetch = async (url) => {
        if (typeof url === 'string' && url.includes('turnstile')) {
          return new Response(JSON.stringify({ success: false }));
        }
        return new Response('{}');
      };
      await assert.rejects(
        () => submitContact(makeCtx(), validReq()),
        (err) => err instanceof ApiError && err.statusCode === 403 && /bot/i.test(err.message),
      );
    });

    it('rejects in production when TURNSTILE_SECRET_KEY is unset', async () => {
      delete process.env.TURNSTILE_SECRET_KEY;
      process.env.VERCEL_ENV = 'production';
      globalThis.fetch = async () => new Response('{}');
      await assert.rejects(
        () => submitContact(makeCtx(), validReq()),
        (err) => err instanceof ApiError && err.statusCode === 403,
      );
    });

    it('allows in development when TURNSTILE_SECRET_KEY is unset', async () => {
      delete process.env.TURNSTILE_SECRET_KEY;
      process.env.VERCEL_ENV = 'development';
      globalThis.fetch = async (url) => {
        if (typeof url === 'string' && url.includes('fake-convex')) {
          return new Response(JSON.stringify({ status: 'sent' }));
        }
        if (typeof url === 'string' && url.includes('resend')) return new Response(JSON.stringify({ id: '1' }));
        return new Response('{}');
      };
      const res = await submitContact(makeCtx(), validReq());
      assert.equal(res.status, 'sent');
    });
  });

  describe('notification failures', () => {
    it('returns emailSent: false when RESEND_API_KEY is missing', async () => {
      delete process.env.RESEND_API_KEY;
      globalThis.fetch = async (url) => {
        if (typeof url === 'string' && url.includes('turnstile')) return new Response(JSON.stringify({ success: true }));
        if (typeof url === 'string' && url.includes('fake-convex')) return new Response(JSON.stringify({ status: 'sent' }));
        return new Response('{}');
      };
      const res = await submitContact(makeCtx(), validReq());
      assert.equal(res.status, 'sent');
      assert.equal(res.emailSent, false);
    });

    function stubNotification(t, respond, timerLagMs = 0) {
      const calls = { writes: 0, emails: [], waits: [] };
      t.mock.timers.enable({ apis: ['Date'] });
      t.mock.method(globalThis, 'setTimeout', (resolve, ms) => {
        calls.waits.push(ms);
        t.mock.timers.tick(ms + timerLagMs);
        resolve();
      });
      globalThis.fetch = async (url, init) => {
        if (url.includes('turnstile')) return Response.json({ success: true });
        if (url.includes('fake-convex')) {
          calls.writes++;
          return Response.json({ status: 'sent' });
        }
        if (url === 'https://api.resend.com/emails') {
          calls.emails.push(init);
          return respond(calls.emails.length);
        }
        throw new Error('unexpected fetch ' + url);
      };
      return calls;
    }

    it('retries only the notification after a 429 and honors Retry-After', async (t) => {
      const calls = stubNotification(t, (attempt) => attempt === 1
        ? new Response(null, { status: 429, headers: { 'Retry-After': '2' } })
        : Response.json({ id: 'msg_123' }));
      assert.deepEqual(await submitContact(makeCtx(), validReq()), { status: 'sent', emailSent: true });
      assert.equal(calls.writes, 1);
      assert.deepEqual(calls.waits, [2000]);
      assert.equal(calls.emails.length, 2);
      assert.equal(calls.emails[0].body, calls.emails[1].body);
      assert.equal(calls.emails[0].signal, calls.emails[1].signal);
    });

    it('caps Retry-After and stops when another wait would exhaust the send budget', async (t) => {
      const calls = stubNotification(t, () => new Response(null, { status: 429, headers: { 'Retry-After': '60' } }));
      assert.deepEqual(await submitContact(makeCtx(), validReq()), { status: 'sent', emailSent: false });
      assert.equal(calls.writes, 1);
      assert.deepEqual(calls.waits, [5000]);
      assert.equal(calls.emails.length, 2);
    });

    it('does not resend when the retry timer fires after the deadline', async (t) => {
      const calls = stubNotification(t, () => {
        t.mock.timers.tick(8_500);
        return new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
      }, 600);
      assert.deepEqual(await submitContact(makeCtx(), validReq()), { status: 'sent', emailSent: false });
      assert.deepEqual(calls.waits, [1000]);
      assert.equal(calls.emails.length, 1);
    });

    it('stops after three retries on persistent 429s without Retry-After', async (t) => {
      const calls = stubNotification(t, () => new Response('Rate limited', { status: 429 }));
      assert.deepEqual(await submitContact(makeCtx(), validReq()), { status: 'sent', emailSent: false });
      assert.equal(calls.writes, 1);
      assert.equal(calls.emails.length, 4);
      assert.equal(calls.waits.length, 3);
      assert.ok(calls.waits.every((ms) => ms > 0));
    });

    it('does not retry a non-429 response', async (t) => {
      const calls = stubNotification(t, () => new Response(null, { status: 503 }));
      assert.deepEqual(await submitContact(makeCtx(), validReq()), { status: 'sent', emailSent: false });
      assert.equal(calls.emails.length, 1);
      assert.deepEqual(calls.waits, []);
    });

    it('returns emailSent: true on successful notification', async () => {
      globalThis.fetch = async (url) => {
        if (typeof url === 'string' && url.includes('turnstile')) return new Response(JSON.stringify({ success: true }));
        if (typeof url === 'string' && url.includes('fake-convex')) return new Response(JSON.stringify({ status: 'sent' }));
        if (typeof url === 'string' && url.includes('resend')) return new Response(JSON.stringify({ id: 'msg_123' }));
        return new Response('{}');
      };
      const res = await submitContact(makeCtx(), validReq());
      assert.equal(res.status, 'sent');
      assert.equal(res.emailSent, true);
    });

    it('does not retry a network failure after storing the lead', async (t) => {
      const calls = stubNotification(t, () => { throw new Error('Network failure'); });
      assert.deepEqual(await submitContact(makeCtx(), validReq()), { status: 'sent', emailSent: false });
      assert.equal(calls.writes, 1);
      assert.equal(calls.emails.length, 1);
    });
  });

  describe('Convex storage', () => {
    it('throws 503 ApiError when CONVEX_URL is missing', async () => {
      delete process.env.CONVEX_URL;
      globalThis.fetch = async (url) => {
        if (typeof url === 'string' && url.includes('turnstile')) return new Response(JSON.stringify({ success: true }));
        return new Response('{}');
      };
      await assert.rejects(
        () => submitContact(makeCtx(), validReq()),
        (err) => err instanceof ApiError && err.statusCode === 503,
      );
    });

    it('propagates Convex failure', async () => {
      globalThis.fetch = async (url) => {
        if (typeof url === 'string' && url.includes('turnstile')) return new Response(JSON.stringify({ success: true }));
        if (typeof url === 'string' && url.includes('fake-convex')) return new Response('Internal error', { status: 500 });
        return new Response('{}');
      };
      await assert.rejects(() => submitContact(makeCtx(), validReq()));
    });

    for (const status of [422, 429]) {
      it(`preserves storage policy status ${status} without notifying`, async () => {
        globalThis.fetch = async (url) => {
          if (url.includes('turnstile')) return Response.json({ success: true });
          assert.ok(url.includes('/leads/submit-contact'));
          return Response.json({ error: 'policy' }, { status });
        };
        await assert.rejects(() => submitContact(makeCtx(), validReq()),
          (err) => err instanceof ApiError && err.statusCode === status);
      });
    }

    it('sends the server secret only to the contact bridge after Turnstile succeeds', async () => {
      const calls = [];
      globalThis.fetch = async (url, init) => {
        calls.push(url);
        if (url.includes('turnstile')) return Response.json({ success: true });
        if (url.includes('fake-convex')) {
          assert.equal(url, 'https://fake-convex.convex.site/leads/submit-contact');
          assert.equal(init.headers['x-convex-shared-secret'], 'synthetic-contact-secret');
          assert.equal(JSON.parse(init.body).email, 'test@example.com');
          return Response.json({ status: 'sent' });
        }
        assert.equal(init.headers['x-convex-shared-secret'], undefined);
        return Response.json({ id: 'synthetic-email' });
      };
      assert.deepEqual(await submitContact(makeCtx(), validReq()), { status: 'sent', emailSent: true });
      assert.equal(calls.length, 3);
      assert.ok(calls[0].includes('turnstile'));
    });

    it('fails closed without the server secret', async () => {
      delete process.env.CONVEX_SERVER_SHARED_SECRET;
      globalThis.fetch = async (url) => {
        assert.ok(url.includes('turnstile'));
        return Response.json({ success: true });
      };
      await assert.rejects(() => submitContact(makeCtx(), validReq()),
        (err) => err instanceof ApiError && err.statusCode === 503);
    });

    for (const body of ['not json', '{}', '{"status":"failed"}']) {
      it(`does not notify on invalid storage acknowledgment ${body}`, async () => {
        globalThis.fetch = async (url) => {
          if (url.includes('turnstile')) return Response.json({ success: true });
          assert.ok(url.includes('/leads/submit-contact'));
          return new Response(body);
        };
        await assert.rejects(() => submitContact(makeCtx(), validReq()),
          (err) => err instanceof ApiError && err.statusCode === 503);
      });
    }
  });
});
