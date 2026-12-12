/**
 * Streaming chat analyst edge function — Pro only.
 *
 * POST /api/chat-analyst
 * Body: { history: {role,content}[], query: string, domainFocus?: string, geoContext?: string }
 *
 * Returns text/event-stream SSE:
 *   data: {"meta":{"sources":["Brief","Risk",...],"degraded":false,"citations":[...]}}  — always first event
 *        `citations` (optional, #11958): [{n,title,url,source?,publishedAt?}], the
 *        matched articles numbered [n] in the prompt. The answer cites them with
 *        [n] markers; the panel links a marker only to an entry of this list.
 *   data: {"action":{"type":"open_panel"|"set_view"|"...","label":"..."}}  — optional, schema-validated in-app actions
 *   data: {"delta":"..."}    — one per content token
 *   data: {"done":true}      — terminal event
 *   data: {"error":"..."}    — on auth/llm failure
 */

export const config = { runtime: 'edge', regions: ['iad1', 'lhr1', 'fra1', 'sfo1'] };

// @ts-expect-error — JS module, no declaration file
import { getCorsHeaders } from './_cors.js';
// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from './_sentry-edge.js';
import { getEntitlements, renderBillingVerificationDenial } from '../server/_shared/entitlement-check';
import { resolvePremiumCallerIdentity } from '../server/_shared/premium-check';
import { DESKTOP_KEY_CLIENT_ERROR } from '../server/_shared/desktop-key-principal';
import { chargeDesktopKeyBudget, desktopKeyBudgetResponse } from '../server/_shared/desktop-key-meter';
import { checkRateLimit } from '../server/_shared/rate-limit';
import { runRedisPipeline } from '../server/_shared/redis';
import { DIRECT_LLM_DAILY_QUOTA_LIMIT, reserveDirectLlmQuota } from '../server/_shared/direct-llm-quota';
import { reportHighUsageIfCrossed } from '../server/_shared/high-usage-alarm';
import { assembleAnalystContext } from '../server/worldmonitor/intelligence/v1/chat-analyst-context';
import { buildAnalystMessages, buildAnalystMetaEvent, buildAnalystPriceGroundText } from '../server/worldmonitor/intelligence/v1/chat-analyst-prompt';
import { buildActionEvents } from '../server/worldmonitor/intelligence/v1/chat-analyst-actions';
import { buildProductHelpContext, resolveProductHelpTopic } from '../server/worldmonitor/intelligence/v1/chat-analyst-product-help';
import { withPriceGrounding } from '../server/worldmonitor/intelligence/v1/chat-analyst-grounding';
import { analystMaxTokens, findLanguageDrift } from '../server/worldmonitor/intelligence/v1/chat-analyst-reply-style';
import { callLlmReasoningStream } from '../server/_shared/llm';
import { getAiRoutingDecisionForUser, toLlmRoutingPolicy } from '../server/_shared/ai-routing-policy';
import { sanitizeForPrompt } from '../server/_shared/llm-sanitize.js';
import { auditCitationMarkers } from '../shared/analyst-citations';

const MAX_QUERY_LEN = 500;
const MAX_HISTORY_MESSAGES = 20;
// A 350-word analyst brief is ~1,800-2,200 chars; 800 chars chopped the prior
// assistant turn mid-sentence and nudged non-reasoning follow-ups to re-emit it.
const MAX_MESSAGE_CHARS = 2400;
const MAX_GEO_LEN = 2;
const VALID_DOMAINS = new Set(['all', 'geo', 'market', 'military', 'economic']);

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatAnalystRequestBody {
  history?: unknown[];
  query?: unknown;
  domainFocus?: unknown;
  geoContext?: unknown;
}

function json(body: unknown, status: number, cors: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...cors },
  });
}

function directLlmQuotaError(
  status: 429 | 503,
  retryAfterSec: number,
  cors: Record<string, string>,
  limit = DIRECT_LLM_DAILY_QUOTA_LIMIT,
): Response {
  const body = status === 429
    ? {
        error: 'Direct LLM daily quota exceeded',
        limit,
        resetsAt: 'next UTC midnight',
      }
    : { error: 'Direct LLM quota unavailable' };
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Retry-After': String(retryAfterSec),
      ...cors,
    },
  });
}

function prependSseEvents(
  events: Array<Record<string, unknown>>,
  stream: ReadableStream<Uint8Array>,
  rollbackUnservedQuota: () => Promise<void>,
): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const prefixes = events.map((e) => enc.encode(`data: ${JSON.stringify(e)}\n\n`));
  let innerReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let outerCancelled = false;
  let answerProduced = false;
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const decoder = new TextDecoder();
      let buffered = '';
      const observeAnswer = (value: Uint8Array) => {
        buffered += decoder.decode(value, { stream: true });
        const lines = buffered.split('\n');
        buffered = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          try {
            const event = JSON.parse(line.slice(6)) as { delta?: unknown; done?: unknown };
            if ((typeof event.delta === 'string' && event.delta.length > 0) || event.done === true) {
              answerProduced = true;
            }
          } catch {
            // The inner stream owns malformed-event handling. This wrapper only
            // needs to know whether answer content was served.
          }
        }
      };
      const rollbackIfUnserved = () => (
        answerProduced ? Promise.resolve() : rollbackUnservedQuota()
      );

      try {
        for (const p of prefixes) controller.enqueue(p);
        innerReader = stream.getReader();
        while (true) {
          const { done, value } = await innerReader.read();
          if (done) break;
          observeAnswer(value);
          controller.enqueue(value);
        }
        await rollbackIfUnserved();
        if (!outerCancelled) controller.close();
      } catch (err) {
        await rollbackIfUnserved();
        if (!outerCancelled) controller.error(err);
      }
    },
    async cancel(reason) {
      outerCancelled = true;
      await Promise.allSettled([
        innerReader?.cancel(reason),
        answerProduced ? Promise.resolve() : rollbackUnservedQuota(),
      ]);
    },
  });
}

export default async function handler(
  req: Request,
  ctx?: { waitUntil: (p: Promise<unknown>) => void },
): Promise<Response> {
  const corsHeaders = getCorsHeaders(req) as Record<string, string>;
  let rollbackQuota: (() => Promise<void>) | null = null;
  const markQuotaAccepted = () => { rollbackQuota = null; };
  const rollbackUnservedQuota = async () => {
    const rollback = rollbackQuota;
    rollbackQuota = null;
    if (rollback) await rollback();
  };

  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeaders,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-WorldMonitor-Key, X-Api-Key',
      },
    });
  }

  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405, { ...corsHeaders, Allow: 'POST, OPTIONS' });
  }

  // Top-level error boundary. An edge function must never let an exception
  // escape: an uncaught throw becomes an opaque Vercel platform 500 that — for
  // the cross-origin api.worldmonitor.app caller — also drops our CORS headers,
  // so the browser sees an opaque failure rather than a readable status. The
  // pre-stream auth/entitlement lookups (resolvePremiumCallerIdentity) are network-backed
  // and, while individually fail-soft today, this route had NO server-side
  // capture, so any 5xx surfaced only as the browser's `API 500` message with
  // no stack (WORLDMONITOR-SV). Mirror the sibling premium edge route
  // (api/latest-brief.ts): capture server-side for a real trace, and return a
  // CORS-correct transient 503 the panel can render. 503 (not 403) so a
  // transient dependency blip never misclassifies a paying Pro user as
  // unsubscribed.
  try {
    const premiumIdentity = await resolvePremiumCallerIdentity(req);
    if (!premiumIdentity.isPremium) {
      // Preserve retryable billing-verification denials instead of flattening
      // them to the Pro 403. The panel renders this header without auto-retrying.
      if (premiumIdentity.billingDenial) {
        const denial = renderBillingVerificationDenial(
          premiumIdentity.billingDenial,
          corsHeaders,
        );
        if (denial) return denial;
      }
      // A caller we could not identify is not a caller on the free plan (#5619).
      // Selling a subscription to someone who is merely signed out is both wrong
      // and unactionable, and it left the client's `sign_in_required` verdict
      // (#5608) unreachable on this route — every denial arrived as a 403.
      // Matches api/latest-brief.ts, which has always answered 401 here.
      if (premiumIdentity.unauthenticated) {
        return json({ error: 'UNAUTHENTICATED' }, 401, corsHeaders);
      }
      // The owner has Pro; a script reusing their desktop key needs an API plan.
      if (premiumIdentity.desktopClientDenied) {
        return json({ error: DESKTOP_KEY_CLIENT_ERROR }, 403, corsHeaders);
      }
      return json({ error: 'Pro subscription required' }, 403, corsHeaders);
    }
    // Streaming LLM endpoint — the rate-limit IS the abuse defence (each
    // call hits a frontier model). This route doesn't go through gateway
    // checkEndpointRateLimit, so opt into fail-closed explicitly: a Redis
    // outage must not silently lift the budget. (#3531)
    const rateLimitResponse = await checkRateLimit(req, corsHeaders, { failClosed: true });
    if (rateLimitResponse) return rateLimitResponse;

    // Per-account desktop-key meter (plan 2026-10-25-001, KTD6 / R6). This
    // route is not served by the gateway, so the owner's daily ceiling and
    // burst bucket are charged here — every desktop-key request counts, as on
    // the gateway, before the body is read; the direct-LLM quota below is the
    // separate spend control and still waits for a valid query.
    if (premiumIdentity.kind === 'desktop-key') {
      const budget = await chargeDesktopKeyBudget({
        userId: premiumIdentity.userId,
        entitlement: premiumIdentity.desktopKeyMeter,
        pipeline: (cmds) => runRedisPipeline(cmds),
      });
      if (!budget.ok) return desktopKeyBudgetResponse(budget, corsHeaders);
    }

    let body: ChatAnalystRequestBody;
    try {
      body = (await req.json()) as ChatAnalystRequestBody;
    } catch {
      return json({ error: 'Invalid JSON body' }, 400, corsHeaders);
    }

    const rawQuery = typeof body.query === 'string' ? body.query.trim().slice(0, MAX_QUERY_LEN) : '';
    if (!rawQuery) return json({ error: 'query is required' }, 400, corsHeaders);

    const query = sanitizeForPrompt(rawQuery);
    if (!query) return json({ error: 'query is required' }, 400, corsHeaders);

    // Validate domainFocus against the fixed domain set to prevent prompt injection
    const rawDomain = typeof body.domainFocus === 'string' ? body.domainFocus.trim() : '';
    const domainFocus = VALID_DOMAINS.has(rawDomain) ? rawDomain : 'all';

    const geoContext = typeof body.geoContext === 'string'
      ? body.geoContext.trim().toUpperCase().slice(0, MAX_GEO_LEN)
      : undefined;

    const rawHistory = Array.isArray(body.history) ? body.history : [];
    const history: ChatMessage[] = rawHistory
      .filter((m): m is ChatMessage => {
        if (!m || typeof m !== 'object') return false;
        const msg = m as Record<string, unknown>;
        return (msg.role === 'user' || msg.role === 'assistant') && typeof msg.content === 'string';
      })
      .slice(-MAX_HISTORY_MESSAGES)
      .map((m) => {
        const sanitized = sanitizeForPrompt(m.content.slice(0, MAX_MESSAGE_CHARS)) ?? '';
        return { role: m.role, content: sanitized };
      })
      .filter((m) => m.content.length > 0);

    // Spend quota only after the request has passed every body-level gate.
    // The fail-closed request rate limit above still protects malformed input,
    // while invalid JSON and empty queries cannot consume a subscriber's daily
    // LLM allowance. Hold the rollback until the SSE stream serves answer
    // content; failures and client aborts before the first delta release the
    // slot, while a delivered partial answer remains charged.
    if (!premiumIdentity.quotaExempt && premiumIdentity.directLlmDailyLimit !== null) {
      const operatorKey = premiumIdentity.kind === 'enterprise';
      const reservation = await reserveDirectLlmQuota({
        userId: operatorKey ? premiumIdentity.quotaUserId : premiumIdentity.userId,
        limit: premiumIdentity.directLlmDailyLimit,
        pipeline: (cmds) => runRedisPipeline(cmds, true),
      });
      if (reservation.ok && (operatorKey || premiumIdentity.enterprisePlan)) {
        reportHighUsageIfCrossed({
          meter: 'direct-llm',
          credential: operatorKey ? 'operator-key' : 'enterprise-plan',
          principal: operatorKey ? premiumIdentity.alarmPrincipal : premiumIdentity.userId,
          newCount: reservation.newCount,
          ceiling: premiumIdentity.directLlmDailyLimit,
        });
      }
      if (!reservation.ok) {
        return directLlmQuotaError(
          reservation.reason === 'cap-exceeded' ? 429 : 503,
          reservation.retryAfterSec,
          corsHeaders,
          reservation.floor ?? DIRECT_LLM_DAILY_QUOTA_LIMIT,
        );
      }
      rollbackQuota = reservation.rollback;
    }

    // Build retrieval query with current turn FIRST so its keywords fill the
    // extraction cap before prior-turn terms. This ensures pivot words like
    // "Germany" in "What about Germany?" are never crowded out by a long
    // previous question. Prior turn backfills remaining slots for topic continuity.
    const priorUserTurns = history.filter((m) => m.role === 'user').map((m) => m.content);
    const prevUserTurn = priorUserTurns[priorUserTurns.length - 1] ?? '';
    const earlierUserTurns = priorUserTurns.slice(0, -1);
    const prevAssistantTurn = [...history].reverse().find((m) => m.role === 'assistant')?.content;
    const retrievalQuery = prevUserTurn ? `${query} ${prevUserTurn}` : query;

    // Canonical World Monitor product/plan/settings help is derived strictly
    // from the user's own query and server-authored product facts — never from
    // untrusted feed text (#3724). This route remains Pro-gated above
    // (`resolvePremiumCallerIdentity`); serving upgrade/plan help here assists
    // paying subscribers moving across tiers (Pro -> Annual/Business/API/Enterprise)
    // without weakening the frontier-LLM gate for unauthenticated/Free callers.
    // Billing answers start from the caller's own plan, read alongside the context.
    const productHelpTopic = resolveProductHelpTopic(query, prevUserTurn, earlierUserTurns);

    // Chat turns are the caller's own text: a restricted account streams only
    // from its allowed providers (ai-routing-policy.ts). The routing lookup
    // reads only the caller, so it runs alongside the context reads instead of
    // adding its round trip before the first streamed token.
    const stockTechnicalsQuotaUserId = premiumIdentity.kind === 'enterprise'
      ? premiumIdentity.quotaUserId
      : premiumIdentity.userId;
    const waitUntil = typeof ctx?.waitUntil === 'function' ? (p: Promise<unknown>) => ctx.waitUntil(p) : undefined;
    const routingDecisionPromise = getAiRoutingDecisionForUser(premiumIdentity.userId);
    const [context, routingDecision, entitlements] = await Promise.all([
      assembleAnalystContext(geoContext, domainFocus, retrievalQuery, query, {
        routingDecisionPromise,
        priorUserTurns,
        prevAssistantTurn,
        stockTechnicalsQuotaUserId,
        signal: req.signal,
        onProviderAccepted: markQuotaAccepted,
        waitUntil,
      }),
      routingDecisionPromise,
      productHelpTopic === 'billing' && premiumIdentity.userId
        ? getEntitlements(premiumIdentity.userId).catch(() => null)
        : null,
    ]);
    const productHelp = productHelpTopic
      ? buildProductHelpContext(
          productHelpTopic,
          undefined,
          entitlements && entitlements.validUntil >= Date.now() ? entitlements.planKey : undefined,
        )
      : undefined;

    // Derive dashboard actions from the user's own query before building the
    // prompt so the model knows what is being applied or offered below its reply
    // and never contradicts an emitted action (#11637).
    const actions = buildActionEvents(query);

    // Instructions in the system prompt, feed-derived context in the final user
    // turn next to the question: untrusted text never shares the system role.
    const messages = buildAnalystMessages({ context, domainFocus, history, query, productHelp, actions });
    const routingPolicy = toLlmRoutingPolicy(routingDecision);
    const llmStream = callLlmReasoningStream({
      messages,
      routingPolicy,
      maxTokens: analystMaxTokens(query),
      // Keep DeepSeek V4 Flash's hidden reasoning off: with it on, the model
      // spends the token budget on hidden thinking and returns empty or cut
      // answers (eval 2026-10-26; #9195 measured the same for deduct-situation).
      // Reasoning off answers in ~3-5s.
      enableReasoning: false,
      temperature: 0.35,
      timeoutMs: 25_000,
      signal: req.signal,
      stage: 'chat-analyst',
      // A provider that took the request has done billable work, so the
      // reservation stands even if the client cancels before any answer
      // content (GHSA-cgm2-fpj5-427h).
      onProviderAccepted: markQuotaAccepted,
    });

    // Always prepend a meta event so the client knows which sources are live
    // and whether context is degraded — before the first token arrives.
    // Optionally follows with an action event for visual/chart queries.
    //
    // Outermost, a price the answer states must appear in the user turn (the
    // live-context block plus the question): on 2026-10-27 the analyst gave an
    // "$80" Brent level that nothing in its context supported. Streamed tokens
    // cannot be retracted, so an unsupported figure gets a visible caveat before
    // the terminal event and is reported here so the miss rate is observable.
    // The quota wrapper stays directly on the provider stream: whether answer
    // content was served is judged on the raw bytes, with no stage in between.
    const groundText = buildAnalystPriceGroundText({ context, domainFocus, history, query, productHelp });
    const meta = buildAnalystMetaEvent(context, domainFocus);
    const stream = withPriceGrounding(
      prependSseEvents(
        [
          { meta },
          ...actions.map((a) => ({ action: a })),
        ],
        llmStream,
        rollbackUnservedQuota,
      ),
      groundText,
      // One Sentry fingerprint per kind, so each miss rate is measured on its
      // own (#12023): prices, instability scores, forecast probabilities, and
      // post-close news given as a cause of the closed session (#12035).
      (figures) => {
        const kinds = [
          { step: 'price-grounding', what: 'stated unsupported price(s)', items: figures.prices },
          { step: 'score-grounding', what: 'stated unsupported instability score(s)', items: figures.scores },
          { step: 'probability-grounding', what: 'stated unsupported probabilit(ies)', items: figures.probabilities },
          { step: 'post-close-attribution', what: 'gave news from after the last US close as a cause of that session', items: figures.postCloseCauses },
        ] as const;
        for (const { step, what, items } of kinds) {
          if (items.length === 0) continue;
          console.warn(`[chat-analyst] answer ${what}: ${items.join(', ')}`);
          void captureSilentError(new Error(`chat-analyst answer ${what}: ${items.join(', ')}`), {
            tags: { route: 'api/chat-analyst', step },
            fingerprint: ['api/chat-analyst', step],
          });
        }
      },
      // Post-stream answer audits: language drift (#12016) and unlinked
      // citation markers (#12013). The text is already streamed, so both
      // misses are reported rather than corrected.
      (answer) => {
        const drift = findLanguageDrift(query, answer);
        if (drift) {
          console.warn(`[chat-analyst] answer language drift: ${drift}`);
          void captureSilentError(new Error(`chat-analyst answer language drift: ${drift}`), {
            tags: { route: 'api/chat-analyst', step: 'language-drift', drift },
            fingerprint: ['api/chat-analyst', 'language-drift', drift],
          });
        }
        const audit = auditCitationMarkers(answer, meta.citations ?? []);
        const dropped = audit.unsupported + audit.unlisted;
        if (dropped > 0) {
          const summary = `${dropped} of ${audit.markers} citation marker(s) not linked (${audit.unsupported} unsupported, ${audit.unlisted} unlisted)`;
          console.warn(`[chat-analyst] ${summary}`);
          void captureSilentError(new Error(`chat-analyst answer: ${summary}`), {
            tags: { route: 'api/chat-analyst', step: 'citation-grounding' },
            fingerprint: ['api/chat-analyst', 'citation-grounding'],
          });
        }
      },
    );

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-store',
        'X-Accel-Buffering': 'no',
        ...corsHeaders,
      },
    });
  } catch (err) {
    await rollbackUnservedQuota();
    captureSilentError(err, { tags: { route: 'api/chat-analyst', step: 'pre-stream' }, fingerprint: ['api/chat-analyst', 'pre-stream', err instanceof Error ? err.name : 'Error'] });
    return json({ error: 'service_unavailable' }, 503, corsHeaders);
  }
}
