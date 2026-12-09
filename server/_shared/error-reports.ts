/**
 * Reader error reports (#9093). A reader says a label or story is wrong; the
 * report is stored for an operator and never applied automatically. Accepting
 * one publishes only the operator's public note to the label log; the
 * reader's message and contact stay private.
 *
 * Storage: one JSON record per report (90-day TTL), a pending queue and a
 * reviewed list as sorted sets. The pending queue is bounded: when it is full,
 * new reports are refused rather than evicting older ones, so spam can never
 * push a real report out unseen. No single network (IPv6 /48, IPv4 /24) may
 * hold more than PENDING_REPORTS_PER_SOURCE_MAX pending reports, so filling
 * the queue takes 100 separate networks rather than one free routed /48.
 */
import { runRedisPipeline, runRedisTransaction, type RedisCommandResult } from './redis';
import { correctionEntry, labelChangeCommands } from './label-history';
import { timingSafeEqual } from './internal-auth';

export const ERROR_REPORT_KEY = (id: string) => `trust:report:v1:${id}`;
export const PENDING_REPORTS_KEY = 'trust:reports:pending:v1';
export const REVIEWED_REPORTS_KEY = 'trust:reports:reviewed:v1';
export const PENDING_REPORTS_MAX = 1000;
/** Pending reports one network may hold at once; a review frees its slot. */
export const PENDING_REPORTS_PER_SOURCE_MAX = 10;
const PENDING_SOURCE_KEY = (source: string) => `trust:reports:pending-source:v1:${source}`;
const ROLLBACK_ATTEMPTS = 3;
const REVIEWED_REPORTS_MAX = 500;
const LIST_LIMIT = 200;
export const ERROR_REPORT_TTL_S = 90 * 24 * 60 * 60;
const ERROR_REPORT_TTL_MS = ERROR_REPORT_TTL_S * 1000;
/**
 * A report's record is written with this short TTL and extended to
 * ERROR_REPORT_TTL_S only once the report is confirmed kept, so a refused
 * report's record expires on its own. Far beyond the few requests between.
 */
export const PROVISIONAL_REPORT_TTL_S = 600;
const REVIEW_LOCK_KEY = (id: string) => `trust:report-review-lock:v1:${id}`;
/** A crashed review frees its report after this. */
const REVIEW_LOCK_TTL_S = 60;

export const TRUST_REVIEW_HEADER = 'x-trust-review-key';

export type ErrorReportStatus = 'pending' | 'accepted' | 'rejected';

export interface StoredErrorReport {
  id: string;
  status: ErrorReportStatus;
  message: string;
  storyId: string;
  url: string;
  contact: string;
  createdAt: number;
  reviewedAt: number;
  publicNote: string;
  /** Hash of the submitter's network (reportSourceForIp); '' on reports stored before it existed. Never on the wire. */
  source: string;
}

/** A network bucket as a stored key part: hashed, so neither records nor key names hold an address prefix. */
export async function hashReportSource(network: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`trust-report-source:${network}`));
  return [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** True only when TRUST_REVIEW_SECRET is set and the request carries it. Unset → nobody is an operator. */
export async function isTrustReviewer(request: Request): Promise<boolean> {
  const secret = process.env.TRUST_REVIEW_SECRET;
  if (!secret) return false;
  return timingSafeEqual(request.headers.get(TRUST_REVIEW_HEADER) ?? '', secret);
}

function parseReport(raw: unknown): StoredErrorReport | null {
  if (typeof raw !== 'string') return null;
  try {
    const value = JSON.parse(raw) as Partial<StoredErrorReport>;
    if (typeof value.id !== 'string' || typeof value.message !== 'string') return null;
    if (value.status !== 'pending' && value.status !== 'accepted' && value.status !== 'rejected') return null;
    return {
      id: value.id,
      status: value.status,
      message: value.message,
      storyId: typeof value.storyId === 'string' ? value.storyId : '',
      url: typeof value.url === 'string' ? value.url : '',
      contact: typeof value.contact === 'string' ? value.contact : '',
      createdAt: Number(value.createdAt) || 0,
      reviewedAt: Number(value.reviewedAt) || 0,
      publicNote: typeof value.publicNote === 'string' ? value.publicNote : '',
      source: typeof value.source === 'string' ? value.source : '',
    };
  } catch {
    return null;
  }
}

const confirmed = (results: RedisCommandResult[], count: number) =>
  results.length === count && results.every((result) => !result.error);

/**
 * 'received', 'queue-full', 'source-full' when the submitter's network already
 * holds its share of the queue, or 'unavailable' when Redis could not confirm
 * the write.
 *
 * A pre-check prunes ids whose records have expired and counts the queue and
 * the network's set; a submission refused there (the network or queue is
 * already full, as under a flood) writes nothing. Otherwise one transaction
 * inserts the report into both and recounts; that recount, not the
 * pre-check, is the strict cap. A report that lands past either cap, which
 * only happens when submissions race past the pre-check together, is refused
 * and taken back out (takeBackRefusedReport): two concurrent submissions at
 * the edge may both be refused, never both kept. This path runs without EVAL
 * because the self-hosted Redis REST proxy rejects it.
 */
export async function storeErrorReport(report: StoredErrorReport): Promise<'received' | 'queue-full' | 'source-full' | 'unavailable'> {
  const cutoff = report.createdAt - ERROR_REPORT_TTL_MS;
  const sourceKey = PENDING_SOURCE_KEY(report.source);
  const check = [
    ['ZREMRANGEBYSCORE', PENDING_REPORTS_KEY, '-inf', cutoff],
    ['ZREMRANGEBYSCORE', sourceKey, '-inf', cutoff],
    ['ZCARD', PENDING_REPORTS_KEY],
    ['ZCARD', sourceKey],
  ];
  const counts = await runRedisPipeline(check);
  if (!confirmed(counts, check.length)) return 'unavailable';
  let queuedBefore = Number(counts[2]!.result);
  let fromSourceBefore = Number(counts[3]!.result);
  if (fromSourceBefore >= PENDING_REPORTS_PER_SOURCE_MAX) {
    const reclaimed = await dropLapsedSourceMembers(sourceKey);
    if (reclaimed === null) return 'unavailable';
    fromSourceBefore = reclaimed.live;
    // The lapsed ids left the queue too.
    queuedBefore -= reclaimed.dropped;
  }
  if (fromSourceBefore >= PENDING_REPORTS_PER_SOURCE_MAX) return 'source-full';
  if (queuedBefore >= PENDING_REPORTS_MAX) return 'queue-full';

  const commands = [
    ['SET', ERROR_REPORT_KEY(report.id), JSON.stringify(report), 'NX', 'EX', PROVISIONAL_REPORT_TTL_S],
    ['ZADD', PENDING_REPORTS_KEY, report.createdAt, report.id],
    ['ZADD', sourceKey, report.createdAt, report.id],
    ['EXPIRE', sourceKey, ERROR_REPORT_TTL_S],
    ['ZCARD', PENDING_REPORTS_KEY],
    ['ZCARD', sourceKey],
  ];
  const results = await runRedisTransaction(commands);
  if (!confirmed(results, commands.length)) {
    // The insert may have committed with its reply lost. The reader is told it
    // failed, so take it back out rather than leave it pending, possibly past a cap.
    await takeBackRefusedReport(report.id, sourceKey);
    return 'unavailable';
  }
  const queued = Number(results[commands.length - 2]!.result);
  const fromSource = Number(results[commands.length - 1]!.result);
  if (fromSource <= PENDING_REPORTS_PER_SOURCE_MAX && queued <= PENDING_REPORTS_MAX) {
    // Kept: give the record its full retention. EXPIRE only ever lengthens it
    // here (a review rewrites it with the full TTL too), so a retry is safe.
    for (let attempt = 0; attempt < ROLLBACK_ATTEMPTS; attempt++) {
      if (confirmed(await runRedisPipeline([['EXPIRE', ERROR_REPORT_KEY(report.id), ERROR_REPORT_TTL_S]]), 1)) return 'received';
    }
    // Its record would expire within minutes and leave an unreviewable id pending.
    await takeBackRefusedReport(report.id, sourceKey);
    return 'unavailable';
  }
  await takeBackRefusedReport(report.id, sourceKey);
  return fromSource > PENDING_REPORTS_PER_SOURCE_MAX ? 'source-full' : 'queue-full';
}

/**
 * A network that looks full may be holding ids whose records have lapsed: a
 * report whose take-back never confirmed keeps only its provisional TTL, and
 * once that lapses nobody can review it to free the slot. Drops those ids from
 * the network's set and the queue and returns the live and dropped counts, or
 * null when Redis is unreadable. A queued id always has its record (both are
 * written in one transaction), so a missing record means it lapsed; live ones
 * keep their slots. Runs only when the network is at its cap, keeping the
 * common path at one round trip.
 */
async function dropLapsedSourceMembers(sourceKey: string): Promise<{ live: number; dropped: number } | null> {
  const [members] = await runRedisPipeline([['ZRANGE', sourceKey, 0, -1]]);
  if (!members || members.error || !Array.isArray(members.result)) return null;
  const ids = members.result.filter((id): id is string => typeof id === 'string');
  if (ids.length === 0) return { live: 0, dropped: 0 };
  const records = await runRedisPipeline(ids.map((id) => ['GET', ERROR_REPORT_KEY(id)]));
  if (records.length !== ids.length || records.some((record) => record.error)) return null;
  const lapsed = ids.filter((_, i) => records[i]!.result === null);
  if (lapsed.length > 0) {
    const pruned = await runRedisPipeline([['ZREM', sourceKey, ...lapsed], ['ZREM', PENDING_REPORTS_KEY, ...lapsed]]);
    if (!confirmed(pruned, 2)) return null;
  }
  return { live: ids.length - lapsed.length, dropped: lapsed.length };
}

/**
 * Takes a refused report (or one whose insert was not confirmed) back out of
 * the queue and its network's set, retrying until Redis confirms it. Left in
 * place it would hold both slots for the full TTL.
 *
 * The record itself is never deleted; unlisted, it expires with its short
 * provisional TTL (PROVISIONAL_REPORT_TTL_S). That keeps every ordering with
 * an operator's review consistent, including a request that Redis runs after
 * the client timed out on it: the ZREMs are a no-op on a reviewed report (the
 * review already took it out of the pending sets), and a review that read the
 * report before the take-back still commits onto its record, which its SET
 * gives the full retention. If the slots are never confirmed free, the report
 * stays listed (and reviewable) until its record lapses, after which an
 * operator listing drops its id from the queue and the network's next
 * submission at its cap drops it from the network's set
 * (dropLapsedSourceMembers).
 */
async function takeBackRefusedReport(id: string, sourceKey: string): Promise<void> {
  const unlist = [
    ['ZREM', PENDING_REPORTS_KEY, id],
    ['ZREM', sourceKey, id],
  ];
  for (let attempt = 0; attempt < ROLLBACK_ATTEMPTS; attempt++) {
    if (confirmed(await runRedisTransaction(unlist), unlist.length)) return;
  }
  console.warn(`[error-reports] refused report ${id} could not be taken back out of the queue`);
}

/**
 * Pending reports oldest first, or reviewed reports newest first; null when
 * Redis is unreadable. Ids whose records have expired are pruned first, so
 * they cannot fill the page or the queue.
 */
export async function listErrorReports(status: 'pending' | 'reviewed', now = Date.now()): Promise<StoredErrorReport[] | null> {
  const key = status === 'pending' ? PENDING_REPORTS_KEY : REVIEWED_REPORTS_KEY;
  const results = await runRedisPipeline([
    ['ZREMRANGEBYSCORE', key, '-inf', now - ERROR_REPORT_TTL_MS],
    status === 'pending' ? ['ZRANGE', key, 0, LIST_LIMIT - 1] : ['ZREVRANGE', key, 0, LIST_LIMIT - 1],
  ]);
  const ids = results[1];
  if (results.length !== 2 || !ids || ids.error || !Array.isArray(ids.result)) return null;
  const keys = ids.result.filter((id): id is string => typeof id === 'string');
  if (keys.length === 0) return [];
  const records = await runRedisPipeline(keys.map((id) => ['GET', ERROR_REPORT_KEY(id)]));
  if (records.length !== keys.length || records.some((record) => record.error)) return null;
  if (status === 'pending') {
    // A pending id always has its record (they are written together), so a
    // missing one has lapsed: a report whose take-back never confirmed keeps
    // only its provisional TTL. Drop the id so it cannot hold a queue slot unseen.
    const lapsed = keys.filter((_, i) => records[i]!.result === null);
    if (lapsed.length > 0) await runRedisPipeline([['ZREM', PENDING_REPORTS_KEY, ...lapsed]]);
  }
  // A record that expired between the prune and the read is skipped, not shown empty.
  return records.map((record) => parseReport(record.result)).filter((r): r is StoredErrorReport => r !== null);
}

/** true when this caller now reviews the report alone, false when another review holds it, 'unavailable' on error. */
export async function claimReview(id: string): Promise<boolean | 'unavailable'> {
  const [lock] = await runRedisPipeline([['SET', REVIEW_LOCK_KEY(id), String(Date.now()), 'NX', 'EX', REVIEW_LOCK_TTL_S]]);
  if (!lock || lock.error) return 'unavailable';
  return lock.result === 'OK';
}

export async function releaseReview(id: string): Promise<void> {
  await runRedisPipeline([['DEL', REVIEW_LOCK_KEY(id)]]);
}

export async function readErrorReport(id: string): Promise<StoredErrorReport | null | 'unavailable'> {
  const [record] = await runRedisPipeline([['GET', ERROR_REPORT_KEY(id)]]);
  if (!record || record.error) return 'unavailable';
  return parseReport(record.result);
}

/**
 * Record a decision in one transaction: the record, the queue move and, when
 * accepting, the label-log entry commit together or not at all. The caller
 * holds the review claim. Returns the reviewed report, or 'unavailable' when
 * the transaction was not confirmed (nothing applied; the report stays pending).
 */
export async function reviewErrorReport(
  report: StoredErrorReport,
  decision: 'accepted' | 'rejected',
  publicNote: string,
  now: number,
): Promise<StoredErrorReport | 'unavailable'> {
  const reviewed: StoredErrorReport = { ...report, status: decision, reviewedAt: now, publicNote };
  const commands = [
    ['SET', ERROR_REPORT_KEY(report.id), JSON.stringify(reviewed), 'XX', 'EX', ERROR_REPORT_TTL_S],
    ['ZREM', PENDING_REPORTS_KEY, report.id],
    ...(report.source ? [['ZREM', PENDING_SOURCE_KEY(report.source), report.id]] : []),
    ['ZADD', REVIEWED_REPORTS_KEY, now, report.id],
    ['ZREMRANGEBYRANK', REVIEWED_REPORTS_KEY, 0, -(REVIEWED_REPORTS_MAX + 1)],
    ...(decision === 'accepted' ? labelChangeCommands(correctionEntry(report, publicNote, now)) : []),
  ];
  return confirmed(await runRedisTransaction(commands), commands.length) ? reviewed : 'unavailable';
}
