import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { upsertContactToSegment } from "../broadcast/_resendContacts";
import { internal } from "../_generated/api";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const RESERVED = "qa@example.com";
const REAL = "reader@example.com.au";

// convex-test rejects when an action schedules another action. The scheduled
// finalize is the production next step; this suite asserts the push itself.
process.on("unhandledRejection", (err) => {
  if (err instanceof Error && /Write outside of transaction.*_scheduled_functions/.test(err.message)) {
    return;
  }
  throw err;
});

describe("reserved test domains never enter a Resend segment", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test("the contact push skips a reserved address and still pushes a real one", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ id: "contact_1" }), { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(upsertContactToSegment("re_test", RESERVED, "seg_test")).resolves.toEqual({
      kind: "skippedReserved",
      domain: "example.com",
    });
    await expect(upsertContactToSegment("re_test", REAL, "seg_test")).resolves.toEqual({
      kind: "created",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/contacts");
    expect(JSON.parse(String(init.body)).email).toBe(REAL);
  });

  test("a wave batch skips reserved contacts, pushes the rest, and does not fail", async () => {
    const t = convexTest(schema, modules);
    const runId = "reserved-wave";
    const waveLabel = "reserved-wave-1";
    await t.run(async (ctx) => {
      await ctx.db.insert("broadcastRampConfig", {
        key: "current",
        active: true,
        rampCurve: [100],
        currentTier: 0,
        waveLabelPrefix: "reserved-wave",
        waveLabelOffset: 1,
        bounceKillThreshold: 0.04,
        complaintKillThreshold: 0.001,
        killGateTripped: false,
      });
    });
    await t.mutation(internal.broadcast.waveRuns._claimWaveRunLease, {
      runId,
      waveLabel,
      requestedCount: 2,
      batchSize: 2,
    });
    await t.mutation(internal.broadcast.waveRuns._persistPickedBatch, {
      runId,
      contacts: [RESERVED, REAL],
    });
    await t.mutation(internal.broadcast.waveRuns._markPickComplete, {
      runId,
      segmentId: "seg_reserved",
      totalCount: 2,
      underfilled: false,
    });

    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ id: "contact_1" }), { status: 201 }),
    );
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubGlobal("fetch", fetchMock);
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});

    const pushed = await t.action(internal.broadcast.waveRuns.pushBatchAction, {
      runId,
      batchN: 0,
    });

    expect(pushed.ok).toBe(true);
    const bodies = fetchMock.mock.calls
      .filter(([url, init]) => String(url).endsWith("/contacts") && (init as RequestInit | undefined)?.method === "POST")
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { email: string });
    expect(bodies.map((body) => body.email)).toEqual([REAL]);

    const rows = await t.run(async (ctx) => ctx.db.query("wavePickedContacts").collect());
    expect(Object.fromEntries(rows.map((row) => [row.normalizedEmail, row.status]))).toEqual({
      [RESERVED]: "suppressed",
      [REAL]: "pushed",
    });
    const run = await t.run(async (ctx) => ctx.db.query("waveRuns").first());
    expect(run?.status).not.toBe("failed");
    expect(run?.failedCount).toBe(0);
    expect(run?.suppressedCount ?? 0).toBe(0);

    const text = logs.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
    expect(text).toContain("skippedReserved=1");
    expect(text).toContain("example.com:1");
    expect(text).not.toContain(RESERVED);
  });

  test("a reserved skip does not push five failures over the 5% ceiling", async () => {
    const t = convexTest(schema, modules);
    const runId = "reserved-ceiling";
    const waveLabel = "reserved-ceiling-1";
    const failed = Array.from({ length: 5 }, (_, i) => `fail-${i}@example.com.au`);
    const delivered = Array.from({ length: 94 }, (_, i) => `reader-${i}@example.com.au`);
    const contacts = [...delivered, ...failed, RESERVED];
    await t.run(async (ctx) => {
      await ctx.db.insert("broadcastRampConfig", {
        key: "current",
        active: true,
        rampCurve: [100],
        currentTier: 0,
        waveLabelPrefix: "reserved-ceiling",
        waveLabelOffset: 1,
        bounceKillThreshold: 0.04,
        complaintKillThreshold: 0.001,
        killGateTripped: false,
      });
    });
    await t.mutation(internal.broadcast.waveRuns._claimWaveRunLease, {
      runId,
      waveLabel,
      requestedCount: contacts.length,
      batchSize: contacts.length,
    });
    await t.mutation(internal.broadcast.waveRuns._persistPickedBatch, { runId, contacts });
    await t.mutation(internal.broadcast.waveRuns._markPickComplete, {
      runId,
      segmentId: "seg_ceiling",
      totalCount: contacts.length,
      underfilled: false,
    });

    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubGlobal("fetch", async (_input: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { email?: string };
      if (body.email?.startsWith("fail-")) return new Response("no", { status: 400 });
      return new Response(JSON.stringify({ id: "contact_1" }), { status: 201 });
    });

    const pushed = await t.action(internal.broadcast.waveRuns.pushBatchAction, { runId, batchN: 0 });

    expect(pushed).toMatchObject({ ok: true });
    const run = await t.run(async (ctx) => ctx.db.query("waveRuns").first());
    expect(run?.status).not.toBe("failed");
    expect(run?.failedCount).toBe(5);
    expect(run?.suppressedCount ?? 0).toBe(0);
    const rows = await t.run(async (ctx) => ctx.db.query("wavePickedContacts").collect());
    expect(rows.find((row) => row.normalizedEmail === RESERVED)?.status).toBe("suppressed");
    expect(rows.filter((row) => row.status === "failed")).toHaveLength(5);
  });

  test("an audience export skips a reserved contact and still pushes a real one", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      const now = Date.now();
      for (const email of [RESERVED, REAL]) {
        await ctx.db.insert("registrations", {
          email,
          normalizedEmail: email,
          registeredAt: now,
          appVersion: "test",
        });
      }
    });
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ id: "contact_1" }), { status: 201 }),
    );
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubGlobal("fetch", fetchMock);
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await t.action(internal.broadcast.audienceExport.exportProLaunchAudience, {
      segmentId: "seg_test",
      numItems: 10,
    });

    expect(result).toMatchObject({ reservedSkipped: 1, upserted: 1, failed: 0 });
    const bodies = fetchMock.mock.calls
      .filter(([url, init]) => String(url).endsWith("/contacts") && (init as RequestInit | undefined)?.method === "POST")
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { email: string });
    expect(bodies.map((body) => body.email)).toEqual([REAL]);
    const text = logs.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
    expect(text).toContain("skippedReserved=1");
    expect(text).toContain("example.com:1");
    expect(text).not.toContain(RESERVED);
  });

  test("a reserved-domain send 422 names the reason and is not retried", async () => {
    const t = convexTest(schema, modules);
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const providerBody = JSON.stringify({
      statusCode: 422,
      message: "The audience you are sending contains a contact with an email address ending in `@example.com`. Please use our testing email address instead.",
      name: "validation_error",
    });
    const fetchMock = vi.fn(async () => new Response(providerBody, { status: 422 }));
    vi.stubGlobal("fetch", fetchMock);

    const error = await t.action(internal.broadcast.sendBroadcast.sendProLaunchBroadcast, {
      broadcastId: "bc_reserved",
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("reserved test domain");
    expect(message).toContain("was not sent");
    expect(message).toContain("validation_error");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("a different broadcast 422 keeps the provider status line", async () => {
    const t = convexTest(schema, modules);
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({
        name: "validation_error",
        message: "Broadcast has already been sent",
      }), { status: 422 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const error = await t.action(internal.broadcast.sendBroadcast.sendProLaunchBroadcast, {
      broadcastId: "bc_sent",
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("[sendProLaunchBroadcast] Resend 422:");
    expect(message).not.toContain("reserved test domain");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("an all-reserved audience names the domain and does not call Resend", async () => {
    const t = convexTest(schema, modules);
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const fetchMock = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    await t.run(async (ctx) => {
      await ctx.db.insert("registrations", {
        email: RESERVED,
        normalizedEmail: RESERVED,
        registeredAt: Date.now(),
        appVersion: "test",
      });
    });

    const error = await t.action(internal.broadcast.audienceWaveExport.assignAndExportWave, {
      waveLabel: "reserved-only",
      count: 1,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("reserved test domain");
    expect(message).toContain("example.com:1");
    expect(message).not.toContain("qa@");
    expect(lines.join("\n")).toContain("skippedReserved=1 domains=example.com:1");
    expect(lines.join("\n")).not.toContain(RESERVED);
    expect(fetchMock).not.toHaveBeenCalled();
    log.mockRestore();
  });

  test("a mixed audience still exports the real contact", async () => {
    const t = convexTest(schema, modules);
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const posted: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/segments")) {
        return new Response(JSON.stringify({ id: "seg_mixed" }), { status: 201 });
      }
      posted.push(JSON.parse(String(init?.body)).email as string);
      return new Response(JSON.stringify({ id: "contact_1" }), { status: 201 });
    }));
    await t.run(async (ctx) => {
      for (const email of [RESERVED, REAL]) {
        await ctx.db.insert("registrations", {
          email,
          normalizedEmail: email,
          registeredAt: Date.now(),
          appVersion: "test",
        });
      }
    });

    const stats = await t.action(internal.broadcast.audienceWaveExport.assignAndExportWave, {
      waveLabel: "mixed-wave",
      count: 2,
    });

    expect(posted).toEqual([REAL]);
    expect(stats.reservedSkipped).toBe(1);
    expect(stats.assigned).toBe(1);
    const rows = await t.run(async (ctx) => ctx.db.query("registrations").collect());
    const byEmail = new Map(rows.map((row) => [row.normalizedEmail, row.proLaunchWave]));
    expect(byEmail.get(REAL)).toBe("mixed-wave");
    expect(byEmail.get(RESERVED)).toBeUndefined();
  });
});
