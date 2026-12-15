import type { RedisReadTiming } from '../../../_shared/redis';

interface FeedRead extends RedisReadTiming {
  start: number;
  bucket: '1-9' | '10-19' | '20' | '21+';
}

const round = (n: number) => Math.round(n * 100) / 100;

// One sample per completed stage, bounded by the digest feed inventory.
function distribution(samples: number[]) {
  const n = samples.length;
  if (!n) return null;
  samples.sort((a, b) => a - b);
  return {
    n,
    p50: round(samples[Math.ceil(n * 0.5) - 1]!),
    p95: round(samples[Math.ceil(n * 0.95) - 1]!),
    max: round(samples[n - 1]!),
  };
}

/** Owned by one digest build. Includes depth reads, excludes detached refreshes. */
export class FeedReadMetrics {
  private active = 0;
  private peak = 0;
  private readonly byConcurrency = {
    '1-9': { reads: 0, timeouts: 0 },
    '10-19': { reads: 0, timeouts: 0 },
    '20': { reads: 0, timeouts: 0 },
    '21+': { reads: 0, timeouts: 0 },
  };
  private readonly headers: number[] = [];
  private readonly body: number[] = [];
  private readonly decode: number[] = [];
  private decodeTotal = 0;
  private headerTimeouts = 0;
  private bodyTimeouts = 0;
  private errors = 0;
  private misses = 0;
  private invalid = 0;

  begin(): FeedRead {
    const concurrency = ++this.active;
    this.peak = Math.max(this.peak, concurrency);
    // Include this GET. Depth warming runs alongside the 20 feed workers.
    const bucket = concurrency < 10 ? '1-9' : concurrency < 20 ? '10-19' : concurrency === 20 ? '20' : '21+';
    this.byConcurrency[bucket].reads++;
    return { start: performance.now(), bucket };
  }

  finish(read: FeedRead, stored: unknown): void {
    this.active--;
    const { headersAt, bodyAt, failure } = read;
    if (headersAt !== undefined) {
      this.headers.push(headersAt - read.start);
      // Response.json() includes parsing the Upstash envelope.
      if (bodyAt !== undefined) this.body.push(bodyAt - headersAt);
    }
    if (failure === 'timeout') {
      this.byConcurrency[read.bucket].timeouts++;
      if (headersAt === undefined) this.headerTimeouts++;
      else this.bodyTimeouts++;
    } else if (failure) this.errors++;
    else if (stored == null) this.misses++;
  }

  recordDecode(ms: number, valid: boolean): void {
    this.decode.push(ms);
    this.decodeTotal += ms;
    if (!valid) this.invalid++;
  }

  summary() {
    return {
      peak: this.peak, in_flight_at_start: this.byConcurrency,
      headers_ms: distribution(this.headers), body_json_ms: distribution(this.body),
      header_timeouts: this.headerTimeouts, body_timeouts: this.bodyTimeouts,
      errors: this.errors, misses: this.misses,
      gzip_ms: distribution(this.decode), gzip_total_ms: round(this.decodeTotal), invalid_gzip: this.invalid,
    };
  }
}
