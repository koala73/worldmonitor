import { authenticateInternalRequest } from '../internal-auth';
import { violationsFor } from '../json-schema-validate';
import {
  type AuditOutcome,
  type FetchLike,
  emitUnauthTelemetry,
  recordAuthenticatedToolAudit,
} from './audit';
import { readGetEntitlements } from './readers/entitlements';
import {
  InternalMcpToolError,
  type ReaderDeps,
  readGetDigest,
  readGetReadout,
  readListExperiments,
  readQueryMetric,
} from './readers/readouts';
import { readListResendEmails } from './readers/resend';
import { readGetSeedHealth } from './readers/seedHealth';
import { readListSentryIssues } from './readers/sentry';
import { INTERNAL_MCP_TOOLS, INTERNAL_MCP_TOOL_MAP } from './tools';

export const INTERNAL_MCP_MAX_BODY_BYTES = 16 * 1024;
// Negotiate only non-batching Streamable HTTP MCP revisions (2025-06-18+ removed JSON-RPC batching).
export const INTERNAL_MCP_PROTOCOL_VERSION = '2025-06-18';
export const INTERNAL_MCP_SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-11-25', '2025-06-18']);
export const INTERNAL_MCP_NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store, no-transform',
  'X-Content-Type-Options': 'nosniff',
};

type JsonRpcId = string | number | null;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...INTERNAL_MCP_NO_STORE_HEADERS,
    },
  });
}

function rpcOk(id: JsonRpcId, result: unknown): Response {
  return jsonResponse({ jsonrpc: '2.0', id, result }, 200);
}

function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): Response {
  return jsonResponse(
    {
      jsonrpc: '2.0',
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    },
    200,
  );
}

async function readBoundedText(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: 413 }> {
  const contentLength = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { ok: false, status: 413 };
  }
  const reader = req.body?.getReader();
  if (!reader) return { ok: true, text: '' };

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, status: 413 };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

export interface InternalMcpHandlerDeps extends ReaderDeps {
  auditFetchImpl?: FetchLike;
}

async function dispatchTool(
  name: string,
  args: Record<string, unknown>,
  deps: InternalMcpHandlerDeps,
): Promise<unknown> {
  switch (name) {
    case 'list_experiments':
      return readListExperiments(args, deps);
    case 'get_readout':
      return readGetReadout(args, deps);
    case 'get_digest':
      return readGetDigest(args, deps);
    case 'query_metric':
      return readQueryMetric(args, deps);
    case 'get_entitlements':
      return readGetEntitlements(args, deps);
    case 'list_sentry_issues':
      return readListSentryIssues(args, deps);
    case 'get_seed_health':
      return readGetSeedHealth(args, deps);
    case 'list_resend_emails':
      return readListResendEmails(args, deps);
    default:
      throw new InternalMcpToolError('unknown_tool', `Unknown tool: ${name}`, 400);
  }
}

export async function handleInternalMcpRequest(
  req: Request,
  ctx?: { waitUntil?: (p: Promise<unknown>) => void },
  deps: InternalMcpHandlerDeps = {},
): Promise<Response> {
  // 1. Fail-closed owner bearer authentication on EVERY HTTP method (including GET/HEAD/OPTIONS).
  //    Never read request body and never touch Convex on 401.
  const denied = await authenticateInternalRequest(
    req,
    'INTERNAL_MCP_OWNER_TOKEN',
    INTERNAL_MCP_NO_STORE_HEADERS,
  );
  if (denied) {
    emitUnauthTelemetry(req, process.env.INTERNAL_MCP_OWNER_TOKEN ? 'invalid_token' : 'token_unset');
    return denied;
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method Not Allowed' }, 405);
  }

  // Validate MCP-Protocol-Version header before dispatch when supplied.
  const rawProtocolVersionHeader = req.headers.get('mcp-protocol-version');
  if (
    rawProtocolVersionHeader !== null &&
    !INTERNAL_MCP_SUPPORTED_PROTOCOL_VERSIONS.has(rawProtocolVersionHeader.trim())
  ) {
    return jsonResponse(
      {
        error: 'Bad Request',
        message: `Unsupported MCP-Protocol-Version header. Supported versions: ${[...INTERNAL_MCP_SUPPORTED_PROTOCOL_VERSIONS].join(', ')}`,
      },
      400,
    );
  }

  // 2. Bounded post-auth request body read (16 KB max).
  const bodyRes = await readBoundedText(req, INTERNAL_MCP_MAX_BODY_BYTES);
  if (!bodyRes.ok) {
    return jsonResponse({ error: 'Payload Too Large' }, 413);
  }

  let rpc: Record<string, unknown>;
  try {
    const parsed = JSON.parse(bodyRes.text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return rpcError(null, -32600, 'Invalid JSON-RPC request object');
    }
    rpc = parsed as Record<string, unknown>;
  } catch {
    return rpcError(null, -32700, 'Parse error');
  }

  const id: JsonRpcId =
    typeof rpc.id === 'string' || typeof rpc.id === 'number' || rpc.id === null ? rpc.id : null;
  const method = typeof rpc.method === 'string' ? rpc.method : '';

  if (rpc.jsonrpc !== '2.0' || !method) {
    return rpcError(id, -32600, 'Invalid Request');
  }

  if (method === 'initialize') {
    const requestedVersion =
      rpc.params &&
      typeof rpc.params === 'object' &&
      !Array.isArray(rpc.params) &&
      typeof (rpc.params as Record<string, unknown>).protocolVersion === 'string'
        ? ((rpc.params as Record<string, unknown>).protocolVersion as string)
        : INTERNAL_MCP_PROTOCOL_VERSION;
    const negotiatedVersion = INTERNAL_MCP_SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion
      : INTERNAL_MCP_PROTOCOL_VERSION;

    return rpcOk(id, {
      protocolVersion: negotiatedVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: {
        name: 'worldmonitor-internal-admin',
        version: '1.0.0',
      },
    });
  }

  if (method === 'notifications/initialized') {
    return new Response(null, { status: 202, headers: INTERNAL_MCP_NO_STORE_HEADERS });
  }

  if (method === 'ping') {
    return rpcOk(id, {});
  }

  if (method === 'tools/list') {
    return rpcOk(id, {
      tools: INTERNAL_MCP_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: t.annotations,
      })),
    });
  }

  if (method === 'tools/call') {
    const startedAt = Date.now();
    const requestId =
      typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `req_${startedAt}_${Math.random().toString(16).slice(2, 10)}`;

    const params =
      rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params)
        ? (rpc.params as Record<string, unknown>)
        : {};
    const toolName = typeof params.name === 'string' ? params.name : '';
    const rawArgs = params.arguments === undefined ? {} : params.arguments;

    const scheduleAudit = (outcome: AuditOutcome, errorCode?: string, argsValidated = true) => {
      const p = recordAuthenticatedToolAudit({
        tool: toolName,
        outcome,
        durationMs: Date.now() - startedAt,
        requestId,
        rawArgs,
        argsValidated,
        errorCode,
        convexSiteUrl: deps.env?.CONVEX_SITE_URL,
        convexInternalSecret: deps.env?.CONVEX_INTERNAL_MCP_SECRET,
        fetchImpl: deps.auditFetchImpl ?? deps.fetchImpl,
      });
      if (ctx?.waitUntil) ctx.waitUntil(p);
      else void p;
    };

    const tool = INTERNAL_MCP_TOOL_MAP.get(toolName);
    if (!tool) {
      scheduleAudit('invalid_args', 'unknown_tool', false);
      return rpcError(id, -32602, `Unknown tool: ${toolName}`);
    }

    const violations = violationsFor(tool.inputSchema, rawArgs);
    if (violations.length > 0) {
      scheduleAudit('invalid_args', 'schema_violation', false);
      return rpcError(id, -32602, 'Invalid tool arguments', { violations });
    }

    try {
      const result = await dispatchTool(toolName, rawArgs as Record<string, unknown>, deps);
      scheduleAudit('ok');
      return rpcOk(id, {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
        isError: false,
      });
    } catch (err) {
      const isToolErr = err instanceof InternalMcpToolError;
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      const errCode = isToolErr ? err.code : isTimeout ? 'upstream_timeout' : 'internal_error';
      const outcome: AuditOutcome = errCode === 'rate_limited' ? 'rate_limited' : 'error';
      scheduleAudit(outcome, errCode);
      const message = isToolErr
        ? err.message
        : isTimeout
          ? 'Upstream request timed out'
          : 'Internal tool error';
      const errorPayload = {
        ok: false,
        error: errCode,
        message,
        ...(isToolErr && err.details !== undefined ? { result: err.details } : {}),
      };
      return rpcOk(id, {
        content: [{ type: 'text', text: JSON.stringify(errorPayload) }],
        structuredContent: errorPayload,
        isError: true,
      });
    }
  }

  return rpcError(id, -32601, `Method not found: ${method}`);
}
