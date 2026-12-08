// #9093 reader error reports: the pending review queue is shared and bounded,
// so no single network may hold more than a small share of it. Without that
// cap, 5 reports from each of 200 /64s inside one free IPv6 /48 fill all 1,000
// slots and every later reader is refused for up to 90 days.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  ERROR_REPORT_KEY,
  ERROR_REPORT_TTL_S,
  PROVISIONAL_REPORT_TTL_S,
  PENDING_REPORTS_KEY,
  PENDING_REPORTS_MAX,
  PENDING_REPORTS_PER_SOURCE_MAX,
} from '../server/_shared/error-reports.ts';
import { reportSourceForIp } from '../server/_shared/client-ip.ts';
import { listErrorReports, reviewErrorReport, submitErrorReport } from '../server/worldmonitor/news/v1/error-reports.ts';

type Command = Array<string | number>;

/** In-memory Redis behind the Upstash REST /pipeline and /multi-exec endpoints: the commands error reports use. */
function installMemoryRedis() {
  const strings = new Map<string, string>();
  /** Seconds to live, as last set by SET … EX or EXPIRE on a string key. */
  const ttls = new Map<string, number>();
  const zsets = new Map<string, Map<string, number>>();
  const zset = (key: string) => {
    let set = zsets.get(key);
    if (!set) zsets.set(key, (set = new Map()));
    return set;
  };
  const sorted = (key: string) => [...zset(key)].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([m]) => m);
  const run = (command: Command): unknown => {
    const [verb, key, ...rest] = command.map(String) as [string, string, ...string[]];
    switch (verb.toUpperCase()) {
      case 'GET': return strings.get(key) ?? null;
      case 'SET': {
        const flags = rest.slice(1).map((f) => f.toUpperCase());
        if (flags.includes('NX') && strings.has(key)) return null;
        if (flags.includes('XX') && !strings.has(key)) return null;
        strings.set(key, rest[0]!);
        const ex = flags.indexOf('EX');
        if (ex >= 0) ttls.set(key, Number(rest[ex + 2])); else ttls.delete(key);
        return 'OK';
      }
      case 'DEL': ttls.delete(key); return Number(strings.delete(key)) + Number(zsets.delete(key));
      case 'EXPIRE':
        if (!strings.has(key)) return Number(zsets.has(key));
        ttls.set(key, Number(rest[0]));
        return 1;
      case 'ZADD': {
        const isNew = !zset(key).has(rest[1]!);
        zset(key).set(rest[1]!, Number(rest[0]));
        return Number(isNew);
      }
      case 'ZREM': return rest.filter((member) => zset(key).delete(member)).length;
      case 'ZCARD': return zset(key).size;
      case 'ZREMRANGEBYSCORE': {
        const max = rest[1] === '+inf' ? Infinity : Number(rest[1]);
        let removed = 0;
        for (const [member, score] of zset(key)) if (score <= max && zset(key).delete(member)) removed++;
        return removed;
      }
      case 'ZREMRANGEBYRANK': {
        const members = sorted(key);
        const end = Number(rest[1]) < 0 ? members.length + Number(rest[1]) : Number(rest[1]);
        const doomed = members.slice(Number(rest[0]), end + 1);
        for (const member of doomed) zset(key).delete(member);
        return doomed.length;
      }
      case 'ZRANGE': {
        const members = sorted(key);
        const end = Number(rest[1]) < 0 ? members.length + Number(rest[1]) : Number(rest[1]);
        return members.slice(Number(rest[0]), end + 1);
      }
      case 'LPUSH': case 'LTRIM': return 'OK';
      case 'EVAL': {
        // compareAndDeleteRedisKey's script: delete KEYS[1] only if it still holds ARGV[1].
        const [, target, expected] = rest;
        if (strings.get(target!) !== expected) return 0;
        strings.delete(target!);
        return 1;
      }
      default: throw new Error(`memory redis: unsupported ${verb}`);
    }
  };
  const saved = { fetch: globalThis.fetch, url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN };
  let failNextRequests = 0;
  let delayMatching: ((body: Command[]) => boolean) | null = null;
  let loseResponseMatching: ((body: Command[]) => boolean) | null = null;
  const delayed: Command[][] = [];
  globalThis.fetch = (async (_input: unknown, init?: { body?: string }) => {
    if (failNextRequests > 0) {
      failNextRequests--;
      return { ok: false, status: 503, json: async () => ({}) };
    }
    const raw = JSON.parse(init?.body ?? '[]') as Command | Command[];
    // /pipeline and /multi-exec take a list of commands; the root endpoint takes one flat command.
    const single = typeof raw[0] === 'string';
    const body = (single ? [raw] : raw) as Command[];
    if (delayMatching?.(body)) {
      // The client times out, but the server still runs the request later.
      delayed.push(body);
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
    // Commands run when the request arrives, as on a real server, not when the response is read.
    const results = body.map((command) => ({ result: run(command) }));
    if (loseResponseMatching?.(body)) {
      // Redis committed the request, but the client never sees the reply.
      loseResponseMatching = null;
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
    return { ok: true, status: 200, json: async () => (single ? results[0] : results) };
  }) as unknown as typeof fetch;
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
  return {
    pendingCount: () => zset(PENDING_REPORTS_KEY).size,
    recordCount: () => [...strings.keys()].filter((key) => key.startsWith('trust:report:v1:')).length,
    /** The next n Redis requests fail at the transport, as an Upstash outage blip would. */
    failNext(n: number) { failNextRequests = n; },
    /** Matching requests time out at the client but stay queued at the server until runDelayed(). */
    delayWhere(match: ((body: Command[]) => boolean) | null) { delayMatching = match; },
    /** The next matching request commits in Redis but its response is lost. */
    loseResponseWhere(match: (body: Command[]) => boolean) { loseResponseMatching = match; },
    runDelayed() { for (const body of delayed.splice(0)) for (const command of body) run(command); },
    hasRecord: (id: string) => strings.has(ERROR_REPORT_KEY(id)),
    /** A record's TTL lapses while its id is still queued. */
    expireRecord(id: string) { strings.delete(ERROR_REPORT_KEY(id)); ttls.delete(ERROR_REPORT_KEY(id)); },
    ttl: (id: string) => ttls.get(ERROR_REPORT_KEY(id)),
    record: (id: string) => JSON.parse(strings.get(ERROR_REPORT_KEY(id)) ?? 'null') as { status: string } | null,
    restore() {
      globalThis.fetch = saved.fetch;
      if (saved.url === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = saved.url;
      if (saved.token === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = saved.token;
    },
  };
}

const ctxFrom = (ip: string, headers: Record<string, string> = {}) => ({
  request: new Request('https://api.worldmonitor.app/api/news/v1/submit-error-report', { method: 'POST', headers: { 'x-real-ip': ip, ...headers } }),
  pathParams: {},
  headers: {},
});

const submit = (ip: string) =>
  submitErrorReport(ctxFrom(ip), { message: 'This label is wrong for this story', storyId: '', url: '', contact: '', website: '' });

/** The i-th /64 inside 2001:db8:1::/48. */
const ipInAttackerSlash48 = (i: number) => `2001:db8:1:${i.toString(16)}::1`;

const bodyOf = (args: Parameters<typeof fetch>) =>
  JSON.parse(String((args[1] as { body?: string } | undefined)?.body ?? '[]')) as Command[];

const insertedReportId = (body: Command[]) => {
  const set = body.find(([verb, key]) => verb === 'SET' && String(key).startsWith('trust:report:v1:'));
  return set ? String(set[1]).slice('trust:report:v1:'.length) : '';
};

/**
 * Makes the next submission lose a race for its network's last slot: just
 * before its insert transaction (after its pre-check passed) a second
 * submission from the same network runs to completion and takes the slot.
 */
function installRace(hooks: {
  afterInsert?: (refusedId: string) => void | Promise<void>;
  onRequest?: (body: Command[], refusedId: string) => Promise<void>;
}) {
  const original = globalThis.fetch;
  let armed = true;
  let refusedId = '';
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    const body = bodyOf(args);
    const inserted = insertedReportId(body);
    if (armed && inserted) {
      armed = false;
      assert.equal((await submit('203.0.113.199')).status, 'received');
      refusedId = inserted;
      const response = await original(...args);
      await hooks.afterInsert?.(inserted);
      return response;
    }
    await hooks.onRequest?.(body, refusedId);
    return original(...args);
  }) as typeof fetch;
  return {
    refusedId: () => refusedId,
    restore: () => { globalThis.fetch = original; },
  };
}

/** Whether an operator's pending list offers this report. */
async function isListed(id: string): Promise<boolean> {
  const saved = process.env.TRUST_REVIEW_SECRET;
  process.env.TRUST_REVIEW_SECRET = 'list-secret';
  try {
    const listed = await listErrorReports(ctxFrom('192.0.2.1', { 'x-trust-review-key': 'list-secret' }), { status: 'pending' });
    return listed.reports.some((report) => report.id === id);
  } finally {
    if (saved === undefined) delete process.env.TRUST_REVIEW_SECRET; else process.env.TRUST_REVIEW_SECRET = saved;
  }
}

let redis: ReturnType<typeof installMemoryRedis>;
const savedSecret = process.env.TRUST_REVIEW_SECRET;
beforeEach(() => { redis = installMemoryRedis(); });
afterEach(() => {
  redis.restore();
  if (savedSecret === undefined) delete process.env.TRUST_REVIEW_SECRET; else process.env.TRUST_REVIEW_SECRET = savedSecret;
});

describe('reportSourceForIp groups callers by network', () => {
  it('IPv6 by /48, IPv4 and IPv4-mapped by /24, junk unchanged', () => {
    assert.equal(reportSourceForIp('2001:db8:1:2:aaaa::1'), '2001:db8:1::/48');
    assert.equal(reportSourceForIp('2001:DB8:1:ffff::9'), '2001:db8:1::/48');
    assert.notEqual(reportSourceForIp('2001:db8:2::1'), reportSourceForIp('2001:db8:1::1'));
    assert.equal(reportSourceForIp('203.0.113.7'), '203.0.113.0/24');
    assert.equal(reportSourceForIp('203.0.113.250'), '203.0.113.0/24');
    assert.equal(reportSourceForIp('::ffff:203.0.113.7'), '203.0.113.0/24');
    assert.equal(reportSourceForIp('::ffff:cb00:7107'), '203.0.113.0/24');
    assert.equal(reportSourceForIp('999.0.113.7'), '999.0.113.7');
    assert.equal(reportSourceForIp('unknown'), 'unknown');
  });
});

describe('submitErrorReport: one network cannot fill the shared review queue', () => {
  it('1,000 submissions from many /64s in one /48 leave room for an unrelated reader', async () => {
    let accepted = 0;
    for (let i = 0; i < PENDING_REPORTS_MAX; i++) {
      try {
        if ((await submit(ipInAttackerSlash48(i))).status === 'received') accepted++;
      } catch (err) {
        assert.equal((err as { statusCode?: number }).statusCode, 429);
      }
    }
    assert.equal(accepted, PENDING_REPORTS_PER_SOURCE_MAX);
    assert.equal(redis.pendingCount(), PENDING_REPORTS_PER_SOURCE_MAX);

    const alice = await submit('198.51.100.23');
    assert.equal(alice.status, 'received');
    assert.ok(redis.hasRecord(alice.reportId));
  });

  it('a network already at its cap is refused without writing anything', async () => {
    for (let i = 0; i < PENDING_REPORTS_PER_SOURCE_MAX; i++) await submit(`203.0.113.${i + 1}`);
    const original = globalThis.fetch;
    const sent: Command[] = [];
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      sent.push(...bodyOf(args));
      return original(...args);
    }) as typeof fetch;
    try {
      await assert.rejects(submit('203.0.113.200'), (err: { statusCode?: number }) => err.statusCode === 429);
    } finally {
      globalThis.fetch = original;
    }
    const writes = sent.filter(([verb]) => ['SET', 'ZADD', 'DEL', 'ZREM'].includes(String(verb)));
    assert.deepEqual(writes, [], 'nothing is inserted, so nothing can be stranded');
    assert.equal(redis.pendingCount(), PENDING_REPORTS_PER_SOURCE_MAX);
  });

  // The remaining cases need the one path that still inserts and then takes
  // back: two submissions from one network passing the pre-check together.
  // The second is slipped in after the first's pre-check, before its insert.

  it('a report that loses the race for the last slot is unlisted and frees its slot', async () => {
    for (let i = 0; i < PENDING_REPORTS_PER_SOURCE_MAX - 1; i++) await submit(`203.0.113.${i + 1}`);
    const race = installRace({});
    await assert.rejects(submit('203.0.113.200'), (err: { statusCode?: number }) => err.statusCode === 429);
    race.restore();
    assert.ok(race.refusedId(), 'the race was exercised');
    assert.equal(redis.pendingCount(), PENDING_REPORTS_PER_SOURCE_MAX);
    assert.equal(await isListed(race.refusedId()), false, 'the refused report is not offered for review');
  });

  it('a refused report is still taken back out when the first take-back request fails', async () => {
    for (let i = 0; i < PENDING_REPORTS_PER_SOURCE_MAX - 1; i++) await submit(`203.0.113.${i + 1}`);
    const race = installRace({ afterInsert: () => { redis.failNext(1); } });
    await assert.rejects(submit('203.0.113.200'), (err: { statusCode?: number }) => err.statusCode === 429);
    race.restore();
    assert.ok(race.refusedId(), 'the race was exercised');
    assert.equal(redis.pendingCount(), PENDING_REPORTS_PER_SOURCE_MAX);
    assert.equal(await isListed(race.refusedId()), false, 'the refused report is not offered for review');
  });

  it('a review that completes before the take-back starts is never deleted', async () => {
    process.env.TRUST_REVIEW_SECRET = 'review-secret';
    for (let i = 0; i < PENDING_REPORTS_PER_SOURCE_MAX - 1; i++) await submit(`203.0.113.${i + 1}`);
    let reviewed = false;
    const race = installRace({
      // An operator rejects the still-listed report after its insert, before the take-back runs.
      afterInsert: async (refusedId) => {
        await reviewErrorReport(ctxFrom('192.0.2.1', { 'x-trust-review-key': 'review-secret' }), {
          reportId: refusedId, decision: 'reject', publicNote: '',
        });
        reviewed = true;
      },
    });
    await assert.rejects(submit('203.0.113.200'), (err: { statusCode?: number }) => err.statusCode === 429);
    race.restore();
    assert.ok(reviewed, 'the review completed before the take-back');
    assert.equal(redis.record(race.refusedId())?.status, 'rejected', 'the completed review survives the take-back');
    assert.equal(redis.pendingCount(), PENDING_REPORTS_PER_SOURCE_MAX);
  });

  it('a take-back that times out but runs late, after a review, cannot delete the review', async () => {
    process.env.TRUST_REVIEW_SECRET = 'review-secret';
    for (let i = 0; i < PENDING_REPORTS_PER_SOURCE_MAX - 1; i++) await submit(`203.0.113.${i + 1}`);
    let unlistDelayed = false;
    const race = installRace({
      // The first unlist and every record delete time out at the client but stay queued at the server.
      afterInsert: () => redis.delayWhere((body) => {
        if (String(body[0]?.[0]).toUpperCase() === 'EVAL' || (body[0]?.[0] === 'DEL' && String(body[0]?.[1]).startsWith('trust:report:v1:'))) return true;
        if (!unlistDelayed && body[0]?.[0] === 'ZREM' && body[0]?.[1] === PENDING_REPORTS_KEY) return (unlistDelayed = true);
        return false;
      }),
    });
    await assert.rejects(submit('203.0.113.200'), (err: { statusCode?: number }) => err.statusCode === 429);
    race.restore();
    redis.delayWhere(null);
    const refusedId = race.refusedId();
    assert.ok(refusedId && unlistDelayed, 'the race and a late take-back were exercised');

    // However long the late requests take, an operator reviews the report first...
    await reviewErrorReport(ctxFrom('192.0.2.1', { 'x-trust-review-key': 'review-secret' }), {
      reportId: refusedId, decision: 'reject', publicNote: '',
    });
    // ...and only then do the timed-out take-back requests reach Redis.
    redis.runDelayed();
    assert.equal(redis.record(refusedId)?.status, 'rejected', 'a late take-back must not delete a completed review');
    assert.equal(redis.pendingCount(), PENDING_REPORTS_PER_SOURCE_MAX);
  });

  it('a review in progress when the take-back runs commits onto an intact record', async () => {
    process.env.TRUST_REVIEW_SECRET = 'review-secret';
    for (let i = 0; i < PENDING_REPORTS_PER_SOURCE_MAX - 1; i++) await submit(`203.0.113.${i + 1}`);
    let readDone!: () => void;
    const reviewHasRead = new Promise<void>((resolve) => { readDone = resolve; });
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve; });
    let review: Promise<unknown> | null = null;
    const race = installRace({
      // An operator's review reads the still-pending report, and the take-back runs before it commits.
      afterInsert: async (refusedId) => {
        review = reviewErrorReport(ctxFrom('192.0.2.1', { 'x-trust-review-key': 'review-secret' }), {
          reportId: refusedId, decision: 'reject', publicNote: '',
        });
        await reviewHasRead;
      },
      onRequest: async (body, refusedId) => {
        const commit = body.some(([verb, key, , flag]) => verb === 'SET' && key === ERROR_REPORT_KEY(refusedId) && flag === 'XX');
        if (!commit) return;
        readDone();
        await commitGate;
      },
    });
    await assert.rejects(submit('203.0.113.200'), (err: { statusCode?: number }) => err.statusCode === 429);
    releaseCommit();
    await review;
    race.restore();
    assert.equal(redis.record(race.refusedId())?.status, 'rejected', 'the review committed onto its record');
    assert.equal(redis.pendingCount(), PENDING_REPORTS_PER_SOURCE_MAX);
  });

  it('an insert that commits but whose reply is lost is taken back out, not left over the cap', async () => {
    for (let i = 0; i < PENDING_REPORTS_PER_SOURCE_MAX - 1; i++) await submit(`203.0.113.${i + 1}`);
    let lostId = '';
    redis.loseResponseWhere((body) => {
      lostId = insertedReportId(body);
      return lostId !== '';
    });
    await assert.rejects(submit('203.0.113.200'), (err: { statusCode?: number }) => err.statusCode === 503);
    assert.ok(lostId, 'the insert committed and its reply was lost');
    assert.equal(await isListed(lostId), false, 'a report the reader was told failed is not left pending');
    assert.equal(redis.pendingCount(), PENDING_REPORTS_PER_SOURCE_MAX - 1);
  });

  it('a kept report gets the full retention; a refused one keeps only a short-lived record', async () => {
    const kept = await submit('198.51.100.23');
    assert.equal(redis.ttl(kept.reportId), ERROR_REPORT_TTL_S);

    for (let i = 0; i < PENDING_REPORTS_PER_SOURCE_MAX - 1; i++) await submit(`203.0.113.${i + 1}`);
    const race = installRace({});
    await assert.rejects(submit('203.0.113.200'), (err: { statusCode?: number }) => err.statusCode === 429);
    race.restore();
    assert.ok(race.refusedId(), 'the race was exercised');
    const refusedTtl = redis.ttl(race.refusedId());
    assert.ok(refusedTtl !== undefined && refusedTtl <= PROVISIONAL_REPORT_TTL_S, `refused record lives ${refusedTtl}s, not the full retention`);
  });

  it('a kept report whose retention cannot be extended is answered 503 and not left pending', async () => {
    let extensionsFailed = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      const body = bodyOf(args);
      if (body[0]?.[0] === 'EXPIRE' && String(body[0]?.[1]).startsWith('trust:report:v1:')) {
        extensionsFailed++;
        redis.failNext(1);
      }
      return original(...args);
    }) as typeof fetch;
    try {
      await assert.rejects(submit('198.51.100.23'), (err: { statusCode?: number }) => err.statusCode === 503);
    } finally {
      globalThis.fetch = original;
    }
    assert.ok(extensionsFailed > 0, 'the extension was attempted');
    assert.equal(redis.pendingCount(), 0, 'a report whose record would expire early is not left pending');
  });

  it('a review gives a provisional record the full retention', async () => {
    process.env.TRUST_REVIEW_SECRET = 'review-secret';
    for (let i = 0; i < PENDING_REPORTS_PER_SOURCE_MAX - 1; i++) await submit(`203.0.113.${i + 1}`);
    const race = installRace({
      afterInsert: async (refusedId) => {
        await reviewErrorReport(ctxFrom('192.0.2.1', { 'x-trust-review-key': 'review-secret' }), {
          reportId: refusedId, decision: 'reject', publicNote: '',
        });
      },
    });
    await assert.rejects(submit('203.0.113.200'), (err: { statusCode?: number }) => err.statusCode === 429);
    race.restore();
    assert.equal(redis.record(race.refusedId())?.status, 'rejected');
    assert.equal(redis.ttl(race.refusedId()), ERROR_REPORT_TTL_S);
  });

  it('listing prunes a pending id whose record has lapsed, so it cannot hold a queue slot unseen', async () => {
    const lapsed = await submit('198.51.100.23');
    const live = await submit('198.51.100.24');
    redis.expireRecord(lapsed.reportId);
    assert.equal(await isListed(live.reportId), true);
    assert.equal(redis.pendingCount(), 1, 'the lapsed id no longer occupies the queue');
  });

  it('a lapsed report stranded by failed take-backs does not keep its network\'s slot', async () => {
    process.env.TRUST_REVIEW_SECRET = 'review-secret';
    const ids: string[] = [];
    for (let i = 0; i < PENDING_REPORTS_PER_SOURCE_MAX - 1; i++) ids.push((await submit(`203.0.113.${i + 1}`)).reportId);
    // Every take-back attempt fails, so the refused report stays queued in both sets...
    const race = installRace({ afterInsert: () => { redis.failNext(3); } });
    await assert.rejects(submit('203.0.113.200'), (err: { statusCode?: number }) => err.statusCode === 429);
    race.restore();
    assert.ok(race.refusedId(), 'the race was exercised');
    // ...until its provisional record lapses and an operator lists the queue.
    redis.expireRecord(race.refusedId());
    assert.equal(await isListed(race.refusedId()), false);

    // A review frees one live slot; the network now holds 9 live reports.
    await reviewErrorReport(ctxFrom('192.0.2.1', { 'x-trust-review-key': 'review-secret' }), {
      reportId: ids[0]!, decision: 'reject', publicNote: '',
    });
    assert.equal((await submit('203.0.113.201')).status, 'received', 'the lapsed id no longer counts against the network');
    // Live reports still hold every slot.
    await assert.rejects(submit('203.0.113.202'), (err: { statusCode?: number }) => err.statusCode === 429);
  });

  it('reclaiming a lapsed slot also frees its place in a full global queue', async () => {
    process.env.TRUST_REVIEW_SECRET = 'review-secret';
    const perNetwork = PENDING_REPORTS_PER_SOURCE_MAX;
    for (let n = 0; n < PENDING_REPORTS_MAX / perNetwork - 1; n++) {
      for (let i = 0; i < perNetwork; i++) await submit(`10.${n >> 8}.${n & 0xff}.${i + 1}`);
    }
    const ids: string[] = [];
    for (let i = 0; i < perNetwork - 1; i++) ids.push((await submit(`203.0.113.${i + 1}`)).reportId);
    const race = installRace({ afterInsert: () => { redis.failNext(3); } });
    await assert.rejects(submit('203.0.113.200'), (err: { statusCode?: number }) => err.statusCode === 429);
    race.restore();
    redis.expireRecord(race.refusedId());
    await reviewErrorReport(ctxFrom('192.0.2.1', { 'x-trust-review-key': 'review-secret' }), {
      reportId: ids[0]!, decision: 'reject', publicNote: '',
    });
    // 990 live elsewhere + 9 live here + 1 lapsed here: the queue looks full until the lapsed id is reclaimed.
    assert.equal(redis.pendingCount(), PENDING_REPORTS_MAX);
    assert.equal((await submit('203.0.113.201')).status, 'received');
    assert.equal(redis.pendingCount(), PENDING_REPORTS_MAX);
  });

  it('reviewing a report frees its slot for the same network', async () => {
    process.env.TRUST_REVIEW_SECRET = 'review-secret';
    const ids: string[] = [];
    for (let i = 0; i < PENDING_REPORTS_PER_SOURCE_MAX; i++) ids.push((await submit(`203.0.113.${i + 1}`)).reportId);
    await assert.rejects(submit('203.0.113.99'), (err: { statusCode?: number }) => err.statusCode === 429);

    await reviewErrorReport(ctxFrom('192.0.2.1', { 'x-trust-review-key': 'review-secret' }), {
      reportId: ids[0]!, decision: 'reject', publicNote: '',
    });
    assert.equal((await submit('203.0.113.99')).status, 'received');
  });

  it('the global cap still refuses once the queue holds 1,000 from distinct networks', async () => {
    const perNetwork = PENDING_REPORTS_PER_SOURCE_MAX;
    for (let n = 0; n < PENDING_REPORTS_MAX / perNetwork; n++) {
      for (let i = 0; i < perNetwork; i++) assert.equal((await submit(`10.${n >> 8}.${n & 0xff}.${i + 1}`)).status, 'received');
    }
    assert.equal(redis.pendingCount(), PENDING_REPORTS_MAX);
    assert.equal((await submit('198.51.100.23')).status, 'queue-full');
    assert.equal(redis.pendingCount(), PENDING_REPORTS_MAX);
  });
});
