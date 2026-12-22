import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { sendResendEmail } from "../lib/resendEmail";
import { ADMIN_EMAIL } from "../lifecycle/readout";
import {
  EMAIL_RED,
  emailCard,
  emailFrame,
  emailHeading,
  escapeEmailHtml,
} from "../../shared/email-frame";
import type { FetchLike } from "./adapters/index";
import { writeDigestHealthMeta, writeDigestHealthMetaChecked } from "./dispatch";
import { utcDateString } from "./types";

const READOUT_FROM = "World Monitor <noreply@worldmonitor.app>";

export type WatchdogFailureReason = "missing" | "pending_overdue" | "abandoned";

export interface WatchdogResult {
  date: string;
  healthy: boolean;
  reason?: WatchdogFailureReason;
  healthMetaWritten: boolean;
  fallbackAlertSent: boolean;
}

/**
 * Independent 03:30 UTC (07:30 GST) watchdog checking whether today's daily digest reached
 * `status === "sent"` in `readoutRuns`.
 * - Happy path: read-only on Convex (zero OCC writes), writes `status: "ok"`
 *   to `seed-meta:readout:digest` (plus `readout:digest:last-run` & activation
 *   marker), sends zero emails.
 * - Unhealthy path: writes `status: "error"` with a closed-enum `reason` to
 *   `seed-meta:readout:digest`, logs structured `console.error` for Sentry/Axiom,
 *   and attempts one fallback alert under `digest-watchdog/<date>` (swallowing
 *   Resend errors so the health key and Sentry log always land even during a
 *   total Resend outage).
 */
export async function runDigestWatchdogCheck(
  ctx: {
    runQuery: (ref: unknown, args: Record<string, unknown>) => Promise<unknown>;
  },
  args: { date?: string } = {},
  deps: {
    now?: number;
    fetchImpl?: FetchLike;
    env?: Record<string, string | undefined>;
    sendEmail?: typeof sendResendEmail;
    to?: string;
  } = {},
): Promise<WatchdogResult> {
  const now = deps.now ?? Date.now();
  const todayStr = utcDateString(now);
  const dateStr = args.date ?? todayStr;
  const isToday = dateStr === todayStr;

  const row = (await ctx.runQuery(internal.readouts.ledger.getDigestByDate, {
    date: dateStr,
  })) as { status?: string; sentAt?: number; retryCount?: number } | null;

  if (row?.status === "sent") {
    const healthMetaWritten = isToday
      ? await writeDigestHealthMeta({
          status: "ok",
          date: dateStr,
          now,
          sentAt: row.sentAt ?? now,
          redisUrl: deps.env?.UPSTASH_REDIS_REST_URL,
          redisToken: deps.env?.UPSTASH_REDIS_REST_TOKEN,
          fetchImpl: deps.fetchImpl,
        })
      : false;
    return {
      date: dateStr,
      healthy: true,
      healthMetaWritten,
      fallbackAlertSent: false,
    };
  }

  const reason: WatchdogFailureReason = !row
    ? "missing"
    : row.status === "abandoned"
      ? "abandoned"
      : "pending_overdue";

  const healthMetaOutcome = isToday
    ? await writeDigestHealthMetaChecked({
        status: "error",
        date: dateStr,
        now,
        reason,
        redisUrl: deps.env?.UPSTASH_REDIS_REST_URL,
        redisToken: deps.env?.UPSTASH_REDIS_REST_TOKEN,
        fetchImpl: deps.fetchImpl,
      })
    : "failed";

  // Atomic Redis guard: a concurrent delivery already recorded `status: "ok"`
  // for this UTC date, so skip the error alarm entirely.
  if (healthMetaOutcome === "skipped_ok") {
    return {
      date: dateStr,
      healthy: true,
      healthMetaWritten: false,
      fallbackAlertSent: false,
    };
  }

  // Re-check the ledger right before logging/alerting to close the window where
  // a late retry committed `status: "sent"` after our initial read.
  const rechecked = (await ctx.runQuery(internal.readouts.ledger.getDigestByDate, {
    date: dateStr,
  })) as { status?: string; sentAt?: number } | null;

  if (rechecked?.status === "sent") {
    const healed = isToday
      ? await writeDigestHealthMeta({
          status: "ok",
          date: dateStr,
          now,
          sentAt: rechecked.sentAt ?? now,
          redisUrl: deps.env?.UPSTASH_REDIS_REST_URL,
          redisToken: deps.env?.UPSTASH_REDIS_REST_TOKEN,
          fetchImpl: deps.fetchImpl,
        })
      : false;
    return {
      date: dateStr,
      healthy: true,
      healthMetaWritten: healed,
      fallbackAlertSent: false,
    };
  }

  const healthMetaWritten = healthMetaOutcome === "written";

  console.error(
    JSON.stringify({
      event: "readout_digest_watchdog_alarm",
      date: dateStr,
      reason,
      retryCount: row?.retryCount ?? 0,
      healthMetaWritten,
      at: now,
    }),
  );

  const subject = `[WM] [ALERT] Daily readout digest ${dateStr} failed (${reason})`;
  const detail =
    reason === "missing"
      ? `No daily readout digest row exists for ${dateStr} at 03:30 UTC. The 02:00 UTC dispatcher cron may not have fired or crashed before claiming.`
      : reason === "abandoned"
        ? `Daily readout digest for ${dateStr} was abandoned after permanent delivery failure or suppression.`
        : `Daily readout digest for ${dateStr} is still pending at 03:30 UTC (retries attempted: ${row?.retryCount ?? 0}).`;

  const html = emailFrame({
    preheader: `Daily readout digest ${dateStr} did not deliver (${reason})`,
    kicker: "Digest watchdog",
    accent: EMAIL_RED,
    bodyHtml:
      emailHeading(`Daily readout digest ${dateStr} missed`, escapeEmailHtml(`Watchdog check · ${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC`)) +
      emailCard(
        `<div style="font-size: 13px; color: #fca5a5; line-height: 1.5;">${escapeEmailHtml(detail)}</div>`,
        { label: `Watchdog alarm · ${reason}`, color: EMAIL_RED },
      ),
    footerNote: "Independent 03:30 UTC (07:30 GST) WorldMonitor readout digest watchdog.",
  });
  const text = `${subject}\n\n${detail}\n`;

  let fallbackAlertSent = false;
  const resendApiKey = deps.env?.RESEND_API_KEY ?? process.env.RESEND_API_KEY ?? "";
  const sendEmail = deps.sendEmail ?? sendResendEmail;
  if (resendApiKey) {
    try {
      const res = await sendEmail(ctx as never, {
        apiKey: resendApiKey,
        from: READOUT_FROM,
        to: deps.to ?? ADMIN_EMAIL,
        replyTo: null,
        subject,
        html,
        text,
        purpose: "transactional",
        idempotencyKey: `digest-watchdog/${dateStr}`,
      });
      fallbackAlertSent = res.sent;
    } catch (err) {
      // sentry-coverage-ok fallback Resend send is best-effort during an outage; seed-meta:readout:digest error status is already persisted
      console.error(
        JSON.stringify({
          event: "readout_digest_watchdog_fallback_failed",
          date: dateStr,
          reason,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  return {
    date: dateStr,
    healthy: false,
    reason,
    healthMetaWritten,
    fallbackAlertSent,
  };
}

export const checkDailyDigestDelivery = internalAction({
  args: {
    date: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Development skips dispatch, so a missing digest is expected.
    if (process.env.CONVEX_IS_DEV === "true") return { fallbackAlertSent: false, reason: "development" };
    return runDigestWatchdogCheck(ctx as never, args);
  },
});
