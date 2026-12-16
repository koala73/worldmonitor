import type { GatewayCtx } from '../../../gateway';

type Work = 'refresh' | 'probe' | 'retention' | 'other';
type Stage = 'handler' | 'feeds' | 'identity' | 'adoption' | 'merge' | 'enrichment' | 'tracks'
  | 'writes' | 'coverage' | 'built' | 'publish' | 'fallback' | 'served';

const SLOW_MS = 30_000;

// A request-local view of work registered with the platform. Never extend the
// invocation to collect telemetry or change the promise the platform observes.
export class DigestLifecycle implements GatewayCtx {
  private readonly start = performance.now();
  private readonly stages: Partial<Record<Stage, number>> = {};
  private readonly pending = { refresh: 0, probe: 0, retention: 0, other: 0 };
  private readonly timer = setTimeout(() => this.report('slow'), SLOW_MS);
  private status?: number;
  private count = 0;

  constructor(private readonly platform: GatewayCtx) {
    // Node timers can otherwise keep a worker alive. Edge timers are numbers.
    (this.timer as { unref?: () => void }).unref?.();
  }

  mark(stage: Stage): void {
    this.stages[stage] = Math.round(performance.now() - this.start);
  }

  waitUntil(task: Promise<unknown>, kind: Work = 'other'): void {
    this.platform.waitUntil(task);
    this.pending[kind]++;
    this.count++;
    const settled = () => {
      this.pending[kind]--;
      if (--this.count === 0 && this.status !== undefined) {
        clearTimeout(this.timer);
        if (this.stages.feeds !== undefined || performance.now() - this.start >= SLOW_MS) this.report('drained');
      }
    };
    void task.then(settled, settled);
  }

  finish(status: number): void {
    this.status = status;
    if (!this.count) clearTimeout(this.timer);
    if (this.stages.feeds !== undefined || status === 0 || status >= 500 || performance.now() - this.start >= SLOW_MS) {
      this.report('gateway');
    }
  }

  private report(event: 'gateway' | 'slow' | 'drained'): void {
    console.info('[digest-lifecycle] ' + JSON.stringify({
      event, elapsed_ms: Math.round(performance.now() - this.start),
      status: this.status, stage_start_ms: this.stages, pending: this.pending,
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
