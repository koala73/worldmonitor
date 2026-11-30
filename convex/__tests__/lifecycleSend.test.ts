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
  });
});
