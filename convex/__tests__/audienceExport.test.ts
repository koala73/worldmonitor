import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const EMAIL = "remote-unsubscribe@example.com.au";

describe("exportProLaunchAudience consent handling", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  test("persists a Resend-confirmed unsubscribe so a later export skips it locally", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("registrations", {
        email: EMAIL,
        normalizedEmail: EMAIL,
        registeredAt: Date.now(),
        appVersion: "test",
      });
    });
    vi.stubEnv("RESEND_API_KEY", "resend_test_key");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        name: "contact_already_exists",
        message: "Contact already exists",
      }), { status: 422 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        email: EMAIL,
        unsubscribed: true,
      }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await t.action(
      internal.broadcast.audienceExport.exportProLaunchAudience,
      { segmentId: "seg_test", numItems: 10 },
    );

    expect(result).toMatchObject({ unsubscribedSkipped: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const suppressions = await t.run(async (ctx) =>
      await ctx.db.query("emailSuppressions").collect(),
    );
    expect(suppressions).toMatchObject([
      {
        normalizedEmail: EMAIL,
        reason: "unsubscribe",
        source: "resend-contact-read",
      },
    ]);
  });

  test("deletes the Resend contact if the registration was erased while the push was in flight", async () => {
    vi.useFakeTimers();
    try {
      const t = convexTest(schema, modules);
      const regId = await t.run(async (ctx) =>
        await ctx.db.insert("registrations", {
          email: EMAIL,
          normalizedEmail: EMAIL,
          registeredAt: Date.now(),
          appVersion: "test",
        }),
      );
      vi.stubEnv("RESEND_API_KEY", "resend_test_key");
      const deleteUrls: string[] = [];
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "POST" && url === "https://api.resend.com/contacts") {
          // Erasure completes while this POST is in flight.
          await t.run((ctx) => ctx.db.delete(regId));
          return new Response(JSON.stringify({ id: "contact_created" }), { status: 201 });
        }
        if (init?.method === "DELETE" && url.includes("/contacts/")) {
          deleteUrls.push(url);
          return new Response(JSON.stringify({ deleted: true }), { status: 200 });
        }
        return new Response("unexpected", { status: 500 });
      });
      vi.stubGlobal("fetch", fetchMock);

      const result = await t.action(
        internal.broadcast.audienceExport.exportProLaunchAudience,
        { segmentId: "seg_test", numItems: 10 },
      );
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      expect(result).toMatchObject({ upserted: 1 });
      expect(deleteUrls).toEqual([`https://api.resend.com/contacts/${encodeURIComponent(EMAIL)}`]);
    } finally {
      vi.useRealTimers();
    }
  });
});
