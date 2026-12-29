// Signed-in paths of src/services/followed-beats.ts: the server's returned
// FREE_CAP result (and the legacy thrown ConvexError from an older Convex
// deployment) both map to { ok:false, reason:'FREE_CAP' }, and the sign-in
// merge sends local beats then clears local storage only while the same user
// is still signed in.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const clerkState = vi.hoisted(() => ({ id: 'user_beats' as string | null }));
const mutationMock = vi.hoisted(() => vi.fn());

vi.mock('@/services/clerk', () => ({
  getCurrentClerkUser: () => (clerkState.id === null ? null : { id: clerkState.id }),
}));

vi.mock('@/services/convex-client', () => ({
  getConvexClient: async () => ({ mutation: (...args: unknown[]) => mutationMock(...args) }),
  getConvexApi: async () => ({
    followedBeats: {
      addBeat: 'followedBeats:addBeat',
      removeBeat: 'followedBeats:removeBeat',
      listBeats: 'followedBeats:listBeats',
      mergeAnonymousBeats: 'followedBeats:mergeAnonymousBeats',
    },
  }),
  waitForConvexAuthForUser: async () => true,
}));

import {
  addBeat,
  FOLLOWED_BEATS_STORAGE_KEY,
  getAnonymousFollowedBeats,
  mergeAnonymousBeatsOnSignIn,
  removeBeat,
  WM_FOLLOWED_BEATS_CHANGED,
} from '@/services/followed-beats';

beforeEach(() => {
  clerkState.id = 'user_beats';
  mutationMock.mockReset();
  localStorage.removeItem(FOLLOWED_BEATS_STORAGE_KEY);
});

afterEach(() => {
  localStorage.removeItem(FOLLOWED_BEATS_STORAGE_KEY);
});

describe('followed-beats signed-in', () => {
  it('maps the returned FREE_CAP result', async () => {
    mutationMock.mockResolvedValue({ ok: false, reason: 'FREE_CAP', currentCount: 1, limit: 1 });
    expect(await addBeat('shipping')).toEqual({ ok: false, reason: 'FREE_CAP', currentCount: 1, limit: 1 });
    expect(mutationMock).toHaveBeenCalledWith('followedBeats:addBeat', { beat: 'shipping' });
  });

  it('maps a legacy thrown FREE_CAP (object and JSON-string data)', async () => {
    mutationMock.mockRejectedValueOnce({ data: { kind: 'FREE_CAP', currentCount: 1, limit: 1 } });
    expect(await addBeat('cyber')).toEqual({ ok: false, reason: 'FREE_CAP', currentCount: 1, limit: 1 });
    mutationMock.mockRejectedValueOnce({ data: JSON.stringify({ kind: 'FREE_CAP', currentCount: 1, limit: 1 }) });
    expect(await addBeat('cyber')).toEqual({ ok: false, reason: 'FREE_CAP', currentCount: 1, limit: 1 });
  });

  it('returns the saved beats on success', async () => {
    mutationMock.mockResolvedValue({ ok: true, beats: ['macro'], count: 1 });
    expect(await addBeat('macro')).toEqual({ ok: true, beats: ['macro'], count: 1 });
  });

  it.each([['addBeat', addBeat], ['removeBeat', removeBeat]] as const)(
    '%s announces the saved beats only while the same user is signed in',
    async (_name, change) => {
      const changed = vi.fn();
      window.addEventListener(WM_FOLLOWED_BEATS_CHANGED, changed);
      try {
        mutationMock.mockResolvedValueOnce({ ok: true, beats: ['macro'], count: 1 });
        await change('macro');
        expect(changed).toHaveBeenCalledTimes(1);

        mutationMock.mockImplementationOnce(async () => {
          clerkState.id = 'user_other';
          return { ok: true, beats: ['macro'], count: 1 };
        });
        await change('macro');
        expect(changed).toHaveBeenCalledTimes(1);
      } finally {
        window.removeEventListener(WM_FOLLOWED_BEATS_CHANGED, changed);
      }
    },
  );

  it('merges local beats on sign-in and clears local storage', async () => {
    localStorage.setItem(FOLLOWED_BEATS_STORAGE_KEY, JSON.stringify({ beats: ['energy'] }));
    mutationMock.mockResolvedValue({ kept: 1, dropped: 0, beats: ['energy'] });
    expect(await mergeAnonymousBeatsOnSignIn('user_beats')).toEqual(['energy']);
    expect(mutationMock).toHaveBeenCalledWith('followedBeats:mergeAnonymousBeats', { beats: ['energy'] });
    expect(getAnonymousFollowedBeats()).toEqual([]);
  });

  it('keeps local beats when a different user signed in during the merge', async () => {
    localStorage.setItem(FOLLOWED_BEATS_STORAGE_KEY, JSON.stringify({ beats: ['energy'] }));
    mutationMock.mockImplementation(async () => {
      clerkState.id = 'user_other';
      return { kept: 1, dropped: 0, beats: ['energy'] };
    });
    await mergeAnonymousBeatsOnSignIn('user_beats');
    expect(getAnonymousFollowedBeats()).toEqual(['energy']);
  });
});
