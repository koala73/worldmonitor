import type { GatewayCtx } from '../../../gateway';

type Work = 'refresh' | 'probe' | 'retention' | 'other';
type Stage = 'handler' | 'feeds' | 'identity' | 'adoption' | 'merge' | 'enrichment' | 'tracks'
  | 'writes' | 'coverage' | 'built' | 'publish' | 'fallback' | 'served';

export type RefreshStage = 'queue' | 'lock' | 'direct_headers' | 'direct_body'
  | 'relay_headers' | 'relay_body' | 'parse' | 'renew' | 'write' | 'retention';
export type FeedRefreshOutcome = 'locked' | 'not-modified' | 'updated' | 'failed';

const STALLED_MS = 240_000;
const SLOW_MS = 30_000;

// Requests that hit the 300 s limit come in groups from one worker that stops
// logging, and Vercel reports about twice the usual peak memory for them
// (#12439). This runtime cannot read its own memory, so every line names its
// worker and what that worker holds. Vercel's per-request memory can then be
// joined to a worker by request ID.
const WORKER_ID = crypto.randomUUID().slice(0, 8);
const worker = {
  // Digest requests whose dispatch or background work has not finished.
  live: new Set<DigestLifecycle>(),
  // News requests in dispatch, by route.
  inflight: new Map<string, number>(),
};

// A worker that times out goes quiet seconds after it starts a refresh
// backlog. While any refresh is past the queue, log once a second which feeds
// hold data and what was parsed since the last line, so the last lines before
// the silence name the candidates and show whether the loop was running.
const TICK_MS = 1_000;
const EARLY_MS = 50;
const EARLY_RETRIES = 5;
const LARGE_BODY_CHARS = 250_000;
const SLOW_PARSE_MS = 500;
const HOLDS_DATA: ReadonlySet<RefreshStage> = new Set(['direct_body', 'relay_body', 'parse', 'write', 'retention']);
type RefreshCursor = { stage: RefreshStage; since: number; host?: string; chars: number };
const ticker = {
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  due: 0,
  // When this burst of work began, or when its last `tick` line was written. 0 while idle.
  anchor: 0,
  early: 0,
  settled: 0,
  parsed: 0,
  parsedChars: 0,
  parsedMs: 0,
  slowest: undefined as [string, number, number] | undefined,
};

function takeTickCounts() {
  const counts = {
    settled: ticker.settled,
    parsed: { count: ticker.parsed, chars: ticker.parsedChars, ms: ticker.parsedMs, slowest: ticker.slowest },
  };
  ticker.settled = 0;
  ticker.parsed = 0;
  ticker.parsedChars = 0;
  ticker.parsedMs = 0;
  ticker.slowest = undefined;
  return counts;
}

function logRefresh(fields: Record<string, unknown>): void {
  // `at` is this worker's clock. Lines written while the loop is busy can share a log timestamp.
  console.info('[digest-refresh] ' + JSON.stringify({ worker: WORKER_ID, at: Date.now(), ...fields }));
}

function setTick(ms: number): void {
  ticker.timer = setTimeout(tick, ms);
  // Node timers can otherwise keep a worker alive. Edge timers are numbers.
  (ticker.timer as { unref?: () => void }).unref?.();
}

function armTick(): void {
  ticker.due = Date.now() + TICK_MS;
  ticker.early = 0;
  setTick(TICK_MS);
}

function tick(): void {
  const now = Date.now();
  // On a preview the runtime ran this callback well before its second was up,
  // several times in one millisecond. Wait out the rest of the second, so a
  // refresh stuck in one stage still gets its line. A timer that keeps firing
  // early is dropped; the next stage change arms it again.
  if (now < ticker.due - EARLY_MS) {
    if (ticker.early++ < EARLY_RETRIES) setTick(ticker.due - now);
    else ticker.timer = undefined;
    return;
  }
  logTick(now, Math.max(0, now - ticker.due));
}

// In production the line stopped for the rest of a worker's life on a third of
// workers, while their refreshes kept changing stage. Whether the runtime drops
// the timer or keeps firing it early, a stage change that finds no line for two
// seconds writes it and lets this request arm a new timer.
function tickFromStage(): void {
  const now = Date.now();
  if (now - ticker.anchor < 2 * TICK_MS) return;
  if (ticker.timer !== undefined) clearTimeout(ticker.timer);
  logTick(now, now - ticker.anchor - TICK_MS, 'stage');
}

/** `via` is set when a stage change wrote the line because the timer had not. */
function logTick(now: number, lagMs: number, via?: 'stage'): void {
  const stages: Partial<Record<RefreshStage, number>> = {};
  const holding: Array<[string, RefreshStage, number]> = [];
  let working = false;
  for (const trace of worker.live) {
    for (const cursor of trace.refreshCursors()) {
      stages[cursor.stage] = (stages[cursor.stage] ?? 0) + 1;
      if (cursor.stage !== 'queue') working = true;
      if (HOLDS_DATA.has(cursor.stage)) holding.push([cursor.host ?? 'unknown', cursor.stage, cursor.chars]);
    }
  }
  const counts = takeTickCounts();
  if (!working && !counts.settled && !counts.parsed.count) {
    ticker.timer = undefined;
    ticker.anchor = 0;
    return;
  }
  ticker.anchor = now;
  holding.sort((a, b) => b[2] - a[2]);
  logRefresh({
    event: 'tick', via, lag_ms: lagMs, live: worker.live.size, stages, holding, ...counts,
  });
  armTick();
}

const KNOWN_ROUTE = /^[a-z][a-z-]{0,48}$/;

function enterRoute(pathname: string): () => void {
  const name = pathname.replace(/\/+$/, '').split('/').pop() ?? '';
  // The path is caller text. Keep unknown shapes out of the log.
  const route = KNOWN_ROUTE.test(name) ? name : 'other';
  worker.inflight.set(route, (worker.inflight.get(route) ?? 0) + 1);
  return () => {
    const left = (worker.inflight.get(route) ?? 1) - 1;
    if (left > 0) worker.inflight.set(route, left);
    else worker.inflight.delete(route);
  };
}

// A request-local view of work registered with the platform. Never extend the
// invocation to collect telemetry or change the promise the platform observes.
export class DigestLifecycle implements GatewayCtx {
  // Background logs may carry another invocation's platform request ID.
  readonly lifecycleId = crypto.randomUUID();
  // Use the feed and adoption deadline clock. Edge performance.now() can
  // advance less than the wall time consumed by the feed workers.
  private readonly start = Date.now();
  private releaseRefreshes!: () => void;
  readonly gatewayFinished = new Promise<void>(resolve => { this.releaseRefreshes = resolve; });
  private readonly stages: Partial<Record<Stage, number>> = {};
  private readonly pending = { refresh: 0, probe: 0, retention: 0, other: 0 };
  private timer: ReturnType<typeof setTimeout>;
  private slowReported = false;
  private stallCheck: 'idle' | 'armed' | 'reported' = 'idle';
  private readonly active = new Set<RefreshCursor>();
  private readonly maxMs: Partial<Record<RefreshStage, number>> = {};
  private readonly outcomes: Partial<Record<FeedRefreshOutcome | 'expired', number>> = {};
  private status?: number;
  private count = 0;
  private coalesced = 0;

  constructor(private readonly platform: GatewayCtx) {
    this.timer = this.scheduleSnapshot(SLOW_MS);
    worker.live.add(this);
  }

  private scheduleSnapshot(delay: number, event: 'slow' | 'stalled' = 'slow'): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      if (event === 'stalled') {
        this.stallCheck = this.active.size ? 'reported' : 'idle';
        if (this.active.size) this.report('stalled');
        return;
      }
      this.slowReported = true;
      this.report('slow');
      this.scheduleStallCheck();
    }, delay);
    // Node timers can otherwise keep a worker alive. Edge timers are numbers.
    (timer as { unref?: () => void }).unref?.();
    return timer;
  }

  private clearSnapshot(): void {
    clearTimeout(this.timer);
    if (this.stallCheck === 'armed') this.stallCheck = 'idle';
  }

  private scheduleStallCheck(): void {
    if (!this.slowReported || !this.active.size || this.stallCheck !== 'idle') return;
    this.stallCheck = 'armed';
    this.timer = this.scheduleSnapshot(Math.max(0, STALLED_MS - (Date.now() - this.start)), 'stalled');
  }

  // No per-feed logs, timers or feed identifiers. Keep only live cursors and
  // aggregate completed durations across refreshes belonging to this request.
  refreshCursors(): Iterable<RefreshCursor> {
    return this.active;
  }

  beginRefresh(host?: string) {
    const cursor: RefreshCursor = { stage: 'queue', since: Date.now(), host, chars: 0 };
    this.active.add(cursor);
    this.scheduleStallCheck();
    const record = () => {
      const now = Date.now();
      const { stage, since } = cursor;
      this.maxMs[stage] = Math.max(this.maxMs[stage] ?? 0, now - since);
      cursor.since = now;
      if (stage !== 'parse') return;
      const ms = now - since;
      ticker.parsed++;
      ticker.parsedChars += cursor.chars;
      ticker.parsedMs += ms;
      if (ticker.slowest === undefined || ms >= ticker.slowest[2]) ticker.slowest = [cursor.host ?? 'unknown', cursor.chars, ms];
      if (ms >= SLOW_PARSE_MS) logRefresh({ event: 'slow_parse', host: cursor.host, chars: cursor.chars, ms });
    };
    return {
      /** `chars` is the length of the feed text this refresh now holds. */
      mark: (stage: RefreshStage, chars?: number) => {
        record();
        cursor.stage = stage;
        if (chars !== undefined) cursor.chars = chars;
        // Logged before the parse runs: a parse that never returns cannot report itself.
        if (stage === 'parse' && cursor.chars >= LARGE_BODY_CHARS) {
          logRefresh({ event: 'large', host: cursor.host, chars: cursor.chars });
        }
        if (ticker.anchor === 0) ticker.anchor = Date.now();
        if (ticker.timer === undefined) armTick();
        tickFromStage();
      },
      settle: (result: FeedRefreshOutcome | undefined) => {
        record();
        this.active.delete(cursor);
        if (ticker.anchor !== 0) {
          ticker.settled++;
          tickFromStage();
        }
        const outcome = result ?? 'expired';
        this.outcomes[outcome] = (this.outcomes[outcome] ?? 0) + 1;
      },
    };
  }

  recordCoalescedRefresh(): void {
    this.coalesced++;
  }

  private refreshSnapshot() {
    if (!this.coalesced && !this.active.size && !Object.keys(this.outcomes).length) return undefined;
    const pending: Partial<Record<RefreshStage, { count: number; oldest_ms: number }>> = {};
    const now = Date.now();
    for (const { stage, since } of this.active) {
      const group = pending[stage] ??= { count: 0, oldest_ms: 0 };
      group.count++;
      group.oldest_ms = Math.max(group.oldest_ms, now - since);
    }
    return { pending, max_ms: this.maxMs, outcomes: this.outcomes, coalesced: this.coalesced || undefined };
  }

  mark(stage: Stage): void {
    this.stages[stage] = Date.now() - this.start;
  }

  waitUntil(task: Promise<unknown>, kind: Work = 'other'): void {
    this.platform.waitUntil(task);
    this.pending[kind]++;
    this.count++;
    worker.live.add(this);
    // finish or a previous drain cleared the timer. Late work shares the
    // original request deadline and must not produce a second slow snapshot.
    if (this.count === 1 && this.status !== undefined && !this.slowReported) {
      this.timer = this.scheduleSnapshot(Math.max(0, SLOW_MS - (Date.now() - this.start)));
    }
    const settled = () => {
      this.pending[kind]--;
      if (--this.count === 0 && this.status !== undefined) {
        this.clearSnapshot();
        worker.live.delete(this);
        if (this.stages.feeds !== undefined || Date.now() - this.start >= SLOW_MS) this.report('drained');
      }
    };
    void task.then(settled, settled);
  }

  finish(status: number): void {
    this.status = status;
    // The gateway calls finish in finally, including on a thrown dispatch.
    this.releaseRefreshes();
    if (!this.count) this.clearSnapshot();
    if (this.stages.feeds !== undefined || status === 0 || status >= 500 || Date.now() - this.start >= SLOW_MS) {
      this.report('gateway');
    }
    if (!this.count) worker.live.delete(this);
  }

  private report(event: 'gateway' | 'slow' | 'stalled' | 'drained'): void {
    console.info('[digest-lifecycle] ' + JSON.stringify({
      event, lifecycle_id: this.lifecycleId, elapsed_ms: Date.now() - this.start,
      execution_region: process.env.VERCEL_REGION ?? 'unknown',
      worker: WORKER_ID, live: worker.live.size, inflight: Object.fromEntries(worker.inflight),
      status: this.status, stage_start_ms: this.stages, pending: this.pending, refresh: this.refreshSnapshot(),
    }));
  }
}

export function traceDigestGateway(dispatch: (req: Request, ctx?: GatewayCtx) => Promise<Response>) {
  return async (req: Request, ctx?: GatewayCtx): Promise<Response> => {
    const { pathname } = new URL(req.url);
    const leaveRoute = enterRoute(pathname);
    try {
      if (!ctx?.waitUntil || !/^\/api\/news\/v1\/list-feed-digest\/*$/.test(pathname)) {
        return await dispatch(req, ctx);
      }
      const trace = new DigestLifecycle(ctx);
      let status = 0;
      try {
        const response = await dispatch(req, trace);
        status = response.status;
        return response;
      } finally {
        trace.finish(status);
      }
    } finally {
      leaveRoute();
    }
  };
}

/** Unit tests only: forget work left on this worker by an earlier test. */
export function resetWorkerForTests(): void {
  worker.live.clear();
  worker.inflight.clear();
  if (ticker.timer !== undefined) clearTimeout(ticker.timer);
  ticker.timer = undefined;
  ticker.anchor = 0;
  takeTickCounts();
}
