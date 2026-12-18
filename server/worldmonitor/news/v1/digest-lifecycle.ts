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
// (#12439). A request's own log cannot show that. Every line therefore names
// its worker and that worker's memory, and a worker that grows past
// RSS_ALERT_MB logs what it is doing at each further step.
const WORKER_ID = crypto.randomUUID().slice(0, 8);
const SAMPLE_MS = 500;
// Healthy workers peak below 900 MB of the 2048 MB they are given.
const RSS_ALERT_MB = 1100;
const RSS_ALERT_STEP_MB = 150;
const MAX_ALERT_HOSTS = 20;
// Stage changes also check memory, because a worker in trouble runs its timers
// late or never. Bound how often those checks read the process.
const MEMORY_CHECK_MIN_MS = 100;

type WorkerMemory = { rss: number; heap: number; external: number; buffers: number };
type RefreshCursor = { stage: RefreshStage; since: number; host?: string };

function processMemory(): WorkerMemory | undefined {
  // Absent outside Node. Never let telemetry fail a request.
  try {
    const usage = (globalThis as unknown as { process?: { memoryUsage?: () => Partial<Record<'rss' | 'heapUsed' | 'external' | 'arrayBuffers', number>> } }).process?.memoryUsage?.();
    if (!usage) return undefined;
    const mb = (bytes: number | undefined) => Math.round((bytes ?? 0) / 1_048_576);
    return { rss: mb(usage.rss), heap: mb(usage.heapUsed), external: mb(usage.external), buffers: mb(usage.arrayBuffers) };
  } catch {
    return undefined;
  }
}

const worker = {
  readMemory: processMemory,
  // Digest requests whose dispatch or background work has not finished.
  live: new Set<DigestLifecycle>(),
  // Every news RPC in dispatch, by route, so a spike can be tied to another route.
  inflight: new Map<string, number>(),
  timer: undefined as ReturnType<typeof setInterval> | undefined,
  lastSampleAt: 0,
  maxLagMs: 0,
  nextAlertMb: RSS_ALERT_MB,
  lastMemoryCheckAt: 0,
};

function takeLoopLag(): number {
  const lag = worker.maxLagMs;
  worker.maxLagMs = 0;
  return lag;
}

function stopSampling(): void {
  if (worker.timer !== undefined) clearInterval(worker.timer);
  worker.timer = undefined;
  worker.lastSampleAt = 0;
}

function checkWorkerMemory(now = Date.now()): void {
  if (now - worker.lastMemoryCheckAt < MEMORY_CHECK_MIN_MS) return;
  worker.lastMemoryCheckAt = now;
  const mem = worker.readMemory();
  if (mem && mem.rss >= worker.nextAlertMb) {
    while (worker.nextAlertMb <= mem.rss) worker.nextAlertMb += RSS_ALERT_STEP_MB;
    const stages: Record<string, number> = {};
    const refresh: Partial<Record<RefreshStage, { count: number; hosts?: string[] }>> = {};
    let hosts = 0;
    for (const trace of worker.live) {
      const { stage, cursors } = trace.activity();
      stages[stage] = (stages[stage] ?? 0) + 1;
      for (const cursor of cursors) {
        const group = refresh[cursor.stage] ??= { count: 0 };
        group.count++;
        // Queued refreshes hold no data yet. Name only the ones doing work.
        if (cursor.stage !== 'queue' && cursor.host && hosts < MAX_ALERT_HOSTS) {
          (group.hosts ??= []).push(cursor.host);
          hosts++;
        }
      }
    }
    console.warn('[digest-lifecycle] ' + JSON.stringify({
      event: 'memory', worker: WORKER_ID, mem, lag_ms: worker.maxLagMs,
      execution_region: process.env.VERCEL_REGION ?? 'unknown',
      inflight: Object.fromEntries(worker.inflight), digest_stages: stages, refresh,
    }));
  }
}

function sampleWorker(now = Date.now()): void {
  if (worker.lastSampleAt) worker.maxLagMs = Math.max(worker.maxLagMs, now - worker.lastSampleAt - SAMPLE_MS);
  worker.lastSampleAt = now;
  checkWorkerMemory(now);
  if (!worker.live.size && !worker.inflight.size) stopSampling();
}

function startSampling(): void {
  if (worker.timer !== undefined) return;
  worker.lastSampleAt = Date.now();
  worker.timer = setInterval(sampleWorker, SAMPLE_MS);
  // Node timers can otherwise keep a worker alive. Edge timers are numbers.
  (worker.timer as { unref?: () => void }).unref?.();
}

const KNOWN_ROUTE = /^[a-z][a-z-]{0,48}$/;

function enterRoute(pathname: string): () => void {
  const name = pathname.replace(/\/+$/, '').split('/').pop() ?? '';
  // The path is caller text. Keep unknown shapes out of the map and the log.
  const route = KNOWN_ROUTE.test(name) ? name : 'other';
  worker.inflight.set(route, (worker.inflight.get(route) ?? 0) + 1);
  startSampling();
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
    startSampling();
  }

  /** The latest stage this request reached and its unfinished refreshes. */
  activity(): { stage: string; cursors: Iterable<RefreshCursor> } {
    const stage = this.status !== undefined ? 'background' : Object.keys(this.stages).pop() ?? 'start';
    return { stage, cursors: this.active };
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
  beginRefresh(host?: string) {
    const cursor: RefreshCursor = { stage: 'queue', since: Date.now(), host };
    this.active.add(cursor);
    this.scheduleStallCheck();
    const record = () => {
      const now = Date.now();
      const { stage, since } = cursor;
      this.maxMs[stage] = Math.max(this.maxMs[stage] ?? 0, now - since);
      cursor.since = now;
    };
    return {
      mark: (stage: RefreshStage) => {
        record();
        cursor.stage = stage;
        checkWorkerMemory();
      },
      settle: (result: FeedRefreshOutcome | undefined) => {
        record();
        this.active.delete(cursor);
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
    checkWorkerMemory();
  }

  waitUntil(task: Promise<unknown>, kind: Work = 'other'): void {
    this.platform.waitUntil(task);
    checkWorkerMemory();
    this.pending[kind]++;
    this.count++;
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
    checkWorkerMemory();
    // The gateway calls finish in finally, including on a thrown dispatch.
    this.releaseRefreshes();
    if (!this.count) {
      this.clearSnapshot();
      worker.live.delete(this);
    }
    if (this.stages.feeds !== undefined || status === 0 || status >= 500 || Date.now() - this.start >= SLOW_MS) {
      this.report('gateway');
    }
  }

  private report(event: 'gateway' | 'slow' | 'stalled' | 'drained'): void {
    console.info('[digest-lifecycle] ' + JSON.stringify({
      event, lifecycle_id: this.lifecycleId, elapsed_ms: Date.now() - this.start,
      worker: WORKER_ID, mem: worker.readMemory(), lag_ms: takeLoopLag(), live: worker.live.size,
      execution_region: process.env.VERCEL_REGION ?? 'unknown',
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

/** Internal exports for unit tests only. */
export const __testing__ = { worker, sampleWorker, MEMORY_CHECK_MIN_MS, stopSampling, RSS_ALERT_MB, RSS_ALERT_STEP_MB, SAMPLE_MS };
