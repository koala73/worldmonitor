import {
  DEFAULT_REPLY_TO,
  ResendSendError,
  fetchResendWithRateLimitRetry,
} from "../lib/resendEmail";
import { extractDomain } from "../lib/emailShape";
import { isReservedTestEmailDomain } from "./_reservedTestEmail";

export const RESEND_EMAILS_BATCH_URL = "https://api.resend.com/emails/batch";
export const RESEND_BATCH_MAX_SIZE = 100;
export const BROADCAST_FROM_DOMAIN = "mail.worldmonitor.app";
export const DEFAULT_BROADCAST_FROM = `WorldMonitor <news@${BROADCAST_FROM_DOMAIN}>`;
export const BROADCAST_FROM_ENV = "BROADCAST_FROM_EMAIL";
export const DEFAULT_BROADCAST_REPLY_TO = DEFAULT_REPLY_TO;
export const DEFAULT_BATCH_PACING_MS = 400;
export const MIN_BATCH_PACING_MS = 334;

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_USER_AGENT = "worldmonitor-convex-broadcast/1.0 (+https://worldmonitor.app)";
// RFC 5321 caps forward/reverse-path at 256 octets including angle brackets (254 bare).
const MAX_EMAIL_LENGTH = 254;
const LOCAL_PART_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type BroadcastBatchTag = {
  name: string;
  value: string;
};

export type BroadcastBatchMessage = {
  from?: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  headers?: Record<string, string>;
  tags?: readonly BroadcastBatchTag[];
};

export type BroadcastBatchSendOptions = {
  idempotencyKey: string;
  stillWanted?: () => Promise<boolean>;
  onHttpAttempt?: () => Promise<boolean | void>;
  onFetchStart?: () => void;
};

export type BroadcastBatchSendOutcome =
  | { status: "sent"; ids: Array<string | null> }
  | { status: "withdrawn" };

export interface BroadcastBatchTransport {
  readonly name: string;
  readonly maxBatchSize: number;
  sendBatch(
    messages: readonly BroadcastBatchMessage[],
    options: BroadcastBatchSendOptions,
  ): Promise<BroadcastBatchSendOutcome>;
}

export type EmailValidationResult =
  | { ok: true; normalizedEmail: string }
  | { ok: false; reason: "empty" | "malformed" | "reserved_domain" };

function extractSenderMailbox(from: string): string | null {
  if (/[\r\n]/.test(from)) return null;
  const trimmed = from.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.includes("<") || trimmed.includes(">")) {
    const match = /^[^<>]*<([^<>]+)>$/.exec(trimmed);
    return match ? match[1]!.trim() : null;
  }
  return trimmed;
}

export function resolveBroadcastFrom(override?: string): string {
  const candidate = override?.trim() || process.env[BROADCAST_FROM_ENV]?.trim();
  const resolved = candidate && candidate.length > 0 ? candidate : DEFAULT_BROADCAST_FROM;
  const mailbox = extractSenderMailbox(resolved);
  const validated = mailbox ? validateBroadcastEmail(mailbox) : null;
  const domain = validated?.ok ? extractDomain(validated.normalizedEmail) : null;
  if (domain !== BROADCAST_FROM_DOMAIN) {
    throw new Error(
      `[batchTransport] invalid_broadcast_from_domain: "${resolved}" must use the dedicated marketing subdomain "${BROADCAST_FROM_DOMAIN}"`,
    );
  }
  return resolved;
}

export function sanitizeResendTagValue(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 256);
  return cleaned.length > 0 ? cleaned : "unknown";
}

export const BATCH_WAVE_METRIC_PREFIX = "batch_wave:";

/** Namespace self-managed `/emails/batch` wave metrics separately from legacy Resend `broadcast_id`s. */
export function batchWaveMetricId(waveId: string): string {
  const raw = waveId.startsWith(BATCH_WAVE_METRIC_PREFIX)
    ? waveId.slice(BATCH_WAVE_METRIC_PREFIX.length)
    : waveId;
  return `${BATCH_WAVE_METRIC_PREFIX}${sanitizeResendTagValue(raw)}`;
}

export function buildChunkIdempotencyKey(runId: string, chunkIndex: number): string {
  return `wm-batch:${runId}:${chunkIndex}`;
}

export function buildBisectIdempotencyKey(
  baseKey: string,
  start: number,
  end: number,
): string {
  return `${baseKey}:${start}-${end}`;
}

export function validateBroadcastEmail(raw: string): EmailValidationResult {
  if (typeof raw !== "string") return { ok: false, reason: "empty" };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false, reason: "empty" };
  if (trimmed.length > MAX_EMAIL_LENGTH || /[\r\n\t\s]/.test(trimmed)) {
    return { ok: false, reason: "malformed" };
  }
  const domain = extractDomain(trimmed);
  if (!domain) return { ok: false, reason: "malformed" };
  const at = trimmed.indexOf("@");
  const local = trimmed.slice(0, at);
  if (
    local.length === 0 ||
    local.length > 64 ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..") ||
    !LOCAL_PART_RE.test(local)
  ) {
    return { ok: false, reason: "malformed" };
  }
  if (isReservedTestEmailDomain(trimmed)) {
    return { ok: false, reason: "reserved_domain" };
  }
  const labels = domain.split(".");
  if (labels.length < 2 || labels[labels.length - 1]!.length < 2) {
    return { ok: false, reason: "malformed" };
  }
  if (!labels.every((label) => DOMAIN_LABEL_RE.test(label))) {
    return { ok: false, reason: "malformed" };
  }
  return { ok: true, normalizedEmail: trimmed.toLowerCase() };
}

export function buildResendBatchItemPayload(
  message: BroadcastBatchMessage,
  defaultFrom: string,
  defaultReplyTo: string,
): Record<string, unknown> {
  const item: Record<string, unknown> = {
    from: message.from?.trim() || defaultFrom,
    to: [message.to],
    subject: message.subject,
    html: message.html,
    text: message.text,
    reply_to: message.replyTo?.trim() || defaultReplyTo,
  };
  if (message.headers && Object.keys(message.headers).length > 0) {
    item.headers = message.headers;
  }
  if (message.tags && message.tags.length > 0) {
    item.tags = message.tags;
  }
  return item;
}

export async function computeBatchPayloadHash(
  messages: readonly BroadcastBatchMessage[],
  defaultFrom: string,
  defaultReplyTo: string,
): Promise<string> {
  const payload = messages.map((message) =>
    buildResendBatchItemPayload(message, defaultFrom, defaultReplyTo),
  );
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export type ResendBatchTransportOptions = {
  apiKey: string;
  defaultFrom?: string;
  defaultReplyTo?: string;
  timeoutMs?: number;
  userAgent?: string;
  fetchImpl?: typeof fetch;
};

export class ResendBatchTransport implements BroadcastBatchTransport {
  readonly name = "resend-batch";
  readonly maxBatchSize = RESEND_BATCH_MAX_SIZE;
  private readonly apiKey: string;
  private readonly defaultFrom: string;
  private readonly defaultReplyTo: string;
  private readonly timeoutMs: number;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ResendBatchTransportOptions) {
    this.apiKey = options.apiKey;
    this.defaultFrom = resolveBroadcastFrom(options.defaultFrom);
    this.defaultReplyTo = options.defaultReplyTo?.trim() || DEFAULT_BROADCAST_REPLY_TO;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  }

  async sendBatch(
    messages: readonly BroadcastBatchMessage[],
    options: BroadcastBatchSendOptions,
  ): Promise<BroadcastBatchSendOutcome> {
    if (messages.length === 0) {
      return { status: "sent", ids: [] };
    }
    if (messages.length > this.maxBatchSize) {
      throw new Error(
        `[ResendBatchTransport] batch size ${messages.length} exceeds max ${this.maxBatchSize}`,
      );
    }

    const payload = messages.map((message) =>
      buildResendBatchItemPayload(message, this.defaultFrom, this.defaultReplyTo),
    );
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.apiKey}`,
      "User-Agent": this.userAgent,
      "Idempotency-Key": options.idempotencyKey,
    };

    class RetryWithdrawnError extends Error {}

    let attempt = 0;
    const doFetch = async () => {
      if (attempt > 0 && options.onHttpAttempt) {
        const waited = await options.onHttpAttempt();
        // If pacing added an extra wait after fetchResendWithRateLimitRetry checked
        // stillWanted, re-check eligibility immediately before the retry POST.
        if (waited !== false && options.stillWanted && !(await options.stillWanted())) {
          throw new RetryWithdrawnError();
        }
      }
      attempt++;
      options.onFetchStart?.();
      return await this.fetchImpl(RESEND_EMAILS_BATCH_URL, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    };

    let res: Response | null;
    try {
      res = options.stillWanted
        ? await fetchResendWithRateLimitRetry(doFetch, options.stillWanted)
        : await fetchResendWithRateLimitRetry(doFetch);
    } catch (err) {
      if (err instanceof RetryWithdrawnError) {
        return { status: "withdrawn" };
      }
      throw err;
    }

    if (res === null) {
      return { status: "withdrawn" };
    }
    if (!res.ok) {
      const errorBody = typeof res.text === "function" ? await res.text().catch(() => "") : "";
      throw new ResendSendError(res.status, errorBody);
    }

    const json =
      typeof res.json === "function"
        ? ((await res.json().catch(() => null)) as {
            data?: Array<{ id?: unknown }>;
          } | null)
        : null;
    const ids = messages.map((_, idx) => {
      const id = json?.data?.[idx]?.id;
      return typeof id === "string" ? id : null;
    });
    return { status: "sent", ids };
  }
}

export class BatchPacer {
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private lastCallAt: number | null = null;

  constructor(options?: {
    pacingMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    nextAllowedAt?: number | null;
  }) {
    const requested = options?.pacingMs ?? DEFAULT_BATCH_PACING_MS;
    if (!Number.isFinite(requested)) {
      throw new Error(
        `[BatchPacer] invalid_pacing_ms: pacingMs must be a finite number (received ${requested})`,
      );
    }
    this.minIntervalMs = Math.max(requested, MIN_BATCH_PACING_MS);
    this.now = options?.now ?? (() => Date.now());
    this.sleep =
      options?.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    if (options?.nextAllowedAt !== undefined && options.nextAllowedAt !== null) {
      this.lastCallAt = options.nextAllowedAt - this.minIntervalMs;
    }
  }

  get intervalMs(): number {
    return this.minIntervalMs;
  }

  get nextAllowedAt(): number | null {
    return this.lastCallAt === null ? null : this.lastCallAt + this.minIntervalMs;
  }

  /** How long waitTurn() would sleep right now without mutating pacing state. */
  remainingWaitMs(): number {
    if (this.lastCallAt === null) return 0;
    return Math.max(0, this.lastCallAt + this.minIntervalMs - this.now());
  }

  async waitTurn(): Promise<boolean> {
    const current = this.now();
    let waited = false;
    if (this.lastCallAt !== null) {
      const elapsed = current - this.lastCallAt;
      const remaining = this.minIntervalMs - elapsed;
      if (remaining > 0) {
        await this.sleep(remaining);
        waited = true;
      }
    }
    this.lastCallAt = this.now();
    return waited;
  }

  /** Record the actual moment an HTTP send begins (e.g. after a slow dispatch claim). */
  recordSendStart(): void {
    this.lastCallAt = this.now();
  }
}

export type SentBatchRecipient = {
  email: string;
  messageId: string | null;
};

export type RejectedBatchRecipient = {
  email: string;
  status: number;
  body: string;
};

export type StillWantedReason =
  | "active"
  | "stopped"
  | "lease_lost"
  | "recipients_changed"
  | "budget_exhausted"
  | "rejection_breaker";
export type StillWantedOutcome = boolean | StillWantedReason;

export type BisectSendResult = {
  sent: SentBatchRecipient[];
  rejected: RejectedBatchRecipient[];
  withdrawn: boolean;
  withdrawalReason?: Exclude<StillWantedReason, "active">;
  attempts: number;
  rootRejectedBy422?: boolean;
  nextBisectSliceSize?: number;
};

export class BatchPartialSendError extends Error {
  readonly causeError: unknown;
  readonly sent: SentBatchRecipient[];
  readonly rejected: RejectedBatchRecipient[];
  readonly failedIdempotencyKey: string | null;

  constructor(
    causeError: unknown,
    sent: SentBatchRecipient[],
    rejected: RejectedBatchRecipient[],
    failedIdempotencyKey: string | null = null,
  ) {
    const msg = causeError instanceof Error ? causeError.message : String(causeError);
    super(msg);
    this.name = "BatchPartialSendError";
    this.causeError = causeError;
    this.sent = sent;
    this.rejected = rejected;
    this.failedIdempotencyKey = failedIdempotencyKey;
  }
}

export function isRecipientValidationError(body: string): boolean {
  const normalized = body.toLowerCase();
  if (
    /\b(from|sender|reply_to|reply-to|subject|html|text|headers?|tags?|api[_ ]?key|idempotency|domain is not verified|not verified|testing emails?|verify a domain|quota|rate limit|limit exceeded|daily limit|monthly limit|unauthorized|forbidden)\b/.test(
      normalized,
    )
  ) {
    return false;
  }
  return /(?:invalid\s+(?:`to`|\bto\b(?:\s+field|\[\d+\])?)|\bto\[\d+\]|\bthe\s+`?to`?\s+field\b|\binvalid\s+(?:recipient|recipients|email\s+address|email|mailbox)\b|\bmalformed\s+email\b|\brecipients?\s+(?:is|are)\s+invalid\b|\bemail\s+(?:address\s+)?is\s+invalid\b|\bbad\s+recipient\b)/.test(
    normalized,
  );
}

function normalizeStillWantedOutcome(outcome: StillWantedOutcome): StillWantedReason {
  if (outcome === true) return "active";
  if (outcome === false) return "stopped";
  return outcome;
}

export async function sendChunkWithBisect(args: {
  transport: BroadcastBatchTransport;
  messages: readonly BroadcastBatchMessage[];
  baseIdempotencyKey: string;
  pacer?: BatchPacer;
  stillWanted?: (slice: readonly BroadcastBatchMessage[]) => Promise<StillWantedOutcome>;
  onBeforeFirstSend?: (info: {
    idempotencyKey: string;
    slice: readonly BroadcastBatchMessage[];
  }) => Promise<StillWantedOutcome>;
  /**
   * Optional wall-clock deadline (epoch ms). Checked before each non-root bisect
   * sub-slice and before pacing waits so slow waves yield and persist progress
   * before exceeding the action time limit.
   */
  deadlineAt?: number;
  now?: () => number;
  /**
   * Resume a previously bisected chunk at a narrower initial batch size so slow
   * waves make strictly monotonic progress across continuations.
   */
  initialSliceSize?: number;
  /**
   * Optional predicate checked after each rejected leaf inside bisect. Returning
   * true stops further bisecting immediately with withdrawalReason
   * "rejection_breaker" so the caller can halt without traversing the rest of
   * the tree.
   */
  shouldAbortOnRejections?: (stats: {
    sentCount: number;
    rejectedCount: number;
    remainingCount: number;
  }) => boolean;
}): Promise<BisectSendResult> {
  const {
    transport,
    messages,
    baseIdempotencyKey,
    pacer,
    stillWanted,
    onBeforeFirstSend,
    deadlineAt,
    shouldAbortOnRejections,
  } = args;
  const now = args.now ?? (() => Date.now());
  const sent: SentBatchRecipient[] = [];
  const rejected: RejectedBatchRecipient[] = [];
  let withdrawn = false;
  let withdrawalReason: Exclude<StillWantedReason, "active"> | undefined;
  let attempts = 0;
  let firstSendClaimed = false;
  let rootRejectedBy422 = false;
  let nextBisectSliceSize: number | undefined;

  function hasBudgetFor(waitMs: number): boolean {
    if (deadlineAt === undefined) return true;
    return now() + Math.max(0, waitMs) < deadlineAt;
  }

  async function checkStillWanted(
    slice: readonly BroadcastBatchMessage[],
  ): Promise<StillWantedReason> {
    if (!stillWanted) return "active";
    const reason = normalizeStillWantedOutcome(await stillWanted(slice));
    if (reason !== "active") {
      withdrawalReason = reason;
    }
    return reason;
  }

  async function sendRange(
    start: number,
    end: number,
    isFirstAttempt: boolean,
  ): Promise<void> {
    if (withdrawn || start > end) return;
    const sliceSize = end - start + 1;
    const preWaitMs = pacer ? pacer.remainingWaitMs() : 0;
    if (
      deadlineAt !== undefined &&
      (!isFirstAttempt || preWaitMs > 0) &&
      !hasBudgetFor(preWaitMs)
    ) {
      withdrawn = true;
      withdrawalReason = "budget_exhausted";
      nextBisectSliceSize = sliceSize;
      return;
    }

    const slice = messages.slice(start, end + 1);
    if ((await checkStillWanted(slice)) !== "active") {
      withdrawn = true;
      return;
    }

    const idempotencyKey =
      start === 0 && end === messages.length - 1
        ? baseIdempotencyKey
        : buildBisectIdempotencyKey(baseIdempotencyKey, start, end);

    if (pacer) {
      const waitMs = pacer.remainingWaitMs();
      if (
        deadlineAt !== undefined &&
        (!isFirstAttempt || waitMs > 0) &&
        !hasBudgetFor(waitMs)
      ) {
        withdrawn = true;
        withdrawalReason = "budget_exhausted";
        nextBisectSliceSize = sliceSize;
        return;
      }
      const waited = await pacer.waitTurn();
      if (waited) {
        if (deadlineAt !== undefined && !isFirstAttempt && !hasBudgetFor(0)) {
          withdrawn = true;
          withdrawalReason = "budget_exhausted";
          nextBisectSliceSize = sliceSize;
          return;
        }
        if ((await checkStillWanted(slice)) !== "active") {
          withdrawn = true;
          return;
        }
      }
    }

    if (!firstSendClaimed && onBeforeFirstSend) {
      firstSendClaimed = true;
      const beforeReason = normalizeStillWantedOutcome(
        await onBeforeFirstSend({ idempotencyKey, slice }),
      );
      if (beforeReason !== "active") {
        withdrawn = true;
        withdrawalReason = beforeReason;
        return;
      }
    }

    // Anchor the spacing window to the actual POST start (after any slow dispatch
    // claim mutation) so consecutive POST starts always stay >= intervalMs apart.
    pacer?.recordSendStart();
    attempts++;

    try {
      const retryStillWanted =
        stillWanted || deadlineAt !== undefined
          ? async () => {
              const retryWaitMs = pacer ? pacer.remainingWaitMs() : 0;
              if (!hasBudgetFor(retryWaitMs)) {
                withdrawalReason = "budget_exhausted";
                nextBisectSliceSize = sliceSize;
                return false;
              }
              if (!stillWanted) return true;
              return (await checkStillWanted(slice)) === "active";
            }
          : undefined;
      const outcome = await transport.sendBatch(slice, {
        idempotencyKey,
        stillWanted: retryStillWanted,
        onHttpAttempt: pacer ? () => pacer.waitTurn() : undefined,
        onFetchStart: pacer ? () => pacer.recordSendStart() : undefined,
      });
      if (outcome.status === "withdrawn") {
        withdrawn = true;
        withdrawalReason ??= "stopped";
        return;
      }
      for (let i = 0; i < slice.length; i++) {
        sent.push({
          email: slice[i]!.to,
          messageId: outcome.ids[i] ?? null,
        });
      }
    } catch (err) {
      if (
        err instanceof ResendSendError &&
        (err.status === 422 || err.status === 400) &&
        isRecipientValidationError(err.body)
      ) {
        if (isFirstAttempt) {
          rootRejectedBy422 = true;
        }
        if (slice.length === 1) {
          rejected.push({
            email: slice[0]!.to,
            status: err.status,
            body: err.body,
          });
          if (
            shouldAbortOnRejections?.({
              sentCount: sent.length,
              rejectedCount: rejected.length,
              remainingCount: messages.length - sent.length - rejected.length,
            })
          ) {
            withdrawn = true;
            withdrawalReason = "rejection_breaker";
          }
          return;
        }
        const mid = Math.floor((start + end) / 2);
        await sendRange(start, mid, false);
        await sendRange(mid + 1, end, false);
        return;
      }
      if (sent.length > 0 || rejected.length > 0) {
        throw new BatchPartialSendError(err, sent, rejected, idempotencyKey);
      }
      throw err;
    }
  }

  if (messages.length > 0) {
    const clampedInitialSliceSize =
      args.initialSliceSize !== undefined &&
      Number.isFinite(args.initialSliceSize) &&
      args.initialSliceSize >= 1 &&
      args.initialSliceSize < messages.length
        ? Math.floor(args.initialSliceSize)
        : undefined;
    try {
      if (clampedInitialSliceSize !== undefined) {
        await sendRange(0, clampedInitialSliceSize - 1, true);
        if (!withdrawn) {
          await sendRange(clampedInitialSliceSize, messages.length - 1, false);
        }
      } else {
        await sendRange(0, messages.length - 1, true);
      }
    } catch (err) {
      if (err instanceof BatchPartialSendError) throw err;
      if (sent.length > 0 || rejected.length > 0) {
        throw new BatchPartialSendError(err, sent, rejected, baseIdempotencyKey);
      }
      throw err;
    }
  }

  return {
    sent,
    rejected,
    withdrawn,
    ...(withdrawalReason ? { withdrawalReason } : {}),
    attempts,
    ...(rootRejectedBy422 ? { rootRejectedBy422: true } : {}),
    ...(nextBisectSliceSize !== undefined ? { nextBisectSliceSize } : {}),
  };
}
