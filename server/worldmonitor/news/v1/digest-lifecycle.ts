import type { GatewayCtx } from '../../../gateway';

type Work = 'refresh' | 'probe' | 'retention' | 'other';
type Stage = 'handler' | 'feeds' | 'identity' | 'adoption' | 'merge' | 'enrichment' | 'tracks'
  | 'writes' | 'coverage' | 'built' | 'publish' | 'fallback' | 'served';

export type RefreshStage = 'queue' | 'lock' | 'direct_headers' | 'direct_body'
  | 'relay_headers' | 'relay_body' | 'parse' | 'renew' | 'write' | 'retention';
export type FeedRefreshOutcome = 'locked' | 'not-modified' | 'updated' | 'failed';

const STALLED_MS = 240_000;
const SLOW_MS = 30_000;

// A request-local view of work registered with the platform. Never extend the
// invocation to collect telemetry or change the promise the platform observes.
export class DigestLifecycle implements GatewayCtx {
  // Background logs may carry another invocation's platform request ID.
  readonly lifecycleId = crypto.randomUUID();
  // Use the feed and adoption deadline clock. Edge performance.now() can
  // advance less than the wall time consumed by the feed workers.
  private readonly start = Date.now();
  private releaseRefreshes!: (finished: boolean) => void;
  readonly gatewayFinished = new Promise<boolean>(resolve => { this.releaseRefreshes = resolve; });
  private readonly stages: Partial<Record<Stage, number>> = {};
  private readonly pending = { refresh: 0, probe: 0, retention: 0, other: 0 };
  private timer: ReturnType<typeof setTimeout>;
  private slowReported = false;
  private stallCheck: 'idle' | 'armed' | 'reported' = 'idle';
  private readonly active = new Set<{ stage: RefreshStage; since: number }>();
  private readonly maxMs: Partial<Record<RefreshStage, number>> = {};
  private readonly outcomes: Partial<Record<FeedRefreshOutcome | 'expired', number>> = {};
  private status?: number;
  private count = 0;
  private coalesced = 0;

  constructor(private readonly platform: GatewayCtx) {
    this.timer = this.scheduleSnapshot(SLOW_MS);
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
  beginRefresh() {
    const cursor: { stage: RefreshStage; since: number } = { stage: 'queue', since: Date.now() };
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
  }

  waitUntil(task: Promise<unknown>, kind: Work = 'other'): void {
    this.platform.waitUntil(task);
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
        if (this.stages.feeds !== undefined || Date.now() - this.start >= SLOW_MS) this.report('drained');
      }
    };
    void task.then(settled, settled);
  }

  finish(status: number): void {
    this.status = status;
    // The gateway calls finish in finally, including on a thrown dispatch.
    this.releaseRefreshes(true);
    if (!this.count) this.clearSnapshot();
    if (this.stages.feeds !== undefined || status === 0 || status >= 500 || Date.now() - this.start >= SLOW_MS) {
      this.report('gateway');
    }
  }

  private report(event: 'gateway' | 'slow' | 'stalled' | 'drained'): void {
    console.info('[digest-lifecycle] ' + JSON.stringify({
      event, lifecycle_id: this.lifecycleId, elapsed_ms: Date.now() - this.start,
      execution_region: process.env.VERCEL_REGION ?? 'unknown',
      status: this.status, stage_start_ms: this.stages, pending: this.pending, refresh: this.refreshSnapshot(),
    }));
  }
}

export function traceDigestGateway(dispatch: (req: Request, ctx?: GatewayCtx) => Promise<Response>) {
  return async (req: Request, ctx?: GatewayCtx): Promise<Response> => {
    if (!ctx?.waitUntil || !/^\/api\/news\/v1\/list-feed-digest\/*$/.test(new URL(req.url).pathname)) {
      return dispatch(req, ctx);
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
  };
}
