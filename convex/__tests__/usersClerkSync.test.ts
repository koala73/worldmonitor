import { convexTest } from "convex-test";
import { afterEach, describe, expect, test } from "vitest";
import schema from "../schema";
import { api, internal } from "../_generated/api";
import { TERMS_VERSION } from "../../shared/legal";
import { LIFECYCLE_EMAILS_ENABLED_ENV } from "../lifecycle/enrollment";
import { extractClerkPrimaryEmail, MAX_BACKFILL_BATCH_SIZE } from "../users";

const modules = import.meta.glob("../**/*.ts");

const SECRET_BYTES = new Uint8Array([
  10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160,
  170, 180, 190, 200, 210, 220, 230, 240, 1, 2, 3, 4, 5, 6, 7, 8,
]);
const CLERK_WEBHOOK_SECRET = `whsec_${btoa(String.fromCharCode(...SECRET_BYTES))}`;

const ORIGINAL_ENV = {
  CLERK_WEBHOOK_SECRET: process.env.CLERK_WEBHOOK_SECRET,
  LIFECYCLE_EMAILS_ENABLED: process.env[LIFECYCLE_EMAILS_ENABLED_ENV],
};

afterEach(() => {
  if (ORIGINAL_ENV.CLERK_WEBHOOK_SECRET === undefined) delete process.env.CLERK_WEBHOOK_SECRET;
  else process.env.CLERK_WEBHOOK_SECRET = ORIGINAL_ENV.CLERK_WEBHOOK_SECRET;
  if (ORIGINAL_ENV.LIFECYCLE_EMAILS_ENABLED === undefined) delete process.env[LIFECYCLE_EMAILS_ENABLED_ENV];
  else process.env[LIFECYCLE_EMAILS_ENABLED_ENV] = ORIGINAL_ENV.LIFECYCLE_EMAILS_ENABLED;
});

async function signPayload(payload: string, id: string, timestamp: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    SECRET_BYTES,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${id}.${timestamp}.${payload}`),
  );
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

async function postClerkEvent(
  t: ReturnType<typeof convexTest>,
  event: Record<string, unknown>,
  messageId = `msg_${Math.random().toString(36).slice(2)}`,
) {
  process.env.CLERK_WEBHOOK_SECRET = CLERK_WEBHOOK_SECRET;
  const payload = JSON.stringify(event);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sig = await signPayload(payload, messageId, timestamp);
  return t.fetch("/clerk-webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "svix-id": messageId,
      "svix-timestamp": timestamp,
      "svix-signature": `v1,${sig}`,
    },
    body: payload,
  });
}

const rowFor = (t: ReturnType<typeof convexTest>, userId: string) =>
  t.run(async (ctx) =>
    ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique(),
  );

describe("extractClerkPrimaryEmail", () => {
  test("prefers primary_email_address_id over other addresses", () => {
    expect(
      extractClerkPrimaryEmail({
        primary_email_address_id: "em_2",
        email_addresses: [
          { id: "em_1", email_address: "old@example.com", verification: { status: "verified" } },
          { id: "em_2", email_address: " Primary@Example.com ", verification: { status: "verified" } },
        ],
      }),
    ).toEqual({ email: "Primary@Example.com", emailVerified: true });
  });

  test("falls back to first verified email when primary id is absent", () => {
    expect(
      extractClerkPrimaryEmail({
        email_addresses: [
          { id: "em_1", email_address: "unverified@example.com", verification: { status: "unverified" } },
          { id: "em_2", email_address: "verified@example.com", verification: { status: "verified" } },
        ],
      }),
    ).toEqual({ email: "verified@example.com", emailVerified: true });
  });
});

describe("Clerk webhook user.created / user.updated sync", () => {
  test("user.created inserts canonical users row, stamps Terms assent, and enrolls lifecycle", async () => {
    process.env[LIFECYCLE_EMAILS_ENABLED_ENV] = "true";
    const t = convexTest(schema, modules);
    const createdAt = Date.now() - 10_000;

    const res = await postClerkEvent(t, {
      type: "user.created",
      data: {
        id: "user_pro_signup_1",
        created_at: createdAt,
        last_sign_in_at: null,
        primary_email_address_id: "em_primary",
        email_addresses: [
          {
            id: "em_primary",
            email_address: "ProBuyer@Example.com",
            verification: { status: "verified" },
          },
        ],
      },
    });
    expect(res.status).toBe(200);

    const row = await rowFor(t, "user_pro_signup_1");
    expect(row).not.toBeNull();
    expect(row?.email).toBe("ProBuyer@Example.com");
    expect(row?.normalizedEmail).toBe("probuyer@example.com");
    expect(row?.firstSeenAt).toBe(createdAt);
    expect(row?.lastSeenAt).toBe(createdAt);
    expect(row?.termsVersion).toBe(TERMS_VERSION);
    expect(row?.termsAcceptedAt).toBe(createdAt);
    expect(row?.termsFirstAcceptedAt).toBe(createdAt);

    const enrollment = await t.run(async (ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", "user_pro_signup_1"))
        .first(),
    );
    expect(enrollment).not.toBeNull();
    expect(enrollment?.verifiedEmail).toBe("probuyer@example.com");
  });

  test("user.updated updates changed primary email and is read-only when unchanged", async () => {
    const t = convexTest(schema, modules);
    const createdAt = Date.now() - 60_000;

    await postClerkEvent(t, {
      type: "user.created",
      data: {
        id: "user_email_update_1",
        created_at: createdAt,
        primary_email_address_id: "em_1",
        email_addresses: [
          { id: "em_1", email_address: "first@example.com", verification: { status: "verified" } },
        ],
      },
    });
    const before = await rowFor(t, "user_email_update_1");

    const unchangedRes = await t.mutation(internal.users.syncFromClerkWebhook, {
      userId: "user_email_update_1",
      email: "first@example.com",
      emailVerified: true,
      eventTimestampMs: createdAt,
      eventType: "user.updated",
    });
    expect(unchangedRes).toEqual({ ok: true, action: "unchanged" });

    // Newer observation repeating the stored email advances emailSeenAt so an
    // earlier delayed A->B event cannot revert the A->B->A round-trip.
    const t2 = Date.now() - 5_000;
    const t1 = Date.now() - 10_000;
    const repeatNewer = await t.mutation(internal.users.syncFromClerkWebhook, {
      userId: "user_email_update_1",
      email: "first@example.com",
      emailVerified: true,
      eventTimestampMs: t2,
      eventType: "user.updated",
    });
    expect(repeatNewer).toEqual({ ok: true, action: "patched" });
    expect((await rowFor(t, "user_email_update_1"))?.emailSeenAt).toBe(t2);

    const delayedMiddle = await t.mutation(internal.users.syncFromClerkWebhook, {
      userId: "user_email_update_1",
      email: "stale-middle@example.com",
      emailVerified: true,
      eventTimestampMs: t1,
      eventType: "user.updated",
    });
    expect(delayedMiddle).toEqual({ ok: true, action: "unchanged" });
    expect((await rowFor(t, "user_email_update_1"))?.email).toBe("first@example.com");

    const res = await postClerkEvent(t, {
      type: "user.updated",
      timestamp: Date.now(),
      data: {
        id: "user_email_update_1",
        created_at: createdAt,
        updated_at: Date.now(),
        primary_email_address_id: "em_2",
        email_addresses: [
          { id: "em_2", email_address: "second@example.com", verification: { status: "verified" } },
        ],
      },
    });
    expect(res.status).toBe(200);

    const after = await rowFor(t, "user_email_update_1");
    expect(after?.email).toBe("second@example.com");
    expect(after?.normalizedEmail).toBe("second@example.com");
    expect(after?.termsAcceptedAt).toBe(before?.termsAcceptedAt);
  });

  test("delayed webhook with an older timestamp cannot restore an old email or revert verification", async () => {
    process.env[LIFECYCLE_EMAILS_ENABLED_ENV] = "true";
    const t = convexTest(schema, modules);
    const t0 = Date.now() - 20_000;
    const t1 = Date.now() - 10_000;

    // Newer browser ensureRecord / webhook already saved the new verified email at t1
    await t.mutation(internal.users.syncFromClerkWebhook, {
      userId: "user_stale_webhook_1",
      email: "new@example.com",
      emailVerified: true,
      createdAt: t0,
      eventTimestampMs: t1,
      eventType: "user.created",
    });

    // Delayed user.updated from t0 carrying the previous unverified address arrives later
    const staleRes = await postClerkEvent(t, {
      type: "user.updated",
      timestamp: t0,
      data: {
        id: "user_stale_webhook_1",
        created_at: t0,
        updated_at: t0,
        primary_email_address_id: "em_old",
        email_addresses: [
          { id: "em_old", email_address: "old@example.com", verification: { status: "unverified" } },
        ],
      },
    });
    expect(staleRes.status).toBe(200);

    const row = await rowFor(t, "user_stale_webhook_1");
    expect(row?.email).toBe("new@example.com");
    expect(row?.normalizedEmail).toBe("new@example.com");
    expect(row?.emailSeenAt).toBe(t1);

    const enrollment = await t.run(async (ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", "user_stale_webhook_1"))
        .first(),
    );
    expect(enrollment?.verifiedEmail).toBe("new@example.com");
  });

  test("out-of-order user.updated before user.created still stamps Terms and enrolls lifecycle when user.created arrives", async () => {
    process.env[LIFECYCLE_EMAILS_ENABLED_ENV] = "true";
    const t = convexTest(schema, modules);
    const tCreated = Date.now() - 15_000;
    const tUpdated = Date.now() - 10_000;

    // 1. user.updated arrives first
    const updRes = await postClerkEvent(t, {
      type: "user.updated",
      timestamp: tUpdated,
      data: {
        id: "user_out_of_order_1",
        created_at: tCreated,
        updated_at: tUpdated,
        primary_email_address_id: "em_1",
        email_addresses: [
          { id: "em_1", email_address: "ordered@example.com", verification: { status: "verified" } },
        ],
      },
    });
    expect(updRes.status).toBe(200);
    const afterUpdate = await rowFor(t, "user_out_of_order_1");
    expect(afterUpdate?.termsVersion).toBeUndefined();

    // 2. user.created arrives second (older timestamp tCreated < tUpdated) ->
    // completes Terms + enrollment while failing closed on stale verification.
    const createdRes = await postClerkEvent(t, {
      type: "user.created",
      timestamp: tCreated,
      data: {
        id: "user_out_of_order_1",
        created_at: tCreated,
        primary_email_address_id: "em_1",
        email_addresses: [
          { id: "em_1", email_address: "ordered@example.com", verification: { status: "verified" } },
        ],
      },
    });
    expect(createdRes.status).toBe(200);

    const afterCreated = await rowFor(t, "user_out_of_order_1");
    expect(afterCreated?.termsVersion).toBe(TERMS_VERSION);
    expect(afterCreated?.termsAcceptedAt).toBe(tCreated);
    expect(afterCreated?.email).toBe("ordered@example.com");

    const enrollment = await t.run(async (ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", "user_out_of_order_1"))
        .first(),
    );
    expect(enrollment).not.toBeNull();
    expect(enrollment?.verifiedEmail).toBeUndefined();
  });

  test("row without emailSeenAt still reconciles email even when lastSeenAt is newer, and pre-TERMS_VERSION user.created omits Terms", async () => {
    const t = convexTest(schema, modules);
    const tOld = Date.UTC(2026, 3, 10, 0, 0, 0);
    const tEmailChange = Date.now() - 30_000;
    const tBrowserNoEmail = Date.now() - 5_000;

    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: "user_no_email_seen_at",
        email: "legacy@example.com",
        normalizedEmail: "legacy@example.com",
        firstSeenAt: tOld,
        lastSeenAt: tBrowserNoEmail,
      });
    });

    const res = await t.mutation(internal.users.syncFromClerkWebhook, {
      userId: "user_no_email_seen_at",
      email: "updated@example.com",
      emailVerified: true,
      eventTimestampMs: tEmailChange,
      eventType: "user.updated",
    });
    expect(res).toEqual({ ok: true, action: "patched" });
    const updatedRow = await rowFor(t, "user_no_email_seen_at");
    expect(updatedRow?.email).toBe("updated@example.com");
    expect(updatedRow?.emailSeenAt).toBe(tEmailChange);

    // Delayed user.created from before TERMS_VERSION effective date must not stamp newer TERMS_VERSION
    await t.mutation(internal.users.syncFromClerkWebhook, {
      userId: "user_pre_terms_created",
      email: "early@example.com",
      emailVerified: true,
      createdAt: tOld,
      eventTimestampMs: tOld,
      eventType: "user.created",
    });
    const earlyRow = await rowFor(t, "user_pre_terms_created");
    expect(earlyRow?.termsVersion).toBeUndefined();
    expect(earlyRow?.termsAcceptedAt).toBeUndefined();
  });

  test("user.updated for a pre-existing Clerk-only user inserts without fabricating Terms or lifecycle enrollment", async () => {
    process.env[LIFECYCLE_EMAILS_ENABLED_ENV] = "true";
    const t = convexTest(schema, modules);
    const apr2026 = Date.UTC(2026, 3, 15, 12, 0, 0);

    const res = await postClerkEvent(t, {
      type: "user.updated",
      data: {
        id: "user_legacy_clerk_1",
        created_at: apr2026,
        last_sign_in_at: apr2026 + 3_600_000,
        primary_email_address_id: "em_1",
        email_addresses: [
          { id: "em_1", email_address: "legacy@example.com", verification: { status: "verified" } },
        ],
      },
    });
    expect(res.status).toBe(200);

    const row = await rowFor(t, "user_legacy_clerk_1");
    expect(row?.firstSeenAt).toBe(apr2026);
    expect(row?.lastSeenAt).toBe(apr2026 + 3_600_000);
    expect(row?.termsAcceptedAt).toBeUndefined();
    expect(row?.termsVersion).toBeUndefined();

    const enrollment = await t.run(async (ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", "user_legacy_clerk_1"))
        .first(),
    );
    expect(enrollment).toBeNull();
  });

  test("ensureRecord attaches signupRef on first browser session after webhook insert, but never on old backfilled rows", async () => {
    const t = convexTest(schema, modules);
    const recentCreatedAt = Date.now() - 5_000;

    // 1. Fresh user created via webhook (no localeTag yet) -> browser ensureRecord attaches signupRef
    await t.mutation(internal.users.syncFromClerkWebhook, {
      userId: "user_fresh_ref",
      email: "fresh@example.com",
      emailVerified: true,
      createdAt: recentCreatedAt,
      eventType: "user.created",
    });

    await t
      .withIdentity({
        subject: "user_fresh_ref",
        tokenIdentifier: "clerk|user_fresh_ref",
        email: "fresh@example.com",
        emailVerified: true,
      })
      .mutation(api.users.ensureRecord, {
        localeTag: "en-US",
        localePrimary: "en",
        signupRef: "agent-claude",
      });

    const freshRow = await rowFor(t, "user_fresh_ref");
    expect(freshRow?.localeTag).toBe("en-US");
    expect(freshRow?.signupRef).toBe("agent-claude");
    expect(freshRow?.signupSource).toBe("claude");

    // 2. Old backfilled user (>24h ago, no localeTag) -> browser ensureRecord must NOT misattribute signupRef
    const apr2026 = Date.UTC(2026, 3, 20, 0, 0, 0);
    await t.mutation(internal.users.backfillFromClerkBatch, {
      records: [{ userId: "user_old_backfill", email: "old@example.com", createdAt: apr2026 }],
    });

    await t
      .withIdentity({
        subject: "user_old_backfill",
        tokenIdentifier: "clerk|user_old_backfill",
        email: "old@example.com",
        emailVerified: true,
      })
      .mutation(api.users.ensureRecord, {
        localeTag: "fr-FR",
        localePrimary: "fr",
        signupRef: "agent-claude",
      });

    const oldRow = await rowFor(t, "user_old_backfill");
    expect(oldRow?.localePrimary).toBe("fr");
    expect(oldRow?.signupRef).toBeUndefined();
    expect(oldRow?.termsVersion).toBeUndefined();
  });
});

describe("users:backfillFromClerkBatch", () => {
  test("dryRun reports counts without writing, and apply inserts historical rows safely", async () => {
    process.env[LIFECYCLE_EMAILS_ENABLED_ENV] = "true";
    const t = convexTest(schema, modules);
    const apr2026 = Date.UTC(2026, 3, 10, 8, 0, 0);
    const may2026 = Date.UTC(2026, 4, 2, 12, 0, 0);

    // Pre-populate: one complete row, one row missing email, one deleting account
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: "user_existing_full",
        email: "keep@example.com",
        normalizedEmail: "keep@example.com",
        localeTag: "de-DE",
        localePrimary: "de",
        firstSeenAt: apr2026,
        lastSeenAt: may2026,
      });
      await ctx.db.insert("users", {
        userId: "user_missing_email",
        localeTag: "en-US",
        localePrimary: "en",
        firstSeenAt: apr2026,
        lastSeenAt: apr2026,
      });
      const deletingAt = Date.now();
      await ctx.db.insert("accountDeletions", {
        userId: "user_deleting",
        userIdHash: "hash_deleting",
        status: "pending",
        step: "follows",
        startedAt: deletingAt,
        updatedAt: deletingAt,
        source: "self",
      });
    });

    const records = [
      { userId: "user_new_1", email: "New1@Example.com", createdAt: apr2026, updatedAt: may2026, lastSignInAt: may2026 },
      { userId: "user_new_1", email: "New1@Example.com", createdAt: apr2026 }, // duplicate in batch
      { userId: "user_existing_full", email: "overwrite@example.com", createdAt: apr2026 },
      { userId: "user_missing_email", email: "Found@Example.com", createdAt: apr2026 },
      { userId: "user_deleting", email: "bye@example.com", createdAt: apr2026 },
      { userId: "   ", email: "bad@example.com", createdAt: apr2026 },
    ];

    const dry = await t.mutation(internal.users.backfillFromClerkBatch, { records, dryRun: true });
    expect(dry).toEqual({
      dryRun: true,
      inserted: 1,
      patchedEmail: 1,
      alreadyExists: 2,
      skippedDeleting: 1,
      skippedInvalid: 1,
    });
    expect(await rowFor(t, "user_new_1")).toBeNull();

    const applied = await t.mutation(internal.users.backfillFromClerkBatch, { records, dryRun: false });
    expect(applied).toEqual({
      dryRun: false,
      inserted: 1,
      patchedEmail: 1,
      alreadyExists: 2,
      skippedDeleting: 1,
      skippedInvalid: 1,
    });

    const inserted = await rowFor(t, "user_new_1");
    expect(inserted?.email).toBe("New1@Example.com");
    expect(inserted?.normalizedEmail).toBe("new1@example.com");
    expect(inserted?.firstSeenAt).toBe(apr2026);
    expect(inserted?.lastSeenAt).toBe(may2026);
    expect(inserted?.emailSeenAt).toBe(may2026);
    expect(inserted?.termsAcceptedAt).toBeUndefined();
    expect(inserted?.termsVersion).toBeUndefined();

    // Existing row email must not be overwritten
    const untouched = await rowFor(t, "user_existing_full");
    expect(untouched?.email).toBe("keep@example.com");
    expect(untouched?.localePrimary).toBe("de");

    // Existing row missing email gets email backfilled without altering locale/firstSeenAt
    const patched = await rowFor(t, "user_missing_email");
    expect(patched?.email).toBe("Found@Example.com");
    expect(patched?.normalizedEmail).toBe("found@example.com");
    expect(patched?.firstSeenAt).toBe(apr2026);

    // Deleting account never inserted
    expect(await rowFor(t, "user_deleting")).toBeNull();

    // No lifecycle enrollment created for backfilled accounts
    const enrollments = await t.run(async (ctx) => ctx.db.query("lifecycleEnrollments").collect());
    expect(enrollments).toHaveLength(0);

    // Second run is a complete idempotent no-op
    const rerun = await t.mutation(internal.users.backfillFromClerkBatch, { records, dryRun: false });
    expect(rerun.inserted).toBe(0);
    expect(rerun.patchedEmail).toBe(0);
  });

  test("rejects oversized batches above MAX_BACKFILL_BATCH_SIZE", async () => {
    const t = convexTest(schema, modules);
    const oversized = Array.from({ length: MAX_BACKFILL_BATCH_SIZE + 1 }, (_, i) => ({
      userId: `user_${i}`,
      createdAt: Date.UTC(2026, 3, 1),
    }));
    await expect(
      t.mutation(internal.users.backfillFromClerkBatch, { records: oversized }),
    ).rejects.toThrow(/exceeds cap/);
  });
});

describe("signup intent", () => {
  test("only a valid create can fill intent, including after an update or a replay", async () => {
    const t = convexTest(schema, modules);
    const send = async (id: string, type: string, wmSignupIntent: unknown) => {
      const res = await postClerkEvent(t, {
        type, data: { id, unsafe_metadata: { wmSignupIntent } },
      });
      expect(res.status).toBe(200);
      return (await rowFor(t, id))?.signupIntent;
    };
    expect(await send("a", "user.created", "plan")).toBe("plan");
    expect(await send("a", "user.updated", "follow")).toBe("plan");
    expect(await send("a", "user.created", "trial")).toBe("plan");
    expect(await send("b", "user.updated", "trial")).toBeUndefined();
    expect(await send("b", "user.created", "workspace-save")).toBe("workspace-save");
    expect(await send("c", "user.created", { value: "follow" })).toBeUndefined();
    expect(await send("d", "user.created", "private@example.com")).toBeUndefined();
  });

  const day = 86_400_000;
  const asOfMs = Date.now() - 1000;
  const sinceMs = asOfMs - 7 * day;
  const range = { sinceMs, untilMs: asOfMs, asOfMs, cursor: null };

  test("counts mature accounts and first charges in half-open windows by event time", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      for (const [userId, firstSeenAt, signupIntent] of [
        ["a", sinceMs, "plan"], ["b", sinceMs, "plan"], ["c", sinceMs, "plan"],
        ["d", asOfMs - day, undefined], ["e", asOfMs - day + 1, "trial"],
        ["f", sinceMs - 1, "plan"],
      ] as const) {
        await ctx.db.insert("users", { userId, firstSeenAt, lastSeenAt: firstSeenAt, signupIntent });
      }
      for (const [userId, offset] of [["a", day], ["a", 0], ["b", -1], ["b", 7 * day]] as const) {
        await ctx.db.insert("checkoutSessionEvents", {
          userId, productId: "pro", anonymous: false, occurredAt: sinceMs + offset,
        });
      }
      for (const [userId, offset, amount, type, status] of [
        ["a", day, 100, "charge", "succeeded"], ["a", 0, 100, "charge", "succeeded"],
        ["b", -1, 100, "charge", "succeeded"], ["b", 20, 100, "charge", "succeeded"],
        ["c", 1, 0, "charge", "succeeded"], ["c", 2, 100, "refund", "succeeded"],
        ["c", 3, 100, "charge", "failed"], ["c", day, 100, "charge", "succeeded"],
        ["d", 7 * day, 100, "charge", "succeeded"],
      ] as const) {
        await ctx.db.insert("paymentEvents", {
          userId, type, amount, status, occurredAt: sinceMs + offset, currency: "USD",
          dodoPaymentId: userId + offset, rawPayload: {},
        });
      }
    });
    const { day1, day7 } = await t.query(internal.users.signupIntentFunnel, range);
    expect(day1.plan).toEqual({ accounts: 3, hostedCheckout: 1, firstPaid: 1, paidTimingUnknown: 0 });
    expect(day7.plan).toEqual({ accounts: 3, hostedCheckout: 1, firstPaid: 2, paidTimingUnknown: 0 });
    expect(day1.unknown).toEqual({ accounts: 1, hostedCheckout: 0, firstPaid: 0, paidTimingUnknown: 0 });
    expect(day7.unknown.accounts).toBe(0);
    expect(day1.trial.accounts).toBe(0);
  });

  test("separates late reconciliation across each cutoff from known first payments", async () => {
    const t = convexTest(schema, modules);
    const start = Date.now() - 8 * day;
    for (const [userId, pendingDay] of [["early", 0], ["late", 6], ["outside", 7]] as const) {
      await t.run(async (ctx) => {
        await ctx.db.insert("users", { userId, firstSeenAt: start, lastSeenAt: start, signupIntent: "plan" });
      });
      await t.mutation(internal.payments.billing.claimStuckPaymentReconciliation, {
        userId, dodoPaymentId: "pay_" + userId, amount: 100, currency: "USD",
        pendingOccurredAt: start + pendingDay * day, observedStatus: "succeeded", rawPayload: {},
      });
    }
    const args = { sinceMs: start, untilMs: start + day, cursor: null };
    const before = await t.query(internal.users.signupIntentFunnel, { ...args, asOfMs: start + 7 * day });
    expect(before.day7.plan.paidTimingUnknown).toBe(0);
    const after = await t.query(internal.users.signupIntentFunnel, { ...args, asOfMs: Date.now() });
    expect(after.day1.plan).toEqual({ accounts: 3, hostedCheckout: 0, firstPaid: 0, paidTimingUnknown: 1 });
    expect(after.day7.plan).toEqual({ accounts: 3, hostedCheckout: 0, firstPaid: 0, paidTimingUnknown: 2 });
  });

  test("continues across tied signup timestamps and rejects expired cohorts", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      for (let i = 0; i < 101; i++) {
        await ctx.db.insert("users", {
          userId: String(i), firstSeenAt: sinceMs, lastSeenAt: sinceMs,
        });
      }
    });
    const first = await t.query(internal.users.signupIntentFunnel, range);
    expect(first.isDone).toBe(false);
    const last = await t.query(internal.users.signupIntentFunnel, { ...range, cursor: first.continueCursor });
    expect(last.isDone).toBe(true);
    expect(first.day7.unknown.accounts + last.day7.unknown.accounts).toBe(101);
    await expect(t.query(internal.users.signupIntentFunnel, {
      ...range, sinceMs: asOfMs - 91 * day,
    })).rejects.toThrow("retention");
  });
});
