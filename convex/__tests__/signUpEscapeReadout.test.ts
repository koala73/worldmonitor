import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import { setResendRetrySleepForTests } from "../lib/resendEmail";
import { isoWeekKey } from "../lifecycle/readout";
import {
  computeAccountRise,
  ESCAPE_EXPERIMENT_END_MS,
  ESCAPE_EXPERIMENT_START_MS,
  ESCAPE_READOUT_LAST_SEND_MS,
  escapeDaySlices,
} from "../experiments/signUpEscapeReadout";

const modules = import.meta.glob("../**/*.ts");

const DAY_MS = 24 * 60 * 60 * 1000;
const INTERIM_NOW = Date.parse("2026-12-07T14:10:00Z"); // Monday, day 8 of the window
const FINAL_NOW = Date.parse("2026-12-14T14:10:00Z"); // Monday after the window closes
const UMAMI_TOKEN = "umami-secret-token-value";

interface FetchCall {
  url: string;
  init?: RequestInit;
}

interface MockOptions {
  umamiLoginStatus?: number;
  /** The login answers this 4xx with a body that fails mid-read. */
  umamiLoginBrokenBodyStatus?: number;
  clerkStatus?: number;
  /** Fail the Nth metrics call (1-based) with this status, every attempt. */
  failMetricsCall?: { n: number; status: number };
  /** Answer the first metrics call with 503 once, then succeed. */
  flakyFirstMetrics?: boolean;
  /** The first metrics response's body errors mid-read, then the call succeeds. */
  brokenFirstMetricsBody?: boolean;
  /** Every metrics response is 200 with a body that is not JSON. */
  metricsNotJson?: boolean;
  /** Resend answers 503 to this many sends, then accepts. */
  resendFailures?: number;
}

/** Routes each upstream by URL so a parsing bug in any one source fails. */
function mockUpstreams(opts: MockOptions = {}) {
  const calls: FetchCall[] = [];
  let metricsCalls = 0;
  let resendAttempts = 0;
  let metricsDays = 0;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.endsWith("/api/auth/login")) {
      if (opts.umamiLoginBrokenBodyStatus) {
        return new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }), {
          status: opts.umamiLoginBrokenBodyStatus,
        });
      }
      return opts.umamiLoginStatus ? json({ error: UMAMI_TOKEN }, opts.umamiLoginStatus) : json({ token: UMAMI_TOKEN });
    }
    if (url.includes("/metrics?type=event")) {
      metricsCalls += 1;
      if (opts.flakyFirstMetrics && metricsCalls === 1) return json({}, 503);
      if (opts.brokenFirstMetricsBody && metricsCalls === 1) {
        return new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }), { status: 200 });
      }
      if (opts.metricsNotJson) return new Response("<html>not json</html>", { status: 200 });
      metricsDays += 1;
      if (opts.failMetricsCall && metricsDays >= opts.failMetricsCall.n) {
        metricsDays -= 1;
        return json({}, opts.failMetricsCall.status);
      }
      return json([
        { x: "sign-up-escape-shown", y: 10 },
        { x: "sign-up-escape-clicked", y: 2 },
        { x: "sign-up-escape-completed", y: 1 },
        { x: "sign-up", y: 99 },
      ]);
    }
    if (url.includes("/event-data/values")) {
      if (url.includes("event=sign-up-escape-shown")) return json([{ value: "dashboard", total: 9 }, { value: "pro-page", total: 1 }]);
      if (url.includes("event=sign-up-escape-clicked")) return json([{ value: "dashboard", total: 2 }, { value: "bogus", total: 5 }]);
      if (url.includes("event=sign-up-escape-completed")) return json([{ value: "pro-page", total: 1 }]);
    }
    if (url.startsWith("https://api.clerk.com/v1/users/count")) {
      return opts.clerkStatus ? json({}, opts.clerkStatus) : json({ object: "total_count", total_count: 100 });
    }
    if (url.startsWith("https://api.resend.com/emails")) {
      resendAttempts += 1;
      if (resendAttempts <= (opts.resendFailures ?? 0)) return json({ message: "unavailable" }, 503);
      return json({ id: "re_escape" });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const resendCalls = () => calls.filter((c) => c.url.startsWith("https://api.resend.com/emails"));
  const sentBody = () => JSON.parse(String(resendCalls()[0]?.init?.body)) as { subject: string; html: string; text: string; to: string[] };
  return { spy, calls, resendCalls, sentBody };
}

describe("sign-up escape readout (#11510)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(INTERIM_NOW);
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.stubEnv("UMAMI_API_USERNAME", "viewer");
    vi.stubEnv("UMAMI_API_PASSWORD", "viewer-password");
    vi.stubEnv("CLERK_SECRET_KEY", "sk_test_clerk");
    setResendRetrySleepForTests(() => Promise.resolve());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test("escapeDaySlices splits on UTC days with partial ends", () => {
    const slices = escapeDaySlices(ESCAPE_EXPERIMENT_START_MS, Date.parse("2026-12-02T06:00:00Z"));
    expect(slices.map((s) => s.day)).toEqual(["2026-11-30", "2026-12-01", "2026-12-02"]);
    expect(slices[0]).toMatchObject({ startMs: ESCAPE_EXPERIMENT_START_MS, endMs: Date.parse("2026-12-01T00:00:00Z") });
    expect(slices[2]).toMatchObject({ startMs: Date.parse("2026-12-02T00:00:00Z"), endMs: Date.parse("2026-12-02T06:00:00Z") });
    expect(escapeDaySlices(5, 5)).toEqual([]);
    expect(escapeDaySlices(ESCAPE_EXPERIMENT_START_MS, ESCAPE_EXPERIMENT_END_MS)).toHaveLength(15);
  });

  test("computeAccountRise compares per-day accounts with the frozen baseline", () => {
    // Baseline 1438 / 14 = 102.714/day.
    const pass = computeAccountRise(1654, 14 * DAY_MS); // 118.14/day = +15.02%
    expect(pass?.band).toBe("at_or_above_pass");
    expect(pass?.risePct).toBeCloseTo(15.02, 1);
    expect(computeAccountRise(1438, 14 * DAY_MS)?.band).toBe("below_kill");
    expect(computeAccountRise(1540, 14 * DAY_MS)?.band).toBe("between"); // +7.09%
    const justUnderKill = computeAccountRise(1509, 14 * DAY_MS); // +4.94%
    expect(justUnderKill?.risePct).toBeCloseTo(4.94, 1);
    expect(justUnderKill?.band).toBe("below_kill");
    expect(computeAccountRise(100, DAY_MS - 1)).toBeNull();
  });

  test("interim Monday sends one email with per-day reads, surface split and no token", async () => {
    const t = convexTest(schema, modules);
    const up = mockUpstreams();

    const res = await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {});
    expect(res).toMatchObject({ sent: true, resendId: "re_escape" });

    // 2026-11-30 (partial) through 2026-12-07: 8 day slices, one metrics call each.
    expect(up.calls.filter((c) => c.url.includes("/metrics?type=event"))).toHaveLength(8);
    expect(up.calls.filter((c) => c.url.startsWith("https://api.clerk.com"))).toHaveLength(8);
    expect(up.calls.filter((c) => c.url.endsWith("/api/auth/login"))).toHaveLength(1);
    // The window stops at the run time, not the experiment end.
    const lastMetrics = up.calls.filter((c) => c.url.includes("/metrics?type=event")).at(-1)!.url;
    expect(lastMetrics).toContain(`endAt=${INTERIM_NOW - 1}`);
    // Umami ranges include endAt, so each day stops 1 ms before the next starts.
    const firstMetrics = up.calls.find((c) => c.url.includes("/metrics?type=event"))!.url;
    expect(firstMetrics).toContain(`startAt=${ESCAPE_EXPERIMENT_START_MS}&endAt=${Date.parse("2026-12-01T00:00:00Z") - 1}`);
    // Clerk filters are exclusive, so [start, end) is (start - 1, end).
    const firstClerk = up.calls.find((c) => c.url.startsWith("https://api.clerk.com"))!.url;
    expect(firstClerk).toBe(
      `https://api.clerk.com/v1/users/count?created_at_after=${ESCAPE_EXPERIMENT_START_MS - 1}&created_at_before=${Date.parse("2026-12-01T00:00:00Z")}`,
    );

    expect(up.resendCalls()).toHaveLength(1);
    const headers = up.resendCalls()[0].init?.headers as Record<string, string>;
    expect(headers["Idempotency-Key"]).toBe(`sign-up-escape-readout/${isoWeekKey(INTERIM_NOW)}`);
    const body = up.sentBody();
    expect(body.to).toEqual(["elie@worldmonitor.app"]);
    // 8 days x (10 shown, 2 clicked, 1 completed); 800 new accounts.
    expect(body.subject).toBe("[WM] Sign-up escape readout, day 8 of 14: 8 completed (1.0% of new accounts)");
    expect(body.text).toContain("Card shown         80 / 72 / 8");
    expect(body.text).toContain("Link clicked       16 / 16 / 0");
    expect(body.text).toContain("Sign-up completed  8 / 0 / 8");
    expect(body.text).toContain("Click rate: 20.0% · Completion: 50.0%");
    expect(body.text).toContain("2026-11-30: 10 / 2 / 1 / 100");
    // The rate uses the 6 whole UTC days (12-01..12-06): 600 accounts = 100/day, -2.6% against 102.7.
    expect(body.text).toContain("New accounts: 100.0/day over 6 whole UTC days vs 102.7/day baseline: -2.6%, under the +5% kill line");
    expect(body.text).not.toMatch(/\bPASS\b|\bKILL\b/);
    expect(body.html).not.toContain(UMAMI_TOKEN);
    expect(body.text).not.toContain(UMAMI_TOKEN);
  });

  test("a second run in the same week is already_sent and does not email", async () => {
    const t = convexTest(schema, modules);
    const up = mockUpstreams();
    await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {});
    const again = await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {});
    expect(again).toEqual({ sent: false, reason: "already_sent" });
    expect(up.resendCalls()).toHaveLength(1);
  });

  test("the lifecycle readout's row for the same week does not block this readout", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("lifecycleReadoutRuns", {
        weekKey: isoWeekKey(INTERIM_NOW),
        status: "sent",
        claimedAt: INTERIM_NOW - 600_000,
        sentAt: INTERIM_NOW - 600_000,
      });
    });
    const up = mockUpstreams();
    const res = await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {});
    expect(res.sent).toBe(true);
    expect(up.resendCalls()).toHaveLength(1);
  });

  test("a pending claim inside the retry window replays the stored payload byte-for-byte", async () => {
    const t = convexTest(schema, modules);
    const weekKey = `sign-up-escape/${isoWeekKey(INTERIM_NOW)}`;
    const stored = { to: "elie@worldmonitor.app", subject: "stored subject", html: "<p>stored</p>", text: "stored" };
    await t.run(async (ctx) => {
      await ctx.db.insert("lifecycleReadoutRuns", { weekKey, status: "pending", claimedAt: INTERIM_NOW - 3_600_000, payload: stored });
    });
    const up = mockUpstreams();
    const res = await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {});
    expect(res).toMatchObject({ sent: true, subject: "stored subject" });
    expect(up.calls.some((c) => c.url.includes("abacus") || c.url.includes("clerk"))).toBe(false);
    expect(up.sentBody()).toMatchObject({ subject: "stored subject", html: "<p>stored</p>", text: "stored" });
  });

  test("the final readout covers exactly the 14-day window", async () => {
    vi.setSystemTime(FINAL_NOW);
    const t = convexTest(schema, modules);
    const up = mockUpstreams();
    const res = await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {});
    expect(res.sent).toBe(true);
    const metrics = up.calls.filter((c) => c.url.includes("/metrics?type=event"));
    expect(metrics).toHaveLength(15);
    expect(metrics.at(-1)!.url).toContain(`endAt=${ESCAPE_EXPERIMENT_END_MS - 1}`);
    expect(up.sentBody().subject).toMatch(/^\[WM\] Sign-up escape FINAL readout: 15 completed/);
  });

  test("runs after the final week skip without reading anything", async () => {
    vi.setSystemTime(Date.parse("2026-12-21T14:10:00Z"));
    const t = convexTest(schema, modules);
    const up = mockUpstreams();
    const res = await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {});
    expect(res).toEqual({ sent: false, reason: "ended" });
    expect(up.calls).toHaveLength(0);
  });

  test("an Umami failure still sends, with a warning and n/a funnel, and never echoes the body", async () => {
    const t = convexTest(schema, modules);
    const up = mockUpstreams({ umamiLoginStatus: 401 });
    const res = await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {});
    expect(res.sent).toBe(true);
    const body = up.sentBody();
    expect(body.subject).toBe("[WM] [WARN] Sign-up escape readout, day 8 of 14: data source failed");
    expect(body.text).toContain("[WARNING] Umami read failed: Umami login returned HTTP 401");
    expect(body.text).toContain("Card shown         n/a / n/a / n/a");
    expect(body.text).toContain("2026-11-30: n/a / n/a / n/a / 100");
    expect(body.html).not.toContain(UMAMI_TOKEN);
  });

  test("missing Umami credentials or a Clerk failure are reported, not skipped", async () => {
    vi.stubEnv("UMAMI_API_USERNAME", "");
    const t = convexTest(schema, modules);
    const up = mockUpstreams({ clerkStatus: 500 });
    const res = await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {});
    expect(res.sent).toBe(true);
    const text = up.sentBody().text;
    expect(text).toContain("[WARNING] Umami read failed: UMAMI_API_USERNAME and UMAMI_API_PASSWORD are not set in Convex");
    expect(text).toContain("[WARNING] Clerk read failed: Clerk users/count returned HTTP 500");
    expect(text).toContain("Completed share: n/a of new accounts (n/a of n/a)");
    expect(up.calls.some((c) => c.url.includes("abacus"))).toBe(false);
  });

  test("a 503 is retried once and the read continues", async () => {
    const t = convexTest(schema, modules);
    const up = mockUpstreams({ flakyFirstMetrics: true });
    const res = await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {});
    expect(res.sent).toBe(true);
    expect(up.calls.filter((c) => c.url.includes("/metrics?type=event"))).toHaveLength(9);
    expect(up.sentBody().subject).toBe("[WM] Sign-up escape readout, day 8 of 14: 8 completed (1.0% of new accounts)");
  });

  test("an Umami failure partway clears the days already read", async () => {
    const t = convexTest(schema, modules);
    const up = mockUpstreams({ failMetricsCall: { n: 3, status: 500 } });
    const res = await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {});
    expect(res.sent).toBe(true);
    const text = up.sentBody().text;
    expect(text).toContain("[WARNING] Umami read failed: Umami metrics returned HTTP 500");
    expect(text).toContain("2026-11-30: n/a / n/a / n/a / 100");
    expect(text).toContain("2026-12-01: n/a / n/a / n/a / 100");
  });

  test("the last send boundary: just before sends, at the boundary skips", async () => {
    vi.setSystemTime(ESCAPE_READOUT_LAST_SEND_MS - 1);
    const t = convexTest(schema, modules);
    const up = mockUpstreams();
    expect((await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {})).sent).toBe(true);
    vi.setSystemTime(ESCAPE_READOUT_LAST_SEND_MS);
    expect(await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {})).toEqual({ sent: false, reason: "ended" });
    expect(up.resendCalls()).toHaveLength(1);
  });

  test("a body that fails mid-read is retried once; a non-JSON body is not", async () => {
    const t = convexTest(schema, modules);
    const up = mockUpstreams({ brokenFirstMetricsBody: true });
    expect((await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {})).sent).toBe(true);
    expect(up.calls.filter((c) => c.url.includes("/metrics?type=event"))).toHaveLength(9);
    expect(up.sentBody().subject).toBe("[WM] Sign-up escape readout, day 8 of 14: 8 completed (1.0% of new accounts)");

    vi.restoreAllMocks();
    vi.setSystemTime(INTERIM_NOW + 7 * DAY_MS - 3_600_000); // a later week, so the ledger allows a send
    const bad = mockUpstreams({ metricsNotJson: true });
    expect((await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {})).sent).toBe(true);
    expect(bad.calls.filter((c) => c.url.includes("/metrics?type=event"))).toHaveLength(1);
    expect(bad.sentBody().text).toContain("[WARNING] Umami read failed: Umami metrics returned a body that is not JSON");
  });

  test("a failed Resend send schedules a retry that replays the same payload and key", async () => {
    vi.setSystemTime(FINAL_NOW);
    const t = convexTest(schema, modules);
    const up = mockUpstreams({ resendFailures: 1 });
    await expect(t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {})).rejects.toThrow(
      "[sign-up-escape-readout] Resend failed (503)",
    );
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const sends = up.resendCalls();
    expect(sends).toHaveLength(2);
    expect(String(sends[1].init?.body)).toBe(String(sends[0].init?.body));
    const keys = sends.map((c) => (c.init?.headers as Record<string, string>)["Idempotency-Key"]);
    expect(keys).toEqual([`sign-up-escape-readout/${isoWeekKey(FINAL_NOW)}`, `sign-up-escape-readout/${isoWeekKey(FINAL_NOW)}`]);
    // The retry reused the stored payload: the data sources were read once.
    expect(up.calls.filter((c) => c.url.includes("/metrics?type=event"))).toHaveLength(15);
    const row = await t.run((ctx) =>
      ctx.db.query("lifecycleReadoutRuns").withIndex("by_weekKey", (q) => q.eq("weekKey", `sign-up-escape/${isoWeekKey(FINAL_NOW)}`)).first(),
    );
    expect(row?.status).toBe("sent");
  });

  test("retries stop after the last attempt", async () => {
    const t = convexTest(schema, modules);
    const up = mockUpstreams({ resendFailures: 99 });
    await expect(t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {})).rejects.toThrow();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(up.resendCalls()).toHaveLength(3);
  });

  test("a 4xx is not retried even when its body fails to read", async () => {
    const t = convexTest(schema, modules);
    const up = mockUpstreams({ umamiLoginBrokenBodyStatus: 401 });
    expect((await t.action(internal.experiments.signUpEscapeReadout.sendSignUpEscapeReadout, {})).sent).toBe(true);
    expect(up.calls.filter((c) => c.url.endsWith("/api/auth/login"))).toHaveLength(1);
    expect(up.sentBody().text).toContain("[WARNING] Umami read failed: Umami login returned HTTP 401");
  });
});
