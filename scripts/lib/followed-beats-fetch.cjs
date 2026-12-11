'use strict';

// One-shot fetch helper for the per-user followed horizontal beats watchlist.
//
// Mirrors `scripts/lib/followed-countries-fetch.cjs` (auth, 10s timeout,
// defensive parse, fail-soft empty array). POSTs to `/relay/followed-beats`
// (convex/http.ts) with a Bearer of CONVEX_NOTIFICATION_RELAY_SECRET.

const { normalizeBeatId } = require('./beat-classifier.cjs');

const CONVEX_SITE_URL =
  process.env.CONVEX_SITE_URL ??
  (process.env.CONVEX_URL ?? '').replace('.convex.cloud', '.convex.site');
const RELAY_SECRET = process.env.CONVEX_NOTIFICATION_RELAY_SECRET ?? '';

/**
 * Fetch the userId's followed horizontal beats via the Convex relay.
 *
 * @param {string} userId
 * @returns {Promise<string[]>} Canonical beat IDs. Empty array on any failure path. Never throws.
 */
async function fetchFollowedBeats(userId) {
  if (!CONVEX_SITE_URL || !RELAY_SECRET) {
    console.warn('[followed-beats-fetch] CONVEX_SITE_URL or CONVEX_NOTIFICATION_RELAY_SECRET not set');
    return [];
  }
  if (typeof userId !== 'string' || userId.length === 0) {
    console.warn('[followed-beats-fetch] userId required');
    return [];
  }
  try {
    const res = await fetch(`${CONVEX_SITE_URL}/relay/followed-beats`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${RELAY_SECRET}`,
        'User-Agent': 'worldmonitor-relay/1.0',
      },
      body: JSON.stringify({ userId }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) return [];
    if (!res.ok) {
      console.warn(`[followed-beats-fetch] HTTP ${res.status}`);
      return [];
    }
    let data;
    try {
      data = await res.json();
    } catch {
      console.warn('[followed-beats-fetch] malformed JSON response');
      return [];
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.beats)) {
      return [];
    }
    const seen = new Set();
    const out = [];
    for (const raw of data.beats) {
      const id = normalizeBeatId(raw);
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  } catch (err) {
    const msg = err && typeof err === 'object' && 'message' in err ? err.message : String(err);
    console.warn(`[followed-beats-fetch] failed: ${msg}`);
    return [];
  }
}

module.exports = { fetchFollowedBeats };
