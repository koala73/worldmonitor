/**
 * Weekly readout for the sign-in "Create an account" escape (#11510).
 *
 * The sign-in code card's escape link (#11499) and its three Umami events
 * (#11536) went live on 2026-11-30. This emails the owner the same kind of
 * scorecard as the lifecycle readout (#11616): every Monday during the 14-day
 * window, then a final readout once the window is complete.
 *
 * Sources, read one UTC day at a time (Umami answers a one-day query in about
 * a second and times out on a two-week one):
 *   - Umami API: counts of `sign-up-escape-shown|clicked|completed`, and their
 *     `surface` split. Needs UMAMI_API_USERNAME / UMAMI_API_PASSWORD (a
 *     view-only Umami account).
 *   - Clerk Backend API: new accounts per day (`users/count` by `created_at`).
 *
 * A failed source does not skip the email: it is sent with a warning card, so
 * a broken read is visible instead of silent. Aggregate counts only, no PII.
 */

import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { ResendSendError, sendResendEmail } from "../lib/resendEmail";
import { ADMIN_EMAIL, isoWeekKey, WEEKLY_READOUT_RETRY_MAX_AGE_MS } from "../lifecycle/readout";
import {
  EMAIL_ACCENT,
  EMAIL_AMBER,
  EMAIL_RED,
  emailCard,
  emailFactRow,
  emailFacts,
  emailFrame,
  emailHeading,
  emailNote,
  escapeEmailHtml,
} from "../../shared/email-frame";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** #11536 merged and deployed; the events start here. */
export const ESCAPE_EXPERIMENT_START_MS = Date.parse("2026-11-30T04:21:00Z");
export const ESCAPE_EXPERIMENT_DAYS = 14;
export const ESCAPE_EXPERIMENT_END_MS = ESCAPE_EXPERIMENT_START_MS + ESCAPE_EXPERIMENT_DAYS * DAY_MS;
/** The Monday cron after the window closes sends the final readout; later runs skip. */
export const ESCAPE_READOUT_LAST_SEND_MS = ESCAPE_EXPERIMENT_END_MS + 7 * DAY_MS;

/**
 * Frozen on 2026-11-30 from the Clerk Backend API (issue #11510 comment):
 * new accounts on the 14 full UTC days before #11499 deployed
 * (2026-11-29 10:42 UTC). Frozen because live Clerk counts fall as accounts
 * are deleted. Daily range 57 to 204.
 */
export const ESCAPE_BASELINE = {
  label: "2026-11-15 to 2026-11-28",
  accounts: 1438,
  days: 14,
  minDay: 57,
  maxDay: 204,
} as const;

/** The issue's thresholds for the rise in new accounts. */
export const ESCAPE_PASS_RISE_PCT = 15;
export const ESCAPE_KILL_RISE_PCT = 5;

const ESCAPE_EVENTS = {
  shown: "sign-up-escape-shown",
  clicked: "sign-up-escape-clicked",
  completed: "sign-up-escape-completed",
} as const;
type EscapeStep = keyof typeof ESCAPE_EVENTS;
const ESCAPE_STEPS: readonly EscapeStep[] = ["shown", "clicked", "completed"];
const SURFACES = ["dashboard", "pro-page"] as const;
type Surface = (typeof SURFACES)[number];

const UMAMI_ORIGIN = "https://abacus.worldmonitor.app";
const UMAMI_WEBSITE_ID = "e8800335-c853-46a8-8497-c993ed2f58bc";
const CLERK_API = "https://api.clerk.com/v1";
const USER_AGENT = "worldmonitor-convex/1.0 (sign-up-escape-readout)";
const FETCH_TIMEOUT_MS = 30_000;
const READOUT_FROM = "World Monitor <noreply@worldmonitor.app>";

export type StepCounts = Record<EscapeStep, number>;
export type SurfaceCounts = Record<Surface, StepCounts>;

export interface EscapeDayRow {
  /** UTC date of the slice, YYYY-MM-DD. */
  day: string;
  startMs: number;
  endMs: number;
  steps: StepCounts | null;
  surfaces: SurfaceCounts | null;
  newAccounts: number | null;
}

export interface SignUpEscapeReadout {
  generatedAt: number;
  windowStartMs: number;
  windowEndMs: number;
  /** True once the 14-day window has fully elapsed. */
  final: boolean;
  days: EscapeDayRow[];
  /** Totals are null when any day of that source failed. */
  steps: StepCounts | null;
  surfaces: SurfaceCounts | null;
  newAccounts: number | null;
  /** Whole UTC days in the window, and new accounts on them; the rate uses these. */
  fullDays: number;
  fullDayAccounts: number | null;
  umamiError: string | null;
  clerkError: string | null;
}

function emptySteps(): StepCounts {
  return { shown: 0, clicked: 0, completed: 0 };
}

function emptySurfaces(): SurfaceCounts {
  return { dashboard: emptySteps(), "pro-page": emptySteps() };
}

/** UTC-day slices of [start, end). The first and last may be partial. */
export function escapeDaySlices(startMs: number, endMs: number): Array<{ day: string; startMs: number; endMs: number }> {
  const slices: Array<{ day: string; startMs: number; endMs: number }> = [];
  let cursor = startMs;
  while (cursor < endMs) {
    const dayStart = Math.floor(cursor / DAY_MS) * DAY_MS;
    const sliceEnd = Math.min(dayStart + DAY_MS, endMs);
    slices.push({ day: new Date(dayStart).toISOString().slice(0, 10), startMs: cursor, endMs: sliceEnd });
    cursor = sliceEnd;
  }
  return slices;
}

class SourceError extends Error {}

/**
 * Reads stop at this deadline so the action (10-minute limit) always reaches
 * the send; a source that runs out is reported like any other failure.
 */
export const ESCAPE_READ_BUDGET_MS = 6 * 60 * 1000;

/** One GET/POST with one retry on a network error, timeout or 5xx. */
async function fetchJson(url: string, init: RequestInit, source: string, deadline: number): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new SourceError(`${source} stopped: the ${ESCAPE_READ_BUDGET_MS / 60_000}-minute read budget ran out`);
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(Math.min(FETCH_TIMEOUT_MS, remaining)) });
    } catch {
      if (attempt === 0) continue;
      throw new SourceError(`${source} request failed (network or timeout)`);
    }
    if (res.status >= 500 && attempt === 0) continue;
    // Decide on the status before reading the body, so a 4xx is never retried.
    // Never echo the body: Umami's login response carries a token.
    if (!res.ok) throw new SourceError(`${source} returned HTTP ${res.status}`);
    let bodyText: string;
    try {
      // Reading the body is part of the request: a drop or timeout here is retried too.
      bodyText = await res.text();
    } catch {
      if (attempt === 0) continue;
      throw new SourceError(`${source} request failed (network or timeout)`);
    }
    try {
      return JSON.parse(bodyText);
    } catch {
      throw new SourceError(`${source} returned a body that is not JSON`);
    }
  }
}

async function umamiLogin(username: string, password: string, deadline: number): Promise<string> {
  const body = await fetchJson(
    `${UMAMI_ORIGIN}/api/auth/login`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": USER_AGENT },
      body: JSON.stringify({ username, password }),
    },
    "Umami login",
    deadline,
  );
  const token = (body as { token?: unknown } | null)?.token;
  if (typeof token !== "string" || !token) throw new SourceError("Umami login returned no token");
  return token;
}

async function umamiGet(token: string, path: string, deadline: number): Promise<unknown> {
  return fetchJson(
    `${UMAMI_ORIGIN}/api/websites/${UMAMI_WEBSITE_ID}/${path}`,
    { headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "User-Agent": USER_AGENT } },
    `Umami ${path.split("?")[0]}`,
    deadline,
  );
}

async function readUmamiDay(
  token: string,
  startMs: number,
  endMs: number,
  deadline: number,
): Promise<{ steps: StepCounts; surfaces: SurfaceCounts }> {
  // Umami's range includes endAt, so stop 1 ms early: adjacent days must not share an event.
  const range = `startAt=${startMs}&endAt=${endMs - 1}`;
  const metrics = await umamiGet(token, `metrics?type=event&${range}&limit=500`, deadline);
  if (!Array.isArray(metrics)) throw new SourceError("Umami metrics returned an unexpected shape");
  const steps = emptySteps();
  for (const step of ESCAPE_STEPS) {
    const row = metrics.find((m) => (m as { x?: unknown })?.x === ESCAPE_EVENTS[step]) as { y?: unknown } | undefined;
    steps[step] = typeof row?.y === "number" ? row.y : 0;
  }
  const surfaces = emptySurfaces();
  for (const step of ESCAPE_STEPS) {
    if (steps[step] === 0) continue;
    const values = await umamiGet(
      token,
      `event-data/values?${range}&event=${encodeURIComponent(ESCAPE_EVENTS[step])}&propertyName=surface`,
      deadline,
    );
    if (!Array.isArray(values)) throw new SourceError("Umami event-data returned an unexpected shape");
    for (const value of values) {
      const surface = (value as { value?: unknown })?.value;
      const total = (value as { total?: unknown })?.total;
      if ((surface === "dashboard" || surface === "pro-page") && typeof total === "number") {
        surfaces[surface][step] += total;
      }
    }
  }
  return { steps, surfaces };
}

async function readClerkNewAccounts(secret: string, startMs: number, endMs: number, deadline: number): Promise<number> {
  // Clerk's created_at filters are exclusive milliseconds; this counts [startMs, endMs).
  const body = await fetchJson(
    `${CLERK_API}/users/count?created_at_after=${startMs - 1}&created_at_before=${endMs}`,
    { headers: { Authorization: `Bearer ${secret}`, "User-Agent": USER_AGENT } },
    "Clerk users/count",
    deadline,
  );
  const count = (body as { total_count?: unknown } | null)?.total_count;
  if (typeof count !== "number") throw new SourceError("Clerk users/count returned no total_count");
  return count;
}

function describeError(err: unknown, fallback: string): string {
  return err instanceof SourceError ? err.message : fallback;
}

export async function collectSignUpEscapeReadout(now: number): Promise<SignUpEscapeReadout> {
  const windowStartMs = ESCAPE_EXPERIMENT_START_MS;
  const windowEndMs = Math.max(windowStartMs, Math.min(now, ESCAPE_EXPERIMENT_END_MS));
  const slices = escapeDaySlices(windowStartMs, windowEndMs);
  const days: EscapeDayRow[] = slices.map((s) => ({ ...s, steps: null, surfaces: null, newAccounts: null }));
  const deadline = Date.now() + ESCAPE_READ_BUDGET_MS;

  let umamiError: string | null = null;
  const username = process.env.UMAMI_API_USERNAME?.trim();
  const password = process.env.UMAMI_API_PASSWORD;
  if (!username || !password) {
    umamiError = "UMAMI_API_USERNAME and UMAMI_API_PASSWORD are not set in Convex";
  } else {
    try {
      const token = await umamiLogin(username, password, deadline);
      for (const row of days) {
        const result = await readUmamiDay(token, row.startMs, row.endMs, deadline);
        row.steps = result.steps;
        row.surfaces = result.surfaces;
      }
    } catch (err) {
      umamiError = describeError(err, "Umami read failed");
      // A partial read must not show numbers the warning calls n/a.
      for (const row of days) {
        row.steps = null;
        row.surfaces = null;
      }
    }
  }

  let clerkError: string | null = null;
  const clerkSecret = process.env.CLERK_SECRET_KEY;
  if (!clerkSecret) {
    clerkError = "CLERK_SECRET_KEY is not set in Convex";
  } else {
    try {
      for (const row of days) {
        row.newAccounts = await readClerkNewAccounts(clerkSecret, row.startMs, row.endMs, deadline);
      }
    } catch (err) {
      clerkError = describeError(err, "Clerk read failed");
      for (const row of days) row.newAccounts = null;
    }
  }

  const umamiComplete = umamiError === null;
  const clerkComplete = clerkError === null;
  const steps = umamiComplete ? emptySteps() : null;
  const surfaces = umamiComplete ? emptySurfaces() : null;
  let newAccounts: number | null = clerkComplete ? 0 : null;
  for (const row of days) {
    if (steps && surfaces && row.steps && row.surfaces) {
      for (const step of ESCAPE_STEPS) {
        steps[step] += row.steps[step];
        for (const surface of SURFACES) surfaces[surface][step] += row.surfaces[surface][step];
      }
    }
    if (newAccounts !== null && row.newAccounts !== null) newAccounts += row.newAccounts;
  }

  // The baseline is whole UTC days, so the rate uses whole days only:
  // partial edge days would over-weight the hours they cover.
  const fullDays = days.filter((d) => d.endMs - d.startMs === DAY_MS);
  const fullDayAccounts = clerkComplete ? fullDays.reduce((sum, d) => sum + (d.newAccounts ?? 0), 0) : null;

  return {
    generatedAt: now,
    windowStartMs,
    windowEndMs,
    final: now >= ESCAPE_EXPERIMENT_END_MS,
    days,
    steps,
    surfaces,
    newAccounts,
    fullDays: fullDays.length,
    fullDayAccounts,
    umamiError,
    clerkError,
  };
}

function pct(num: number, denom: number): string {
  if (denom <= 0) return "n/a";
  return `${((num / denom) * 100).toFixed(1)}%`;
}

function utc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

export interface AccountRise {
  perDay: number;
  baselinePerDay: number;
  risePct: number;
  band: "at_or_above_pass" | "between" | "below_kill";
}

/** New accounts per day in the window against the frozen baseline. */
export function computeAccountRise(newAccounts: number, windowMs: number): AccountRise | null {
  if (windowMs < DAY_MS) return null;
  const perDay = newAccounts / (windowMs / DAY_MS);
  const baselinePerDay = ESCAPE_BASELINE.accounts / ESCAPE_BASELINE.days;
  const risePct = ((perDay - baselinePerDay) / baselinePerDay) * 100;
  const band = risePct >= ESCAPE_PASS_RISE_PCT ? "at_or_above_pass" : risePct < ESCAPE_KILL_RISE_PCT ? "below_kill" : "between";
  return { perDay, baselinePerDay, risePct, band };
}

function bandText(band: AccountRise["band"]): string {
  if (band === "at_or_above_pass") return `at or above the +${ESCAPE_PASS_RISE_PCT}% pass line`;
  if (band === "below_kill") return `under the +${ESCAPE_KILL_RISE_PCT}% kill line`;
  return `between the +${ESCAPE_KILL_RISE_PCT}% kill line and the +${ESCAPE_PASS_RISE_PCT}% pass line`;
}

const CELL = "padding: 6px 8px; font-size: 13px; color: #e5e5e5; text-align: right; border-bottom: 1px solid #1a1a1a; font-variant-numeric: tabular-nums;";
const HEAD = "padding: 6px 8px; font-size: 10px; color: #666; text-align: right; text-transform: uppercase; letter-spacing: 1px; border-bottom: 1px solid #222;";
const LABEL = "padding: 6px 8px 6px 0; font-size: 12px; color: #999; text-align: left; border-bottom: 1px solid #1a1a1a;";

function table(head: string[], rows: string[][]): string {
  const th = head.map((h, i) => `<td style="${i === 0 ? LABEL : HEAD}">${escapeEmailHtml(h)}</td>`).join("");
  const body = rows
    .map((r) => `<tr>${r.map((c, i) => `<td style="${i === 0 ? LABEL : CELL}">${escapeEmailHtml(c)}</td>`).join("")}</tr>`)
    .join("");
  return `<table cellpadding="0" cellspacing="0" border="0" width="100%" role="presentation"><tr>${th}</tr>${body}</table>`;
}

function n(value: number | null | undefined): string {
  return value === null || value === undefined ? "n/a" : String(value);
}

export function buildSignUpEscapeReadoutEmail(readout: SignUpEscapeReadout): { subject: string; html: string; text: string } {
  const s = readout.steps;
  const accounts = readout.newAccounts;
  const windowMs = readout.windowEndMs - readout.windowStartMs;
  const dayNumber = Math.min(ESCAPE_EXPERIMENT_DAYS, Math.ceil(windowMs / DAY_MS));
  const rise = readout.fullDayAccounts !== null ? computeAccountRise(readout.fullDayAccounts, readout.fullDays * DAY_MS) : null;
  const hasError = readout.umamiError !== null || readout.clerkError !== null;
  const share = s && accounts !== null ? pct(s.completed, accounts) : "n/a";

  const stage = readout.final ? "FINAL readout" : `readout, day ${dayNumber} of ${ESCAPE_EXPERIMENT_DAYS}`;
  const subject = hasError
    ? `[WM] [WARN] Sign-up escape ${stage}: data source failed`
    : `[WM] Sign-up escape ${stage}: ${s?.completed ?? 0} completed (${share} of new accounts)`;
  const title = readout.final ? "Sign-up escape experiment: final readout" : `Sign-up escape experiment: day ${dayNumber} of ${ESCAPE_EXPERIMENT_DAYS}`;
  const intro = `Window ${utc(readout.windowStartMs)} to ${utc(readout.windowEndMs)} · generated ${utc(readout.generatedAt)}`;
  const preheader = hasError
    ? "A data source failed; open for details"
    : `${s?.shown ?? 0} shown · ${s?.clicked ?? 0} clicked · ${s?.completed ?? 0} completed · ${n(accounts)} new accounts`;
  const accent = hasError ? EMAIL_RED : readout.final ? EMAIL_ACCENT : EMAIL_AMBER;

  const warnings: string[] = [];
  for (const [label, error] of [["Umami", readout.umamiError], ["Clerk", readout.clerkError]] as const) {
    if (error) {
      warnings.push(
        emailCard(`<div style="font-size: 13px; color: #fca5a5; line-height: 1.5;">${escapeEmailHtml(error)}. Its numbers below are n/a.</div>`, {
          label: `${label} read failed`,
          color: EMAIL_RED,
        }),
      );
    }
  }

  const funnelRows: Array<[string, string, string, string]> = [
    ["Card shown", n(s?.shown), n(readout.surfaces?.dashboard.shown), n(readout.surfaces?.["pro-page"].shown)],
    ["Link clicked", n(s?.clicked), n(readout.surfaces?.dashboard.clicked), n(readout.surfaces?.["pro-page"].clicked)],
    ["Sign-up completed", n(s?.completed), n(readout.surfaces?.dashboard.completed), n(readout.surfaces?.["pro-page"].completed)],
  ];
  const funnelTable = table(["", "Total", "Dashboard", "/pro"], funnelRows);
  const funnelFacts = emailFacts(
    emailFactRow("Click rate", escapeEmailHtml(s ? `${pct(s.clicked, s.shown)} of card views` : "n/a")) +
      emailFactRow("Completion", escapeEmailHtml(s ? `${pct(s.completed, s.clicked)} of clicks` : "n/a")),
  );

  const riseText = rise
    ? `${rise.perDay.toFixed(1)}/day over ${readout.fullDays} whole UTC day${readout.fullDays === 1 ? "" : "s"} vs ${rise.baselinePerDay.toFixed(1)}/day baseline: ${rise.risePct >= 0 ? "+" : ""}${rise.risePct.toFixed(1)}%, ${bandText(rise.band)}`
    : accounts === null
      ? "n/a"
      : "needs at least one whole UTC day";
  const primaryFacts = emailFacts(
    emailFactRow("Completed share", `<strong>${escapeEmailHtml(share)}</strong> of new accounts (${escapeEmailHtml(n(s?.completed))} of ${escapeEmailHtml(n(accounts))})`) +
      emailFactRow("New accounts", escapeEmailHtml(riseText)),
  );
  const proxyNote = `New accounts are a proxy: nothing before #11536 recorded where a sign-up started, so the issue's "new accounts from Sign In" has no measured baseline. The baseline (${ESCAPE_BASELINE.label}, ${ESCAPE_BASELINE.accounts} accounts) ranged ${ESCAPE_BASELINE.minDay} to ${ESCAPE_BASELINE.maxDay} a day, so a ${ESCAPE_PASS_RISE_PCT}% rise is within normal swings. Judge mainly on the completed share.`;

  const dailyTable = table(
    ["Day (UTC)", "Shown", "Clicked", "Completed", "New accts"],
    readout.days.map((d) => [d.day, n(d.steps?.shown), n(d.steps?.clicked), n(d.steps?.completed), n(d.newAccounts)]),
  );

  const caveats = [
    "Card shown also counts existing accounts, which do get a code. It is the number who reached the card, not the number who were stuck.",
    "Sign-ups through the no-account email's link happen on Clerk's account portal and are not counted as completed.",
    "Clerk does not expose how many no-account emails it sends, so the issue's 80% check cannot be measured.",
    "2026-11-30 includes one test view (04:33 UTC).",
  ];

  const html = emailFrame({
    preheader,
    kicker: "Experiment readout",
    accent,
    bodyHtml: `${emailHeading(title, escapeEmailHtml(intro))}
      ${warnings.join("\n")}
      ${emailCard(`${primaryFacts}${emailNote(escapeEmailHtml(proxyNote))}`, { label: "Primary — Completed Sign-ups vs New Accounts", color: accent })}
      ${emailCard(`${funnelTable}${funnelFacts}`, { label: "Escape Funnel (by Surface)", color: EMAIL_ACCENT })}
      ${emailCard(dailyTable, { label: "By Day", color: EMAIL_ACCENT })}
      ${emailCard(caveats.map((c) => emailNote(escapeEmailHtml(c))).join(""), { label: "Caveats", color: EMAIL_AMBER })}
      ${emailNote("On-demand CLI: npx convex run experiments/signUpEscapeReadout:getSignUpEscapeReadout '{}'")}`,
    footerNote: "Sent weekly to the World Monitor owner inbox by the sign-up-escape-readout cron (#11510).",
  });

  const text = [
    title,
    intro,
    "",
    ...(readout.umamiError ? [`[WARNING] Umami read failed: ${readout.umamiError}`] : []),
    ...(readout.clerkError ? [`[WARNING] Clerk read failed: ${readout.clerkError}`] : []),
    ...(hasError ? [""] : []),
    "PRIMARY — COMPLETED SIGN-UPS VS NEW ACCOUNTS",
    `  Completed share: ${share} of new accounts (${n(s?.completed)} of ${n(accounts)})`,
    `  New accounts: ${riseText}`,
    `  ${proxyNote}`,
    "",
    "ESCAPE FUNNEL (TOTAL / DASHBOARD / PRO)",
    ...funnelRows.map((r) => `  ${r[0].padEnd(18)} ${r[1]} / ${r[2]} / ${r[3]}`),
    `  Click rate: ${s ? pct(s.clicked, s.shown) : "n/a"} · Completion: ${s ? pct(s.completed, s.clicked) : "n/a"}`,
    "",
    "BY DAY (SHOWN / CLICKED / COMPLETED / NEW ACCOUNTS)",
    ...readout.days.map((d) => `  ${d.day}: ${n(d.steps?.shown)} / ${n(d.steps?.clicked)} / ${n(d.steps?.completed)} / ${n(d.newAccounts)}`),
    "",
    "CAVEATS",
    ...caveats.map((c) => `  - ${c}`),
  ].join("\n");

  return { subject, html, text };
}

/**
 * On-demand read-only readout (no email):
 *   `npx convex run experiments/signUpEscapeReadout:getSignUpEscapeReadout '{}'`
 */
export const getSignUpEscapeReadout = internalAction({
  args: {},
  handler: async (): Promise<SignUpEscapeReadout> => collectSignUpEscapeReadout(Date.now()),
});

/**
 * Weekly cron (Mondays 14:10 UTC) and on-demand owner email. Uses the
 * lifecycle readout's weekly ledger under a `sign-up-escape/` key, so a
 * retry within the week replays the first payload and a second run is
 * `already_sent`. Pass `force: true` to send ad hoc outside the window.
 */
/**
 * Convex does not retry a failed action, and the next weekly run may be past
 * the window, so a failed send or ledger write schedules its own retry. The
 * retry replays the stored payload under the same Resend idempotency key.
 * Three attempts an hour apart stay inside the 20-hour replay window.
 */
export const ESCAPE_SEND_MAX_ATTEMPTS = 3;
export const ESCAPE_SEND_RETRY_DELAY_MS = HOUR_MS;

export const sendSignUpEscapeReadout = internalAction({
  args: {
    to: v.optional(v.string()),
    force: v.optional(v.boolean()),
    /** 1 for the cron run; set by the scheduled retries. */
    attempt: v.optional(v.number()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{
    sent: boolean;
    reason?: "not_started" | "ended" | "already_sent" | "retry_window_expired" | "no_api_key" | "suppressed";
    resendId?: string | null;
    subject?: string;
  }> => {
    const now = Date.now();
    if (!args.force && now < ESCAPE_EXPERIMENT_START_MS) return { sent: false, reason: "not_started" };
    if (!args.force && now >= ESCAPE_READOUT_LAST_SEND_MS) return { sent: false, reason: "ended" };

    const to = (args.to ?? ADMIN_EMAIL).trim();
    if (!to.includes("@")) throw new Error("A valid recipient email address is required for the sign-up escape readout");

    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error("[sign-up-escape-readout] RESEND_API_KEY not set; readout email not sent");
      return { sent: false, reason: "no_api_key" };
    }

    const weekKey = `sign-up-escape/${isoWeekKey(now)}`;
    const attempt = args.attempt ?? 1;
    const scheduleRetry = async () => {
      if (args.force || attempt >= ESCAPE_SEND_MAX_ATTEMPTS) return;
      await ctx.scheduler.runAfter(ESCAPE_SEND_RETRY_DELAY_MS, internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {
        ...(args.to ? { to: args.to } : {}),
        attempt: attempt + 1,
      });
      console.warn(`[sign-up-escape-readout] send failed; retry ${attempt + 1} of ${ESCAPE_SEND_MAX_ATTEMPTS} scheduled`);
    };
    let payload: { to: string; subject: string; html: string; text: string } | null = null;

    if (!args.force) {
      const existing = await ctx.runQuery(internal.lifecycle.readout.getWeeklyReadoutState, { weekKey });
      if (existing?.status === "sent") return { sent: false, reason: "already_sent" };
      if (existing?.status === "abandoned") return { sent: false, reason: "retry_window_expired" };
      if (existing) {
        if (now - existing.claimedAt > WEEKLY_READOUT_RETRY_MAX_AGE_MS || !existing.payload) {
          await ctx.runMutation(internal.lifecycle.readout.abandonExpiredWeeklyReadout, { weekKey, now });
          return { sent: false, reason: "retry_window_expired" };
        }
        payload = existing.payload;
      }
    }

    let readout: SignUpEscapeReadout | undefined;
    if (!payload) {
      readout = await collectSignUpEscapeReadout(now);
      const built = buildSignUpEscapeReadoutEmail(readout);
      const candidate = { to, ...built };
      if (args.force) {
        payload = candidate;
      } else {
        const claim = await ctx.runMutation(internal.lifecycle.readout.claimWeeklyReadoutPayload, {
          weekKey,
          now,
          payload: candidate,
        });
        if (claim.outcome !== "send") return { sent: false, reason: claim.outcome };
        payload = claim.payload;
      }
    }

    let result: Awaited<ReturnType<typeof sendResendEmail>>;
    try {
      result = await sendResendEmail(ctx, {
        apiKey,
        from: READOUT_FROM,
        to: payload.to,
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
        replyTo: null,
        purpose: "transactional",
        idempotencyKey: args.force ? undefined : `sign-up-escape-readout/${isoWeekKey(now)}`,
      });
    } catch (err) {
      const status = err instanceof ResendSendError ? err.status : "request error";
      await scheduleRetry();
      throw new Error(`[sign-up-escape-readout] Resend failed (${status})`);
    }
    if (!result.sent) return { sent: false, reason: "suppressed" };

    if (!args.force) {
      try {
        await ctx.runMutation(internal.lifecycle.readout.markWeeklyReadoutSent, { weekKey, now: Date.now(), resendId: result.id });
      } catch (err) {
        // Resend accepted it; the retry replays under the same key, so Resend dedupes it.
        await scheduleRetry();
        throw err;
      }
    }
    console.log(
      JSON.stringify({
        event: "sign_up_escape_readout_sent",
        weekKey,
        resendId: result.id,
        reusedPayload: readout === undefined,
        ...(readout ? { umamiOk: readout.umamiError === null, clerkOk: readout.clerkError === null, final: readout.final } : {}),
      }),
    );
    return { sent: true, resendId: result.id, subject: payload.subject };
  },
});
