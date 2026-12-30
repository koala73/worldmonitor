/**
 * Side-channel for handlers to attach response headers without modifying codegen.
 *
 * Handlers set headers via setResponseHeader(ctx.request, key, value).
 * The gateway reads and applies them after the handler returns.
 * WeakMap ensures automatic cleanup when the Request is GC'd.
 */

const channel = new WeakMap<Request, Record<string, string>>();
const retryableResponses = new WeakSet<Request>();

export function setResponseHeader(req: Request, key: string, value: string): void {
  let headers = channel.get(req);
  if (!headers) {
    headers = {};
    channel.set(req, headers);
  }
  headers[key] = value;
}

export function markNoCacheResponse(req: Request): void {
  setResponseHeader(req, 'X-No-Cache', '1');
}

export function markNoStoreFallbackResponse<T>(req: Request, payload: T): T {
  markNoCacheResponse(req);
  return payload;
}

export function drainResponseHeaders(req: Request): Record<string, string> | undefined {
  const headers = channel.get(req);
  if (headers) channel.delete(req);
  return headers;
}

/**
 * Marks a successful generated RPC envelope as transient.
 *
 * Some generated handlers must return their typed error envelope with HTTP 200.
 * The gateway uses this side-channel to preserve that wire contract while
 * releasing an Idempotency-Key processing lock instead of replaying the
 * transient result as a completed response.
 */
export function markRetryableResponse(req: Request): void {
  retryableResponses.add(req);
}

export function drainRetryableResponse(req: Request): boolean {
  const retryable = retryableResponses.has(req);
  if (retryable) retryableResponses.delete(req);
  return retryable;
}

/**
 * Marks a 200 response as having served no LLM output.
 *
 * The gateway reserves a caller's daily direct-LLM allowance BEFORE the
 * handler runs (server/gateway.ts, reserveDirectLlmQuota). The generated RPC
 * envelopes report a failed or skipped LLM call inside HTTP 200 (an empty
 * brief, provider 'error', classification undefined), so the gateway cannot
 * tell a served answer from a degraded one by status alone. A handler that
 * returns such an envelope calls markUnservedLlmResponse(ctx.request); the
 * gateway drains the marker after the handler returns and releases the
 * reservation, the same way api/chat-analyst.ts releases its own reservation
 * when no answer content was streamed (#7217). A handler that delivered any
 * answer content, including a cached or partial one, must not set it. A
 * provider-accepted (billed) request stays charged even when it carries this
 * marker; see markLlmProviderAccepted.
 */
const unservedLlmResponses = new WeakSet<Request>();

export function markUnservedLlmResponse(req: Request): void {
  unservedLlmResponses.add(req);
}

export function drainUnservedLlmResponse(req: Request): boolean {
  const unserved = unservedLlmResponses.has(req);
  if (unserved) unservedLlmResponses.delete(req);
  return unserved;
}

/**
 * Marks a request whose prompt a provider accepted with HTTP success, so the
 * provider has billed it whatever the handler does with the reply next.
 *
 * The gateway keeps the direct-LLM reservation charged for such a request
 * even when it is also marked unserved, retryable, or ends in an error
 * status. Without this, a reply the handler rejected after the provider
 * billed it (token limit, failed validation, malformed JSON) refunded the
 * slot, and a caller who could steer replies into rejection spent provider
 * budget past the daily cap, bounded only by the per-minute rate limit.
 * Handlers set it from callLlm's onProviderAccepted, or right after a direct
 * provider fetch returns 2xx; a request rejected before dispatch, or one the
 * provider refused, never sets it and is still refunded.
 */
const providerAcceptedLlmRequests = new WeakSet<Request>();

export function markLlmProviderAccepted(req: Request): void {
  providerAcceptedLlmRequests.add(req);
}

export function drainLlmProviderAccepted(req: Request): boolean {
  const accepted = providerAcceptedLlmRequests.has(req);
  if (accepted) providerAcceptedLlmRequests.delete(req);
  return accepted;
}

/**
 * Success-status override side-channel (same WeakMap pattern as headers above).
 *
 * The sebuf-generated servers emit `status: 200` for every successful RPC —
 * there is no per-RPC status-code annotation — so async-enqueue endpoints
 * (e.g. RunScenario's legacy 202 Accepted contract) cannot express their
 * status from inside a handler. Handlers call
 * setSuccessStatusOverride(ctx.request, 202) and the gateway swaps the status
 * after the handler returns. The gateway applies it only when the handler
 * actually produced a 200 on a POST: thrown ApiError statuses always win, and
 * GET success flows keep 200 (their ETag/304 + CDN-cache handling assumes it).
 */
const statusOverrides = new WeakMap<Request, number>();

export function setSuccessStatusOverride(req: Request, status: number): void {
  statusOverrides.set(req, status);
}

export function drainSuccessStatusOverride(req: Request): number | undefined {
  const status = statusOverrides.get(req);
  if (status !== undefined) statusOverrides.delete(req);
  return status;
}
