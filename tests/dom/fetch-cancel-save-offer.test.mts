/**
 * fetchCancelSaveOffer's contract: null means the lookup ran and found no open
 * offer (or nobody is signed in). Anything that stops the lookup running for a
 * signed-in user rejects, so Settings retries instead of caching "no offer".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  userId: 'A' as string | null,
  client: true,
  authReady: true,
  result: null as unknown,
}));

vi.mock('@/services/convex-client', () => ({
  getConvexClient: async () => (harness.client ? { query: async () => harness.result } : null),
  getConvexApi: async () => ({ payments: { cancelSaveOffer: { getMySaveOffer: 'getMySaveOffer' } } }),
  waitForConvexAuth: async () => harness.authReady,
  waitForConvexAuthForUser: async () => harness.authReady,
}));
vi.mock('@/services/clerk', () => ({
  getCurrentClerkUser: () => (harness.userId ? { id: harness.userId } : null),
}));
vi.mock('@/bootstrap/sentry-defer', () => ({ enqueueSentryCall: () => {} }));

const { fetchCancelSaveOffer } = await import('@/services/billing');

beforeEach(() => {
  harness.userId = 'A';
  harness.client = true;
  harness.authReady = true;
  harness.result = null;
});

describe('fetchCancelSaveOffer', () => {
  it('returns the open offer, or null when the lookup finds none', async () => {
    harness.result = { priceCents: 19_900, listCents: 35_999, offerEndsAt: 1 };
    await expect(fetchCancelSaveOffer()).resolves.toEqual(harness.result);
    harness.result = null;
    await expect(fetchCancelSaveOffer()).resolves.toBeNull();
  });

  it('returns null when nobody is signed in', async () => {
    harness.userId = null;
    await expect(fetchCancelSaveOffer()).resolves.toBeNull();
  });

  it('rejects when the auth handshake has not finished, so the caller retries', async () => {
    harness.authReady = false;
    await expect(fetchCancelSaveOffer()).rejects.toThrow();
  });

  it('rejects when the Convex client is unavailable', async () => {
    harness.client = false;
    await expect(fetchCancelSaveOffer()).rejects.toThrow();
  });
});
