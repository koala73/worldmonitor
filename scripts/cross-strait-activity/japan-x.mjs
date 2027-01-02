import { randomUUID } from 'node:crypto';
import xPostBudget from '../lib/x-post-budget.cjs';
import { defaultRedisEval } from '../lib/_upstash-pipeline.mjs';

export const JAPAN_X_MAX_TEXT_LENGTH = 16_000;
export const JAPAN_X_ACCOUNT_ID = '864751444586397696';
// One read per 12-hour UTC slot; the shared X budget holds a read for each.
export const JAPAN_X_SLOT_MS = 12 * 60 * 60 * 1000;
const WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
// Posts published just before the last successful read can be indexed after it.
const CATCH_UP_OVERLAP_MS = 60 * 60 * 1000;
// X answered, but the request or page was rejected. Reading the same long window
// again could fail the same way forever, so the next read uses the normal one.
const REJECTED_PAGE_CODE = /^JMOD_X_(INVALID_|MISSING_MEDIA$|COVERAGE_PARTIAL$|RESPONSE_TOO_LARGE$|HTTP_400$)/;
const BUDGET_RETRY_MS = 60 * 60 * 1000;
const MAX_POSTS = xPostBudget.JAPAN_MOD_X_SLOT_POSTS;
const MAX_BYTES = 1024 * 1024;
const MODE = 'official_joint_staff_x_review_candidates';

// After an outage longer than the normal window, read from the last success so
// the missed posts still reach the review queue. MAX_POSTS bounds the cost.
function readWindowStartMs(now, previousSource) {
  const normal = now - WINDOW_MS;
  const lastSuccess = Date.parse(previousSource?.lastSuccessAt ?? '');
  if (!Number.isFinite(lastSuccess) || previousSource?.xDiscovery?.catchUpRejected) return normal;
  return Math.min(normal, lastSuccess - CATCH_UP_OVERLAP_MS);
}

export function parseJapanXPosts(body, { allowTruncated = false } = {}) {
  if (body?.errors?.length || !Array.isArray(body?.data)
    || !Number.isInteger(body?.meta?.result_count)
    || body.meta.result_count !== body.data.length || body.data.length > MAX_POSTS) {
    throw new Error('JMOD_X_INVALID_RESPONSE');
  }
  if (body.meta.next_token && !allowTruncated) throw new Error('JMOD_X_COVERAGE_PARTIAL');
  const media = new Map((body.includes?.media ?? []).map(item => [item.media_key, item]));
  const candidates = [];
  for (const post of body.data) {
    if (post.author_id !== JAPAN_X_ACCOUNT_ID || !/^[1-9]\d{0,19}$/.test(post.id)
      || !Number.isFinite(Date.parse(post.created_at))) throw new Error('JMOD_X_INVALID_POST');
    const text = post.note_tweet?.text ?? post.text;
    if (typeof text !== 'string' || !text.trim() || text.length > JAPAN_X_MAX_TEXT_LENGTH) {
      throw new Error('JMOD_X_INVALID_POST');
    }
    // Keep the official account's complete posts for review, including summaries
    // and image-only announcements. Keyword filtering can silently omit releases.
    const images = [];
    for (const key of post.attachments?.media_keys ?? []) {
      const item = media.get(key);
      if (!item) throw new Error('JMOD_X_MISSING_MEDIA');
      if (item.type !== 'photo') continue;
      let url;
      try { url = new URL(item.url); } catch { throw new Error('JMOD_X_INVALID_MEDIA'); }
      if (url.protocol !== 'https:' || url.hostname !== 'pbs.twimg.com'
        || url.port || url.username || url.password || !url.pathname.startsWith('/media/')) {
        throw new Error('JMOD_X_INVALID_MEDIA');
      }
      images.push({ url: url.href, ...(typeof item.alt_text === 'string' ? { altText: item.alt_text.slice(0, 2000) } : {}) });
    }
    candidates.push({
      documentId: `x-${post.id}`,
      sourceUrl: `https://x.com/jointstaffpa/status/${post.id}`,
      publicationDay: new Date(Date.parse(post.created_at) + 9 * 3600000).toISOString().slice(0, 10),
      publicationTime: post.created_at,
      title: text.split('\n')[0].slice(0, 240),
      text,
      images,
      originalLanguage: 'ja',
      admission: 'manual_review_required',
    });
  }
  return candidates.sort((a, b) => Date.parse(b.publicationTime) - Date.parse(a.publicationTime));
}

export async function fetchJapanXOutcome({
  token,
  now = Date.now(),
  previousSource = null,
  // The newest 15 plus one full catch-up page, so recovered posts stay queued.
  maxCandidates = 15 + MAX_POSTS,
  fetchFn = globalThis.fetch,
  log = console.info,
  budget = xPostBudget.createXPostBudget({
    evalCommand: defaultRedisEval,
    ...xPostBudget.X_SHARED_COVERAGE_MODEL,
  }),
} = {}) {
  const previous = previousSource?.xDiscovery;
  const slot = Math.floor(now / JAPAN_X_SLOT_MS);
  const previousSlot = Math.floor(Date.parse(previous?.checkedAt) / JAPAN_X_SLOT_MS);
  const retained = previousSource?.candidates ?? [];
  const base = { transportMode: MODE, transportPath: 'x_api', requestCount: 0,
    candidates: retained, availableDocumentUrls: [], acquiredAt: previousSource?.lastSuccessAt ?? null };
  const budgetRetryDue = previous?.ok === false
    && previous.errorCodes?.length === 1
    && /^JMOD_X_BUDGET_(UNAVAILABLE|DAILY_LIMIT|MONTHLY_LIMIT|COVERAGE_MODEL_MISMATCH)$/.test(previous.errorCodes[0])
    && now - Date.parse(previous.checkedAt) >= BUDGET_RETRY_MS;
  if (previousSlot === slot && !budgetRetryDue) {
    return { ...base, ok: previous.ok === true, errorCodes: previous.errorCodes ?? [],
      availableDocumentUrls: retained.map(row => row.sourceUrl), xDiscovery: previous };
  }
  const checkedAt = new Date(now).toISOString();
  const windowStartMs = readWindowStartMs(now, previousSource);
  const windowStart = new Date(windowStartMs).toISOString();
  const runId = randomUUID();
  const slotUtc = new Date(slot * JAPAN_X_SLOT_MS).toISOString();
  const trace = (stage, fields) => {
    try {
      log(JSON.stringify({ event: 'japan_mod_x', runId, checkedAt, slotUtc, stage, ...fields }));
    } catch { /* A logging failure must not interrupt a paid read. */ }
  };
  let requestCount = 0;
  try {
    if (!token?.trim()) throw new Error('JMOD_X_AUTH_MISSING');
    const url = new URL(`https://api.x.com/2/users/${JAPAN_X_ACCOUNT_ID}/tweets`);
    url.search = new URLSearchParams({ max_results: String(MAX_POSTS), start_time: windowStart,
      end_time: new Date(now - 10000).toISOString(), exclude: 'retweets',
      'tweet.fields': 'created_at,entities,author_id,note_tweet,attachments',
      expansions: 'attachments.media_keys', 'media.fields': 'url,alt_text,type' }).toString();
    const result = await budget.withReturnedPosts({ consumer: 'japan-mod', operation: 'x-candidate-discovery',
      requestedPosts: MAX_POSTS, coverageId: `japan-mod:slot-${slot % 2}`, coverageUnitPosts: MAX_POSTS,
      previousModelCoverageUnit: false, trace, execute: async (_, admission) => {
        xPostBudget.assertXPostBudgetAdmission(url, admission);
        requestCount++;
        trace('x_request');
        const response = await fetchFn(url.href, { redirect: 'error',
          headers: { Authorization: `Bearer ${token.trim()}`, Accept: 'application/json',
            'User-Agent': 'WorldMonitor/2.10 (+https://worldmonitor.app)' },
          signal: AbortSignal.timeout(20000) });
        trace('x_response', { status: Number.isInteger(response.status) ? response.status : null });
        const reader = response.body.getReader();
        const chunks = [];
        let bytes = 0;
        try {
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            bytes += part.value.length;
            if (bytes > MAX_BYTES) throw new Error('JMOD_X_RESPONSE_TOO_LARGE');
            chunks.push(Buffer.from(part.value));
          }
        } finally { await reader.cancel().catch(() => {}); }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        return { response, body };
      } });
    if (!result.allowed) {
      // A consumed slot cannot be reserved again. Keep hard denials distinct
      // from a failed Redis admission check, which can recover on the next tick.
      const reason = result.reason === 'budget_unavailable' ? 'UNAVAILABLE'
        : ['already_run', 'daily_limit', 'monthly_limit', 'coverage_model_mismatch'].includes(result.reason)
          ? result.reason.toUpperCase() : 'DENIED';
      throw new Error(`JMOD_X_BUDGET_${reason}`);
    }
    if (!result.completed) throw new Error('JMOD_X_BUDGET_UNSETTLED');
    if (!result.result?.response.ok) throw new Error(`JMOD_X_HTTP_${result.result?.response.status ?? 'ERROR'}`);
    const body = result.result.body;
    if (!body.data && body.meta?.result_count === 0 && !body.errors?.length) body.data = [];
    const truncated = Boolean(body.meta?.next_token);
    const rows = parseJapanXPosts(body, { allowTruncated: windowStartMs < now - WINDOW_MS });
    // X returns newest first. A full catch-up page is still a complete normal
    // read when it reaches past the three-day window; otherwise it is partial.
    const coveredFrom = rows.at(-1)?.publicationTime;
    if (truncated && !(Date.parse(coveredFrom) <= now - WINDOW_MS)) throw new Error('JMOD_X_COVERAGE_PARTIAL');
    if (!rows.length && previous?.ok === false) throw new Error('JMOD_X_EMPTY_AFTER_FAILURE');
    const candidates = [...new Map([...retained, ...rows].map(row => [row.sourceUrl, row])).values()]
      .sort((a, b) => Date.parse(b.publicationTime ?? b.publicationDay) - Date.parse(a.publicationTime ?? a.publicationDay))
      .slice(0, maxCandidates);
    trace('outcome', { result: 'success', requestCount, ...(truncated ? { truncated, windowStart, coveredFrom } : {}) });
    return { ...base, ok: true, requestCount, acquiredAt: checkedAt,
      candidates, availableDocumentUrls: candidates.map(row => row.sourceUrl), errorCodes: [],
      xDiscovery: { checkedAt, ok: true, windowStart, windowEnd: new Date(now - 10000).toISOString(),
        postCount: body.meta.result_count, errorCodes: [],
        ...(truncated ? { truncated, coveredFrom } : {}) } };
  } catch (error) {
    trace('outcome', { result: 'failed', requestCount });
    const code = /^JMOD_X_[A-Z0-9_]+$/.test(error?.message) ? error.message : 'JMOD_X_REQUEST_FAILED';
    // Only a distinct admission attempt advances the episode. Cached ticks
    // return the original discovery above, including its original deadline.
    const retry = {};
    if (code === 'JMOD_X_BUDGET_UNAVAILABLE') {
      if (previous?.ok === true && previous.checkedAt === base.acquiredAt
        && Number.isInteger(previous.postCount) && previous.postCount > 0 && retained.length > 0) {
        retry.firstSourceFailureAt = now;
        retry.consecutiveSourceFailures = 1;
      } else if (Number.isSafeInteger(previous?.firstSourceFailureAt)
        && Number.isInteger(previous.consecutiveSourceFailures) && previous.consecutiveSourceFailures > 0) {
        retry.firstSourceFailureAt = previous.firstSourceFailureAt;
        retry.consecutiveSourceFailures = Math.min(100, previous.consecutiveSourceFailures + 1);
      }
    }
    // A failure that sent no request, such as a budget denial, learned nothing
    // about the page, so it must not forget the rejection.
    const catchUpRejected = REJECTED_PAGE_CODE.test(code)
      ? windowStartMs < now - WINDOW_MS || previous?.catchUpRejected === true
      : requestCount === 0 && previous?.catchUpRejected === true;
    return { ...base, ok: false, requestCount, errorCodes: [code],
      xDiscovery: { checkedAt, ok: false, errorCodes: [code], ...retry,
        ...(catchUpRejected ? { catchUpRejected } : {}) } };
  }
}
