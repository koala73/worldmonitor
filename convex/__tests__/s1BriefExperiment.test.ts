import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import schema from "../schema";
import { LIFECYCLE_EMAILS_ENABLED_ENV } from "../lifecycle/enrollment";
import { assignS1Sample } from "../lifecycle/send";

const modules = import.meta.glob("../**/*.ts");
const startMs = Date.parse("2026-12-22T00:00:00Z");
const day = 86_400_000;
const assignedAt = startMs + 2 * day;
const flag = "LIFECYCLE_S1_BRIEF_START_MS";
const setup = () => convexTest(schema, modules);
type Test = ReturnType<typeof setup>;

async function seed(t: Test, userId: string, follower: boolean, cohort: "treatment" | "holdout" = "treatment") {
  const email = userId + "@worldmonitor-qa.io";
  await t.run(async ctx => {
    await ctx.db.insert("users", { userId, email, normalizedEmail: email, firstSeenAt: startMs, lastSeenAt: startMs });
    await ctx.db.insert("lifecycleEnrollments", {
      userId, cohort, enrolledAt: startMs, emailVerifiedAt: startMs, verifiedEmail: email,
    });
    if (follower) await ctx.db.insert("followedCountries", { userId, country: "JP", addedAt: startMs });
  });
}

async function idFor(prefix: string, sample: boolean) {
  for (let i = 0; i < 100; i++) {
    const id = prefix + i;
    if (await assignS1Sample(id) === sample) return id;
  }
  throw Error("No fixture for arm");
}

const scan = (t: Test) => t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
const finish = (t: Test) => t.finishAllScheduledFunctions(() => vi.advanceTimersToNextTimer());
const read = (t: Test, asOfMs: number) =>
  t.query(internal.lifecycle.readout.s1BriefExperiment, { startMs, asOfMs, cursor: null });

describe("S1 brief experiment", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(assignedAt);
    vi.stubEnv(flag, String(startMs));
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "true");
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubEnv("EMAIL_UNSUBSCRIBE_SECRET", "s1-experiment-unsubscribe-0123456789");
    vi.stubEnv("CONVEX_SITE_URL", "https://example.convex.site");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: "re_ok" }));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  test("two separate comparisons preserve the holdout and survive rescans", async () => {
    const t = setup();
    const follower = await idFor("follower", true);
    const silent = await idFor("silent", false);
    const sample = await idFor("sample", true);
    const standard = await idFor("standard", false);
    await seed(t, follower, true);
    await seed(t, silent, true);
    await seed(t, sample, false);
    await seed(t, standard, false);
    await seed(t, "holdout", true, "holdout");
    await scan(t);
    await finish(t);
    await scan(t);
    await finish(t);
    const sends = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(sends).toHaveLength(3);
    for (const user of [follower, sample, standard]) {
      const mail = sends.find(m => String(m.to).includes(user + "@"));
      expect(mail.html).toContain("action=start-digest-trial");
      expect(mail.html).toContain("utm_content=s1");
      expect(mail.text).toContain("unsubscribe");
      expect(mail.html.includes("Ever Given")).toBe(user !== standard);
      expect(mail.text.includes("29 March 2021")).toBe(user !== standard);
    }
    const early = await read(t, Date.now());
    expect(early.followerSilent).toMatchObject({ assigned: 1, offersSent: 0, mature7d: 0 });
    for (const arm of [early.followerSample, early.sample, early.standard]) {
      expect(arm).toMatchObject({ assigned: 1, offersSent: 1, mature7d: 0 });
    }
    await t.run(async ctx => {
      for (const userId of [silent, follower, sample]) {
        const startedAt = assignedAt + (userId === sample ? 7 : 1) * day;
        await ctx.db.insert("digestTrials", {
          userId, startedAt, endsAt: startedAt + 7 * day, source: userId === silent ? "settings" : "s1",
        });
      }
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: sample + "@worldmonitor-qa.io", suppressedAt: assignedAt + day, reason: "unsubscribe", source: "fixture",
      });
      await ctx.db.insert("checkoutSessionEvents", {
        userId: follower, productId: "monthly", occurredAt: assignedAt + 9 * day, anonymous: false,
      });
      for (const [userId, offset] of [[follower, 10], [standard, -1], [standard, 9]] as const) {
        await ctx.db.insert("paymentEvents", {
          userId, type: "charge", amount: 100, currency: "USD", status: "succeeded",
          dodoPaymentId: "pay_" + offset, occurredAt: assignedAt + offset * day, rawPayload: {},
        });
      }
    });
    vi.setSystemTime(assignedAt + 21 * day);
    const week = await read(t, assignedAt + 7 * day);
    expect(week.followerSilent).toMatchObject({ mature7d: 1, trial7d: 1, s1Trial7d: 0 });
    expect(week.sample).toMatchObject({ trial7d: 0, unsubscribed7d: 1 });
    expect(week.followerSample).toMatchObject({ s1Trial7d: 1, mature21d: 0, firstPaid: 0 });
    const final = await read(t, Date.now());
    expect(final.followerSample).toMatchObject({ mature21d: 1, hostedCheckout: 1, firstPaid: 1 });
    expect(final.standard.firstPaid).toBe(0);
    expect(JSON.stringify(final)).not.toContain(follower);
  });

  test("a long payment history leaves other outcomes and the page cursor available", async () => {
    const t = setup();
    await t.run(async ctx => {
      for (const userId of ["long", "paid"]) {
        await ctx.db.insert("lifecycleEmails", {
          userId, stage: "s1", status: "sent", claimedAt: assignedAt, sentAt: assignedAt, offersTrial: true,
          s1Experiment: { startMs, assignedAt, arm: "sample" },
        });
      }
      await ctx.db.insert("digestTrials", {
        userId: "long", startedAt: assignedAt + day, endsAt: assignedAt + 8 * day, source: "s1",
      });
      for (let i = 0; i < 202; i++) {
        const paid = i === 101;
        await ctx.db.insert("paymentEvents", {
          userId: i >= 101 ? "paid" : "long", type: "charge", amount: 100, currency: "USD",
          status: paid ? "succeeded" : "failed", dodoPaymentId: "pay_" + i,
          occurredAt: assignedAt + day + i, rawPayload: {},
        });
      }
    });
    vi.setSystemTime(assignedAt + 21 * day);
    const result = await read(t, Date.now());
    expect(result.sample).toMatchObject({ mature21d: 2, trial7d: 1, firstPaid: 1, paidTimingUnknown: 1 });
    expect(result.isDone).toBe(true);
    expect(result.continueCursor).toEqual(expect.any(String));
    // A later reconciliation can still point to a pre-assignment payment.
    await t.run(async ctx => {
      const reconciledAt = assignedAt + 2 * day;
      await ctx.db.insert("paymentReconciliationAttempts", {
        userId: "paid", dodoPaymentId: "late", pendingOccurredAt: assignedAt - day,
        action: "terminal_reconciled", observedStatus: "succeeded", reconciledAt,
      });
      await ctx.db.insert("paymentEvents", {
        userId: "paid", dodoPaymentId: "late", occurredAt: reconciledAt, type: "charge",
        status: "succeeded", amount: 100, currency: "USD", rawPayload: {},
      });
    });
    expect((await read(t, Date.now())).sample).toMatchObject({ firstPaid: 0, paidTimingUnknown: 2 });
  });

  test.each(["", "invalid", String(startMs + 1), String(startMs - 28 * day)])(
    "disabled or outside the enrollment window (%s) keeps followers silent", async value => {
      vi.stubEnv(flag, value);
      const t = setup();
      await seed(t, "follower", true);
      await scan(t);
      await finish(t);
      expect(fetch).not.toHaveBeenCalled();
      expect((await t.run(ctx => ctx.db.query("lifecycleEmails").first()))?.s1Experiment).toBeUndefined();
    },
  );

  test("a held send keeps its assignment and remains in the denominator on expiry", async () => {
    const t = setup();
    const userId = await idFor("held", true);
    await seed(t, userId, true);
    await seed(t, await idFor("silent", false), true);
    await scan(t);
    vi.stubEnv("RESEND_API_KEY", "");
    await finish(t);
    const held = await t.run(ctx => ctx.db.query("lifecycleEmails")
      .withIndex("by_userId_stage", q => q.eq("userId", userId).eq("stage", "s1")).unique());
    expect(held?.status).toBe("held");
    expect(held?.s1Experiment).toEqual({ arm: "followerSample", assignedAt, startMs });
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.setSystemTime(startMs + 6 * day);
    await scan(t);
    expect(fetch).not.toHaveBeenCalled();
    expect((await read(t, Date.now())).followerSample).toMatchObject({ assigned: 1, offersSent: 0 });
    const daily = await t.query(internal.readouts.ledger.readS1TrialOffersPage, {
      startMs: assignedAt, endMs: assignedAt + day, now: Date.now(), cursor: null, pageSize: 25,
    });
    expect(daily.days["2026-12-24"]).toMatchObject({ eligible: 1, notSent: 1, offersSent: 0 });
  });

  test.each(["cutoff", "paused", "missing key"])("keeps held assignments on stop with %s", async mode => {
    const t = setup();
    await seed(t, await idFor("held", true), true);
    await scan(t);
    vi.stubEnv("RESEND_API_KEY", "");
    await finish(t);
    vi.stubEnv(flag, "");
    if (mode !== "missing key") vi.stubEnv("RESEND_API_KEY", "re_test");
    if (mode === "paused") vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "false");
    if (mode === "cutoff") vi.stubEnv("LIFECYCLE_LAUNCH_CUTOFF_MS", String(startMs + day));
    vi.setSystemTime(assignedAt + day);
    await scan(t);
    expect(await t.run(ctx => ctx.db.query("lifecycleEmails").first())).toMatchObject({
      status: "skipped", s1Experiment: { arm: "followerSample", assignedAt, startMs },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  test("a former customer who follows a country gets neither assignment nor email", async () => {
    const t = setup();
    const userId = await idFor("former", true);
    await seed(t, userId, true);
    const email = userId + "@worldmonitor-qa.io";
    await t.run(ctx => ctx.db.insert("customers", {
      userId, dodoCustomerId: "cus_former", email, normalizedEmail: email, createdAt: startMs, updatedAt: startMs,
    }));
    await scan(t);
    await finish(t);
    expect(fetch).not.toHaveBeenCalled();
    expect((await read(t, Date.now())).followerSample.assigned).toBe(0);
  });

  test.each(["experiment", "ordinary"])("an unresolved %s claim spans midnight through expiry", async mode => {
    const t = setup();
    const midnight = assignedAt + day;
    const claimedAt = midnight - 60_000;
    const userId = await idFor("overnight", true);
    if (mode === "ordinary") vi.stubEnv(flag, "");
    await seed(t, userId, mode === "experiment");
    vi.setSystemTime(claimedAt);
    await scan(t);
    const unknown = async (from: number, until: number) => (await t.query(
      internal.readouts.ledger.readS1TrialOffersPage,
      { startMs: from, endMs: until, now: Date.now(), cursor: null, pageSize: 25 },
    )).acceptanceUnknown;
    expect(await unknown(assignedAt, midnight)).toBe(0);
    await t.mutation(internal.lifecycle.send.storeLifecyclePayload, {
      userId, stage: "s1", payload: {
        to: userId + "@worldmonitor-qa.io", subject: "sample", text: "sample",
        html: "action=start-digest-trial", unsubscribeUrl: null,
      },
    });
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "false");
    vi.setSystemTime(midnight + 2 * 3_600_000);
    await scan(t);
    expect(await unknown(assignedAt, claimedAt)).toBe(0);
    expect(await unknown(assignedAt, midnight)).toBe(1);
    expect(await unknown(midnight, Date.now())).toBe(1);
    expect((await read(t, Date.now())).followerSample.acceptanceUnknown).toBe(0);
    vi.setSystemTime(midnight + day);
    await scan(t);
    expect((await t.run(ctx => ctx.db.query("lifecycleEmails").first()))?.status).toBe("abandoned");
    expect(await unknown(midnight, midnight + day)).toBe(1);
    const leaseEnd = claimedAt + 390 * 60_000;
    expect(await unknown(leaseEnd - 1, midnight + day)).toBe(1);
    expect(await unknown(leaseEnd, midnight + day)).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  test("stopping with a stored offer preserves uncertainty without retrying delivery", async () => {
    const t = setup();
    const userId = await idFor("interrupted", true);
    await seed(t, userId, true);
    await scan(t);
    await t.mutation(internal.lifecycle.send.storeLifecyclePayload, {
      userId, stage: "s1", payload: {
        to: userId + "@worldmonitor-qa.io", subject: "sample", text: "sample",
        html: "action=start-digest-trial", unsubscribeUrl: null,
      },
    });
    vi.stubEnv(flag, "");
    await finish(t);
    expect(fetch).not.toHaveBeenCalled();
    expect((await read(t, Date.now())).followerSample).toMatchObject({ offersSent: 0, acceptanceUnknown: 1 });
    const daily = await t.query(internal.readouts.ledger.readS1TrialOffersPage, {
      startMs: assignedAt, endMs: assignedAt + day, now: Date.now(), cursor: null, pageSize: 25,
    });
    expect(daily.acceptanceUnknown).toBe(1);
  });

  test.each(["rollback", "suppressed", "trial"] as const)(
    "rechecks %s after assignment before sending", async reason => {
      const t = setup();
      const userId = await idFor("guard", true);
      await seed(t, userId, true);
      await scan(t);
      if (reason === "rollback") vi.stubEnv(flag, "");
      if (reason === "suppressed") await t.run(ctx => ctx.db.insert("emailSuppressions", {
        normalizedEmail: userId + "@worldmonitor-qa.io", reason: "unsubscribe", source: "fixture", suppressedAt: Date.now(),
      }));
      if (reason === "trial") await t.run(ctx => ctx.db.insert("digestTrials", {
        userId, startedAt: Date.now(), endsAt: Date.now() + 7 * day, source: "settings",
      }));
      await finish(t);
      expect(fetch).not.toHaveBeenCalled();
      expect((await read(t, Date.now())).followerSample).toMatchObject({ assigned: 1, offersSent: 0 });
    },
  );
});
