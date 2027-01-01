import { CHROME_UA } from './constants';
import { isModelUsable, isProviderAvailable, isProviderKnownOffline, recordModelFailure, recordModelSuccess } from './llm-health';
import { sanitizeForPrompt } from './llm-sanitize.js';
import { buildLlmCallEvent, deliverUsageEvents, type LlmCallEvent } from './usage';
import {
  ANTHROPIC_MESSAGES_URL,
  AnthropicIncompleteError,
  AnthropicRefusalError,
  AnthropicTruncatedError,
  anthropicComplete,
  anthropicStream,
  getAnthropicApiKey,
  getAnthropicModel,
  getAnthropicErrorStatus,
} from './llm-anthropic';
import {
  DEEPSEEK_V4_FLASH_MODEL_PREFIX,
  getLlmAttemptTimeoutMs,
  OPENROUTER_FREE_BACKUP_MODEL,
  OPENROUTER_PROVIDER_ROUTING,
} from '../../scripts/_llm-model-timeouts.mjs';
import { anyAbortSignal } from '../../api/_abort-signal.js';

export { getLlmAttemptTimeoutMs } from '../../scripts/_llm-model-timeouts.mjs';

function promptChars(messages: Array<{ role: string; content: string }>): number {
  return messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
}

// Best-effort, awaited: one POST per logical call (all provider attempts
// batched). deliverUsageEvents no-ops unless USAGE_TELEMETRY=1; awaiting a
// ≤1.5s-bounded telemetry write is noise next to a multi-second completion
// and survives Edge isolate teardown (no dangling promise).
async function flushLlmEvents(events: LlmCallEvent[]): Promise<void> {
  if (events.length === 0) return;
  try {
    await deliverUsageEvents(events);
  } catch { /* telemetry must never affect the call result */ }
}

export interface ProviderCredentials {
  apiUrl: string;
  model: string;
  headers: Record<string, string>;
  extraBody?: Record<string, unknown>;
}

const PROVIDER_CHAIN = [
  'ollama',
  'minimax',
  'openrouter',
  'openrouter-free-backup',
  'generic',
] as const;

// Providers that are never in the default chain. A caller reaches them only by
// naming them: an explicit provider, a providerOrder entry, or a customer AI
// routing policy (server/_shared/ai-routing-policy.ts). The user-text profile
// names anthropic as its independent fallback (USER_TEXT_FALLBACK_PROVIDER).
const OPT_IN_PROVIDERS = ['anthropic'] as const;

export type LlmProviderName = typeof PROVIDER_CHAIN[number] | typeof OPT_IN_PROVIDERS[number];

/**
 * True only for a provider on the default chain. A surface that takes a
 * provider name from request input must not honour an opt-in name: those
 * providers exist for customer AI routing policies, and reaching one on a
 * caller's say-so would spend the platform's key outside any policy.
 */
export function isDefaultChainProvider(provider: string): boolean {
  return (PROVIDER_CHAIN as readonly string[]).includes(provider);
}

/**
 * A customer's AI routing restriction. When present, `allowedProviders` IS
 * the provider chain, in order: it replaces the caller's default chain and
 * any `provider`/`providerOrder` the caller passed, and an empty or unknown
 * list resolves to no provider at all (the call returns null) rather than to
 * the default chain.
 */
export interface LlmRoutingPolicy {
  allowedProviders: readonly string[];
}

const OPENROUTER_DEFAULT_MODELS = {
  openrouter: DEEPSEEK_V4_FLASH_MODEL_PREFIX,
  'openrouter-free-backup': OPENROUTER_FREE_BACKUP_MODEL,
} as const satisfies Partial<Record<LlmProviderName, string>>;

export interface ProviderCredentialOverrides {
  model?: string;
  /** OpenRouter only: let reasoning-capable models reason (reasoning profile). Default false — utility calls must not pay reasoning tokens. */
  enableReasoning?: boolean;
}

const OLLAMA_HOST_ALLOWLIST = new Set([
  'localhost', '127.0.0.1', '::1', '[::1]', 'host.docker.internal',
]);

function isLocalDeployment(): boolean {
  const mode = typeof process !== 'undefined' ? (process.env?.LOCAL_API_MODE || '') : '';
  return mode.includes('sidecar') || mode.includes('docker');
}

// OpenRouter provider routing now lives in scripts/_llm-model-timeouts.mjs, next to
// the Flash completion timeout it is inseparable from. It used to be defined HERE
// only, which meant the Railway forecast seeder (which cannot import server/) had the
// timeout but NOT the routing: OpenRouter free-routed its calls to backends 4-7x
// slower than the timeout allowed, and every market_implications run failed. One
// source of truth so a consumer cannot pick up the timeout without the routing.

let warnedGenericModelMissing = false;

export function getProviderCredentials(
  provider: string,
  overrides: ProviderCredentialOverrides = {},
): ProviderCredentials | null {
  if (provider === 'anthropic') {
    const apiKey = getAnthropicApiKey();
    if (!apiKey) return null;
    return {
      apiUrl: ANTHROPIC_MESSAGES_URL,
      model: overrides.model || getAnthropicModel(overrides.enableReasoning === true),
      // The SDK authenticates; these headers are never sent by llm.ts.
      headers: {},
    };
  }

  if (provider === 'ollama') {
    const baseUrl = process.env.OLLAMA_API_URL;
    if (!baseUrl) return null;

    if (!isLocalDeployment()) {
      try {
        const hostname = new URL(baseUrl).hostname;
        if (!OLLAMA_HOST_ALLOWLIST.has(hostname)) {
          console.warn(`[llm] Ollama blocked: hostname "${hostname}" not in allowlist`);
          return null;
        }
      } catch {
        return null;
      }
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const apiKey = process.env.OLLAMA_API_KEY;
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    return {
      apiUrl: new URL('/v1/chat/completions', baseUrl).toString(),
      model: overrides.model || process.env.OLLAMA_MODEL || 'llama3.1:8b',
      headers,
      extraBody: { reasoning_effort: 'none' },
    };
  }

  if (provider === 'minimax') {
    const apiKey = process.env.MINIMAX_API_KEY;
    if (!apiKey) return null;
    return {
      apiUrl: 'https://api.minimax.io/v1/chat/completions',
      model: overrides.model || process.env.MINIMAX_MODEL || 'MiniMax-M3.1-Flash',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    };
  }

  const openRouterDefaultModel = OPENROUTER_DEFAULT_MODELS[provider as keyof typeof OPENROUTER_DEFAULT_MODELS];
  if (typeof openRouterDefaultModel === 'string') {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) return null;
    return {
      apiUrl: 'https://openrouter.ai/api/v1/chat/completions',
      model: overrides.model || openRouterDefaultModel,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://worldmonitor.app',
        'X-Title': 'World Monitor',
      },
      // Hybrid-reasoning models (DeepSeek V4) reason by default via
      // OpenRouter's normalized `reasoning` param; utility calls must not
      // pay reasoning tokens. The reasoning profile opts back in, letting
      // the model's own default apply. `provider` routing is always sent —
      // the China-provider exclusion is not optional (see the constant).
      extraBody: {
        ...(overrides.enableReasoning ? {} : { reasoning: { enabled: false } }),
        provider: OPENROUTER_PROVIDER_ROUTING,
      },
    };
  }

  // Generic OpenAI-compatible endpoint via LLM_API_URL/LLM_API_KEY/LLM_MODEL.
  // There is no default model: the old gpt-3.5-turbo fallback is retired at
  // OpenAI and unknown to Ollama and vLLM, so every request failed without
  // naming the cause. The forecast seeder requires all three the same way.
  if (provider === 'generic') {
    const apiUrl = process.env.LLM_API_URL;
    const apiKey = process.env.LLM_API_KEY;
    if (!apiUrl || !apiKey) return null;
    const model = overrides.model || process.env.LLM_MODEL;
    if (!model) {
      if (!warnedGenericModelMissing) {
        warnedGenericModelMissing = true;
        console.warn('[llm:generic] LLM_API_URL is set but LLM_MODEL is empty; skipping the generic provider until LLM_MODEL names the model to call');
      }
      return null;
    }
    return {
      apiUrl,
      model,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    };
  }

  return null;
}

/**
 * Read AT MOST ~`cap` characters of a provider error body, then cancel the
 * stream — a large or slow error body must never delay the next-provider
 * fallback (#4966 review). The request's own AbortSignal still bounds a
 * pathological first-chunk stall.
 */
async function readBoundedErrorBody(resp: Response, cap: number): Promise<string> {
  const body = resp.body;
  if (!body) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let out = '';
  try {
    while (out.length < cap) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
  } catch { /* best-effort diagnostics only */ } finally {
    try { void reader.cancel().catch(() => {}); } catch { /* already closed */ }
  }
  return out.slice(0, cap);
}

export function stripThinkingTags(text: string): string {
  let s = text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\|thinking\|>[\s\S]*?<\|\/thinking\|>/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    .replace(/<reflection>[\s\S]*?<\/reflection>/gi, '')
    .replace(/<\|begin_of_thought\|>[\s\S]*?<\|end_of_thought\|>/gi, '')
    .trim();

  // Strip unterminated opening tags (no closing tag present)
  s = s
    .replace(/<think>[\s\S]*/gi, '')
    .replace(/<\|thinking\|>[\s\S]*/gi, '')
    .replace(/<reasoning>[\s\S]*/gi, '')
    .replace(/<reflection>[\s\S]*/gi, '')
    .replace(/<\|begin_of_thought\|>[\s\S]*/gi, '')
    .trim();

  return s;
}


// A fixed OpenRouter free model absorbs paid-model outages. Each
// model is its own validated attempt, so malformed JSON or empty content can
// advance the chain; OpenRouter's random `openrouter/free` router cannot.
// Ollama stays first so self-hosted deployments are untouched.
const PROVIDER_SET = new Set<string>([...PROVIDER_CHAIN, ...OPT_IN_PROVIDERS]);
const OPENROUTER_FREE_ATTEMPT_TIMEOUT_MS = 8_000;
const INDEPENDENT_FALLBACK_RESERVE_MS = 5_000;

function isOpenRouterProvider(provider: string): boolean {
  return provider === 'openrouter'
    || provider === 'openrouter-free-backup';
}

export interface LlmCallOptions {
  messages: Array<{ role: string; content: string }>;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  provider?: string;
  // Optional overrides. When omitted, the historic provider chain and default
  // provider models remain unchanged for all existing callers.
  providerOrder?: string[];
  modelOverrides?: Partial<Record<LlmProviderName, string>>;
  stripThinkingTags?: boolean;
  validate?: (content: string) => boolean;
  /** Optional text to append to the system message (index 0). Appended as \n\n---\n\n<systemAppend>. No-op if no system message at index 0. */
  systemAppend?: string;
  /** Caller surface tag for llm_call usage telemetry (e.g. 'classify-event'). */
  stage?: string;
  /** Let reasoning-capable OpenRouter models reason. Set by the reasoning profile; utility calls stay reasoning-off. */
  enableReasoning?: boolean;
  /**
   * Treat provider-reported token-limit completions as failed attempts and
   * continue the configured provider chain. Defaults off so existing callers
   * retain the historic first-non-empty-completion behavior.
   */
  retryOnLengthLimit?: boolean;
  /** Customer AI routing restriction; see LlmRoutingPolicy. Null/undefined = unrestricted. */
  routingPolicy?: LlmRoutingPolicy | null;
  /** Optional caller abort signal (e.g. req.signal); stops provider fetches on client disconnect. */
  signal?: AbortSignal;
  /** Called once a provider accepts a completion request with HTTP success (billable work started). */
  onProviderAccepted?: () => void;
  /**
   * Wall-clock an OpenRouter attempt leaves for a later provider on another
   * origin. Defaults to INDEPENDENT_FALLBACK_RESERVE_MS; a profile whose
   * fallback needs longer to answer raises it.
   */
  independentFallbackReserveMs?: number;
}

export interface LlmCallResult {
  content: string;
  model: string;
  provider: string;
  tokens: number;
  /** Provider-reported completion status; null when the provider omits it. */
  finishReason: string | null;
}

const TOKEN_LIMIT_FINISH_REASONS = new Set([
  'length',
  'max_tokens',
  'max_output_tokens',
]);

const KNOWN_NON_LIMIT_FINISH_REASONS = new Set([
  'stop',
  'end_turn',
  'tool_calls',
  'function_call',
  'content_filter',
  'safety',
  'recitation',
  'blocklist',
  'prohibited_content',
  'spii',
  'malformed_function_call',
  'image_safety',
  'refusal',
]);

function normalizeFinishReason(finishReason: string | null): string | null {
  if (typeof finishReason !== 'string') return null;
  const normalized = finishReason.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return normalized || null;
}

// Finish reasons that mean the model ended its answer on its own terms.
const NORMAL_FINISH_REASONS = new Set([
  'stop',
  'end_turn',
  'stop_sequence',
  'tool_calls',
  'function_call',
]);

// A provider safety filter or model refusal cut the answer; the text sent so
// far is not a finished answer (OpenRouter relays Gemini SAFETY as content_filter).
const REFUSAL_FINISH_REASONS = new Set([
  'content_filter',
  'safety',
  'recitation',
  'blocklist',
  'prohibited_content',
  'spii',
  'image_safety',
  'refusal',
]);

type StreamTermination = 'complete' | 'length' | 'refusal' | 'truncated';

function classifyOpenAiStreamTermination(
  providerDone: boolean,
  finishReason: string | null,
): StreamTermination {
  if (finishReason !== null) {
    if (TOKEN_LIMIT_FINISH_REASONS.has(finishReason)) return 'length';
    if (REFUSAL_FINISH_REASONS.has(finishReason)) return 'refusal';
    return NORMAL_FINISH_REASONS.has(finishReason) ? 'complete' : 'truncated';
  }
  return providerDone ? 'complete' : 'truncated';
}

// Exported for callers that fetch a provider directly instead of through
// callLlm (summarize-article's unrestricted path).
export function isLengthLimitedCompletion(
  finishReason: string | null,
  completionTokens: number,
  maxTokens: number,
): boolean {
  const normalized = normalizeFinishReason(finishReason);
  if (normalized && TOKEN_LIMIT_FINISH_REASONS.has(normalized)) return true;
  if (completionTokens < maxTokens) return false;
  return normalized === null || !KNOWN_NON_LIMIT_FINISH_REASONS.has(normalized);
}

function uniqueKnownProviders(providers: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const provider of providers) {
    if (!PROVIDER_SET.has(provider) || seen.has(provider)) continue;
    seen.add(provider);
    out.push(provider);
  }
  return out;
}

export function resolveProviderChain(opts: {
  forcedProvider?: string;
  providerOrder?: string[];
  routingPolicy?: LlmRoutingPolicy | null;
}): string[] {
  if (opts.routingPolicy) {
    // Fail closed: never widen to the default chain.
    const allowed = uniqueKnownProviders(opts.routingPolicy.allowedProviders);
    if (opts.forcedProvider && allowed.includes(opts.forcedProvider)) return [opts.forcedProvider];
    return allowed;
  }
  if (opts.forcedProvider) return [opts.forcedProvider];
  if (!Array.isArray(opts.providerOrder) || opts.providerOrder.length === 0) {
    return [...PROVIDER_CHAIN];
  }

  const providers = uniqueKnownProviders(opts.providerOrder);
  return providers.length > 0 ? providers : [...PROVIDER_CHAIN];
}

// The reasoning profile carries text users type (chat-analyst, deduct-situation).
// NVIDIA logs prompts sent to the free backup model and its trial terms cover
// evaluation use (#8570), so these fallbacks skip it. An operator who names it in
// LLM_REASONING_PROVIDER, or in a customer's routing policy, still gets it.
const USER_TEXT_EXCLUDED_PROVIDERS: readonly LlmProviderName[] = ['openrouter-free-backup'];

// An OpenRouter 402 (account out of credit) fails every OpenRouter model at
// once, and user text skips the free model, so user text falls back to the direct Anthropic API right after the primary (#12181).
// Haiku answers a deduct-situation prompt in ~8.5s p50, ~12s p95: the same
// ~3k-character answer as DeepSeek, at ~1.9x the tokens. The completion path
// therefore leaves it 10s, capping the paid leg at 12s of deduct's 22s (3 of
// 186 paid answers took longer). The stream has no wall-clock deadline, so it
// can afford Sonnet.
const USER_TEXT_FALLBACK_PROVIDER = 'anthropic' satisfies LlmProviderName;
const USER_TEXT_FALLBACK_MODEL = 'claude-haiku-5-5';
const USER_TEXT_STREAM_FALLBACK_MODEL = 'claude-sonnet-5-5';
const USER_TEXT_FALLBACK_RESERVE_MS = 10_000;

function fallbackProviders(provider: LlmProviderName, excluded: readonly LlmProviderName[] = []): LlmProviderName[] {
  return PROVIDER_CHAIN.filter((p) => p !== provider && !excluded.includes(p));
}

function userTextProviderOrder(provider: LlmProviderName): LlmProviderName[] {
  const rest = fallbackProviders(provider, USER_TEXT_EXCLUDED_PROVIDERS);
  return provider === USER_TEXT_FALLBACK_PROVIDER ? [provider, ...rest] : [provider, USER_TEXT_FALLBACK_PROVIDER, ...rest];
}

function resolveProfileProvider(providerEnv: string, defaultProvider: LlmProviderName): LlmProviderName {
  const envProvider = process.env[providerEnv];
  if (envProvider && PROVIDER_SET.has(envProvider)) return envProvider as LlmProviderName;
  if (envProvider) console.warn(`[llm] ${providerEnv}="${envProvider}" is not a known provider; falling back to "${defaultProvider}"`);
  return defaultProvider;
}

/** Model overrides for a profile: the operator's model for the primary, plus the user-text fallback model. */
function profileModelOverrides(
  provider: LlmProviderName,
  model: string | undefined,
  fallbackModel: string | undefined,
): Partial<Record<LlmProviderName, string>> | undefined {
  const overrides: Partial<Record<LlmProviderName, string>> = {};
  if (fallbackModel && provider !== USER_TEXT_FALLBACK_PROVIDER) overrides[USER_TEXT_FALLBACK_PROVIDER] = fallbackModel;
  if (model) overrides[provider] = model;
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

function callLlmProfile(
  opts: Omit<LlmCallOptions, 'providerOrder' | 'modelOverrides'>,
  providerEnv: string,
  modelEnv: string,
  defaultProvider: LlmProviderName,
  userText = false,
): Promise<LlmCallResult | null> {
  const provider = resolveProfileProvider(providerEnv, defaultProvider);
  const withFallback = userText && !opts.routingPolicy;
  return callLlm({
    ...(withFallback && getAnthropicApiKey() ? { independentFallbackReserveMs: USER_TEXT_FALLBACK_RESERVE_MS } : {}),
    ...opts,
    providerOrder: userText ? userTextProviderOrder(provider) : [provider, ...fallbackProviders(provider)],
    modelOverrides: profileModelOverrides(provider, process.env[modelEnv], withFallback ? USER_TEXT_FALLBACK_MODEL : undefined),
  });
}

/** Cheap/fast model for extraction and parsing tasks. Configurable via LLM_TOOL_PROVIDER / LLM_TOOL_MODEL. */
export const callLlmTool = (opts: Omit<LlmCallOptions, 'providerOrder' | 'modelOverrides'>) =>
  callLlmProfile(opts, 'LLM_TOOL_PROVIDER', 'LLM_TOOL_MODEL', 'openrouter');

/**
 * Powerful model for synthesis and reasoning tasks. Configurable via
 * LLM_REASONING_PROVIDER / LLM_REASONING_MODEL. Reasoning is ON by default,
 * but a caller may pass `enableReasoning: false` to use the same
 * high-quality model with reasoning DISABLED — required for short-output
 * stages (a 2–3 sentence brief blurb) where an actual reasoning model
 * (e.g. deepseek-v4-pro) would otherwise spend its whole small max_tokens
 * budget on hidden reasoning tokens and return empty content (#4983).
 */
export const callLlmReasoning = (opts: Omit<LlmCallOptions, 'providerOrder' | 'modelOverrides'>) =>
  callLlmProfile({ enableReasoning: true, ...opts }, 'LLM_REASONING_PROVIDER', 'LLM_REASONING_MODEL', 'openrouter', true);

// enableReasoning defaults to ON here (the stream is the reasoning profile);
// a caller with a small max_tokens budget opts out, as callLlmReasoning
// callers do (#4983, #9195): a hybrid-reasoning model otherwise spends the
// whole budget on hidden reasoning and streams nothing.
export type LlmStreamOptions = Omit<LlmCallOptions, 'stripThinkingTags' | 'validate' | 'providerOrder' | 'modelOverrides' | 'provider' | 'retryOnLengthLimit'> & {
  /** When fired, aborts the active provider fetch and stops the stream. */
  signal?: AbortSignal;
  /**
   * Called when a provider answers a completion request with HTTP success,
   * i.e. it has taken on billable work even if no answer content follows.
   */
  onProviderAccepted?: () => void;
};

/**
 * Streaming variant of callLlmReasoning.
 * Returns a ReadableStream that emits SSE lines:
 *   data: {"delta":"..."}  — one per content chunk
 *   data: {"done":true}    — terminal event
 * Returns null if no provider is available.
 */
export function callLlmReasoningStream(opts: LlmStreamOptions): ReadableStream<Uint8Array> {
  const provider = resolveProfileProvider('LLM_REASONING_PROVIDER', 'openrouter');
  const providerOrder = opts.routingPolicy
    ? resolveProviderChain({ routingPolicy: opts.routingPolicy })
    : userTextProviderOrder(provider);
  const modelOverrides = opts.routingPolicy
    ? undefined
    : profileModelOverrides(provider, process.env.LLM_REASONING_MODEL, USER_TEXT_STREAM_FALLBACK_MODEL);

  const {
    messages: rawMessages,
    temperature = 0.3,
    maxTokens = 600,
    timeoutMs = 90_000,
    systemAppend,
    signal: clientSignal,
    onProviderAccepted,
    enableReasoning = true,
  } = opts;

  let messages = rawMessages;
  const firstMsg = messages[0];
  if (systemAppend && firstMsg?.role === 'system') {
    const sanitized = sanitizeForPrompt(systemAppend);
    if (sanitized) {
      messages = [
        { role: 'system', content: `${firstMsg.content}\n\n---\n\n${sanitized}` },
        ...messages.slice(1),
      ];
    }
  }

  const enc = new TextEncoder();
  let activeController: AbortController | null = null;
  let streamClosed = false;
  const stage = opts.stage || 'unknown';
  const inputChars = promptChars(messages);
  const events: LlmCallEvent[] = [];
  let attemptIndex = 0;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let deltaCount = 0;
      const emit = (obj: Record<string, unknown>) => {
        if (streamClosed) return;
        if (stage === 'chat-analyst') {
          if (typeof obj.delta === 'string') deltaCount++;
          if (obj.done === true) obj.deltaCount = deltaCount;
        }
        controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
      };
      const closeStream = () => {
        if (streamClosed) return;
        streamClosed = true;
        controller.close();
      };
      // Flush AFTER the stream is closed so telemetry latency never delays
      // the client's terminal event. Token counts are unavailable on the SSE
      // path — prompt_chars + duration still attribute the spend surface.
      const closeAndFlush = async () => {
        closeStream();
        await flushLlmEvents(events);
      };

      for (const providerName of providerOrder) {
        if (streamClosed) break;

        const creds = getProviderCredentials(providerName, {
          model: modelOverrides?.[providerName as LlmProviderName],
          // Streaming variant of callLlmReasoning — the reasoning profile opts in
          // unless the caller's budget cannot carry hidden reasoning.
          enableReasoning,
        });
        if (!creds) continue;

        // Model gate first: it is synchronous, so a quarantined model costs
        // neither a completion request nor an origin probe.
        if (!isModelUsable(creds.apiUrl, creds.model)) {
          console.warn(`[llm-stream:${providerName}] Model ${creds.model} quarantined, skipping`);
          continue;
        }

        if (!(await isProviderAvailable(creds.apiUrl))) {
          console.warn(`[llm-stream:${providerName}] Offline, skipping`);
          continue;
        }

        // Per-fetch abort controller merges client signal + per-request timeout
        activeController = new AbortController();
        const timeoutId = setTimeout(() => activeController?.abort(), timeoutMs);
        if (clientSignal?.aborted) { clearTimeout(timeoutId); break; }
        const onClientAbort = () => activeController?.abort();
        clientSignal?.addEventListener('abort', onClientAbort, { once: true });
        const cleanupAttempt = () => {
          clearTimeout(timeoutId);
          clientSignal?.removeEventListener('abort', onClientAbort);
        };
        const isClientAborted = () => streamClosed || Boolean(clientSignal?.aborted);

        const t0 = Date.now();
        const fallbackIndex = attemptIndex;
        attemptIndex += 1;
        const record = (ok: boolean, reason = '') => {
          events.push(buildLlmCallEvent({
            provider: providerName,
            model: creds.model,
            stage,
            ok,
            durationMs: Date.now() - t0,
            promptChars: inputChars,
            maxTokens,
            fallbackIndex,
            reason,
          }));
        };

        let hasContent = false;
        let finishReason: string | null = null;
        try {
          if (providerName === 'anthropic') {
            for await (const delta of anthropicStream({
              apiKey: getAnthropicApiKey() ?? '',
              model: creds.model,
              messages,
              maxTokens,
              effort: 'medium',
              signal: activeController.signal,
              onAccepted: () => {
                recordModelSuccess(creds.apiUrl, creds.model);
                onProviderAccepted?.();
              },
            })) {
              if (isClientAborted()) break;
              hasContent = true;
              emit({ delta });
            }
            cleanupAttempt();
            if (isClientAborted()) {
              await closeAndFlush();
              return;
            }
            if (hasContent) {
              record(true);
              emit({ done: true });
              await closeAndFlush();
              return;
            }
            record(false, 'empty');
            continue;
          }

          const resp = await fetch(creds.apiUrl, {
            method: 'POST',
            headers: { ...creds.headers, 'User-Agent': CHROME_UA },
            body: JSON.stringify({
              ...creds.extraBody,
              model: creds.model,
              messages,
              temperature,
              max_tokens: maxTokens,
              stream: true,
            }),
            signal: activeController.signal,
          });
          // Timeout stays active — it must bound the streaming body read, not just the connection

          if (resp.ok) {
            // HTTP success proves the provider accepted this model even if the
            // application later rejects, strips, or cannot read the payload.
            recordModelSuccess(creds.apiUrl, creds.model);
            onProviderAccepted?.();
          }

          if (!resp.ok || !resp.body) {
            const errBody = await readBoundedErrorBody(resp, 300).catch(() => '');
            cleanupAttempt();
            console.warn(`[llm-stream:${providerName}] HTTP ${resp.status} model=${creds.model} body=${errBody}`);
            // The body already told us whether the MODEL was rejected; feeding
            // it back is what stops the next request re-sending the prompt.
            recordModelFailure(creds.apiUrl, creds.model, resp.status, errBody);
            record(false, `http_${resp.status}`);
            continue;
          }

          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          let providerDone = false;

          const parseLine = (line: string): { delta?: string } => {
            if (!line.startsWith('data:')) return {};
            const payload = line.slice(5).trim();
            if (!payload) return {};
            if (payload === '[DONE]') { providerDone = true; return {}; }
            try {
              const chunk = JSON.parse(payload) as {
                error?: unknown;
                choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
              };
              if (chunk.error != null) {
                finishReason = 'error';
                providerDone = true;
                return {};
              }
              const chunkFinishReason = normalizeFinishReason(chunk.choices?.[0]?.finish_reason ?? null);
              if (chunkFinishReason) finishReason = chunkFinishReason;
              const delta = chunk.choices?.[0]?.delta?.content;
              if (delta != null && typeof delta !== 'string') throw new Error('Invalid content delta');
              return delta ? { delta } : {};
            } catch {
              // Never splice the two sides of a damaged frame into one answer.
              finishReason = 'error';
              providerDone = true;
            }
            return {};
          };

          while (!isClientAborted() && !providerDone) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop() ?? '';
            for (const line of lines) {
              const { delta } = parseLine(line);
              if (delta) {
                hasContent = true;
                emit({ delta });
              }
              if (providerDone) break;
            }
          }
          let eofDelta: string | undefined;
          // A terminal frame or client disconnect can arrive while the provider still holds the connection open.
          if (providerDone || isClientAborted()) void reader.cancel().catch(() => {});
          if (!isClientAborted() && !providerDone) {
            buf += decoder.decode();
            if (buf) eofDelta = parseLine(buf).delta;
          }
          cleanupAttempt();

          if (isClientAborted()) {
            await closeAndFlush();
            return;
          }

          const termination = classifyOpenAiStreamTermination(providerDone, finishReason);
          if (eofDelta && (hasContent || termination === 'complete')) {
            hasContent = true;
            emit({ delta: eofDelta });
          }
          if (hasContent) {
            if (termination === 'complete') {
              record(true);
              emit({ done: true });
            } else {
              record(false, termination);
            }
            await closeAndFlush();
            return;
          }
          record(false, termination === 'complete' ? 'empty' : termination);
        } catch (err) {
          // sentry-coverage-ok: provider failures are expected fallback signals;
          // record() emits the bounded per-attempt telemetry before the chain continues.
          cleanupAttempt();
          if (isClientAborted()) {
            await closeAndFlush();
            return;
          }
          if (hasContent) {
            const isLength = err instanceof AnthropicIncompleteError
              || (finishReason !== null && TOKEN_LIMIT_FINISH_REASONS.has(finishReason));
            record(false, isLength ? 'length' : 'truncated');
            await closeAndFlush();
            return;
          }
          console.warn(`[llm-stream:${providerName}] ${(err as Error).message}`);
          const name = (err as Error).name;
          const apiError = providerName === 'anthropic' ? getAnthropicErrorStatus(err) : null;
          if (apiError) {
            recordModelFailure(creds.apiUrl, creds.model, apiError.status, apiError.body);
            record(false, `http_${apiError.status}`);
          } else if (err instanceof AnthropicRefusalError) {
            record(false, 'refusal');
          } else if (err instanceof AnthropicIncompleteError) {
            record(false, 'length');
          } else if (err instanceof AnthropicTruncatedError) {
            record(false, 'truncated');
          } else {
            record(false, name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'fetch_error');
          }
        }
      }

      if (!streamClosed) {
        emit({ error: 'llm_unavailable' });
      }
      await closeAndFlush();
    },
    cancel() {
      // Client disconnected — abort the active provider fetch immediately
      streamClosed = true;
      activeController?.abort();
    },
  });
}

/** A fallback whose model is quarantined or whose origin last probed offline will be skipped. */
function fallbackStillEligible(creds: { apiUrl: string; model: string }): boolean {
  return isModelUsable(creds.apiUrl, creds.model) && !isProviderKnownOffline(creds.apiUrl);
}

export async function callLlm(opts: LlmCallOptions): Promise<LlmCallResult | null> {
  const {
    messages: rawMessages,
    temperature = 0.3,
    maxTokens = 1500,
    timeoutMs = 25_000,
    provider: requestedProvider,
    providerOrder,
    modelOverrides,
    stripThinkingTags: shouldStrip = true,
    validate,
    systemAppend,
    enableReasoning = false,
    retryOnLengthLimit = false,
    signal: clientSignal,
    onProviderAccepted,
    independentFallbackReserveMs = INDEPENDENT_FALLBACK_RESERVE_MS,
  } = opts;

  let messages = rawMessages;
  const firstMsg = messages[0];
  if (systemAppend && firstMsg && firstMsg.role === 'system') {
    const sanitized = sanitizeForPrompt(systemAppend);
    if (sanitized) {
      messages = [
        { role: 'system', content: `${firstMsg.content}\n\n---\n\n${sanitized}` },
        ...messages.slice(1),
      ];
    }
  }

  const providers = resolveProviderChain({ forcedProvider: requestedProvider, providerOrder, routingPolicy: opts.routingPolicy });
  // A forced provider means "this one, no fallback" only when it actually is
  // the chain; a routing policy that ignored it keeps its own fallback order.
  const forcedProvider = requestedProvider && providers.length === 1 && providers[0] === requestedProvider
    ? requestedProvider
    : undefined;
  const stage = opts.stage || 'unknown';
  const inputChars = promptChars(messages);
  const events: LlmCallEvent[] = [];
  let attemptIndex = 0;
  const deadlineAt = Date.now() + Math.max(1, timeoutMs);
  let skipRemainingOpenRouter = false;

  try {
    for (let providerIndex = 0; providerIndex < providers.length; providerIndex += 1) {
      if (clientSignal?.aborted) return null;
      const providerName = providers[providerIndex]!;
      if (skipRemainingOpenRouter && isOpenRouterProvider(providerName)) continue;

      const creds = getProviderCredentials(providerName, {
        model: modelOverrides?.[providerName as LlmProviderName],
        enableReasoning,
      });
      if (!creds) {
        if (forcedProvider) return null;
        continue;
      }

      // Model gate: skip a model the provider has already rejected. Runs before
      // the reachability probe because it is synchronous and network-free.
      if (!isModelUsable(creds.apiUrl, creds.model)) {
        console.warn(`[llm:${providerName}] Model ${creds.model} quarantined, skipping`);
        if (forcedProvider) return null;
        continue;
      }

      // Health gate: skip provider if endpoint is unreachable
      if (!(await isProviderAvailable(creds.apiUrl))) {
        console.warn(`[llm:${providerName}] Offline, skipping`);
        if (forcedProvider) return null;
        continue;
      }

      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) break;

      // Keep one independent provider reachable inside the caller's wall-clock
      // budget. The fixed free model shares OpenRouter's control plane, so a
      // stalled OpenRouter completion must not consume the next origin's reserve.
      // A fallback whose model is quarantined or whose origin last probed
      // offline will be skipped, so it earns no reserve.
      const independentFallback = isOpenRouterProvider(providerName)
        ? providers.slice(providerIndex + 1)
          .map((laterProvider) => getProviderCredentials(laterProvider, {
            model: modelOverrides?.[laterProvider as LlmProviderName],
            enableReasoning,
          }))
          .find((laterCreds) => laterCreds !== null
            && new URL(laterCreds.apiUrl).origin !== new URL(creds.apiUrl).origin
            && fallbackStillEligible(laterCreds))
        : undefined;
      // Probe the fallback's origin now, while this attempt runs, so a cold
      // probe (up to 2s) is not paid out of the reserve after a timeout.
      if (independentFallback) void isProviderAvailable(independentFallback.apiUrl);
      // The reserve is at most half the caller's budget. Under a 2.5 s
      // budget the full reserve left this attempt 1 ms; once the remaining
      // budget drops to or below the reserve, skip remaining OpenRouter
      // entries so the independent fallback keeps its full slice.
      const reservedMs = independentFallback
        ? Math.min(independentFallbackReserveMs, Math.floor(timeoutMs / 2))
        : 0;
      const availableAttemptMs = remainingMs - reservedMs;
      if (availableAttemptMs <= 0) continue;

      const modelAttemptMs = getLlmAttemptTimeoutMs(creds.model, timeoutMs);
      const freeAttemptCapMs = providerName === 'openrouter-free-backup'
        ? OPENROUTER_FREE_ATTEMPT_TIMEOUT_MS
        : modelAttemptMs;
      const attemptTimeoutMs = Math.max(1, Math.min(
        modelAttemptMs,
        freeAttemptCapMs,
        availableAttemptMs,
      ));

      // Skipped providers (no creds / offline) never sent the prompt, so
      // only real attempts get an event and advance the fallback index.
      const t0 = Date.now();
      const fallbackIndex = attemptIndex;
      attemptIndex += 1;
      const record = (ok: boolean, extra: { reason?: string; tokensTotal?: number; tokensPrompt?: number; tokensCompletion?: number } = {}) => {
        events.push(buildLlmCallEvent({
          provider: providerName,
          model: creds.model,
          stage,
          ok,
          durationMs: Date.now() - t0,
          promptChars: inputChars,
          maxTokens,
          fallbackIndex,
          ...extra,
        }));
      };

      try {
        let completion: { rawContent: string; finishReason: string | null; tokensExtra: { tokensTotal: number; tokensPrompt: number; tokensCompletion: number } };
        if (providerName === 'anthropic') {
          const result = await anthropicComplete({
            apiKey: getAnthropicApiKey() ?? '',
            model: creds.model,
            messages,
            maxTokens,
            effort: enableReasoning ? 'medium' : 'low',
            timeoutMs: attemptTimeoutMs,
            signal: clientSignal,
            onAccepted: () => {
              recordModelSuccess(creds.apiUrl, creds.model);
              onProviderAccepted?.();
            },
          });
          completion = {
            rawContent: result.content,
            finishReason: result.finishReason,
            tokensExtra: {
              tokensTotal: result.promptTokens + result.completionTokens,
              tokensPrompt: result.promptTokens,
              tokensCompletion: result.completionTokens,
            },
          };
        } else {
          const resp = await fetch(creds.apiUrl, {
            method: 'POST',
            headers: { ...creds.headers, 'User-Agent': CHROME_UA },
            body: JSON.stringify({
              ...creds.extraBody,
              model: creds.model,
              messages,
              temperature,
              max_tokens: maxTokens,
            }),
            // #5246: DeepSeek V4 Flash is bimodal — healthy calls finish near 2s,
            // while stalled calls hang to the old 25s clamp. Cut only this model's
            // dead tail so the existing provider chain can reach its fallback.
            signal: clientSignal
              ? anyAbortSignal([AbortSignal.timeout(attemptTimeoutMs), clientSignal])
              : AbortSignal.timeout(attemptTimeoutMs),
          });

          if (!resp.ok) {
            // Log a bounded body slice (like the stream path already does) —
            // region-403s and provider errors are undiagnosable from the
            // status code alone (#4944 U7). Bounded READ, not just bounded
            // log: never consume a huge/slow error body before falling back.
            const errBody = await readBoundedErrorBody(resp, 300).catch(() => '');
            console.warn(`[llm:${providerName}] HTTP ${resp.status} model=${creds.model} body=${errBody}`);
            // The body already told us whether the MODEL was rejected; feeding it
            // back is what stops the next request re-sending the prompt.
            recordModelFailure(creds.apiUrl, creds.model, resp.status, errBody);
            record(false, { reason: `http_${resp.status}` });
            if (forcedProvider) return null;
            continue;
          }

          // Provider acceptance is the model-health signal. Output validation,
          // token limits, and content policy are separate application concerns.
          recordModelSuccess(creds.apiUrl, creds.model);
          onProviderAccepted?.();

          const data = (await resp.json()) as {
            choices?: Array<{ message?: { content?: string }; finish_reason?: string | null }>;
            usage?: { total_tokens?: number; prompt_tokens?: number; completion_tokens?: number };
          };
          const tokensExtra = {
            tokensTotal: data.usage?.total_tokens ?? 0,
            tokensPrompt: data.usage?.prompt_tokens ?? 0,
            tokensCompletion: data.usage?.completion_tokens ?? 0,
          };

          const finishReason = typeof data.choices?.[0]?.finish_reason === 'string'
            ? data.choices[0].finish_reason
            : null;
          completion = {
            rawContent: data.choices?.[0]?.message?.content?.trim() || '',
            finishReason,
            tokensExtra,
          };
        }
        const { finishReason, tokensExtra } = completion;
        const tokens = tokensExtra.tokensTotal;
        if (retryOnLengthLimit && isLengthLimitedCompletion(
          finishReason,
          tokensExtra.tokensCompletion,
          maxTokens,
        )) {
          console.warn(`[llm:${providerName}] Token-limited completion, trying next`);
          record(false, { ...tokensExtra, reason: 'length' });
          if (forcedProvider) return null;
          continue;
        }

        let content = completion.rawContent;
        if (!content) {
          record(false, { ...tokensExtra, reason: completion.finishReason === 'refusal' ? 'refusal' : 'empty' });
          if (forcedProvider) return null;
          continue;
        }

        if (shouldStrip) {
          content = stripThinkingTags(content);
          if (!content) {
            record(false, { ...tokensExtra, reason: 'stripped_empty' });
            if (forcedProvider) return null;
            continue;
          }
        }

        // Strip markdown code fences (e.g. ```json ... ```) that some models add
        content = content.replace(/^```(?:\w+)?\s*/m, '').replace(/\s*```\s*$/m, '').trim();

        if (validate && !validate(content)) {
          console.warn(`[llm:${providerName}] validate() rejected response, trying next`);
          record(false, { ...tokensExtra, reason: 'validate_reject' });
          if (forcedProvider) return null;
          continue;
        }

        record(true, tokensExtra);
        return { content, model: creds.model, provider: providerName, tokens, finishReason };
      } catch (err) {
        // sentry-coverage-ok: provider failures are expected fallback signals;
        // record() emits the bounded per-attempt telemetry before the chain continues.
        const name = (err as Error).name;
        console.warn(`[llm:${providerName}] ${(err as Error).message}`);
        const timedOut = name === 'TimeoutError' || name === 'AbortError' || name === 'APIConnectionTimeoutError';
        const apiError = providerName === 'anthropic' ? getAnthropicErrorStatus(err) : null;
        if (apiError) {
          recordModelFailure(creds.apiUrl, creds.model, apiError.status, apiError.body);
          record(false, { reason: `http_${apiError.status}` });
        } else {
          record(false, { reason: timedOut ? 'timeout' : 'fetch_error' });
        }
        // Re-check: the early probe may have found the fallback offline while
        // this attempt ran, and then the free OpenRouter model must still run.
        if (timedOut && independentFallback && fallbackStillEligible(independentFallback)) {
          skipRemainingOpenRouter = true;
        }
        if (forcedProvider) return null;
      }
    }

    return null;
  } finally {
    await flushLlmEvents(events);
  }
}
