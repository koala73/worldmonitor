'use strict';

/**
 * Shared Resend send helper for the Railway mail workers
 * (seed-digest-notifications.mjs and notification-relay.cjs).
 *
 * - Sets a human-read Reply-To by default. Briefs come from brief@ and alerts
 *   from alerts@; without an explicit Reply-To, replies land in those role
 *   inboxes instead of support.
 * - Passes Resend send tags (the per-user open/click capture, see
 *   convex/emailEngagement.ts) and drops them rather than the email when one
 *   would fail Resend's validation.
 * - Treats the SDK's `{ error }` result as a failure. resend@4 resolves
 *   (does not throw) on API errors such as 422 validation failures, so a bare
 *   `await resend.emails.send()` reported every rejected send as delivered.
 *
 * Suppression for these workers is enforced upstream: both workers only send
 * to email channels returned by Convex `/relay/channels`, which drops
 * addresses in the `emailSuppressions` table (bounces, complaints, manual).
 *
 * The Convex-side equivalent lives in convex/lib/resendEmail.ts.
 */

const DEFAULT_REPLY_TO = 'support@worldmonitor.app';

// Resend rejects the whole email when a tag name or value falls outside this.
const RESEND_TAG_RE = /^[A-Za-z0-9_-]{1,256}$/;

function sanitizeTags(tags) {
  if (!Array.isArray(tags) || tags.length === 0) return undefined;
  const ok = tags.every((t) => t && RESEND_TAG_RE.test(String(t.name ?? '')) && RESEND_TAG_RE.test(String(t.value ?? '')));
  if (!ok) {
    console.warn('[resend] dropping send tags that Resend would reject');
    return undefined;
  }
  return tags.map((t) => ({ name: String(t.name), value: String(t.value) }));
}

/**
 * @param {{ from: string, to: string, subject: string, text?: string, html?: string,
 *   replyTo?: string | null, headers?: Record<string, string>,
 *   tags?: Array<{ name: string, value: string }> }} input
 */
function buildResendEmailPayload(input) {
  const payload = { from: input.from, to: input.to, subject: input.subject };
  if (input.text) payload.text = input.text;
  if (input.html) payload.html = input.html;
  const replyTo = input.replyTo === undefined ? DEFAULT_REPLY_TO : input.replyTo;
  if (replyTo) payload.replyTo = replyTo;
  if (input.headers && Object.keys(input.headers).length > 0) payload.headers = { ...input.headers };
  const tags = sanitizeTags(input.tags);
  if (tags) payload.tags = tags;
  return payload;
}

/**
 * Resend's 10 requests/second limit is per account, shared with the Convex
 * senders (convex/lib/resendEmail.ts retries there since #11472). A burst of
 * digest sends that hit 429 used to drop the email.
 *
 * A 429 means Resend did not accept the request, so resending cannot
 * duplicate the email. Only `rate_limit_exceeded` is retried: a 429 for a
 * used-up daily or monthly quota will not clear in seconds. resend@4 drops
 * the response headers, so Retry-After is not visible here; the fixed
 * schedule stays well under the Convex sender's 5 s Retry-After cap.
 */
const RESEND_MAX_ATTEMPTS = 3;
const RESEND_RATE_LIMIT_RETRY_DELAYS_MS = [600, 1_200];

let retrySleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Test seam: replace the wait between 429 retries. Returns a restore function. */
function setResendRetrySleepForTests(sleep) {
  const previous = retrySleep;
  retrySleep = sleep;
  return () => { retrySleep = previous; };
}

function isRateLimited(error) {
  if (!error) return false;
  if (error.name === 'rate_limit_exceeded') return true;
  return error.statusCode === 429 && !/quota/i.test(String(error.name ?? ''));
}

/**
 * @param {{ emails: { send: (payload: object, options?: object) => Promise<any> } } | null} client
 * @param {Parameters<typeof buildResendEmailPayload>[0]} input
 * @param {{ logPrefix?: string, idempotencyKey?: string, gate?: <T>(request: () => Promise<T>, refusedForMs: (result: T) => number) => Promise<T> }} [options]
 *   `gate` runs every request, retries included, so a caller that sends
 *   concurrently can space them and hold them all after a 429.
 * @returns {Promise<{ ok: true, id: string | null } | { ok: false, reason: string }>}
 */
async function sendResendEmail(client, input, options = {}) {
  const prefix = options.logPrefix ?? '[resend]';
  if (!client) {
    console.warn(`${prefix} RESEND_API_KEY not set — skipping email`);
    return { ok: false, reason: 'no_client' };
  }
  try {
    const payload = buildResendEmailPayload(input);
    let result;
    for (let attempt = 1; ; attempt++) {
      // resend@4 forwards options to fetch; keep cancellation through JSON/body
      // reading and never automatically replay a possibly accepted email. A
      // fresh timeout per attempt, so a retry is not born already aborted.
      const request = () => client.emails.send(payload, {
        signal: AbortSignal.timeout(10_000),
        ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      });
      const base = RESEND_RATE_LIMIT_RETRY_DELAYS_MS[attempt - 1] ?? RESEND_RATE_LIMIT_RETRY_DELAYS_MS.at(-1);
      result = options.gate
        ? await options.gate(request, (answer) => (isRateLimited(answer?.error) ? base : 0))
        : await request();
      if (!(result && isRateLimited(result.error))) break;
      if (attempt >= RESEND_MAX_ATTEMPTS) {
        console.warn(`${prefix} Resend rate limit (429) persisted after ${RESEND_MAX_ATTEMPTS} attempts — giving up`);
        return { ok: false, reason: 'rate_limited' };
      }
      await retrySleep(base + base * 0.2 * Math.random());
    }
    if (result && result.error) {
      const name = result.error.name ? `${result.error.name}: ` : '';
      console.warn(`${prefix} Resend rejected send: ${name}${result.error.message ?? 'unknown error'}`);
      return { ok: false, reason: 'rejected' };
    }
    const id = result && result.data && typeof result.data.id === 'string' ? result.data.id : null;
    return { ok: true, id };
  } catch (err) {
    console.warn(`${prefix} Resend failed: ${err && err.message ? err.message : String(err)}`);
    return { ok: false, reason: 'error' };
  }
}

module.exports = { DEFAULT_REPLY_TO, buildResendEmailPayload, sendResendEmail, setResendRetrySleepForTests };
