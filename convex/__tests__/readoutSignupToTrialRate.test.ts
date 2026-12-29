import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import type { ClerkSignupsSnapshot } from "../readouts/adapters/clerk";
import { errorAdapterResult, okAdapterResult } from "../readouts/adapters/index";
import { collectS1TrialOffers, type DigestTrialsWindowSummary, type S1TrialOffersSummary } from "../readouts/ledger";
import {
  S1_OFFERS_MIN_ELIGIBLE,
  evaluateSignupToTrialRate,
  resolveCompleteUtcWindow,
  signupToTrialRateSpec,
} from "../readouts/specs/signupToTrialRate";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const DAY_MS = 24 * 60 * 60 * 1000;

function makeClerkOk(
  days: Array<{ day: string; newAccounts: number; isFullDay?: boolean }>,
) {
  const mapped = days.map((d) => {
    const startMs = Date.parse(`${d.day}T00:00:00Z`);
    return {
      day: d.day,
      startMs,
      endMs: startMs + DAY_MS,
      isFullDay: d.isFullDay ?? true,
      newAccounts: d.newAccounts,
    };
  });
  const totalAccounts = mapped.reduce((sum, d) => sum + d.newAccounts, 0);
  const fullDays = mapped.filter((d) => d.isFullDay);
  const snapshot: ClerkSignupsSnapshot = {
    windowStartMs: mapped[0]?.startMs ?? 0,
    windowEndMs: mapped[mapped.length - 1]?.endMs ?? 0,
    days: mapped,
    totalAccounts,
    fullDaysCount: fullDays.length,
    fullDaysAccounts: fullDays.reduce((sum, d) => sum + d.newAccounts, 0),
  };
  return okAdapterResult(
    "clerk",
    snapshot,
    { complete: true, partial: false, truncated: false, slicesRead: mapped.length, slicesTotal: mapped.length },
    { asOfMs: Date.parse("2026-12-08T02:00:00Z"), ageMs: 0, stale: false },
  );
}

function makeTrialsOk(
  days: Array<{ day: string; d0: number; s0: number; s1?: number; soft_wall?: number; settings: number }>,
  truncated = false,
) {
  const mapped = days.map((d) => {
    const s1 = d.s1 ?? 0;
    const softWall = d.soft_wall ?? 0;
    return {
      day: d.day,
      total: d.d0 + d.s0 + s1 + softWall + d.settings,
      bySource: { d0: d.d0, s0: d.s0, s1, soft_wall: softWall, settings: d.settings },
    };
  });
  const bySource = {
    d0: mapped.reduce((s, d) => s + d.bySource.d0, 0),
    s0: mapped.reduce((s, d) => s + d.bySource.s0, 0),
    s1: mapped.reduce((s, d) => s + d.bySource.s1, 0),
    soft_wall: mapped.reduce((s, d) => s + d.bySource.soft_wall, 0),
    settings: mapped.reduce((s, d) => s + d.bySource.settings, 0),
  };
  const summary: DigestTrialsWindowSummary = {
    windowStartMs: Date.parse("2026-12-01T00:00:00Z"),
    windowEndMs: Date.parse("2026-12-08T00:00:00Z"),
    totalTrials: bySource.d0 + bySource.s0 + bySource.s1 + bySource.soft_wall + bySource.settings,
    bySource,
    days: mapped,
    truncated,
  };
  return okAdapterResult(
    "convex-table",
    summary,
    { complete: !truncated, partial: truncated, truncated },
    { asOfMs: Date.parse("2026-12-08T02:00:00Z"), ageMs: 0, stale: false },
  );
}

function makeOffersOk(
  days: Array<{ day: string; offersSent: number; eligible: number; sentWithoutOffer?: number; notSent?: number }>,
  overrides: Partial<S1TrialOffersSummary> = {},
) {
  const mapped = days.map((d) => ({ sentWithoutOffer: 0, notSent: 0, ...d }));
  const sum = (key: "offersSent" | "sentWithoutOffer" | "eligible" | "notSent") =>
    mapped.reduce((total, d) => total + d[key], 0);
  const summary: S1TrialOffersSummary = {
    acceptanceUnknown: 0,
    sendingEnabled: true,
    offersSent: sum("offersSent"),
    sentWithoutOffer: sum("sentWithoutOffer"),
    eligible: sum("eligible"),
    notSent: sum("notSent"),
    days: mapped,
    truncated: false,
    ...overrides,
  };
  return okAdapterResult(
    "convex-table",
    summary,
    { complete: !summary.truncated, partial: summary.truncated, truncated: summary.truncated },
    { asOfMs: Date.parse("2026-12-08T02:00:00Z"), ageMs: 0, stale: false },
  );
}

/** A week with no S1 activity either way. */
const noOffers = makeOffersOk([]);

describe("signup-to-trial-rate daily readout", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("collectDigestTrialsDailyWindow aggregates trials by UTC day and source within [startMs, endMs)", async () => {
    const t = convexTest(schema, modules);
    const startMs = Date.parse("2026-12-06T00:00:00Z");
    const endMs = Date.parse("2026-12-08T00:00:00Z");

    await t.run(async (ctx) => {
      // Before window (excluded)
      await ctx.db.insert("digestTrials", {
        userId: "u_before",
        startedAt: startMs - 1,
        endsAt: startMs - 1 + 7 * DAY_MS,
        source: "d0",
      });
      // Exact start boundary (included in 2026-12-06)
      await ctx.db.insert("digestTrials", {
        userId: "u_d6_d0",
        startedAt: startMs,
        endsAt: startMs + 7 * DAY_MS,
        source: "d0",
      });
      await ctx.db.insert("digestTrials", {
        userId: "u_d6_s0",
        startedAt: startMs + 3_600_000,
        endsAt: startMs + 3_600_000 + 7 * DAY_MS,
        source: "s0",
      });
      // 2026-12-07 rows
      await ctx.db.insert("digestTrials", {
        userId: "u_d7_d0",
        startedAt: Date.parse("2026-12-07T10:00:00Z"),
        endsAt: Date.parse("2026-12-07T10:00:00Z") + 7 * DAY_MS,
        source: "d0",
      });
      await ctx.db.insert("digestTrials", {
        userId: "u_d7_s1",
        startedAt: Date.parse("2026-12-07T12:00:00Z"),
        endsAt: Date.parse("2026-12-07T12:00:00Z") + 7 * DAY_MS,
        source: "s1",
      });
      await ctx.db.insert("digestTrials", {
        userId: "u_d7_soft_wall",
        startedAt: Date.parse("2026-12-07T15:00:00Z"),
        endsAt: Date.parse("2026-12-07T15:00:00Z") + 7 * DAY_MS,
        source: "soft_wall",
      });
      await ctx.db.insert("digestTrials", {
        userId: "u_d7_settings",
        startedAt: Date.parse("2026-12-07T23:59:59Z"),
        endsAt: Date.parse("2026-12-07T23:59:59Z") + 7 * DAY_MS,
        source: "settings",
      });
      // Exact end boundary (excluded because [startMs, endMs) is half-open)
      await ctx.db.insert("digestTrials", {
        userId: "u_end",
        startedAt: endMs,
        endsAt: endMs + 7 * DAY_MS,
        source: "d0",
      });
    });

    const summary = await t.query(internal.readouts.ledger.collectDigestTrialsDailyWindow, {
      startMs,
      endMs,
    });

    expect(summary.truncated).toBe(false);
    expect(summary.totalTrials).toBe(6);
    expect(summary.bySource).toEqual({ d0: 2, s0: 1, s1: 1, soft_wall: 1, settings: 1 });
    expect(summary.days).toEqual([
      { day: "2026-12-06", total: 2, bySource: { d0: 1, s0: 1, s1: 0, soft_wall: 0, settings: 0 } },
      { day: "2026-12-07", total: 4, bySource: { d0: 1, s0: 0, s1: 1, soft_wall: 1, settings: 1 } },
    ]);
  });

  test("evaluates daily & 7-day trial/signup percentages, lifecycle-flow split (including S1), and per-day table", () => {
    const clerkRes = makeClerkOk([
      { day: "2026-12-06", newAccounts: 100 },
      { day: "2026-12-07", newAccounts: 80 },
    ]);
    const trialsRes = makeTrialsOk([
      { day: "2026-12-06", d0: 15, s0: 2, s1: 1, settings: 2 },
      { day: "2026-12-07", d0: 16, s0: 1, s1: 1, settings: 2 },
    ]);
    const offersRes = makeOffersOk([
      { day: "2026-12-06", offersSent: 60, eligible: 62 },
      { day: "2026-12-07", offersSent: 40, eligible: 41 },
    ]);

    const ev = evaluateSignupToTrialRate(clerkRes, trialsRes, offersRes, {
      period: "2026-12-08",
      now: Date.parse("2026-12-08T02:00:00Z"),
    });

    expect(ev.verdict).toBe("PASS");
    expect(ev.needsAction).toBe(false);
    expect(ev.primaryNumeric).toBeCloseTo(2.0, 5); // S1 trials per S1 offer
    expect(ev.primaryValue).toBe(
      "S1 2/100 offers (2.0%) in 7d · all sources 20/80 signups on 2026-12-07, 40/180 in 7d",
    );

    const snap = ev.snapshot as Record<string, unknown>;
    expect(snap.latestDay).toBe("2026-12-07");
    expect(snap.latestRatePct).toBeCloseTo(25.0, 5);
    expect(snap.latestSignupFlowRatePct).toBeCloseTo(22.5, 5);
    expect(snap.rollingRatePct).toBeCloseTo((40 / 180) * 100, 5);
    expect(snap.rollingSignupFlowRatePct).toBeCloseTo((36 / 180) * 100, 5);

    const table = ev.detailSlots.find((s) => s.kind === "table");
    expect(table?.kind).toBe("table");
    if (table?.kind === "table") {
      expect(table.headers).toEqual([
        "Day",
        "Signups",
        "New trials",
        "Trial %",
        "Lifecycle-flow %",
        "S1 offers",
        "D0 / S0 / S1 / Soft-wall / Settings",
      ]);
      expect(table.rows).toEqual([
        ["2026-12-06", "100", "20", "20.0%", "18.0%", "60", "15 / 2 / 1 / 0 / 2"],
        ["2026-12-07", "80", "20", "25.0%", "22.5%", "40", "16 / 1 / 1 / 0 / 2"],
      ]);
    }
  });

  test("handles zero signups without NaN/Infinity", () => {
    const clerkRes = makeClerkOk([{ day: "2026-12-07", newAccounts: 0 }]);
    const trialsRes = makeTrialsOk([]);

    const ev = evaluateSignupToTrialRate(clerkRes, trialsRes, noOffers, {
      period: "2026-12-08",
      now: Date.parse("2026-12-08T02:00:00Z"),
    });

    expect(ev.verdict).toBe("INCONCLUSIVE");
    expect(ev.needsAction).toBe(false);
    expect(ev.primaryNumeric).toBeNull();
    expect(ev.primaryValue).toBe("S1 0/0 offers (n/a) in 7d · all sources 0/0 signups on 2026-12-07, 0/0 in 7d");
  });

  // Shape of the 2026-12-17 digest that raised the false alarm.
  const deferredClerk = makeClerkOk([
    { day: "2026-12-06", newAccounts: 190 },
    { day: "2026-12-07", newAccounts: 176 },
  ]);
  const evalOpts = { period: "2026-12-08", now: Date.parse("2026-12-08T02:00:00Z") };

  test("withholds S1 yield when a stopped offer may have reached Resend", () => {
    const ev = evaluateSignupToTrialRate(deferredClerk, makeTrialsOk([]),
      makeOffersOk([{ day: "2026-12-07", offersSent: 5, eligible: 6 }], { acceptanceUnknown: 1 }), evalOpts);
    expect(ev.primaryNumeric).toBeNull();
    expect(ev.primaryValue).toContain("1 offer with unknown acceptance");
    expect(ev.snapshot).toMatchObject({ s1YieldPct: null, s1Offers: { acceptanceUnknown: 1 } });
  });

  test("S1 offers going out with zero trials is a number with its yield, not a NEEDS YOU item", () => {
    const ev = evaluateSignupToTrialRate(
      deferredClerk,
      makeTrialsOk([]),
      makeOffersOk([
        { day: "2026-12-06", offersSent: 110, eligible: 112 },
        { day: "2026-12-07", offersSent: 115, eligible: 114 },
      ]),
      evalOpts,
    );

    expect(ev.verdict).toBe("PASS");
    expect(ev.needsAction).toBe(false);
    expect(ev.nextAction).toBeUndefined();
    expect(ev.guardrails.filter((g) => g.triggered)).toEqual([]);
    expect(ev.cause).toBe("0 trials from 225 S1 offers in 7d (0.0%).");
    expect(ev.primaryNumeric).toBe(0);
    // `cause` prints only under NEEDS YOU, so the section must carry the same line.
    const facts = ev.detailSlots.find((s) => s.kind === "facts");
    expect(facts?.kind === "facts" ? facts.rows[0] : null).toEqual({
      label: "Cause",
      value: "0 trials from 225 S1 offers in 7d (0.0%).",
    });
    expect(JSON.stringify(ev)).not.toMatch(/regression|floor/);
  });

  test("stays quiet on one S1 trial from 339 offers, far under the old 1.0% sign-up floor", () => {
    const ev = evaluateSignupToTrialRate(
      deferredClerk,
      makeTrialsOk([{ day: "2026-12-06", d0: 0, s0: 0, s1: 1, settings: 0 }]),
      makeOffersOk([
        { day: "2026-12-06", offersSent: 220, eligible: 220 },
        { day: "2026-12-07", offersSent: 119, eligible: 119 },
      ]),
      evalOpts,
    );
    expect(ev.needsAction).toBe(false);
    expect(ev.cause).toBe("1 trial from 339 S1 offers in 7d (0.3%).");
  });

  test("goes amber when eligible accounts existed but no S1 trial offer was sent", () => {
    // Stopped on the latest day: the six good days before it must not hide it.
    const stopped = evaluateSignupToTrialRate(
      deferredClerk,
      makeTrialsOk([{ day: "2026-12-06", d0: 0, s0: 0, s1: 3, settings: 0 }]),
      makeOffersOk([
        { day: "2026-12-06", offersSent: 110, eligible: 112 },
        { day: "2026-12-07", offersSent: 0, eligible: S1_OFFERS_MIN_ELIGIBLE, notSent: S1_OFFERS_MIN_ELIGIBLE },
      ]),
      evalOpts,
    );
    expect(stopped.verdict).toBe("INCONCLUSIVE");
    expect(stopped.needsAction).toBe(true);
    expect(stopped.guardrails.filter((g) => g.triggered).map((g) => g.id)).toEqual(["s1_offers_not_sent"]);
    expect(stopped.cause).toBe("0 S1 trial offers sent on 2026-12-07 although 20 accounts were eligible.");
    expect(stopped.nextAction).toContain("convex/lifecycle/scan.ts");

    // Too few eligible per day, but none sent all week.
    const slow = evaluateSignupToTrialRate(
      deferredClerk,
      makeTrialsOk([]),
      makeOffersOk([
        { day: "2026-12-06", offersSent: 0, eligible: 12, notSent: 12 },
        { day: "2026-12-07", offersSent: 0, eligible: 8, notSent: 8 },
      ]),
      evalOpts,
    );
    expect(slow.needsAction).toBe(true);
    expect(slow.cause).toBe("0 S1 trial offers sent in 7d although 20 accounts were eligible.");

    // S1 emails going out without the trial link are named as such.
    const noLink = evaluateSignupToTrialRate(
      deferredClerk,
      makeTrialsOk([]),
      makeOffersOk([{ day: "2026-12-07", offersSent: 0, sentWithoutOffer: 90, eligible: 90 }]),
      evalOpts,
    );
    expect(noLink.needsAction).toBe(true);
    expect(noLink.cause).toContain("90 S1 emails went out without the trial link");
  });

  test("does not alarm on zero offers when too few accounts were eligible or lifecycle emails are off", () => {
    const few = evaluateSignupToTrialRate(
      deferredClerk,
      makeTrialsOk([]),
      makeOffersOk([{ day: "2026-12-07", offersSent: 0, eligible: S1_OFFERS_MIN_ELIGIBLE - 1 }]),
      evalOpts,
    );
    expect(few.verdict).toBe("INCONCLUSIVE");
    expect(few.needsAction).toBe(false);

    const off = evaluateSignupToTrialRate(
      deferredClerk,
      makeTrialsOk([]),
      makeOffersOk([{ day: "2026-12-07", offersSent: 0, eligible: 100, notSent: 100 }], { sendingEnabled: false }),
      evalOpts,
    );
    expect(off.verdict).toBe("INCONCLUSIVE");
    expect(off.needsAction).toBe(false);
    expect(off.cause).toContain("switched off");
  });

  test("collectS1TrialOffers counts offers by send day and eligibility by due day, through real rows and pages", async () => {
    vi.stubEnv("LIFECYCLE_EMAILS_ENABLED", "true");
    const t = convexTest(schema, modules);
    const startMs = Date.parse("2026-12-16T00:00:00Z");
    const endMs = Date.parse("2026-12-18T00:00:00Z");
    const HOUR_MS = 3_600_000;
    const day1Due = startMs + HOUR_MS; // reaches 48 h at 2026-12-16 01:00
    const day2Due = startMs + DAY_MS + HOUR_MS;
    type S1Row = {
      status: "held" | "claimed" | "sent" | "skipped" | "abandoned";
      sentAt?: number;
      offersTrial?: boolean;
      skippedReason?: string;
    };
    type Account = {
      id: string;
      dueAt: number;
      /** Enrollment after sign-up (late Clerk event or scan); default: at sign-up. */
      enrolledAt?: number;
      verifiedAt?: number;
      s1?: S1Row;
      cohort?: "holdout";
      unverified?: boolean;
      trial?: boolean;
      follow?: boolean;
      paid?: boolean;
      /** When the trial, follow or plan started; default: before the account was due. */
      activatedAt?: number;
      lapsed?: boolean;
    };
    const accounts: Account[] = [
      { id: "offer_day1", dueAt: day1Due, s1: { status: "sent", sentAt: day1Due + 60_000, offersTrial: true } },
      // Due on day 1, sent on day 2.
      { id: "offer_late", dueAt: day1Due, s1: { status: "sent", sentAt: day2Due, offersTrial: true } },
      // Due before the window, sent at its exact start.
      { id: "offer_carry", dueAt: startMs - 3 * DAY_MS, s1: { status: "sent", sentAt: startMs, offersTrial: true } },
      // Sent at the exact end: belongs to the next day.
      { id: "offer_after", dueAt: day2Due, s1: { status: "sent", sentAt: endMs, offersTrial: true } },
      { id: "sent_no_link", dueAt: day1Due, s1: { status: "sent", sentAt: day1Due, offersTrial: false } },
      { id: "abandoned", dueAt: day1Due, s1: { status: "abandoned", skippedReason: "retry_window_expired" } },
      { id: "no_key", dueAt: day2Due, s1: { status: "held", skippedReason: "no_api_key" } },
      { id: "never_scanned", dueAt: day2Due },
      // Expected reasons for getting no offer.
      { id: "activated", dueAt: day1Due, follow: true, s1: { status: "skipped", skippedReason: "already_activated" } },
      { id: "paid_skip", dueAt: day1Due, paid: true, s1: { status: "skipped", skippedReason: "entitled" } },
      { id: "quiet", dueAt: day2Due, s1: { status: "held", skippedReason: "black_friday_recent" } },
      { id: "unverified", dueAt: day2Due, unverified: true },
      { id: "no_row_trial", dueAt: day2Due, trial: true },
      { id: "no_row_follow", dueAt: day2Due, follow: true },
      { id: "no_row_paid", dueAt: day2Due, paid: true },
      { id: "holdout", dueAt: day1Due, cohort: "holdout" },
      { id: "not_due_yet", dueAt: endMs },
      // Enrolled 12 h after sign-up: S1 is still due 48 h after sign-up.
      {
        id: "late_enrolled",
        dueAt: endMs - HOUR_MS,
        enrolledAt: endMs - HOUR_MS - 36 * HOUR_MS,
        s1: { status: "sent", sentAt: endMs - HOUR_MS, offersTrial: true },
      },
      // Could not be sent before it verified, so it counts on that day.
      { id: "late_verified", dueAt: day1Due, verifiedAt: day2Due },
      // The sender withheld these on purpose.
      { id: "lost_eligibility", dueAt: day1Due, s1: { status: "abandoned", skippedReason: "trial_ineligible" } },
      { id: "moved_address", dueAt: day1Due, s1: { status: "abandoned", skippedReason: "address_changed" } },
      { id: "lapsed_no_link", dueAt: day1Due, lapsed: true, s1: { status: "sent", sentAt: day1Due, offersTrial: false } },
      { id: "lapsed_no_row", dueAt: day1Due, lapsed: true },
      // Activity after the due time does not undo a missed offer.
      { id: "followed_later", dueAt: day1Due, follow: true, activatedAt: day1Due + HOUR_MS },
      // The same, after a late scan recorded the follow or plan as its skip reason.
      {
        id: "followed_later_skipped",
        dueAt: day2Due,
        follow: true,
        activatedAt: day2Due + HOUR_MS,
        s1: { status: "skipped", skippedReason: "already_activated" },
      },
      {
        id: "paid_later_skipped",
        dueAt: day2Due,
        paid: true,
        activatedAt: day2Due + HOUR_MS,
        s1: { status: "skipped", skippedReason: "entitled" },
      },
      // Other skip reasons are not a missed offer.
      { id: "suppressed", dueAt: day2Due, s1: { status: "skipped", skippedReason: "suppressed" } },
      { id: "trial_later", dueAt: day1Due, trial: true, activatedAt: day1Due + HOUR_MS },
      { id: "paid_later", dueAt: day1Due, paid: true, activatedAt: day1Due + HOUR_MS },
    ];
    await t.run(async (ctx) => {
      for (const a of accounts) {
        const firstSeenAt = a.dueAt - 2 * DAY_MS;
        const enrolledAt = a.enrolledAt ?? firstSeenAt;
        const verifiedAt = a.verifiedAt ?? enrolledAt;
        const activatedAt = a.activatedAt ?? enrolledAt;
        const email = `${a.id}@worldmonitor-qa.io`;
        await ctx.db.insert("users", {
          userId: a.id,
          email,
          normalizedEmail: email,
          firstSeenAt,
          lastSeenAt: firstSeenAt,
        });
        await ctx.db.insert("lifecycleEnrollments", {
          userId: a.id,
          cohort: a.cohort ?? "treatment",
          enrolledAt,
          ...(a.unverified ? {} : { emailVerifiedAt: verifiedAt, verifiedEmail: email }),
        });
        if (a.s1) {
          await ctx.db.insert("lifecycleEmails", { userId: a.id, stage: "s1", claimedAt: a.dueAt, ...a.s1 });
        }
        if (a.trial) {
          await ctx.db.insert("digestTrials", {
            userId: a.id,
            startedAt: activatedAt,
            endsAt: activatedAt + 7 * DAY_MS,
            source: "settings",
          });
        }
        if (a.follow) {
          await ctx.db.insert("followedCountries", { userId: a.id, country: "FR", addedAt: activatedAt });
        }
        if (a.paid || a.lapsed) {
          await ctx.db.insert("subscriptions", {
            userId: a.id,
            dodoSubscriptionId: `sub_${a.id}`,
            dodoProductId: "pdt_test",
            planKey: "pro_monthly",
            status: a.lapsed ? "expired" : "active",
            currentPeriodStart: activatedAt,
            currentPeriodEnd: a.lapsed ? activatedAt + HOUR_MS : endMs + 30 * DAY_MS,
            rawPayload: {},
            updatedAt: activatedAt,
          });
        }
      }
    });

    const runQuery = ((ref: never, args: never) => t.query(ref, args)) as never;
    const now = endMs + 2 * HOUR_MS;
    const summary = await collectS1TrialOffers({ runQuery }, { startMs, endMs, now, pageSize: 3 });
    expect(summary).toEqual({
      acceptanceUnknown: 0,
      sendingEnabled: true,
      offersSent: 4,
      sentWithoutOffer: 2,
      // day 1: offer_day1, offer_late, sent_no_link, abandoned, followed_later, trial_later, paid_later
      // day 2: offer_after, no_key, never_scanned, late_enrolled, late_verified, followed_later_skipped, paid_later_skipped
      eligible: 14,
      notSent: 9,
      days: [
        { day: "2026-12-16", offersSent: 2, sentWithoutOffer: 2, eligible: 7, notSent: 4 },
        { day: "2026-12-17", offersSent: 2, sentWithoutOffer: 0, eligible: 7, notSent: 5 },
      ],
      truncated: false,
    });

    const capped = await collectS1TrialOffers({ runQuery }, { startMs, endMs, now, pageSize: 3, maxPages: 1 });
    expect(capped.truncated).toBe(true);
  });

  test("prioritizes truncated_scan and suppresses false conversion warnings when cap leaves latest day empty", () => {
    const clerkRes = makeClerkOk([
      { day: "2026-12-06", newAccounts: 100 },
      { day: "2026-12-07", newAccounts: 80 },
    ]);
    // Truncated scan keeps earliest rows (2026-12-06), leaving 2026-12-07 empty and rolling rate low.
    const trialsRes = makeTrialsOk([{ day: "2026-12-06", d0: 4, s0: 0, settings: 0 }], true);

    const ev = evaluateSignupToTrialRate(clerkRes, trialsRes, noOffers, {
      period: "2026-12-08",
      now: Date.parse("2026-12-08T02:00:00Z"),
    });

    expect(ev.verdict).toBe("INCONCLUSIVE");
    expect(ev.needsAction).toBe(true);
    expect(ev.guardrails.find((g) => g.id === "truncated_scan")?.triggered).toBe(true);
    expect(ev.guardrails.find((g) => g.id === "s1_offers_not_sent")?.triggered).toBe(false);
    expect(ev.primaryNumeric).toBeNull();
    expect(ev.primaryValue).toContain("lower bounds [truncated]");
    expect(ev.vsPassKill).toBe("truncated read");
    expect(ev.cause).toContain("bounded cap");
    expect(ev.nextAction).toContain("cap");

    // A cut-short S1 scan cannot prove that no offer was sent.
    const cutShort = evaluateSignupToTrialRate(
      clerkRes,
      makeTrialsOk([]),
      makeOffersOk([{ day: "2026-12-07", offersSent: 0, eligible: 50, notSent: 50 }], { truncated: true }),
      { period: "2026-12-08", now: Date.parse("2026-12-08T02:00:00Z") },
    );
    expect(cutShort.guardrails.filter((g) => g.triggered).map((g) => g.id)).toEqual(["truncated_scan"]);
    expect(cutShort.cause).toContain("S1");

    // A partial offer count would inflate the yield (10/5 here), so none is shown or stored.
    const partial = evaluateSignupToTrialRate(
      clerkRes,
      makeTrialsOk([{ day: "2026-12-07", d0: 0, s0: 0, s1: 10, settings: 0 }]),
      makeOffersOk([{ day: "2026-12-07", offersSent: 5, eligible: 5 }], { truncated: true }),
      { period: "2026-12-08", now: Date.parse("2026-12-08T02:00:00Z") },
    );
    expect(partial.primaryValue).toContain("S1 10/5 offers (n/a) in 7d");
    expect((partial.snapshot as { s1YieldPct: unknown }).s1YieldPct).toBeNull();
    expect(JSON.stringify(partial)).not.toMatch(/200\.0%|percentages are lower bounds/);
  });

  test("returns BROKEN naming the failed source when Clerk or Convex fails", () => {
    const clerkErr = errorAdapterResult<ClerkSignupsSnapshot>("clerk", {
      code: "http_502",
      status: 502,
      message: "clerk 502",
      retryable: true,
    });
    const trialsOk = makeTrialsOk([{ day: "2026-12-07", d0: 5, s0: 1, settings: 0 }]);

    const ev = evaluateSignupToTrialRate(clerkErr, trialsOk, noOffers, {
      period: "2026-12-08",
      now: Date.parse("2026-12-08T02:00:00Z"),
    });

    expect(ev.verdict).toBe("BROKEN");
    expect(ev.needsAction).toBe(true);
    expect(ev.vsPassKill).toBe("BROKEN (clerk)");
    expect(ev.guardrails.find((g) => g.id === "clerk_source")?.triggered).toBe(true);
    expect(ev.guardrails.find((g) => g.id === "convex_trials")?.triggered).toBe(false);

    const offersErr = errorAdapterResult<S1TrialOffersSummary>("convex-table", {
      code: "query_failed",
      message: "S1 read failed",
      retryable: true,
    });
    const broken = evaluateSignupToTrialRate(makeClerkOk([{ day: "2026-12-07", newAccounts: 50 }]), trialsOk, offersErr, {
      period: "2026-12-08",
      now: Date.parse("2026-12-08T02:00:00Z"),
    });
    expect(broken.verdict).toBe("BROKEN");
    expect(broken.vsPassKill).toBe("BROKEN (convex-table)");
    expect(broken.cause).toBe("S1 read failed");
    expect(broken.guardrails.filter((g) => g.triggered).map((g) => g.id)).toEqual(["convex_s1_offers"]);
  });

  test("spec evaluate queries exact 7 complete UTC days [D-7 .. D-1] from Clerk and Convex", async () => {
    vi.stubEnv("LIFECYCLE_EMAILS_ENABLED", "true");
    const date = "2026-12-08";
    const now = Date.parse("2026-12-08T02:00:00Z");
    const { windowStartMs, windowEndMs } = resolveCompleteUtcWindow(date, now);
    expect(windowStartMs).toBe(Date.parse("2026-12-01T00:00:00Z"));
    expect(windowEndMs).toBe(Date.parse("2026-12-08T00:00:00Z"));

    const clerkUrls: string[] = [];
    const queryCalls: Array<Record<string, unknown>> = [];

    const ev = await signupToTrialRateSpec.evaluate({
      now,
      date,
      period: date,
      budgetMs: 60_000,
      env: { CLERK_SECRET_KEY: "sk_test_123" },
      fetchImpl: async (input) => {
        clerkUrls.push(input);
        return new Response(JSON.stringify({ total_count: 50 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      runQuery: async (_ref, args) => {
        queryCalls.push(args);
        if ("cursor" in args) {
          return {
            days: { "2026-12-07": { offersSent: 50, sentWithoutOffer: 0, eligible: 50, notSent: 0 } },
            isDone: true,
            continueCursor: "",
          };
        }
        const summary: DigestTrialsWindowSummary = {
          windowStartMs,
          windowEndMs,
          totalTrials: 70,
          bySource: { d0: 56, s0: 7, s1: 0, soft_wall: 0, settings: 7 },
          days: [
            { day: "2026-12-01", total: 10, bySource: { d0: 8, s0: 1, s1: 0, soft_wall: 0, settings: 1 } },
            { day: "2026-12-02", total: 10, bySource: { d0: 8, s0: 1, s1: 0, soft_wall: 0, settings: 1 } },
            { day: "2026-12-03", total: 10, bySource: { d0: 8, s0: 1, s1: 0, soft_wall: 0, settings: 1 } },
            { day: "2026-12-04", total: 10, bySource: { d0: 8, s0: 1, s1: 0, soft_wall: 0, settings: 1 } },
            { day: "2026-12-05", total: 10, bySource: { d0: 8, s0: 1, s1: 0, soft_wall: 0, settings: 1 } },
            { day: "2026-12-06", total: 10, bySource: { d0: 8, s0: 1, s1: 0, soft_wall: 0, settings: 1 } },
            { day: "2026-12-07", total: 10, bySource: { d0: 8, s0: 1, s1: 0, soft_wall: 0, settings: 1 } },
          ],
          truncated: false,
        };
        return summary;
      },
    });

    expect(clerkUrls).toHaveLength(7);
    expect(queryCalls).toHaveLength(2);
    expect(queryCalls).toContainEqual({ startMs: windowStartMs, endMs: windowEndMs });
    expect(queryCalls).toContainEqual(
      expect.objectContaining({ startMs: windowStartMs, endMs: windowEndMs, now, cursor: null }),
    );
    expect(ev.verdict).toBe("PASS");
    expect(ev.primaryNumeric).toBe(0);
    expect(ev.primaryValue).toBe(
      "S1 0/50 offers (0.0%) in 7d · all sources 10/50 signups on 2026-12-07, 70/350 in 7d",
    );
  });
});
