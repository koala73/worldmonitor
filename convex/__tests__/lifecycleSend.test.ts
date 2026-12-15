import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import { PRODUCT_CATALOG, getEntitlementFeatures } from "../config/productCatalog";
import { setResendRetrySleepForTests } from "../lib/resendEmail";
import {
  assignLifecycleCohort,
  LIFECYCLE_EMAILS_ENABLED_ENV,
} from "../lifecycle/enrollment";
import type { LifecycleStage } from "../lifecycle/copy";

const modules = import.meta.glob("../**/*.ts");
const POST_LAUNCH_NOW = Date.parse("2026-12-10T12:00:00Z");

async function findTreatmentUserId(prefix: string): Promise<string> {
  for (let i = 0; i < 500; i++) {
    const candidate = `${prefix}_${i}`;
    if ((await assignLifecycleCohort(candidate)) === "treatment") return candidate;
  }
  throw new Error("no treatment userId found");
}

type ResendRequest = {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text?: string;
  headers?: Record<string, string>;
  tags?: Array<{ name: string; value: string }>;
  idempotencyKey?: string;
  rawBody: string;
};

function parseResendRequests(fetchSpy: ReturnType<typeof vi.spyOn>): ResendRequest[] {
  return fetchSpy.mock.calls
    .filter(([url]) => String(url).includes("api.resend.com"))
    .map(([, init]) => ({
      ...(JSON.parse(String((init as RequestInit).body)) as Omit<
        ResendRequest,
        "idempotencyKey" | "rawBody"
      >),
      idempotencyKey: ((init as RequestInit).headers as Record<string, string>)["Idempotency-Key"],
      rawBody: String((init as RequestInit).body),
    }));
}

async function seedClaimedLifecycleUser(
  t: ReturnType<typeof convexTest>,
  opts: {
    userId: string;
    email?: string;
    stage: LifecycleStage;
    firstSeenAt?: number;
    trialStartedAt?: number;
    trialEndsAt?: number;
  },
) {
  const email = opts.email ?? "reader@worldmonitor-inbox.io";
  const firstSeenAt = opts.firstSeenAt ?? POST_LAUNCH_NOW - 60_000;
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: opts.userId,
      email,
      normalizedEmail: email.toLowerCase(),
      firstSeenAt,
      lastSeenAt: firstSeenAt,
    });
    await ctx.db.insert("lifecycleEnrollments", {
      userId: opts.userId,
      cohort: "treatment",
      enrolledAt: firstSeenAt,
      emailVerifiedAt: firstSeenAt,
      verifiedEmail: email.toLowerCase(),
    });
    if (opts.trialStartedAt !== undefined && opts.trialEndsAt !== undefined) {
      await ctx.db.insert("digestTrials", {
        userId: opts.userId,
        startedAt: opts.trialStartedAt,
        endsAt: opts.trialEndsAt,
        source: "d0",
      });
    }
    await ctx.db.insert("lifecycleEmails", {
      userId: opts.userId,
      stage: opts.stage,
      status: "claimed",
      claimedAt: POST_LAUNCH_NOW,
      attemptAt: POST_LAUNCH_NOW,
      idempotencyKey: `lifecycle/${opts.userId}/${opts.stage}`,
    });
  });
}

describe("signup lifecycle Resend sender (#11549)", () => {
  let restoreSleep: (() => void) | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(POST_LAUNCH_NOW);
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "true");
    vi.stubEnv("RESEND_API_KEY", "re_test_lifecycle");
    vi.stubEnv("EMAIL_UNSUBSCRIBE_SECRET", "lifecycle-unsub-secret-0123456789");
    vi.stubEnv("CONVEX_SITE_URL", "https://example.convex.site");
    restoreSleep = setResendRetrySleepForTests(async () => undefined);
  });

  afterEach(() => {
    restoreSleep?.();
    restoreSleep = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  test("sends claimed S0 with marketing headers, wm_kind=lifecycle tag, and clears stored payload on sent", async () => {
    const t = convexTest(schema, modules);
    const userId = await findTreatmentUserId("user_send_s0");
    await seedClaimedLifecycleUser(t, { userId, stage: "s0" });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ id: "re_msg_1" }), { status: 200 }));

    const res = await t.action(internal.lifecycle.send.sendLifecycleEmail, {
      userId,
      stage: "s0",
    });
    expect(res).toEqual({ sent: true });

    const reqs = parseResendRequests(fetchSpy);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.to).toEqual(["reader@worldmonitor-inbox.io"]);
    expect(reqs[0]!.headers?.["List-Unsubscribe"]).toContain("https://example.convex.site/");
    expect(reqs[0]!.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(reqs[0]!.tags).toEqual([
      { name: "wm_uid", value: userId },
      { name: "wm_kind", value: "lifecycle" },
      { name: "wm_stage", value: "s0" },
    ]);
    expect(reqs[0]!.idempotencyKey).toBe(`lifecycle/${userId}/s0`);

    const ledger = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", userId).eq("stage", "s0"))
        .first(),
    );
    expect(ledger?.status).toBe("sent");
    expect(ledger?.sentAt).toBe(POST_LAUNCH_NOW);
    expect(ledger?.offersTrial).toBe(false);
    expect(ledger?.payload).toBeUndefined();
  });

  test("429 retry reuses identical Idempotency-Key and stored payload", async () => {
    const t = convexTest(schema, modules);
    const userId = await findTreatmentUserId("user_retry_429");
    await seedClaimedLifecycleUser(t, { userId, stage: "s0" });

    let attempts = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "1" } });
      }
      return new Response(JSON.stringify({ id: "re_msg_retry_ok" }), { status: 200 });
    });

    const okRes = await t.action(internal.lifecycle.send.sendLifecycleEmail, {
      userId,
      stage: "s0",
    });
    expect(okRes).toEqual({ sent: true });
    const reqs = parseResendRequests(fetchSpy);
    expect(reqs).toHaveLength(2);
    expect(reqs[0]!.idempotencyKey).toBe(reqs[1]!.idempotencyKey);
    expect(reqs[0]!.rawBody).toBe(reqs[1]!.rawBody);
  });

  test("429 retry aborts via stillWanted when account begins deletion during retry wait", async () => {
    const t = convexTest(schema, modules);
    const deletingUserId = await findTreatmentUserId("user_retry_delete");
    await seedClaimedLifecycleUser(t, { userId: deletingUserId, stage: "s0" });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await t.run(async (ctx) => {
        await ctx.db.insert("accountDeletions", {
          userId: deletingUserId,
          userIdHash: "c".repeat(64),
          source: "self",
          status: "pending",
          step: "personal",
          startedAt: POST_LAUNCH_NOW,
          updatedAt: POST_LAUNCH_NOW,
        });
      });
      return new Response("rate limited", { status: 429 });
    });

    const abortedRes = await t.action(internal.lifecycle.send.sendLifecycleEmail, {
      userId: deletingUserId,
      stage: "s0",
    });
    expect(abortedRes.sent).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test("429 retry abandons claimed S1 trial-offer email via stillWanted when user becomes trial_ineligible mid-retry", async () => {
    const t = convexTest(schema, modules);
    const s1UserId = await findTreatmentUserId("user_retry_s1_lapsed");
    const matureFirstSeenAt = POST_LAUNCH_NOW - 53 * 60 * 60 * 1000;
    await seedClaimedLifecycleUser(t, {
      userId: s1UserId,
      stage: "s1",
      firstSeenAt: matureFirstSeenAt,
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await t.run(async (ctx) => {
        await ctx.db.insert("customers", {
          userId: s1UserId,
          dodoCustomerId: "cus_mid_retry_lapsed",
          email: "reader@worldmonitor-inbox.io",
          normalizedEmail: "reader@worldmonitor-inbox.io",
          createdAt: POST_LAUNCH_NOW,
          updatedAt: POST_LAUNCH_NOW,
        });
      });
      return new Response("rate limited", { status: 429 });
    });

    const abortedRes = await t.action(internal.lifecycle.send.sendLifecycleEmail, {
      userId: s1UserId,
      stage: "s1",
    });
    expect(abortedRes).toEqual({ sent: false, reason: "trial_ineligible" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const ledger = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", s1UserId).eq("stage", "s1"))
        .first(),
    );
    expect(ledger?.status).toBe("abandoned");
    expect(ledger?.skippedReason).toBe("trial_ineligible");
    expect(ledger?.offersTrial).toBe(true);
    expect(ledger?.payload).toBeUndefined();
  });

  test("sendLifecycleEmail sends claimed S1 at 119h, refuses S1 past the 120h window_closed ceiling, and withdraws if a retry crosses 120h", async () => {
    const HOUR_MS = 60 * 60 * 1000;
    const baseNow = POST_LAUNCH_NOW + 6 * 24 * HOUR_MS;
    vi.setSystemTime(baseNow);

    // 1. Eligible at 119h (< 120h) -> sends
    const t119 = convexTest(schema, modules);
    const u119 = await findTreatmentUserId("user_s1_119h_ok");
    await seedClaimedLifecycleUser(t119, {
      userId: u119,
      email: "u119@worldmonitor-inbox.io",
      stage: "s1",
      firstSeenAt: baseNow - 119 * HOUR_MS,
    });
    const okSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "re_119h" }), { status: 200 }));
    const res119 = await t119.action(internal.lifecycle.send.sendLifecycleEmail, {
      userId: u119,
      stage: "s1",
    });
    expect(res119).toEqual({ sent: true });
    expect(okSpy).toHaveBeenCalledTimes(1);
    okSpy.mockRestore();

    // 2. Queued claim sent at 121h (>= 120h) -> stopped with window_closed before provider POST
    const t121 = convexTest(schema, modules);
    const u121 = await findTreatmentUserId("user_s1_121h_closed");
    await seedClaimedLifecycleUser(t121, {
      userId: u121,
      email: "u121@worldmonitor-inbox.io",
      stage: "s1",
      firstSeenAt: baseNow - 121 * HOUR_MS,
    });
    const closedSpy = vi.spyOn(globalThis, "fetch");
    const res121 = await t121.action(internal.lifecycle.send.sendLifecycleEmail, {
      userId: u121,
      stage: "s1",
    });
    expect(res121).toEqual({ sent: false, reason: "window_closed" });
    expect(closedSpy).not.toHaveBeenCalled();
    closedSpy.mockRestore();

    // 3. Initial attempt at 119.5h hits 429 and clock crosses 120h before retry -> stillWanted withdraws with window_closed
    const tCross = convexTest(schema, modules);
    const uCross = await findTreatmentUserId("user_s1_cross_120h");
    await seedClaimedLifecycleUser(tCross, {
      userId: uCross,
      email: "ucross@worldmonitor-inbox.io",
      stage: "s1",
      firstSeenAt: baseNow - 119 * HOUR_MS - 30 * 60_000,
    });
    const crossSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      vi.setSystemTime(baseNow + HOUR_MS); // advances age to 120.5h
      return new Response("rate limited", { status: 429 });
    });
    const resCross = await tCross.action(internal.lifecycle.send.sendLifecycleEmail, {
      userId: uCross,
      stage: "s1",
    });
    expect(resCross).toEqual({ sent: false, reason: "window_closed" });
    expect(crossSpy).toHaveBeenCalledTimes(1);
    vi.setSystemTime(POST_LAUNCH_NOW);
  });

  test("skips reserved test domains before hitting Resend and aborts if user upgraded to Pro", async () => {
    const t = convexTest(schema, modules);
    const reservedUser = await findTreatmentUserId("user_reserved_domain");
    await seedClaimedLifecycleUser(t, {
      userId: reservedUser,
      email: "sink@example.com",
      stage: "s0",
    });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Resend must not be called"));

    const reservedRes = await t.action(internal.lifecycle.send.sendLifecycleEmail, {
      userId: reservedUser,
      stage: "s0",
    });
    expect(reservedRes).toEqual({ sent: false, reason: "reserved_test_domain" });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Paid user aborts cleanly without calling Resend
    const paidUser = await findTreatmentUserId("user_upgraded_midflight");
    await seedClaimedLifecycleUser(t, { userId: paidUser, stage: "s2" });
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: paidUser,
        planKey: "pro_monthly",
        features: getEntitlementFeatures("pro_monthly"),
        validUntil: POST_LAUNCH_NOW + 30 * 86_400_000,
        updatedAt: POST_LAUNCH_NOW,
      });
    });

    const paidRes = await t.action(internal.lifecycle.send.sendLifecycleEmail, {
      userId: paidUser,
      stage: "s2",
    });
    expect(paidRes).toEqual({ sent: false, reason: "entitled" });
    expect(fetchSpy).not.toHaveBeenCalled();

    const paidLedger = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", paidUser).eq("stage", "s2"))
        .first(),
    );
    expect(paidLedger?.status).toBe("skipped");
    expect(paidLedger?.skippedReason).toBe("entitled");
    expect(paidLedger?.payload).toBeUndefined();
  });

  test("5xx throw keeps claimed payload for retry, address change abandons, mid-flight daily_cap holds, and deletion fences storeLifecyclePayload", async () => {
    // 1. 5xx error leaves claim + stored payload intact; second call reuses exact payload and Idempotency-Key
    const tRetry = convexTest(schema, modules);
    const retryUser = await findTreatmentUserId("user_5xx_retry");
    await seedClaimedLifecycleUser(tRetry, { userId: retryUser, stage: "s0" });

    let callCount = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) return new Response("upstream error", { status: 502 });
      return new Response(JSON.stringify({ id: "re_after_502" }), { status: 200 });
    });

    await expect(
      tRetry.action(internal.lifecycle.send.sendLifecycleEmail, { userId: retryUser, stage: "s0" }),
    ).rejects.toThrow(/Resend 502/);

    const midLedger = await tRetry.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", retryUser).eq("stage", "s0"))
        .first(),
    );
    expect(midLedger?.status).toBe("claimed");
    expect(midLedger?.payload?.to).toBe("reader@worldmonitor-inbox.io");

    vi.setSystemTime(POST_LAUNCH_NOW + 60_000);
    const secondRes = await tRetry.action(internal.lifecycle.send.sendLifecycleEmail, {
      userId: retryUser,
      stage: "s0",
    });
    expect(secondRes).toEqual({ sent: true });
    const reqs = parseResendRequests(fetchSpy);
    expect(reqs).toHaveLength(2);
    expect(reqs[0]!.idempotencyKey).toBe(reqs[1]!.idempotencyKey);
    expect(reqs[0]!.rawBody).toBe(reqs[1]!.rawBody);
    vi.restoreAllMocks();

    // 2. Email changing to another verified address before retry abandons stored payload
    const tAddr = convexTest(schema, modules);
    const addrUser = await findTreatmentUserId("user_addr_changed");
    await seedClaimedLifecycleUser(tAddr, { userId: addrUser, stage: "s0" });
    await tAddr.run(async (ctx) => {
      const claim = await ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", addrUser).eq("stage", "s0"))
        .first();
      await ctx.db.patch(claim!._id, {
        payload: {
          to: "old-verified@worldmonitor-inbox.io",
          subject: "Old",
          html: "<p>Old</p>",
          text: "Old",
          unsubscribeUrl: null,
        },
      });
    });
    const addrRes = await tAddr.action(internal.lifecycle.send.sendLifecycleEmail, {
      userId: addrUser,
      stage: "s0",
    });
    expect(addrRes).toEqual({ sent: false, reason: "address_changed" });
    const addrRow = await tAddr.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", addrUser).eq("stage", "s0"))
        .first(),
    );
    expect(addrRow?.status).toBe("abandoned");
    expect(addrRow?.payload).toBeUndefined();

    // 3. Mid-flight daily_cap deferral converts claim into a durable held row instead of deleting
    const tHold = convexTest(schema, modules);
    const holdUser = await findTreatmentUserId("user_midflight_hold");
    await seedClaimedLifecycleUser(tHold, {
      userId: holdUser,
      stage: "s1",
      firstSeenAt: POST_LAUNCH_NOW - 25 * 3_600_000,
    });
    await tHold.run(async (ctx) => {
      await ctx.db.insert("lifecycleEmails", {
        userId: holdUser,
        stage: "s0",
        status: "sent",
        claimedAt: POST_LAUNCH_NOW - 2 * 3_600_000,
        sentAt: POST_LAUNCH_NOW - 2 * 3_600_000,
      });
    });
    const holdRes = await tHold.action(internal.lifecycle.send.sendLifecycleEmail, {
      userId: holdUser,
      stage: "s1",
    });
    expect(holdRes).toEqual({ sent: false, reason: "daily_cap" });
    const holdRow = await tHold.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", holdUser).eq("stage", "s1"))
        .first(),
    );
    expect(holdRow?.status).toBe("held");
    expect(holdRow?.skippedReason).toBe("daily_cap");
    expect(holdRow?.expiresAt).toBeGreaterThan(POST_LAUNCH_NOW);
    expect(holdRow?.nextAttemptAt).toBeGreaterThan(POST_LAUNCH_NOW);

    // 4. storeLifecyclePayload refuses to write payload while account is deleting
    const tDel = convexTest(schema, modules);
    const delUser = await findTreatmentUserId("user_payload_fence");
    await seedClaimedLifecycleUser(tDel, { userId: delUser, stage: "s0" });
    await tDel.run(async (ctx) => {
      await ctx.db.insert("accountDeletions", {
        userId: delUser,
        userIdHash: "f".repeat(64),
        source: "self",
        status: "pending",
        step: "personal",
        startedAt: POST_LAUNCH_NOW,
        updatedAt: POST_LAUNCH_NOW,
      });
    });
    const stored = await tDel.mutation(internal.lifecycle.send.storeLifecyclePayload, {
      userId: delUser,
      stage: "s0",
      payload: {
        to: "reader@worldmonitor-inbox.io",
        subject: "Sub",
        html: "<p>Body</p>",
        text: "Body",
        unsubscribeUrl: null,
      },
    });
    expect(stored).toBeNull();

    // 5. Paused retry with an existing stored payload preserves claimed status, payload, and original claimedAt
    const tPaused = convexTest(schema, modules);
    const pausedUser = await findTreatmentUserId("user_paused_payload");
    await seedClaimedLifecycleUser(tPaused, { userId: pausedUser, stage: "s4" });
    const savedPayload = {
      to: "reader@worldmonitor-inbox.io",
      subject: "Original S4 subject",
      html: "<p>Original S4</p>",
      text: "Original S4",
      unsubscribeUrl: null,
    };
    await tPaused.run(async (ctx) => {
      const claim = await ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", pausedUser).eq("stage", "s4"))
        .first();
      await ctx.db.patch(claim!._id, { payload: savedPayload });
    });

    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "false");
    vi.setSystemTime(POST_LAUNCH_NOW + 60 * 60_000);
    const pausedRes = await tPaused.action(internal.lifecycle.send.sendLifecycleEmail, {
      userId: pausedUser,
      stage: "s4",
    });
    expect(pausedRes).toEqual({ sent: false, reason: "disabled" });
    const pausedRow = await tPaused.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", pausedUser).eq("stage", "s4"))
        .first(),
    );
    expect(pausedRow?.status).toBe("claimed");
    expect(pausedRow?.claimedAt).toBe(POST_LAUNCH_NOW);
    expect(pausedRow?.payload).toEqual(savedPayload);
    expect(pausedRow?.nextAttemptAt).toBeGreaterThan(POST_LAUNCH_NOW + 60 * 60_000);

    // Once past the original 6h retry deadline, holding a claim with stored payload abandons it
    vi.setSystemTime(POST_LAUNCH_NOW + 6 * 3_600_000 + 1_000);
    await tPaused.mutation(internal.lifecycle.send.holdLifecycleClaim, {
      userId: pausedUser,
      stage: "s4",
      reason: "disabled",
    });
    const expiredPausedRow = await tPaused.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", pausedUser).eq("stage", "s4"))
        .first(),
    );
    expect(expiredPausedRow?.status).toBe("abandoned");
    expect(expiredPausedRow?.payload).toBeUndefined();
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "true");

    // 6. selectS4CountrySummary marks eventCountCapped when >50 events exist in the past 7 days
    const tCap = convexTest(schema, modules);
    const capUser = await findTreatmentUserId("user_s4_cap");
    await tCap.run(async (ctx) => {
      await ctx.db.insert("followedCountries", {
        userId: capUser,
        country: "UA",
        addedAt: POST_LAUNCH_NOW - 10 * 86_400_000,
      });
      for (let i = 0; i < 52; i += 1) {
        await ctx.db.insert("intelHistory", {
          domain: "conflict",
          resource: "acled",
          country: "UA",
          title: `Event ${i}`,
          occurredAt: POST_LAUNCH_NOW - (i + 1) * 60_000,
          ingestedAt: POST_LAUNCH_NOW - (i + 1) * 60_000,
          runId: `run_${i}`,
          dedupeKey: `dk_cap_${i}`,
          embedding: new Array(512).fill(0),
        });
      }
    });
    const { selectS4CountrySummary } = await import("../lifecycle/send");
    const summary = await tCap.run((ctx) =>
      selectS4CountrySummary(ctx, capUser, POST_LAUNCH_NOW),
    );
    expect(summary?.eventCount).toBe(50);
    expect(summary?.eventCountCapped).toBe(true);

    // 7. Future-dated intelHistory events (> now) are ignored by S4 eligibility and summary
    const tFuture = convexTest(schema, modules);
    const futureUser = await findTreatmentUserId("user_s4_future");
    await tFuture.run(async (ctx) => {
      await ctx.db.insert("followedCountries", {
        userId: futureUser,
        country: "UA",
        addedAt: POST_LAUNCH_NOW - 10 * 86_400_000,
      });
      await ctx.db.insert("intelHistory", {
        domain: "conflict",
        resource: "acled",
        country: "UA",
        title: "Future event",
        occurredAt: POST_LAUNCH_NOW + 60_000,
        ingestedAt: POST_LAUNCH_NOW,
        runId: "run_future",
        dedupeKey: "dk_future_1",
        embedding: new Array(512).fill(0),
      });
    });
    const futureSummary = await tFuture.run((ctx) =>
      selectS4CountrySummary(ctx, futureUser, POST_LAUNCH_NOW),
    );
    expect(futureSummary).toBeNull();
  });

  test("sendLifecycleTestPreview renders and sends S0-S4 to an explicit test inbox even when LIFECYCLE_EMAILS_ENABLED is off", async () => {
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "false");
    const t = convexTest(schema, modules);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(JSON.stringify({ id: "re_preview" }), { status: 200 }));

    const result = await t.action(internal.lifecycle.send.sendLifecycleTestPreview, {
      to: "owner-inbox@worldmonitor-qa.io",
    });
    expect(result.sent).toHaveLength(5);
    const reqs = parseResendRequests(fetchSpy);
    expect(reqs).toHaveLength(5);
    expect(reqs[2]!.html).toContain(
      `$${(PRODUCT_CATALOG.pro_monthly!.priceCents! / 100).toFixed(2)}`,
    );

    // Partial failure reports failed stage and already-sent stages
    let previewCalls = 0;
    fetchSpy.mockImplementation(async () => {
      previewCalls += 1;
      if (previewCalls === 3) {
        return new Response("upstream failure", { status: 500 });
      }
      return new Response(JSON.stringify({ id: `re_preview_${previewCalls}` }), { status: 200 });
    });
    await expect(
      t.action(internal.lifecycle.send.sendLifecycleTestPreview, {
        to: "owner-inbox@worldmonitor-qa.io",
      }),
    ).rejects.toThrow(/failed at s2.*already sent: s0, s1/i);
  });
});
