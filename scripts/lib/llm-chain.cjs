'use strict';

const { buildLlmCallEvent, emitLlmEvents } = require('./llm-telemetry.cjs');
const {
  OPENROUTER_FREE_BACKUP_MODEL,
  OPENROUTER_PROVIDER_ROUTING,
} = require('./llm-model-policy.cjs');

const SERVICE_UA = 'worldmonitor-llm/1.0';

const TASK_NARRATION = /^(we need to|i need to|let me|i'll |i should|i will |the task is|the instructions|according to the rules|so we need to|okay[,.]\s*(i'll|let me|so|we need|the task|i should|i will)|sure[,.]\s*(i'll|let me|so|we need|the task|i should|i will|here)|first[, ]+(i|we|let)|to summarize (the headlines|the task|this)|my task (is|was|:)|step \d)/i;
const PROMPT_ECHO = /^(summarize the top story|summarize the key|rules:|here are the rules|the top story is likely)/i;

function stripReasoningPreamble(text) {
  const trimmed = text.trim();
  if (TASK_NARRATION.test(trimmed) || PROMPT_ECHO.test(trimmed)) {
    const lines = trimmed.split('\n').filter(l => l.trim());
    const clean = lines.filter(l => !TASK_NARRATION.test(l.trim()) && !PROMPT_ECHO.test(l.trim()));
    return clean.join('\n').trim() || trimmed;
  }
  return trimmed;
}

// Direct Anthropic Messages API. Opt-in only: reached when a caller's
// allowedProviders names it (a customer AI routing policy,
// scripts/lib/ai-routing-policy.cjs), never by the default chain. Mirrors the
// edge adapter (server/_shared/llm-anthropic.ts): current models reject
// `temperature`, thinking tokens count against max_tokens (so the visible
// budget gets headroom), and the refusal fallback stays on Anthropic models.
const ANTHROPIC_DEFAULT_MODEL = 'claude-opus-5-5';
const ANTHROPIC_THINKING_HEADROOM_TOKENS = 4_096;

async function callAnthropic({ apiKey, model, systemPrompt, userPrompt, maxTokens, timeout, jsonSchema, deadlineAt }) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  // The first import can take long enough to use up the caller's budget; a
  // request sent after it costs money and its reply is no longer awaited.
  const left = Number.isFinite(deadlineAt) ? deadlineAt - Date.now() : Infinity;
  if (left <= 0) return { text: '', finishReason: 'deadline', usage: { tokensTotal: 0, tokensPrompt: 0, tokensCompletion: 0 } };
  const requestTimeout = Math.min(timeout ?? 60_000, left);
  const client = new Anthropic({ apiKey, maxRetries: 0, fetch: (...args) => globalThis.fetch(...args) });
  const signal = AbortSignal.timeout(requestTimeout);
  let response;
  try {
    response = await client.messages.create({
      model,
      max_tokens: maxTokens + ANTHROPIC_THINKING_HEADROOM_TOKENS,
      ...(systemPrompt ? { system: systemPrompt } : {}),
      messages: [{ role: 'user', content: userPrompt }],
      // A schema constrains the reply to bare JSON, as `response_format` does on
      // OpenRouter; without it a model may reason in prose before the object.
      output_config: { effort: 'low', ...(jsonSchema ? { format: { type: 'json_schema', schema: jsonSchema } } : {}) },
      fallbacks: 'default',
    }, { headers: { 'anthropic-beta': 'server-side-fallback-2026-07-01' }, timeout: requestTimeout, signal });
  } catch (err) {
    // The chain cannot see this cap, so tell it the deadline cut the request.
    // The SDK reports the abort as APIUserAbortError, not as a timeout.
    if (signal.aborted && requestTimeout === left && err && typeof err === 'object') err.cutAtDeadline = true;
    // The SDK's error classes leave `name` as 'Error', so the chain, which
    // never loads the SDK, cannot tell a connection failure from the rest.
    // The timeout class extends the connection class.
    if (err instanceof Anthropic.APIConnectionError && !(err instanceof Anthropic.APIConnectionTimeoutError)) {
      err.noResponse = true;
    }
    throw err;
  }
  const text = response.stop_reason === 'refusal'
    ? ''
    : (response.content ?? [])
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('')
      .trim();
  // With server-side fallback every billed attempt is in usage.iterations;
  // the top-level counters cover only the attempt that answered.
  const usageParts = Array.isArray(response.usage?.iterations) && response.usage.iterations.length > 0
    ? response.usage.iterations
    : [response.usage ?? {}];
  const prompt = usageParts.reduce((sum, part) => sum + (part?.input_tokens ?? 0), 0);
  const completion = usageParts.reduce((sum, part) => sum + (part?.output_tokens ?? 0), 0);
  return {
    text,
    finishReason: response.stop_reason ?? null,
    usage: { tokensTotal: prompt + completion, tokensPrompt: prompt, tokensCompletion: completion },
  };
}

const LLM_PROVIDERS = [
  {
    name: 'anthropic',
    envKey: 'ANTHROPIC_API_KEY',
    optIn: true,
    model: () => process.env.ANTHROPIC_MODEL || ANTHROPIC_DEFAULT_MODEL,
    invoke: callAnthropic,
    timeout: 25_000,
  },
  {
    name: 'ollama',
    envKey: 'OLLAMA_API_URL',
    apiUrlFn: (baseUrl) => new URL('/v1/chat/completions', baseUrl).toString(),
    model: () => process.env.OLLAMA_MODEL || 'llama3.1:8b',
    headers: (_key) => {
      const h = { 'Content-Type': 'application/json', 'User-Agent': SERVICE_UA };
      const apiKey = process.env.OLLAMA_API_KEY;
      if (apiKey) h.Authorization = `Bearer ${apiKey}`;
      return h;
    },
    extraBody: { reasoning_effort: 'none' },
    timeout: 25_000,
  },
  // NOTE (#4944): this chain is the brief-prose transport (sole requirer:
  // seed-digest-notifications → brief-llm, pinned to openrouter via an exact
  // allowedProviders list). The brief no longer takes its model from here. It
  // names its own through `opts.modelOverrides` in scripts/lib/brief-llm.mjs,
  // so the entries below are the defaults for every OTHER consumer. A default
  // changed here still has to bump every cache generation fed by it.
  {
    name: 'openrouter',
    envKey: 'OPENROUTER_API_KEY',
    apiUrl: 'https://openrouter.ai/api/v1/chat/completions',
    model: 'google/gemini-3.5-flash-lite',
    headers: (key) => ({ 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://worldmonitor.app', 'X-Title': 'World Monitor', 'User-Agent': SERVICE_UA }),
    timeout: 20_000,
  },
  {
    name: 'openrouter-free-backup',
    envKey: 'OPENROUTER_API_KEY',
    apiUrl: 'https://openrouter.ai/api/v1/chat/completions',
    model: OPENROUTER_FREE_BACKUP_MODEL,
    headers: (key) => ({ 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://worldmonitor.app', 'X-Title': 'World Monitor', 'User-Agent': SERVICE_UA }),
    extraBody: { reasoning: { enabled: false }, provider: OPENROUTER_PROVIDER_ROUTING },
    timeout: 20_000,
  },
];

// The system error codes on an error's `cause` chain.
function causeCodes(err) {
  const codes = [];
  let cause = err?.cause;
  for (let depth = 0; cause && typeof cause === 'object' && depth < 4; depth++) {
    if (typeof cause.code === 'string') codes.push(cause.code);
    cause = cause.cause;
  }
  return codes;
}

// A request that got no HTTP response at all: DNS, refused, reset,
// unreachable. Undici reports it as TypeError('fetch failed') with the system
// error on `cause`; callAnthropic marks the SDK's APIConnectionError. A
// connect timeout arrives in the same wrapper, and timeouts are not retried.
function isNetworkError(err) {
  if (!err || typeof err !== 'object') return false;
  if (causeCodes(err).includes('UND_ERR_CONNECT_TIMEOUT')) return false;
  if (err.noResponse === true) return true;
  return err instanceof TypeError && err.message === 'fetch failed';
}

// "fetch failed" alone does not say why; the system error code sits one or
// two `cause` levels down.
function networkErrorDetail(err) {
  let cause = err?.cause;
  for (let depth = 0; cause && typeof cause === 'object' && depth < 3; depth++) {
    if (typeof cause.code === 'string') return ` (${cause.code})`;
    if (!cause.cause && typeof cause.message === 'string' && cause.message) return ` (${cause.message})`;
    cause = cause.cause;
  }
  return '';
}

// Statuses that can mean "this route does not take that request field": a bad
// request, and OpenRouter's 404 for no endpoint that supports the parameter.
const FORMAT_REJECTED = new Set([400, 404, 422]);

/**
 * Call an LLM using the Ollama → paid OpenRouter → fixed free OpenRouter model.
 *
 * @param {string} systemPrompt
 * @param {string} userPrompt
 * @param {object} [opts]
 * @param {number} [opts.maxTokens=500]
 * @param {number} [opts.temperature=0.3]
 * @param {number} [opts.timeoutMs] - Override per-provider timeout
 * @param {number} [opts.deadlineAt] - Epoch ms. No provider starts after it, and
 *   each attempt's timeout is capped at the time left before it.
 * @param {string[]} [opts.allowedProviders] - Optional exact provider allowlist,
 *   tried in the order given. Opt-in providers (anthropic) run only when named here.
 * @param {string[]} [opts.skipProviders] - Optional provider denylist
 * @param {Record<string, string>} [opts.modelOverrides] - Per-provider model override, keyed by provider name
 * @param {Record<string, unknown>} [opts.extraBody] - Request fields added to every OpenAI-compatible
 *   attempt after the provider's own (e.g. `reasoning`, `response_format`). Not sent to `invoke` providers.
 * @param {Record<string, unknown>} [opts.jsonSchema] - JSON schema for the reply, sent to `invoke`
 *   providers (anthropic) as structured output. OpenAI-compatible attempts take theirs from `extraBody`.
 * @param {boolean} [opts.formatOptional] - The caller can read a reply that ignores the format
 *   (`extraBody.response_format`, `jsonSchema`). A route that rejects the request while it carries
 *   one is asked once more without it, before the same deadline.
 * @param {number[]} [opts.networkRetryDelaysMs] - Waits before retrying the same provider when an
 *   attempt gets no HTTP response (DNS, refused, reset). One retry per entry; none by default.
 *   HTTP errors, timeouts (connect timeouts included) and bad replies are never retried. A wait
 *   that ends past `deadlineAt` records the attempt as `deadline`.
 * @param {string} [opts.stage] - llm_call telemetry surface tag (#4944 U5)
 * @param {(attempt: { provider: string, ok: boolean, reason?: string }) => void} [opts.onAttempt] - Called
 *   after each provider attempt; a failed one carries the telemetry reason (`http_402`, `timeout`, ...).
 *   `deadline` marks an attempt cut off at `deadlineAt`; no provider starts after it.
 * @returns {Promise<string|null>} Generated text, or null if all providers fail
 */
async function callLLM(systemPrompt, userPrompt, opts = {}) {
  const {
    maxTokens = 500,
    temperature = 0.3,
    timeoutMs,
    deadlineAt,
    allowedProviders,
    skipProviders,
    modelOverrides,
    extraBody,
    jsonSchema,
    stage = 'llm-chain',
    onAttempt,
    formatOptional = false,
    networkRetryDelaysMs = [],
  } = opts;
  const allowedSet = allowedProviders ? new Set(allowedProviders) : null;
  const skipSet = skipProviders ? new Set(skipProviders) : null;
  // An allowlist is tried in its own order (a routing policy's order is its
  // fallback order); unknown names are ignored, so an empty or unknown list
  // reaches no provider.
  const chain = allowedProviders
    ? [...new Set(allowedProviders)].map((name) => LLM_PROVIDERS.find((p) => p.name === name)).filter(Boolean)
    : LLM_PROVIDERS.filter((p) => !p.optIn);

  const promptChars = (systemPrompt?.length ?? 0) + (userPrompt?.length ?? 0);
  const events = [];
  let attemptIndex = 0;

  for (const provider of chain) {
    if (allowedSet && !allowedSet.has(provider.name)) continue;
    if (skipSet?.has(provider.name)) continue;
    const envVal = process.env[provider.envKey];
    if (!envVal) continue;

    const apiUrl = provider.apiUrlFn ? provider.apiUrlFn(envVal) : provider.apiUrl;
    const model = modelOverrides?.[provider.name]
      ?? (typeof provider.model === 'function' ? provider.model() : provider.model);
    let leftMs = Number.isFinite(deadlineAt) ? deadlineAt - Date.now() : Infinity;
    if (leftMs <= 0) break;
    let timeout = Math.min(timeoutMs ?? provider.timeout, leftMs);
    // Re-sends the request after a connection failure, waiting each delay in
    // turn. A retry gets only the time still left before the deadline.
    const sendWithRetry = async (send) => {
      for (let retry = 0; ; retry++) {
        try {
          return await send();
        } catch (err) {
          const delay = networkRetryDelaysMs[retry];
          if (!isNetworkError(err) || delay === undefined) throw err;
          const left = Number.isFinite(deadlineAt) ? deadlineAt - Date.now() : Infinity;
          if (delay >= left) throw err;
          console.warn(`[llm-chain] ${provider.name} network error${networkErrorDetail(err)}, retry ${retry + 1}/${networkRetryDelaysMs.length} in ${delay}ms`);
          await new Promise((resolve) => setTimeout(resolve, delay));
          leftMs = Number.isFinite(deadlineAt) ? deadlineAt - Date.now() : Infinity;
          // A busy event loop can wake the timer after the deadline.
          if (leftMs <= 0) throw Object.assign(err, { cutAtDeadline: true });
          timeout = Math.min(timeoutMs ?? provider.timeout, leftMs);
        }
      }
    };

    // Skipped/unconfigured providers never sent the prompt — only real
    // attempts get an event and advance the fallback index.
    let t0 = Date.now();
    const record = (ok, extra = {}) => {
      events.push(buildLlmCallEvent({
        provider: provider.name, model, stage, ok,
        durationMs: Date.now() - t0, promptChars, maxTokens,
        fallbackIndex: attemptIndex++,
        ...extra,
      }));
      // Inside the attempt's try: a throwing hook must not record it twice.
      try { onAttempt?.({ provider: provider.name, ok, reason: extra.reason }); } catch { /* the caller's hook */ }
    };

    // `send(true)` sends the reply format, `send(false)` leaves it out.
    const sendWithFormat = async (hasFormat, send) => {
      let result;
      let error;
      try {
        result = await sendWithRetry(() => send(true));
      } catch (err) {
        error = err;
      }
      const status = error ? error.status : result.status;
      const left = Number.isFinite(deadlineAt) ? deadlineAt - Date.now() : Infinity;
      if (!formatOptional || !hasFormat || !FORMAT_REJECTED.has(status) || left <= 0) {
        if (error) throw error;
        return result;
      }
      console.warn(`[llm-chain] ${provider.name} API error: ${status} with a reply format, asking without it`);
      record(false, { reason: `http_${status}` });
      // The hook in `record` may have taken time.
      leftMs = Number.isFinite(deadlineAt) ? Math.max(1, deadlineAt - Date.now()) : Infinity;
      timeout = Math.min(timeoutMs ?? provider.timeout, leftMs);
      t0 = Date.now();
      return sendWithRetry(() => send(false));
    };

    try {
      if (provider.invoke) {
        const result = await sendWithFormat(Boolean(jsonSchema), (withFormat) => provider.invoke({
          apiKey: envVal, model, systemPrompt, userPrompt, maxTokens, timeout, jsonSchema: withFormat ? jsonSchema : undefined, deadlineAt,
        }));
        // The deadline passed before the request was sent: nothing was
        // attempted, and no later provider may start either.
        if (result.finishReason === 'deadline') break;
        if (result.finishReason === 'max_tokens') {
          console.warn(`[llm-chain] ${provider.name}: length-limited response, trying next provider`);
          record(false, { ...result.usage, reason: 'length' });
          continue;
        }
        if (!result.text) {
          console.warn(`[llm-chain] ${provider.name}: empty response`);
          record(false, { ...result.usage, reason: result.finishReason === 'refusal' ? 'refusal' : 'empty' });
          continue;
        }
        const text = stripReasoningPreamble(result.text);
        console.log(`[llm-chain] ${provider.name} OK (${text.length} chars)`);
        record(true, result.usage);
        void emitLlmEvents(events); // fire-and-forget: telemetry never delays the return path
        return text;
      }

      const { response_format: responseFormat, ...plainBody } = { ...provider.extraBody, ...extraBody };
      const resp = await sendWithFormat(Boolean(responseFormat), (withFormat) => fetch(apiUrl, {
        method: 'POST',
        headers: provider.headers(envVal),
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          max_tokens: maxTokens,
          temperature,
          ...plainBody,
          ...(withFormat && responseFormat ? { response_format: responseFormat } : {}),
        }),
        signal: AbortSignal.timeout(timeout),
      }));

      if (!resp.ok) {
        console.warn(`[llm-chain] ${provider.name} API error: ${resp.status}`);
        record(false, { reason: `http_${resp.status}` });
        continue;
      }

      const json = await resp.json();
      const usage = {
        tokensTotal: json.usage?.total_tokens ?? 0,
        tokensPrompt: json.usage?.prompt_tokens ?? 0,
        tokensCompletion: json.usage?.completion_tokens ?? 0,
      };
      if (json.choices?.[0]?.finish_reason === 'length') {
        console.warn(`[llm-chain] ${provider.name}: length-limited response, trying next provider`);
        record(false, { ...usage, reason: 'length' });
        continue;
      }

      const rawText = json.choices?.[0]?.message?.content?.trim();
      if (!rawText) {
        console.warn(`[llm-chain] ${provider.name}: empty response`);
        record(false, { ...usage, reason: 'empty' });
        continue;
      }

      const text = stripReasoningPreamble(rawText);
      console.log(`[llm-chain] ${provider.name} OK (${text.length} chars)`);
      record(true, usage);
      void emitLlmEvents(events); // fire-and-forget: telemetry never delays the return path
      return text;
    } catch (err) {
      console.warn(`[llm-chain] ${provider.name} failed: ${err.message}${networkErrorDetail(err)}`);
      const status = typeof err?.status === 'number' ? err.status : null;
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError' || err?.name === 'APIConnectionTimeoutError';
      // A timeout capped at the deadline means the deadline has passed, even
      // when Date.now() still trails the timer that fired it.
      const cutAtDeadline = err?.cutAtDeadline === true || (timedOut && timeout === leftMs);
      record(false, { reason: status ? `http_${status}` : cutAtDeadline ? 'deadline' : timedOut ? 'timeout' : 'fetch_error' });
      if (cutAtDeadline) break;
    }
  }

  console.warn('[llm-chain] all providers failed');
  void emitLlmEvents(events); // fire-and-forget: telemetry never delays the return path
  return null;
}

module.exports = { callLLM, stripReasoningPreamble };
