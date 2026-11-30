import { type Infer, v } from "convex/values";
import { internalAction, internalMutation, type MutationCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { signupPendingNoticeValidator } from "./lib/signupAlertValidators";
import { internal } from "./_generated/api";
import { ResendSendError, sendResendEmail } from "./lib/resendEmail";
import {
  EMAIL_ACCENT,
  EMAIL_RED,
  emailCard,
  emailFactRow,
  emailFacts,
  emailFrame,
  emailHeading,
  emailNote,
  escapeEmailHtml,
} from "../shared/email-frame";

// Sign-up collapse alarm (#11546). #10493 broke account creation from the
// header on 2026-11-11 19:27 UTC; new accounts fell from ~4/h to ~0.8/h for
// 2.5 days and nothing alerted. An hourly cron counts new `users` rows (one per
// account, stamped `firstSeenAt` on insert) and emails the owner when the last
// six hours fall far below the same six hours of the previous week.

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ADMIN_EMAIL = "elie@worldmonitor.app";

/**
 * Every threshold of the alarm, in one place.
 *
 * - WINDOW_HOURS: the window is the last 6 whole hours, cut at the top of the
 *   hour. Shorter windows hold too few sign-ups (~24 at normal volume) to tell
 *   a collapse from a quiet stretch; longer ones detect later.
 * - BASELINE_DAYS: the same 6 clock hours on each of the previous 7 days,
 *   so the daily curve cancels out. The baseline is the lower of their MEDIAN
 *   and the same hours one week ago:
 *   - Median, not mean. Replayed on production sign-ups from 2026-10-05 to
 *     11-30, the mean false-alarmed once (11-23 01:00-07:00: 9 against a mean
 *     of 30.3 lifted by the 11-17 spike; the median was 23). A collapse that
 *     has run for days also drags the mean down, while the median holds until
 *     the collapse covers 4 of the 7 days.
 *   - Capped by the same weekday last week, so a weekend low (~60% of a
 *     weekday) is compared with last weekend, not with a weekday median. On
 *     simulated weeks with 60% weekends and Poisson noise this cut false
 *     alarms by about 3.5x, and the first alert came no later.
 *   - WEEKLY_CAP_MIN_RATIO: the cap is skipped when last week's window was
 *     itself a collapse (under 30% of the median). Otherwise last week's
 *     incident would become this week's baseline and blind the check for a
 *     day. A higher cut-off skips the cap on more noisy weekend windows: on
 *     the simulated weeks, 0.4 raised false alarms from 16% to 19% of runs.
 *   - While an episode is open, the baseline never drops below the one the
 *     episode opened with. A collapse that runs for 4 of the 7 days would
 *     otherwise pull the median down to its own level and go quiet, or send
 *     a false recovery.
 * - TRIP_RATIO: alert below 30% of baseline. The 11-12 incident ran at ~20%.
 *   In the production replay the lowest ratio outside the incident was 33%
 *   (10-16 04:00-10:00), so the line has little headroom. 25% would still
 *   have caught the incident at the same hour.
 * - CLEAR_RATIO / CLEAR_TICKS: an episode ends only after 3 consecutive hours
 *   at or above 60%. Overnight windows hold few sign-ups, so one burst during
 *   a collapse can lift a window over 60% for an hour or two; it must not
 *   send a recovery.
 * - MIN_BASELINE: below a baseline of 8 sign-ups per window the window is not
 *   judged at all, so quiet hours and a young deployment never alert.
 * - REALERT_MS: at most one alert email per 12h. A collapse that lasts longer
 *   is re-announced every 12h for as long as it stays under the trip line; a
 *   re-collapse within 12h of the last alert is not emailed again.
 */
export const SIGNUP_COLLAPSE = {
  WINDOW_HOURS: 6,
  BASELINE_DAYS: 7,
  WEEKLY_CAP_MIN_RATIO: 0.3,
  TRIP_RATIO: 0.3,
  CLEAR_RATIO: 0.6,
  CLEAR_TICKS: 3,
  MIN_BASELINE: 8,
  REALERT_MS: 12 * HOUR_MS,
  // Rows read per window. Normal volume is ~25; the cap only bounds the read.
  MAX_WINDOW_ROWS: 2000,
  // A stored, unsent email is replayed with the same Idempotency-Key for this
  // long. Resend keeps a key for 24h, so a retry inside it can never mail twice.
  PENDING_NOTICE_MAX_AGE_MS: 20 * HOUR_MS,
} as const;

export type SignupWindowStatus = "collapsed" | "between" | "clear" | "insufficient";

export type SignupWindowEvaluation = {
  current: number;
  baseline: number;
  ratio: number | null;
  status: SignupWindowStatus;
};

export type SignupAlertState = {
  active: boolean;
  activeSince?: number;
  /** The baseline when the episode opened; the floor for it while open. */
  episodeBaseline?: number;
  alertedThisEpisode: boolean;
  lastAlertAt?: number;
  lastRecoveryAt?: number;
  clearTicks: number;
  /** windowEnd of the last clear check counted, so a window counts once. */
  lastClearWindowEnd?: number;
};

export const INITIAL_SIGNUP_ALERT_STATE: SignupAlertState = {
  active: false,
  alertedThisEpisode: false,
  clearTicks: 0,
};

type Window = { start: number; end: number };

/** The current window and its baseline windows, cut at the top of the hour. */
export function signupWindowBounds(now: number): { current: Window; baseline: Window[] } {
  const end = Math.floor(now / HOUR_MS) * HOUR_MS;
  const start = end - SIGNUP_COLLAPSE.WINDOW_HOURS * HOUR_MS;
  const baseline: Window[] = [];
  for (let d = 1; d <= SIGNUP_COLLAPSE.BASELINE_DAYS; d++) {
    baseline.push({ start: start - d * DAY_MS, end: end - d * DAY_MS });
  }
  return { current: { start, end }, baseline };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[mid - 1] ?? 0) + upper) / 2;
}

/**
 * `baselineCounts[d - 1]` is the window d days back, so the last entry is the
 * same weekday a week ago. `heldBaseline` is the open episode's baseline.
 */
export function evaluateSignupWindow(
  current: number,
  baselineCounts: number[],
  heldBaseline?: number,
): SignupWindowEvaluation {
  const mid = median(baselineCounts);
  const sameWeekday = baselineCounts[baselineCounts.length - 1] ?? 0;
  const capped = sameWeekday >= SIGNUP_COLLAPSE.WEEKLY_CAP_MIN_RATIO * mid ? Math.min(mid, sameWeekday) : mid;
  const baseline = Math.max(capped, heldBaseline ?? 0);
  if (baseline < SIGNUP_COLLAPSE.MIN_BASELINE) {
    return { current, baseline, ratio: null, status: "insufficient" };
  }
  const ratio = current / baseline;
  const status: SignupWindowStatus = ratio < SIGNUP_COLLAPSE.TRIP_RATIO
    ? "collapsed"
    : ratio >= SIGNUP_COLLAPSE.CLEAR_RATIO ? "clear" : "between";
  return { current, baseline, ratio, status };
}

/** One hourly tick. Pure: the caller sends `notify` and then stores `next`. */
export function stepSignupAlert(
  state: SignupAlertState,
  evaluation: SignupWindowEvaluation,
  now: number,
): { next: SignupAlertState; notify: "alert" | "recovery" | null } {
  const next: SignupAlertState = { ...state };
  if (evaluation.status !== "clear") next.lastClearWindowEnd = undefined;
  if (evaluation.status === "collapsed") {
    next.clearTicks = 0;
    const mayAlert = state.lastAlertAt === undefined || now - state.lastAlertAt >= SIGNUP_COLLAPSE.REALERT_MS;
    if (!state.active) {
      next.active = true;
      next.activeSince = now;
      next.episodeBaseline = evaluation.baseline;
      next.alertedThisEpisode = false;
    }
    if (mayAlert) {
      next.lastAlertAt = now;
      next.alertedThisEpisode = true;
      return { next, notify: "alert" };
    }
    return { next, notify: null };
  }
  if (evaluation.status === "clear") {
    if (!state.active) return { next: { ...next, clearTicks: 0, lastClearWindowEnd: undefined }, notify: null };
    // CLEAR_TICKS means distinct hourly windows: a second run inside the same
    // hour (a manual run, a retried cron) re-reads the same window.
    const windowEnd = signupWindowBounds(now).current.end;
    if (state.lastClearWindowEnd === windowEnd) return { next, notify: null };
    // Consecutive means the stored clear window is exactly one hour earlier. A
    // missed run leaves an hour unseen, so the streak starts over.
    const consecutive = state.lastClearWindowEnd !== undefined && windowEnd - state.lastClearWindowEnd === HOUR_MS;
    next.lastClearWindowEnd = windowEnd;
    next.clearTicks = consecutive ? state.clearTicks + 1 : 1;
    if (next.clearTicks < SIGNUP_COLLAPSE.CLEAR_TICKS) return { next, notify: null };
    const announce = state.alertedThisEpisode;
    const ended: SignupAlertState = {
      active: false,
      alertedThisEpisode: false,
      clearTicks: 0,
      lastAlertAt: state.lastAlertAt,
      lastRecoveryAt: announce ? now : state.lastRecoveryAt,
    };
    return { next: ended, notify: announce ? "recovery" : null };
  }
  // "between" or "insufficient": hold the episode, restart the clear streak.
  next.clearTicks = 0;
  return { next, notify: null };
}

/** One cron tick from raw counts: what the action runs, and what tests replay. */
export function runSignupCheck(
  state: SignupAlertState,
  current: number,
  baselineCounts: number[],
  now: number,
): { evaluation: SignupWindowEvaluation; next: SignupAlertState; notify: "alert" | "recovery" | null } {
  const evaluation = evaluateSignupWindow(current, baselineCounts, state.active ? state.episodeBaseline : undefined);
  return { evaluation, ...stepSignupAlert(state, evaluation, now) };
}

type PendingNotice = Infer<typeof signupPendingNoticeValidator>;

/**
 * Every episode field, spelled out, so a patch sets each one, and clears the
 * optional ones that are absent, and touches nothing else on the row.
 */
function statePatch(state: SignupAlertState) {
  return {
    active: state.active,
    activeSince: state.activeSince,
    episodeBaseline: state.episodeBaseline,
    alertedThisEpisode: state.alertedThisEpisode,
    lastAlertAt: state.lastAlertAt,
    lastRecoveryAt: state.lastRecoveryAt,
    clearTicks: state.clearTicks,
    lastClearWindowEnd: state.lastClearWindowEnd,
  };
}

function stateOf(row: Doc<"signupAlertState"> | null): SignupAlertState {
  if (!row) return { ...INITIAL_SIGNUP_ALERT_STATE };
  return {
    active: row.active,
    activeSince: row.activeSince,
    episodeBaseline: row.episodeBaseline,
    alertedThisEpisode: row.alertedThisEpisode,
    lastAlertAt: row.lastAlertAt,
    lastRecoveryAt: row.lastRecoveryAt,
    clearTicks: row.clearTicks,
    lastClearWindowEnd: row.lastClearWindowEnd,
  };
}

function isLive(notice: PendingNotice | undefined, now: number): notice is PendingNotice {
  return notice !== undefined && now - notice.createdAt < SIGNUP_COLLAPSE.PENDING_NOTICE_MAX_AGE_MS;
}

async function readStateRow(ctx: MutationCtx) {
  return ctx.db
    .query("signupAlertState")
    .withIndex("by_key", (q) => q.eq("key", "global"))
    .unique();
}

/**
 * The whole decision, in one transaction: count the windows, step the state,
 * and either store the next state (nothing to send) or claim the email to
 * send. Convex runs mutations serializably, so two overlapping runs cannot
 * both decide from the same row.
 *
 * The row has exactly two writers, and each patches only its own fields:
 * - this mutation writes the episode fields and the last-check fields when it
 *   sends nothing, and only `pendingNotice` when it claims an email;
 * - `confirmSignupNotice` applies the claimed `nextState` and clears
 *   `pendingNotice`, and only for the key that was sent.
 * While a live notice is pending, nothing but its confirmation moves the
 * episode: a later run replays the same email, or waits.
 */
export const claimSignupCheck = internalMutation({
  args: { now: v.number() },
  handler: async (ctx, { now }) => {
    const bounds = signupWindowBounds(now);
    const countWindow = async (w: Window) => {
      const rows = await ctx.db
        .query("users")
        .withIndex("by_firstSeenAt", (q) => q.gte("firstSeenAt", w.start).lt("firstSeenAt", w.end))
        .take(SIGNUP_COLLAPSE.MAX_WINDOW_ROWS);
      return rows.length;
    };
    const current = await countWindow(bounds.current);
    const baselineCounts: number[] = [];
    for (const w of bounds.baseline) baselineCounts.push(await countWindow(w));

    const row = await readStateRow(ctx);
    const state = stateOf(row);
    const { evaluation, next, notify } = runSignupCheck(state, current, baselineCounts, now);
    const summary = { status: evaluation.status, current, baseline: evaluation.baseline };
    const checked = { lastCheckedAt: now, lastCurrent: current, lastBaseline: evaluation.baseline };
    const pending = isLive(row?.pendingNotice, now) ? row?.pendingNotice : undefined;

    if (pending) {
      // An earlier email is unconfirmed. Replay it when this run wants the
      // same email; otherwise leave the episode alone until it resolves.
      if (row) await ctx.db.patch(row._id, checked);
      return { ...summary, notice: notify === pending.kind ? pending : null };
    }
    if (!notify) {
      if (row) await ctx.db.patch(row._id, { ...statePatch(next), ...checked });
      else await ctx.db.insert("signupAlertState", { key: "global", ...statePatch(next), ...checked });
      return { ...summary, notice: null };
    }
    const activeSince = notify === "alert" ? next.activeSince : state.activeSince;
    const email = signupEmail(notify, { windowStart: bounds.current.start, windowEnd: bounds.current.end, baselineCounts }, evaluation, activeSince);
    const notice: PendingNotice = {
      kind: notify,
      idempotencyKey: `signup-collapse/${notify}/${now}`,
      subject: email.subject,
      html: email.html,
      createdAt: now,
      nextState: next,
    };
    if (row) await ctx.db.patch(row._id, { pendingNotice: notice, ...checked });
    else await ctx.db.insert("signupAlertState", { key: "global", ...statePatch(state), ...checked, pendingNotice: notice });
    return { ...summary, notice };
  },
});

/**
 * The send of `idempotencyKey` succeeded at `now`: apply its state and clear
 * it. The email's timestamp is the delivery time, not the claim time, so a
 * send that kept failing for hours still waits a full REALERT_MS before the
 * next alert.
 */
export const confirmSignupNotice = internalMutation({
  args: { idempotencyKey: v.string(), now: v.number() },
  handler: async (ctx, { idempotencyKey, now }): Promise<{ applied: boolean }> => {
    const row = await readStateRow(ctx);
    const pending = row?.pendingNotice;
    if (!row || !pending || pending.idempotencyKey !== idempotencyKey) return { applied: false };
    const sentAt = pending.kind === "alert" ? { lastAlertAt: now } : { lastRecoveryAt: now };
    await ctx.db.patch(row._id, { ...statePatch({ ...pending.nextState, ...sentAt }), pendingNotice: undefined });
    return { applied: true };
  },
});

function formatCount(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function isoHour(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

function signupEmail(
  kind: "alert" | "recovery",
  inputs: { windowStart: number; windowEnd: number; baselineCounts: number[] },
  evaluation: SignupWindowEvaluation,
  activeSince: number | undefined,
): { subject: string; html: string } {
  const baseline = formatCount(evaluation.baseline);
  const pct = evaluation.ratio === null ? "n/a" : `${Math.round(evaluation.ratio * 100)}%`;
  const window = `${isoHour(inputs.windowStart)} to ${isoHour(inputs.windowEnd)}`;
  const facts = emailFacts(
    emailFactRow("Window", escapeEmailHtml(window)) +
    emailFactRow("New accounts", String(evaluation.current)) +
    emailFactRow("Baseline", escapeEmailHtml(`${baseline} (same hours, previous ${SIGNUP_COLLAPSE.BASELINE_DAYS} days: the median, or last week if lower)`)) +
    emailFactRow("Ratio", escapeEmailHtml(pct)) +
    emailFactRow("Previous days", escapeEmailHtml(inputs.baselineCounts.join(", "))) +
    (activeSince !== undefined ? emailFactRow("Low since", escapeEmailHtml(isoHour(activeSince))) : ""),
  );
  if (kind === "alert") {
    const title = `${evaluation.current} new accounts in 6h, against ${baseline} normally`;
    return {
      subject: `[WM] Sign-ups collapsed: ${evaluation.current} in 6h vs ${baseline} baseline (${pct})`,
      html: emailFrame({
        preheader: title,
        kicker: "Ops alert",
        accent: EMAIL_RED,
        bodyHtml: `${emailHeading(title, escapeEmailHtml(`Below ${Math.round(SIGNUP_COLLAPSE.TRIP_RATIO * 100)}% of baseline. Counted from Convex users.firstSeenAt.`))}
      ${emailCard(facts, { color: EMAIL_RED })}
      ${emailNote("This check cannot see traffic. Check visitor counts in Umami first: if traffic fell too, the cause is upstream of sign-up. If traffic is normal, try creating an account from the header and the /pro page, compare with Clerk's created count, and look at deploys merged in the hours before the window.")}
      ${emailNote(`Repeats at most every ${SIGNUP_COLLAPSE.REALERT_MS / HOUR_MS}h while it lasts. A recovery email follows when sign-ups are back above ${Math.round(SIGNUP_COLLAPSE.CLEAR_RATIO * 100)}% for ${SIGNUP_COLLAPSE.CLEAR_TICKS} hours.`)}`,
        footerNote: "Sent to the World Monitor ops inbox by the signup-collapse-check cron.",
      }),
    };
  }
  const title = `Sign-ups are back: ${evaluation.current} new accounts in 6h`;
  return {
    subject: `[WM] Sign-ups recovered: ${evaluation.current} in 6h vs ${baseline} baseline (${pct})`,
    html: emailFrame({
      preheader: title,
      kicker: "Ops alert",
      accent: EMAIL_ACCENT,
      bodyHtml: `${emailHeading(title, escapeEmailHtml(`At or above ${Math.round(SIGNUP_COLLAPSE.CLEAR_RATIO * 100)}% of baseline for ${SIGNUP_COLLAPSE.CLEAR_TICKS} hourly checks.`))}
      ${emailCard(facts)}`,
      footerNote: "Sent to the World Monitor ops inbox by the signup-collapse-check cron.",
    }),
  };
}

/**
 * Hourly cron. `claimSignupCheck` decides and claims; this action only sends
 * the claimed email and confirms it. A failed or suppressed send leaves the
 * claim in place, and the next run replays it under the same Idempotency-Key,
 * so a send that timed out after Resend accepted it is not mailed twice.
 */
export const checkSignupCollapse = internalAction({
  args: {},
  handler: async (ctx): Promise<{
    status: SignupWindowStatus;
    current: number;
    baseline: number;
    notified: "alert" | "recovery" | null;
  }> => {
    const claim = await ctx.runMutation(internal.signupHealth.claimSignupCheck, { now: Date.now() });
    const { notice, ...summary } = claim;
    if (!notice) return { ...summary, notified: null };
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error("[signupHealth] RESEND_API_KEY not set; sign-up alert not sent");
      return { ...summary, notified: null };
    }
    let sent: boolean;
    try {
      const result = await sendResendEmail(ctx, {
        apiKey,
        from: "World Monitor <noreply@worldmonitor.app>",
        to: ADMIN_EMAIL,
        subject: notice.subject,
        html: notice.html,
        replyTo: null,
        purpose: "transactional",
        idempotencyKey: notice.idempotencyKey,
      });
      sent = result.sent;
    } catch (err) {
      const status = err instanceof ResendSendError ? err.status : "request error";
      throw new Error(`[signupHealth] Resend failed (${status})`);
    }
    if (!sent) {
      console.warn(`[signupHealth] sign-up ${notice.kind} skipped: ${ADMIN_EMAIL} is suppressed`);
      return { ...summary, notified: null };
    }
    await ctx.runMutation(internal.signupHealth.confirmSignupNotice, { idempotencyKey: notice.idempotencyKey, now: Date.now() });
    console.warn(`[signupHealth] sign-up ${notice.kind}: ${summary.current} in 6h vs ${formatCount(summary.baseline)} baseline`);
    return { ...summary, notified: notice.kind };
  },
});
