import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkActiveDigestTrial } from '../api/latest-brief.ts';

describe('api/latest-brief checkActiveDigestTrial', () => {
  it('returns active=true with endsAt when Convex confirms an active trial', async () => {
    const prevUrl = process.env.CONVEX_SITE_URL;
    const prevSecret = process.env.CONVEX_SERVER_SHARED_SECRET;
    process.env.CONVEX_SITE_URL = 'https://example.convex.site';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'secret-123';
    const endsAt = Date.now() + 3 * 24 * 60 * 60 * 1000;
    try {
      const result = await checkActiveDigestTrial('user_trial', async (url, init) => {
        assert.equal(url, 'https://example.convex.site/api/internal-digest-trial');
        assert.equal((init?.headers as Record<string, string>)['x-convex-shared-secret'], 'secret-123');
        return new Response(JSON.stringify({ active: true, endsAt }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });
      assert.deepEqual(result, { active: true, endsAt });
    } finally {
      if (prevUrl === undefined) delete process.env.CONVEX_SITE_URL;
      else process.env.CONVEX_SITE_URL = prevUrl;
      if (prevSecret === undefined) delete process.env.CONVEX_SERVER_SHARED_SECRET;
      else process.env.CONVEX_SERVER_SHARED_SECRET = prevSecret;
    }
  });

  it('fails closed on expired trial, non-200 status, or missing config', async () => {
    const prevUrl = process.env.CONVEX_SITE_URL;
    const prevSecret = process.env.CONVEX_SERVER_SHARED_SECRET;
    process.env.CONVEX_SITE_URL = 'https://example.convex.site';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'secret-123';
    try {
      const expired = await checkActiveDigestTrial('user_expired', async () =>
        new Response(JSON.stringify({ active: true, endsAt: Date.now() - 10_000 }), { status: 200 }),
      );
      assert.deepEqual(expired, { active: false, endsAt: null });

      const errRes = await checkActiveDigestTrial('user_err', async () =>
        new Response('error', { status: 500 }),
      );
      assert.deepEqual(errRes, { active: false, endsAt: null });

      delete process.env.CONVEX_SERVER_SHARED_SECRET;
      const unconfigured = await checkActiveDigestTrial('user_unconf', async () => {
        throw new Error('should not fetch');
      });
      assert.deepEqual(unconfigured, { active: false, endsAt: null });
    } finally {
      if (prevUrl === undefined) delete process.env.CONVEX_SITE_URL;
      else process.env.CONVEX_SITE_URL = prevUrl;
      if (prevSecret === undefined) delete process.env.CONVEX_SERVER_SHARED_SECRET;
      else process.env.CONVEX_SERVER_SHARED_SECRET = prevSecret;
    }
  });
});
