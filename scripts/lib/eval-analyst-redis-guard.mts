/**
 * Read-only Redis fetch guard and battery field matcher for
 * `scripts/eval-analyst-battery.mts` (#12102).
 *
 * Extracted so the guard's fail-closed URL normalization, pipeline/body command
 * filtering, `--drop-keys` synthesis, and router latency tracking are covered
 * by deterministic unit tests without hitting production Redis or LLMs.
 */

export const READ_COMMANDS: ReadonlySet<string> = new Set([
  'GET',
  'MGET',
  'SMEMBERS',
  'SISMEMBER',
  'ZRANGE',
  'ZREVRANGE',
  'ZRANGEBYSCORE',
  'ZREVRANGEBYSCORE',
  'ZSCORE',
  'ZCARD',
  'HGET',
  'HGETALL',
  'HMGET',
  'EXISTS',
  'TTL',
  'PTTL',
  'LRANGE',
  'LLEN',
  'SCARD',
  'STRLEN',
  'TYPE',
]);

export const DEFAULT_ROUTE_CACHE_MARK = 'chat-analyst:data-route:';
export const DEFAULT_ROUTER_PROMPT_MARK = 'You route a question to World Monitor data tools';
/** Longer than a computed dataset block's 3 second budget, so `--stall-keys` takes the block down its timeout path. */
export const STALL_READ_MS = 4_000;

export interface EvalFetchGuardOptions {
  redisUrl: string;
  realFetch: typeof fetch;
  dropKeys?: RegExp | null;
  /** A read of a matching key is held for `stallMs`, then forwarded. */
  stallKeys?: RegExp | null;
  stallMs?: number;
  routeCacheMark?: string;
  routerPromptMark?: string;
  isBaseline?: () => boolean;
}

export interface EvalFetchGuardStats {
  blockedWrites: number;
  droppedReads: number;
  stalledReads: number;
  routerCallMs: number[];
  routerCallErrors: number;
}

function localReply(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function syntheticWriteReply(cmd: unknown[]): { result: number | null } {
  return { result: /^(INCR|EXPIRE|DECR)$/i.test(String(cmd[0] ?? '')) ? 1 : null };
}

function commandKey(cmd: unknown[]): string | null {
  return cmd.length >= 2 ? String(cmd[1] ?? '') : null;
}

function matchesDropOrRouteCache(
  key: string,
  dropKeys: RegExp | null,
  routeCacheMark: string,
): 'drop' | 'route-cache' | null {
  if (dropKeys?.test(key)) return 'drop';
  if (key.includes(routeCacheMark)) return 'route-cache';
  return null;
}

export function createEvalFetchGuard(options: EvalFetchGuardOptions): {
  fetch: typeof fetch;
  getStats: () => EvalFetchGuardStats;
} {
  const parsedRedis = new URL(options.redisUrl);
  const redisOrigin = parsedRedis.origin;
  const redisBasePath = parsedRedis.pathname.replace(/\/+$/, '');
  const dropKeys = options.dropKeys ?? null;
  const routeCacheMark = options.routeCacheMark ?? DEFAULT_ROUTE_CACHE_MARK;
  const routerPromptMark = options.routerPromptMark ?? DEFAULT_ROUTER_PROMPT_MARK;
  const isBaseline = options.isBaseline ?? (() => false);
  const stallKeys = options.stallKeys ?? null;
  const stallMs = options.stallMs ?? STALL_READ_MS;

  let blockedWrites = 0;
  let droppedReads = 0;
  let stalledReads = 0;
  const stall = async (keys: readonly string[]) => {
    if (!stallKeys || !keys.some((k) => stallKeys.test(k))) return;
    stalledReads += 1;
    await new Promise((done) => setTimeout(done, stallMs));
  };
  const routerCallMs: number[] = [];
  let routerCallErrors = 0;

  const guardedFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = input instanceof Request ? input.url : String(input);
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      // Fail closed on unparseable URLs instead of bypassing origin checks.
      blockedWrites += 1;
      return localReply({ result: null });
    }

    if (parsed.origin === redisOrigin) {
      const normalizedPath = parsed.pathname;
      const relPath = redisBasePath && normalizedPath.startsWith(redisBasePath)
        ? normalizedPath.slice(redisBasePath.length)
        : normalizedPath;
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();

      // Single-key REST GET: `/get/<encoded-key>` (case-insensitive on Upstash).
      const getMatch = /^\/get\/(.+)$/i.exec(relPath);
      if (getMatch) {
        if (method !== 'GET' && method !== 'HEAD') {
          blockedWrites += 1;
          return localReply({ result: null });
        }
        let key: string;
        try {
          key = decodeURIComponent(getMatch[1]!);
        } catch {
          blockedWrites += 1;
          return localReply({ result: null });
        }
        const match = matchesDropOrRouteCache(key, dropKeys, routeCacheMark);
        if (match === 'drop') {
          droppedReads += 1;
          return localReply({ result: null });
        }
        if (match === 'route-cache') return localReply({ result: null });
        await stall([key]);
        return options.realFetch(input, init);
      }

      // Command-body (`POST /`) or pipeline (`POST /pipeline`).
      if (relPath === '' || relPath === '/' || /^\/pipeline\/?$/i.test(relPath)) {
        const bodyText = init?.body !== undefined
          ? String(init.body)
          : input instanceof Request
            ? await input.clone().text()
            : '';
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(bodyText || '[]');
        } catch {
          blockedWrites += 1;
          return localReply({ result: null });
        }
        if (!Array.isArray(parsedBody) || parsedBody.length === 0) {
          blockedWrites += 1;
          return localReply({ result: null });
        }
        const isBatch = Array.isArray(parsedBody[0]);
        const commands: unknown[][] = isBatch
          ? (parsedBody as unknown[][])
          : [parsedBody as unknown[]];
        const readOnly = commands.every(
          (c) => Array.isArray(c) && c.length > 0 && READ_COMMANDS.has(String(c[0]).toUpperCase()),
        );
        if (!readOnly) {
          blockedWrites += 1;
          const replies = commands.map((c) => syntheticWriteReply(Array.isArray(c) ? c : []));
          return localReply(isBatch ? replies : replies[0]);
        }

        await stall(commands.flatMap((c) => c.slice(1).map((k) => String(k ?? ''))));

        // All commands are read-only; apply `--drop-keys` and route-cache miss per command.
        const syntheticByIndex = new Map<number, { result: unknown }>();
        const forwardIndices: number[] = [];
        const forwardCommands: unknown[][] = [];

        for (let i = 0; i < commands.length; i += 1) {
          const cmd = commands[i]!;
          const op = String(cmd[0]).toUpperCase();
          if (op === 'MGET') {
            const keys = cmd.slice(1).map((k) => String(k ?? ''));
            const statuses = keys.map((k) => matchesDropOrRouteCache(k, dropKeys, routeCacheMark));
            if (statuses.some((s) => s !== null)) {
              for (const s of statuses) {
                if (s === 'drop') droppedReads += 1;
              }
              // Keep non-dropped keys if mixed, or synthesize all-null array directly.
              const keptKeys = keys.filter((_, idx) => statuses[idx] === null);
              if (keptKeys.length === 0) {
                syntheticByIndex.set(i, { result: keys.map(() => null) });
              } else {
                forwardIndices.push(i);
                forwardCommands.push(['MGET', ...keptKeys]);
                syntheticByIndex.set(i, { result: statuses });
              }
              continue;
            }
          } else {
            const key = commandKey(cmd);
            if (key !== null) {
              const match = matchesDropOrRouteCache(key, dropKeys, routeCacheMark);
              if (match === 'drop') {
                droppedReads += 1;
                syntheticByIndex.set(i, { result: null });
                continue;
              }
              if (match === 'route-cache') {
                syntheticByIndex.set(i, { result: null });
                continue;
              }
            }
          }
          forwardIndices.push(i);
          forwardCommands.push(cmd);
        }

        if (syntheticByIndex.size === 0) {
          return options.realFetch(input, init);
        }
        if (forwardCommands.length === 0) {
          const replies = commands.map((_, i) => syntheticByIndex.get(i) ?? { result: null });
          return localReply(isBatch ? replies : replies[0]);
        }

        const forwardedBody = isBatch ? JSON.stringify(forwardCommands) : JSON.stringify(forwardCommands[0]);
        const forwardedInit: RequestInit = {
          ...(init ?? {}),
          method: 'POST',
          headers: init?.headers ?? (input instanceof Request ? input.headers : undefined),
          body: forwardedBody,
        };
        const upstreamRes = await options.realFetch(parsed.toString(), forwardedInit);
        if (!upstreamRes.ok) return upstreamRes;
        const upstreamJson = (await upstreamRes.json()) as unknown;
        const upstreamReplies: Array<{ result?: unknown }> = isBatch
          ? (Array.isArray(upstreamJson) ? (upstreamJson as Array<{ result?: unknown }>) : [])
          : [upstreamJson as { result?: unknown }];

        const merged = new Array<{ result?: unknown }>(commands.length);
        let upCursor = 0;
        for (let i = 0; i < commands.length; i += 1) {
          if (forwardIndices[upCursor] === i) {
            const upReply = upstreamReplies[upCursor] ?? { result: null };
            upCursor += 1;
            const partialMget = syntheticByIndex.get(i);
            if (partialMget && Array.isArray(partialMget.result)) {
              const statuses = partialMget.result as Array<'drop' | 'route-cache' | null>;
              const values = Array.isArray(upReply.result) ? (upReply.result as unknown[]) : [];
              let valCursor = 0;
              merged[i] = {
                result: statuses.map((s) => (s === null ? (values[valCursor++] ?? null) : null)),
              };
            } else {
              merged[i] = upReply;
            }
          } else {
            merged[i] = syntheticByIndex.get(i) ?? { result: null };
          }
        }
        return localReply(isBatch ? merged : merged[0]);
      }

      // Any other Redis REST path (`/set/...`, `/del/...`, `/eval/...`, etc.) fails closed.
      blockedWrites += 1;
      return localReply({ result: null });
    }

    if (init?.method === 'POST' && typeof init.body === 'string' && init.body.includes(routerPromptMark)) {
      const started = Date.now();
      try {
        const response = await options.realFetch(input, init);
        if (!isBaseline()) {
          if (response.ok) routerCallMs.push(Date.now() - started);
          else routerCallErrors += 1;
        }
        return response;
      } catch (err) {
        if (!isBaseline()) routerCallErrors += 1;
        throw err;
      }
    }

    return options.realFetch(input, init);
  }) as typeof fetch;

  return {
    fetch: guardedFetch,
    getStats: () => ({
      blockedWrites,
      droppedReads,
      stalledReads,
      routerCallMs: [...routerCallMs],
      routerCallErrors,
    }),
  };
}

export function fieldHit(context: Record<string, unknown>, spec: Record<string, string>): boolean {
  return Object.entries(spec).every(([fields, pattern]) => {
    const re = new RegExp(pattern.replace('(?i)', ''), pattern.startsWith('(?i)') ? 'i' : '');
    return fields.split('|').some((field) => typeof context[field] === 'string' && re.test(context[field] as string));
  });
}
