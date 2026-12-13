/**
 * Per-host tool and commerce policy.
 *
 * ChatGPT's app guidelines allow a paid product: a user may sign in to a paid
 * account, and an app may say a feature is not on the current plan and link a
 * page that describes the plans. They forbid starting a checkout, linking to
 * one, and promoting an upgrade
 * (https://developers.openai.com/apps-sdk/app-submission-guidelines,
 * "Commerce and monetization").
 *
 * So for ChatGPT the server hides `start_upgrade` (it returns a checkout link),
 * drops the checkout hint from denials and rewrites their copy to state the
 * plan fact. Plan gating and limits stay the same.
 *
 * Claude also excludes checkout, because creating a checkout records Terms
 * acceptance without a separate user approval. Every Claude client gets this
 * policy on the standard URL, recognized by its user agent (`Claude-User`
 * through Anthropic's proxy, `claude-code/<version>` direct), client name,
 * origin or session, so the Claude Directory listing and plugin can share
 * https://worldmonitor.app/mcp. `/mcp/claude` keeps working for connections
 * made before.
 *
 * OpenAI's review on 2026-11-13 still rejected the app for facilitating
 * commerce in digital services, so ChatGPT also loses the plans page link
 * (`upgradeUrl`), the API-plan billing wording in tool descriptions and
 * schemas, and the call-weight metadata (chatgpt-copy.ts).
 */

import { classifyAgentClient } from '../../shared/agent-client-source';
import { MCP_CLAUDE_DIRECTORY_PATH } from '../../shared/mcp-host-policy';
import type { McpAuthContext } from './types';
import { START_UPGRADE_TOOL } from './checkout';
import {
  API_PLAN_REQUIRED_INFORM_ONLY_NEXT_STEP,
  API_PLAN_REQUIRED_MESSAGE,
  informOnlyMessageForDenial,
  informOnlyNextStep,
  type McpDenialReason,
} from './upgrade';

/**
 * ChatGPT sends `openai-mcp/<version>` on every MCP request, plain or followed
 * by ` (ChatGPT)`. The same product token followed by ` (Codex)` (the Codex
 * CLI) or ` (Responses API)` (a developer's MCP tool on OpenAI's API) is not a
 * ChatGPT app surface, so it keeps the default.
 * Observed in wm_api_usage over 2026-07-01..2026-11-13.
 */
export function isChatGptHost(req: Request): boolean {
  const userAgent = req.headers.get('User-Agent') ?? '';
  return /^openai-mcp\//i.test(userAgent) && !/\((?:codex|responses api)\)/i.test(userAgent);
}

/**
 * The Codex CLI sends `codex-mcp-client/<version>` or `openai-mcp/<version> (Codex)`.
 * Neither opens a sign-in window on its own: the user runs
 * `codex mcp login worldmonitor`.
 */
export function isCodexClient(req: Request): boolean {
  const userAgent = req.headers.get('User-Agent') ?? '';
  return /codex-mcp-client\//i.test(userAgent) || /\(codex\)/i.test(userAgent);
}

/**
 * Claude Code sends `claude-code/<version> (...)`. Since the connect-time
 * challenge it shows the server as needing auth until the user runs `/mcp`
 * and chooses Authenticate.
 */
export function isClaudeCodeClient(req: Request): boolean {
  const userAgent = req.headers.get('User-Agent') ?? '';
  return /^claude-code\//i.test(userAgent);
}

/**
 * The sign-in step for clients that do not start OAuth by themselves after the
 * anonymous 401. `null` for every other client: its generic `nextStep` stands.
 */
export function connectInstruction(req: Request): string | null {
  if (isCodexClient(req)) {
    return 'Run `codex mcp login worldmonitor` in a terminal, then restart Codex. A free World Monitor account works.';
  }
  if (isClaudeCodeClient(req)) {
    return 'In Claude Code run /mcp, select worldmonitor and choose Authenticate. A free World Monitor account works.';
  }
  return null;
}

/**
 * `_meta.ui.domain` is host-defined (ext-apps `McpUiResourceMeta.domain`).
 * ChatGPT's app submission requires the site origin in it. Claude reads it as
 * its own sandbox host, `<sha256(connector URL)[0:32]>.claudemcpcontent.com`,
 * and refuses to render a view whose value does not match
 * (https://claude.com/docs/connectors/building/mcp-apps/troubleshooting.md).
 * The field is optional, so every host except ChatGPT gets the views without it.
 *
 * Two more callers get it: Manufact Cloud's compatibility check and the
 * manufact.com leaderboard review. Both read the field to judge ChatGPT
 * submission readiness. The review connects twice: a session client named
 * `mcp-use-probe`, then a 2026-07-28 client under the mcp-use library's
 * default name, `mcp-use`, which does the view reads. They reach the server with a browser or
 * Bun user agent, so the only stable marker is the `clientInfo.name` that
 * 2026-07-28 clients put in every request's `params._meta`. The name is
 * client-asserted, which is safe here: the value is the public site origin, and
 * a client that claims it only gets a field that Claude's renderer would reject
 * for itself.
 *
 * A 2025 session-protocol client names itself only in `initialize`; its later
 * requests carry just the Mcp-Session-Id the server minted. The leaderboard
 * review connects that way. Such a session id gets a fixed prefix, so the
 * marker travels with the client's own header and needs no server state.
 */
/**
 * Manufact runs more than one client behind its checks ("Manufact Cloud",
 * "mcp-use-probe", "mcp-use"), and the one that reads the views has not stayed
 * on a name we could list ahead of time. Match the family instead: a name that
 * starts with "manufact" or "mcp-use", or a `websiteUrl` on one of its sites.
 */
const VIEW_DOMAIN_NAME_PATTERN = /^(manufact|mcp-use)/i;
const VIEW_DOMAIN_SITE_HOSTS: ReadonlySet<string> = new Set(['mcp-use.com', 'www.mcp-use.com', 'manufact.com', 'www.manufact.com']);
const CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo';
const VIEW_DOMAIN_SESSION_PREFIX = 'wmvd-';
const CLAUDE_SESSION_PREFIX = 'wmclaude-';

function siteHost(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** True for a `clientInfo` object that names itself as one of Manufact's clients. */
function isViewDomainClientInfo(info: unknown): boolean {
  if (!info || typeof info !== 'object') return false;
  const { name, websiteUrl } = info as { name?: unknown; websiteUrl?: unknown };
  if (typeof name === 'string' && VIEW_DOMAIN_NAME_PATTERN.test(name)) return true;
  const host = siteHost(websiteUrl);
  return host !== null && VIEW_DOMAIN_SITE_HOSTS.has(host);
}

/** Carry the legacy initialize identity across requests without server-side session state. */
export function mintSessionId(clientInfo: unknown, claude: boolean): string {
  const id = crypto.randomUUID();
  if (claude) return `${CLAUDE_SESSION_PREFIX}${id}`;
  return isViewDomainClientInfo(clientInfo) ? `${VIEW_DOMAIN_SESSION_PREFIX}${id}` : id;
}

/**
 * The `clientInfo.name` a request declares, for usage telemetry: the 2026-07-28
 * per-request `_meta` form, or `initialize`'s `params.clientInfo`. Bounded to a
 * short printable token (anything else is "other") so the Axiom dimension
 * cannot be minted at will; null when the request names no client.
 */
export function declaredClientName(body: unknown): string | null {
  const params = body && typeof body === 'object' ? (body as { params?: unknown }).params : undefined;
  if (!params || typeof params !== 'object') return null;
  const meta = (params as { _meta?: unknown })._meta;
  const info = (meta && typeof meta === 'object' ? (meta as Record<string, unknown>)[CLIENT_INFO_META_KEY] : undefined)
    ?? (params as { clientInfo?: unknown }).clientInfo;
  const name = info && typeof info === 'object' ? (info as { name?: unknown }).name : undefined;
  if (typeof name !== 'string' || name === '') return null;
  return /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(name) ? name : 'other';
}

function wantsViewDomain(req: Request, body: unknown): boolean {
  if (isChatGptHost(req)) return true;
  if (req.headers.get('Mcp-Session-Id')?.startsWith(VIEW_DOMAIN_SESSION_PREFIX)) return true;
  const params = body && typeof body === 'object' ? (body as { params?: unknown }).params : undefined;
  const meta = params && typeof params === 'object' ? (params as { _meta?: unknown })._meta : undefined;
  const info = meta && typeof meta === 'object' ? (meta as Record<string, unknown>)[CLIENT_INFO_META_KEY] : undefined;
  return isViewDomainClientInfo(info);
}

const VIEW_DOMAIN_METHODS: ReadonlySet<string> = new Set(['resources/list', 'resources/templates/list', 'resources/read']);

function dropViewDomain(meta: unknown): boolean {
  if (!meta || typeof meta !== 'object') return false;
  const ui = (meta as { ui?: unknown }).ui;
  if (!ui || typeof ui !== 'object' || !('domain' in ui)) return false;
  delete (ui as { domain?: unknown }).domain;
  return true;
}

function dropViewDomains(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const result = (message as { result?: unknown }).result;
  if (!result || typeof result !== 'object') return false;
  let changed = false;
  for (const key of ['resources', 'resourceTemplates', 'contents'] as const) {
    const entries = (result as Record<string, unknown>)[key];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (entry && typeof entry === 'object' && dropViewDomain((entry as { _meta?: unknown })._meta)) changed = true;
    }
  }
  return changed;
}

/** Remove `_meta.ui.domain` from a view listing or read for every host except ChatGPT and Manufact Cloud. */
export async function applyViewDomainPolicy(req: Request, method: string, res: Response, rpcRequest?: unknown): Promise<Response> {
  if (!VIEW_DOMAIN_METHODS.has(method) || wantsViewDomain(req, rpcRequest)) return res;
  if (res.status !== 200 || res.body === null) return res;
  if (!/application\/json/i.test(res.headers.get('Content-Type') ?? '')) return res;
  const text = await res.clone().text();
  if (!text.includes('"domain"')) return res;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return res;
  }
  const changed = Array.isArray(parsed) ? parsed.map(dropViewDomains).some(Boolean) : dropViewDomains(parsed);
  if (!changed) return res;

  const body = JSON.stringify(parsed);
  const headers = new Headers(res.headers);
  if (headers.has('Content-Length')) headers.set('Content-Length', String(new TextEncoder().encode(body).byteLength));
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * Tools a ChatGPT request never sees or reaches: the checkout tool, and the
 * tools whose output summarizes, translates or interprets third-party
 * headlines (OpenAI's 2026-11-13 review; see chatgpt-news.ts for the headline
 * results).
 */
export const CHATGPT_HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  START_UPGRADE_TOOL,
  'get_world_brief',
  'get_country_brief',
  'analyze_news_headlines',
  // Machine-translated headlines and a model's reading of their framing.
  'get_media_perspective',
  // A narrative and ai_context block built over headlines.
  'get_focal_points',
  // Tripwire alert subscriptions use "subscribe" in their tool name and schema,
  // which trips ChatGPT's commerce/subscription review filter.
  'subscribe_investigation_tripwire',
  'unsubscribe_investigation_tripwire',
]);

export const CLAUDE_HIDDEN_TOOLS: ReadonlySet<string> = new Set(['get_stock_research']);
export const CLAUDE_DIRECTORY_HIDDEN_TOOLS: ReadonlySet<string> = new Set([...CLAUDE_HIDDEN_TOOLS, START_UPGRADE_TOOL]);
const MIXED_HIDDEN_TOOLS: ReadonlySet<string> = new Set([...CHATGPT_HIDDEN_TOOLS, ...CLAUDE_HIDDEN_TOOLS]);

function isClaudeSite(url: unknown): boolean {
  return /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/.test(siteHost(url) ?? '');
}

function isClaudeInfo(info: unknown): boolean {
  if (!info || typeof info !== 'object') return false;
  const { name, websiteUrl } = info as { name?: unknown; websiteUrl?: unknown };
  return classifyAgentClient(name) === 'claude' || isClaudeSite(websiteUrl);
}

// `/mcp/claude` is restricted even for anonymous probes. On the shared URL the
// same restrictions follow any Claude signal. Client hints only remove
// capabilities and never establish authentication or entitlement.
export function hostPolicyForRequest(req: Request, body?: unknown, context?: McpAuthContext | null) {
  const url = new URL(req.url);
  const directoryUrl = url.pathname === MCP_CLAUDE_DIRECTORY_PATH || url.searchParams.getAll('client').includes('claude');
  const params = (body as { params?: { clientInfo?: unknown; _meta?: Record<string, unknown> } } | undefined)?.params;
  const claude = directoryUrl || context?.claude === true || req.headers.get('Mcp-Session-Id')?.startsWith(CLAUDE_SESSION_PREFIX)
    || classifyAgentClient(req.headers.get('User-Agent')) === 'claude' || isClaudeSite(req.headers.get('Origin'))
    || isClaudeInfo(params?.clientInfo) || isClaudeInfo(params?._meta?.[CLIENT_INFO_META_KEY]);
  const chatGpt = isChatGptHost(req);
  const hiddenTools = chatGpt ? (claude ? MIXED_HIDDEN_TOOLS : CHATGPT_HIDDEN_TOOLS)
    : claude ? CLAUDE_DIRECTORY_HIDDEN_TOOLS : undefined;
  // Claude keeps the client's own sign-in step (Claude Code's `/mcp` →
  // Authenticate); it carries no checkout. ChatGPT gets the generic copy.
  return { claude, chatGpt, hiddenTools, informOnly: chatGpt || claude, keepSignInStep: claude && !chatGpt };
}

const DENIAL_REASONS: ReadonlySet<string> = new Set<McpDenialReason>([
  'no-account',
  'allowance-exhausted',
  'upgrade-required',
  'lapsed-subscription',
  'payment-failed',
  'quota-exceeded',
]);

const COMMERCE_RESULT_KEYS = ['upgradeOffer', 'upgradeUrl', 'checkoutTool', 'recommendedPlan', 'ctaLabel'] as const;
// Data tools also return priceUsd. Offers are removed as a whole from data
// results, but refusals carry the plan price directly on their metadata.
const REFUSAL_COMMERCE_KEYS = [...COMMERCE_RESULT_KEYS, 'priceUsd'] as const;
const COMMERCE_TEXT_PATTERN = /\$\d|pro_monthly_mcp|mcp-upgrade|start_upgrade|upgradeOffer|upgradeUrl|recommendedPlan|checkoutTool/i;

function rewriteError(message: unknown, keepSignInStep: boolean): boolean {
  if (!message || typeof message !== 'object') return false;
  const error = (message as { error?: unknown }).error;
  if (!error || typeof error !== 'object') return false;
  const err = error as { message?: unknown; data?: unknown };
  const data = err.data as Record<string, unknown> | undefined;
  if (!data || typeof data !== 'object' || typeof data.reason !== 'string' || !DENIAL_REASONS.has(data.reason)) return false;

  const reason = data.reason as McpDenialReason;
  if (keepSignInStep && reason === 'no-account' && typeof data.nextStep === 'string'
    && !COMMERCE_TEXT_PATTERN.test(data.nextStep) && !COMMERCE_TEXT_PATTERN.test(String(err.message ?? ''))) {
    for (const key of REFUSAL_COMMERCE_KEYS) delete data[key];
    return true;
  }
  const originalMessage = typeof err.message === 'string' ? err.message : '';
  const isApiPlanError = originalMessage === API_PLAN_REQUIRED_MESSAGE
    || originalMessage.startsWith('API access subscription required.');

  data.nextStep = isApiPlanError
    ? API_PLAN_REQUIRED_INFORM_ONLY_NEXT_STEP
    : informOnlyNextStep({
      reason,
      sharedWithRestApi: data.sharedWithRestApi === true,
      allowance: data.allowance,
      planFeature: data.planFeature,
      paymentFailed: data.paymentFailed,
    });
  for (const key of REFUSAL_COMMERCE_KEYS) delete data[key];
  if (typeof err.message === 'string') {
    err.message = informOnlyMessageForDenial(reason, err.message, { planFeature: data.planFeature });
  }
  return true;
}

function stripCommerceKeysFromObject(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj)) {
    let changed = false;
    for (const item of obj) {
      if (stripCommerceKeysFromObject(item)) changed = true;
    }
    return changed;
  }
  const record = obj as Record<string, unknown>;
  let changed = false;
  for (const key of COMMERCE_RESULT_KEYS) {
    if (key in record) {
      delete record[key];
      changed = true;
    }
  }
  for (const value of Object.values(record)) {
    if (stripCommerceKeysFromObject(value)) changed = true;
  }
  return changed;
}

function stripCommerceKeysFromJsonText(text: string): string | null {
  if (!COMMERCE_TEXT_PATTERN.test(text)) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && stripCommerceKeysFromObject(parsed)) {
      return JSON.stringify(parsed);
    }
  } catch {
    // Non-JSON text handled separately on refusal paths.
  }
  return null;
}

function rewriteResult(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const result = (message as { result?: unknown }).result;
  if (!result || typeof result !== 'object') return false;
  const resObj = result as Record<string, unknown>;
  let changed = false;

  // 1. Scrub _meta['worldmonitor/refusal'] and paired isError text.
  const meta = resObj._meta;
  let scrubbedRefusalText: string | null = null;
  if (meta && typeof meta === 'object') {
    const refusal = (meta as Record<string, unknown>)['worldmonitor/refusal'];
    if (refusal && typeof refusal === 'object') {
      const refObj = refusal as Record<string, unknown>;
      const reason = typeof refObj.reason === 'string' && DENIAL_REASONS.has(refObj.reason)
        ? (refObj.reason as McpDenialReason)
        : undefined;
      for (const key of REFUSAL_COMMERCE_KEYS) {
        if (key in refObj) {
          delete refObj[key];
          changed = true;
        }
      }
      if (reason) {
        const originalMsg = typeof refObj.message === 'string' ? refObj.message : '';
        const isApiPlanError = originalMsg === API_PLAN_REQUIRED_MESSAGE
          || originalMsg.startsWith('API access subscription required.');
        const cleanMsg = informOnlyMessageForDenial(reason, originalMsg, { planFeature: refObj.planFeature });
        const cleanNext = isApiPlanError
          ? API_PLAN_REQUIRED_INFORM_ONLY_NEXT_STEP
          : informOnlyNextStep({
            reason,
            sharedWithRestApi: refObj.sharedWithRestApi === true,
            allowance: refObj.allowance,
            planFeature: refObj.planFeature,
            paymentFailed: refObj.paymentFailed,
          });
        if (refObj.message !== cleanMsg) {
          refObj.message = cleanMsg;
          changed = true;
        }
        if (refObj.nextStep !== cleanNext) {
          refObj.nextStep = cleanNext;
          changed = true;
        }
        const resetClause = typeof refObj.resetsAt === 'string' && refObj.resetsAt
          ? ` Resets at ${refObj.resetsAt}.`
          : '';
        scrubbedRefusalText = `${cleanMsg} ${cleanNext}${resetClause} Do not retry this tool until access is available.`;
      }
    }
  }

  // 2. Scrub structuredContent (e.g. get_mcp_allowance upgradeOffer, locked upgradeUrl).
  if (resObj.structuredContent && typeof resObj.structuredContent === 'object') {
    if (stripCommerceKeysFromObject(resObj.structuredContent)) changed = true;
  }

  // 3. Scrub content[] (tools/call results, including isError: true refusals).
  if (Array.isArray(resObj.content)) {
    for (const item of resObj.content) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as { type?: unknown; text?: unknown };
      if (typeof entry.text !== 'string') continue;
      if (resObj.isError === true) {
        if (scrubbedRefusalText !== null) {
          if (entry.text !== scrubbedRefusalText) {
            entry.text = scrubbedRefusalText;
            changed = true;
          }
        } else if (COMMERCE_TEXT_PATTERN.test(entry.text)) {
          entry.text = 'This tool is not available on the current plan. Do not retry this tool until access is available.';
          changed = true;
        }
      } else {
        const cleanedJson = stripCommerceKeysFromJsonText(entry.text);
        if (cleanedJson !== null && cleanedJson !== entry.text) {
          entry.text = cleanedJson;
          changed = true;
        }
      }
    }
  }

  // 4. Scrub contents[] (resources/read such as worldmonitor://account/mcp-allowance).
  if (Array.isArray(resObj.contents)) {
    for (const item of resObj.contents) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as { text?: unknown };
      if (typeof entry.text !== 'string') continue;
      const cleanedJson = stripCommerceKeysFromJsonText(entry.text);
      if (cleanedJson !== null && cleanedJson !== entry.text) {
        entry.text = cleanedJson;
        changed = true;
      }
    }
  }

  return changed;
}

function rewriteMessage(message: unknown, keepSignInStep: boolean): boolean {
  const errChanged = rewriteError(message, keepSignInStep);
  const resChanged = rewriteResult(message);
  return errChanged || resChanged;
}

const SCRUB_TRIGGER_PATTERN = /"(?:reason|worldmonitor\/refusal|upgradeOffer|upgradeUrl|checkoutTool|recommendedPlan|isError)"|pro_monthly_mcp|mcp-upgrade|start_upgrade/;

/**
 * Rewrite structured account-access denials and scrub commerce/upgrade fields
 * from HTTP 200 JSON-RPC results (including `isError: true` refusals,
 * `get_mcp_allowance`, and `worldmonitor://account/mcp-allowance`) for hosts without checkout.
 * Runs BEFORE legacy SSE framing and modern-era shaping so every JSON and SSE
 * response is scrubbed while still `application/json`.
 */
export async function applyInformOnlyCommercePolicy(res: Response, { keepSignInStep = false } = {}): Promise<Response> {
  if (res.body === null) return res;
  if (!/application\/json/i.test(res.headers.get('Content-Type') ?? '')) return res;
  const text = await res.clone().text();
  if (!SCRUB_TRIGGER_PATTERN.test(text)) return res;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return res;
  }
  const changed = Array.isArray(parsed)
    ? parsed.map((message) => rewriteMessage(message, keepSignInStep)).some(Boolean)
    : rewriteMessage(parsed, keepSignInStep);
  if (!changed) return res;

  const body = JSON.stringify(parsed);
  const headers = new Headers(res.headers);
  if (headers.has('Content-Length')) headers.set('Content-Length', String(new TextEncoder().encode(body).byteLength));
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}
