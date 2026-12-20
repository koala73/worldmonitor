/**
 * Followed horizontal beats client service.
 *
 * Operating modes:
 *  - Anonymous (no signed-in Clerk user): localStorage at `wm-followed-beats-v1`
 *    via `safe-storage`, enforcing `FREE_TIER_BEAT_LIMIT` (1 beat).
 *  - Signed-in: Convex authoritative (`api.followedBeats.listBeats`,
 *    `addBeat`, `removeBeat`, `mergeAnonymousBeats`).
 */

import {
  FREE_TIER_BEAT_LIMIT,
  PAID_BEAT_LIMIT,
  normalizeBeatId,
  type BeatId,
} from '../../shared/beats';
import {
  safeStorageGet,
  safeStorageRemove,
  safeStorageRemoveChecked,
  safeStorageSetChecked,
} from '../utils/safe-storage';
import { getCurrentClerkUser } from './clerk';
import {
  getConvexApi,
  getConvexClient,
  waitForConvexAuthForUser,
} from './convex-client';
import { hasTier } from './entitlements';

export const FOLLOWED_BEATS_STORAGE_KEY = 'wm-followed-beats-v1';
export const WM_FOLLOWED_BEATS_CHANGED = 'wm-followed-beats-changed';

const AUTH_WAIT_MS = 8_000;

export type FollowBeatResult =
  | { ok: true; beats: BeatId[]; count: number }
  | { ok: false; reason: 'INVALID_INPUT' }
  | { ok: false; reason: 'FREE_CAP'; currentCount?: number; limit?: number }
  | { ok: false; reason: 'UNAVAILABLE' };

function parseStoredBeats(raw: string | null): BeatId[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { beats?: unknown }).beats))
        ? (parsed as { beats: unknown[] }).beats
        : [];
    const seen = new Set<BeatId>();
    const out: BeatId[] = [];
    for (const item of list) {
      const id = normalizeBeatId(item);
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function writeAnonymousBeats(beats: BeatId[]): boolean {
  if (beats.length === 0) {
    return safeStorageRemoveChecked(FOLLOWED_BEATS_STORAGE_KEY);
  }
  return safeStorageSetChecked(FOLLOWED_BEATS_STORAGE_KEY, JSON.stringify({ beats }));
}

function dispatchBeatsChanged(beats: BeatId[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(WM_FOLLOWED_BEATS_CHANGED, { detail: { beats } }));
  } catch {
    // Ignore in restricted environments.
  }
}

/** Another account can be signed in by the time a save returns; its UI must not take this list. */
function dispatchBeatsChangedFor(userId: string, beats: BeatId[]): void {
  if (getCurrentClerkUser()?.id === userId) dispatchBeatsChanged(beats);
}

export function getAnonymousFollowedBeats(): BeatId[] {
  return parseStoredBeats(safeStorageGet(FOLLOWED_BEATS_STORAGE_KEY));
}

function extractConvexErrorKind(err: unknown): { kind?: string; currentCount?: number; limit?: number } {
  if (!err || typeof err !== 'object') return {};
  const raw = (err as { data?: unknown }).data;
  const data = typeof raw === 'string'
    ? (() => {
        try { return JSON.parse(raw) as unknown; } catch { return null; }
      })()
    : raw;
  if (!data || typeof data !== 'object') return {};
  const obj = data as { kind?: unknown; currentCount?: unknown; limit?: unknown };
  return {
    kind: typeof obj.kind === 'string' ? obj.kind : undefined,
    currentCount: typeof obj.currentCount === 'number' ? obj.currentCount : undefined,
    limit: typeof obj.limit === 'number' ? obj.limit : undefined,
  };
}

async function boundConvexClient(userId: string) {
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) return null;
  if (!(await waitForConvexAuthForUser(userId, AUTH_WAIT_MS))) return null;
  return { client, api };
}

/** Returns the user's followed beats, or `null` when the signed-in read fails/is unavailable. */
export async function loadFollowedBeats(): Promise<BeatId[] | null> {
  const user = getCurrentClerkUser();
  if (!user?.id) {
    return getAnonymousFollowedBeats();
  }
  try {
    const bound = await boundConvexClient(user.id);
    if (!bound) return null;
    const beats = await bound.client.query(bound.api.followedBeats.listBeats, {});
    return Array.isArray(beats) ? beats : null;
  } catch (err) {
    console.warn('[followed-beats] failed to load followed beats', err);
    return null;
  }
}

export async function addBeat(rawBeat: string): Promise<FollowBeatResult> {
  const beatId = normalizeBeatId(rawBeat);
  if (!beatId) return { ok: false, reason: 'INVALID_INPUT' };

  const user = getCurrentClerkUser();
  if (!user?.id) {
    const current = getAnonymousFollowedBeats();
    if (current.includes(beatId)) {
      return { ok: true, beats: current, count: current.length };
    }
    const limit = hasTier(1) ? PAID_BEAT_LIMIT : FREE_TIER_BEAT_LIMIT;
    if (current.length >= limit) {
      return { ok: false, reason: 'FREE_CAP', currentCount: current.length, limit };
    }
    const next = [...current, beatId];
    if (!writeAnonymousBeats(next)) {
      return { ok: false, reason: 'UNAVAILABLE' };
    }
    dispatchBeatsChanged(next);
    return { ok: true, beats: next, count: next.length };
  }

  try {
    const bound = await boundConvexClient(user.id);
    if (!bound) return { ok: false, reason: 'UNAVAILABLE' };
    const res = await bound.client.mutation(bound.api.followedBeats.addBeat, { beat: beatId });
    // The server returns FREE_CAP instead of throwing it (Convex auto-Sentry
    // forwards intentional throws as noise).
    if (!res.ok) {
      return { ok: false, reason: 'FREE_CAP', currentCount: res.currentCount, limit: res.limit };
    }
    dispatchBeatsChangedFor(user.id, res.beats);
    return { ok: true, beats: res.beats, count: res.count };
  } catch (err) {
    const parsed = extractConvexErrorKind(err);
    // A Convex deployment older than this client still throws FREE_CAP.
    if (parsed.kind === 'FREE_CAP') {
      return {
        ok: false,
        reason: 'FREE_CAP',
        currentCount: parsed.currentCount,
        limit: parsed.limit ?? FREE_TIER_BEAT_LIMIT,
      };
    }
    if (parsed.kind === 'INVALID_INPUT') {
      return { ok: false, reason: 'INVALID_INPUT' };
    }
    console.warn('[followed-beats] addBeat failed', err);
    return { ok: false, reason: 'UNAVAILABLE' };
  }
}

export async function removeBeat(rawBeat: string): Promise<FollowBeatResult> {
  const beatId = normalizeBeatId(rawBeat);
  if (!beatId) return { ok: false, reason: 'INVALID_INPUT' };

  const user = getCurrentClerkUser();
  if (!user?.id) {
    const current = getAnonymousFollowedBeats();
    const next = current.filter((b) => b !== beatId);
    if (!writeAnonymousBeats(next)) {
      return { ok: false, reason: 'UNAVAILABLE' };
    }
    dispatchBeatsChanged(next);
    return { ok: true, beats: next, count: next.length };
  }

  try {
    const bound = await boundConvexClient(user.id);
    if (!bound) return { ok: false, reason: 'UNAVAILABLE' };
    const res = await bound.client.mutation(bound.api.followedBeats.removeBeat, { beat: beatId });
    dispatchBeatsChangedFor(user.id, res.beats);
    return { ok: true, beats: res.beats, count: res.count };
  } catch (err) {
    console.warn('[followed-beats] removeBeat failed', err);
    return { ok: false, reason: 'UNAVAILABLE' };
  }
}

export async function mergeAnonymousBeatsOnSignIn(userId: string): Promise<BeatId[] | null> {
  const local = getAnonymousFollowedBeats();
  if (local.length === 0) return null;
  try {
    const bound = await boundConvexClient(userId);
    if (!bound) return null;
    if (getCurrentClerkUser()?.id !== userId) return null;
    const res = await bound.client.mutation(bound.api.followedBeats.mergeAnonymousBeats, {
      beats: local,
    });
    if (getCurrentClerkUser()?.id === userId) {
      safeStorageRemove(FOLLOWED_BEATS_STORAGE_KEY);
      dispatchBeatsChanged(res.beats);
    }
    return res.beats;
  } catch (err) {
    console.warn('[followed-beats] mergeAnonymousBeatsOnSignIn failed', err);
    return null;
  }
}
