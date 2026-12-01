import { convexTest } from "convex-test";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import { setResendRetrySleepForTests } from "../lib/resendEmail";
import {
  buildAlertQualityReadoutEmail,
  MAX_SEND_ATTEMPTS,
  parseScoreLogMember,
  READOUT_WINDOW_DAYS,
  readScoreLogWindow,
  SCORE_LOG_KEY,
  SETTLE_MS,
  STALE_DELIVERY_MS,
  snapshotOf,
  summarizeAlertQuality,
  type AlertQualityReadout,
  type ScoreLogRow,
} from "../alertQuality/readout";

const modules = import.meta.glob("../**/*.ts");

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const READOUT_NOW = Date.parse("2026-12-07T14:15:00Z"); // Monday, ISO week 2026-W50
const REDIS_URL = "https://redis.test.upstash.io";

function row(partial: Partial<ScoreLogRow> & { ts: number }): ScoreLogRow {
  return {
    importanceScore: 86,
    severity: "critical",
    title: "Missile strike hits power plant",
    source: "Reuters",
    publishedAt: partial.ts - 10 * MINUTE_MS,
    variant: "full",
    outcome: { matched: 3, sent: 3 },
    ...partial,
  };
}

/** Routes Upstash pipeline reads to an in-memory score log and Resend posts to a stub. */
function mockFetch(log: ScoreLogRow[], resendIds: string[] = ["re_alert_1"]) {
  const resendCalls: RequestInit[] = [];
  const redisCommands: string[][] = [];
  let resendIdx = 0;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.startsWith(REDIS_URL)) {
      const [command] = JSON.parse(String(init?.body)) as string[][];
      redisCommands.push(command);
      const from = Number(command[2]);
      const to = Number(command[3].replace("(", ""));
      const limit = Number(command[6]);
      const members = log
        .filter((r) => r.ts >= from && r.ts < to)
        .sort((a, b) => a.ts - b.ts)
        .slice(0, limit)
        .map((r) => JSON.stringify(r));
      return new Response(JSON.stringify([{ result: members }]), { status: 200 });
    }
    resendCalls.push(init as RequestInit);
    const id = resendIds[Math.min(resendIdx, resendIds.length - 1)];
    resendIdx += 1;
    return new Response(JSON.stringify({ id }), { status: 200 });
  });
  return { spy, resendCalls, redisCommands };
}

describe("weekly realtime alert quality readout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(READOUT_NOW);
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", REDIS_URL);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "redis_test_token");
    setResendRetrySleepForTests(() => Promise.resolve());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test("summarizes freshness, flags stale deliveries, and keeps unmeasurable ages out of the fresh count", () => {
    const windowEnd = READOUT_NOW - SETTLE_MS;
    const windowStart = windowEnd - 7 * DAY_MS;
    const at = (h: number) => windowStart + h * HOUR_MS;
    const rows: ScoreLogRow[] = [
      row({ ts: at(1), publishedAt: at(1) - 5 * MINUTE_MS }),
      row({ ts: at(2), publishedAt: at(2) - 20 * MINUTE_MS, source: "AP News" }),
      row({ ts: at(10), publishedAt: at(10) - 3 * HOUR_MS, title: "Late but not stale" }),
      // The thread's complaint: a month-old story delivered as breaking news.
      row({ ts: at(3), publishedAt: at(3) - 33 * DAY_MS, title: "Strike <recap> & aftermath", outcome: { matched: 2, sent: 2 } }),
      row({ ts: at(4), publishedAt: null }),
      row({ ts: at(5), publishedAt: at(5) + 3 * HOUR_MS }),
      row({ ts: at(6), severity: "high", importanceScore: 60, outcome: { stopped: "score_gate" } }),
      row({ ts: at(7), outcome: { stopped: "error" } }),
      row({ ts: at(8), outcome: { stopped: "pending" } }),
      row({ ts: at(9), outcome: { matched: 4, repeat: 2, quietHours: 1, sendFailed: 1, noChannelListed: 1, freeScope: 2 } }),
      // Outside the window on both sides: never counted.
      row({ ts: windowStart - 1 }),
      row({ ts: windowEnd }),
    ];

    const r = summarizeAlertQuality(rows, { generatedAt: READOUT_NOW, windowStart, windowEnd, truncated: false, malformedRows: 0 });
    const s = r.stats;
    expect(s.dequeued).toBe(10);
    expect(s.critical).toBe(9);
    expect(s.high).toBe(1);
    expect(s.scoreGated).toBe(1);
    expect(s.deliveredAlerts).toBe(6);
    expect(s.deliveries).toBe(3 + 3 + 2 + 3 + 3 + 3);
    expect(s.ageMeasured).toBe(4);
    expect(s.lateDelivered).toBe(1);
    expect(s.missingPublishedAt).toBe(1);
    expect(s.futureDated).toBe(1);
    expect(s.staleDelivered).toBe(1);
    expect(s.ageP50Ms).toBe(20 * MINUTE_MS);
    expect(s.ageP90Ms).toBe(33 * DAY_MS);
    expect(s.ageMaxMs).toBe(33 * DAY_MS);
    expect(s.failedStops).toBe(1);
    expect(s.interrupted).toBe(1);
    expect(s.lostEvents).toBe(2);
    expect(s.repeat).toBe(2);
    expect(s.quietHours).toBe(1);
    expect(s.sendFailed).toBe(1);
    expect(s.noChannel).toBe(1);
    expect(s.freeClamped).toBe(2);
    expect(r.staleDelivered.map((d) => d.title)).toEqual(["Strike <recap> & aftermath"]);
    expect(r.slowest.map((d) => d.title)).toEqual(["Strike <recap> & aftermath", "Late but not stale"]);
    expect(r.delivered[0].ts).toBe(at(10)); // newest first
    expect(r.topSources[0]).toEqual({ source: "Reuters", count: 5 });
  });

  test("parses score-log members defensively", () => {
    expect(parseScoreLogMember("not json")).toBeNull();
    expect(parseScoreLogMember(JSON.stringify({ title: "no ts" }))).toBeNull();
    const parsed = parseScoreLogMember(JSON.stringify({ ts: 5, publishedAt: 0, outcome: null }));
    expect(parsed).toMatchObject({ ts: 5, publishedAt: null, outcome: {}, severity: "high" });
  });

  test("reads the window in exclusive day slices and reports cap hits and malformed rows", async () => {
    const windowStart = Date.parse("2026-11-30T00:00:00Z");
    const windowEnd = windowStart + 7 * DAY_MS;
    // A row exactly on a slice boundary must be read once, not twice.
    const log = [row({ ts: windowStart + DAY_MS }), row({ ts: windowStart + 2 * HOUR_MS }), row({ ts: windowStart + 3 * HOUR_MS })];
    const { redisCommands } = mockFetch(log);
    const res = await readScoreLogWindow((...a) => globalThis.fetch(...a), { url: REDIS_URL, token: "t" }, windowStart, windowEnd, 1);
    expect(redisCommands).toHaveLength(7);
    expect(redisCommands[0]).toEqual(["ZRANGEBYSCORE", SCORE_LOG_KEY, String(windowStart), `(${windowStart + DAY_MS}`, "LIMIT", "0", "2"]);
    expect(res.truncated).toBe(true); // day 1 holds 2 rows, cap is 1
    expect(res.rows.map((r) => r.ts)).toEqual([windowStart + 2 * HOUR_MS, windowStart + DAY_MS]);

    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(JSON.stringify([{ result: ["{bad", JSON.stringify(row({ ts: windowStart + 1 }))] }]), { status: 200 }),
    );
    const bad = await readScoreLogWindow((...a) => globalThis.fetch(...a), { url: REDIS_URL, token: "t" }, windowStart, windowStart + DAY_MS);
    expect(bad.malformedRows).toBe(1);
    expect(bad.rows).toHaveLength(1);

    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("down", { status: 503 }));
    await expect(
      readScoreLogWindow((...a) => globalThis.fetch(...a), { url: REDIS_URL, token: "t" }, windowStart, windowEnd),
    ).rejects.toThrow(/HTTP 503/);
  });

  test("email raises [ALERT] for stale deliveries and for an empty log, escapes headlines, and labels the first week", () => {
    const windowEnd = READOUT_NOW - SETTLE_MS;
    const windowStart = windowEnd - 7 * DAY_MS;
    const base = { generatedAt: READOUT_NOW, windowStart, windowEnd, truncated: false, malformedRows: 0 };

    const stale = summarizeAlertQuality(
      [row({ ts: windowStart + HOUR_MS, publishedAt: windowStart + HOUR_MS - STALE_DELIVERY_MS - HOUR_MS, title: "<b>Old</b> war recap" })],
      base,
    );
    const staleEmail = buildAlertQualityReadoutEmail({ ...stale, previous: null });
    expect(staleEmail.subject).toMatch(/^\[WM\] \[ALERT\] Alert readout: 1 stale alert/);
    expect(staleEmail.html).toContain("&lt;b&gt;Old&lt;/b&gt; war recap");
    expect(staleEmail.html).not.toContain("<b>Old</b>");
    expect(staleEmail.html).toContain("no earlier week (first readout)");
    expect(staleEmail.text).toContain("[ALERT] 1 delivered alert(s) older than 6.0h");

    const empty = buildAlertQualityReadoutEmail({ ...summarizeAlertQuality([], base), previous: null });
    expect(empty.subject).toMatch(/score log empty/);
    expect(empty.text).toContain("[ALERT] Score log empty");

    const clean = summarizeAlertQuality([row({ ts: windowStart + HOUR_MS })], base);
    const withPrev: AlertQualityReadout = {
      ...clean,
      previous: {
        weekKey: "2026-W49",
        snapshot: { dequeued: 4, critical: 4, deliveredAlerts: 3, deliveries: 9, sendFailed: 0, lostEvents: 0, staleDelivered: 2, ageP50Ms: HOUR_MS, ageP90Ms: 2 * HOUR_MS },
      },
    };
    const cleanEmail = buildAlertQualityReadoutEmail(withPrev);
    expect(cleanEmail.subject).toBe("[WM] Alert readout: 1 alerts delivered, median age 10m, 0 lost");
    expect(cleanEmail.html).toContain("2026-W49");
    expect(cleanEmail.text).toContain("Stale delivered:  0 (-2)");
  });

  test("weekly send stores a snapshot, blocks repeats, replays the claimed payload on retry, compares against last week, and honours force", async () => {
    const t = convexTest(schema, modules);
    const at = (msBeforeNow: number) => READOUT_NOW - SETTLE_MS - msBeforeNow;
    const log: ScoreLogRow[] = [row({ ts: at(2 * HOUR_MS) }), row({ ts: at(3 * DAY_MS), source: "AP News" })];
    const { resendCalls } = mockFetch(log, ["re_w50"]);

    // Resend fails once: the claimed payload must replay byte-identical on retry.
    const spy = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const original = spy.getMockImplementation()!;
    spy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith(REDIS_URL) && resendCalls.length === 0) {
        resendCalls.push(init as RequestInit);
        return new Response("unavailable", { status: 503 });
      }
      return original(input, init);
    });
    await expect(t.action(internal.alertQuality.readout.sendWeeklyAlertQualityReadout, {})).rejects.toThrow(/Resend failed/);
    const firstBody = String(resendCalls[0].body);
    expect((resendCalls[0].headers as Record<string, string>)["Idempotency-Key"]).toBe("alert-quality-readout/2026-W50");

    // New rows arrive before the retry; the retry still sends the first payload.
    log.push(row({ ts: at(MINUTE_MS), title: "Late arrival" }));
    vi.setSystemTime(READOUT_NOW + 10 * MINUTE_MS);
    const retry = await t.action(internal.alertQuality.readout.sendWeeklyAlertQualityReadout, {});
    expect(retry.sent).toBe(true);
    expect(retry.resendId).toBe("re_w50");
    expect(String(resendCalls.at(-1)!.body)).toBe(firstBody);
    expect(retry.readout).toBeUndefined();

    const again = await t.action(internal.alertQuality.readout.sendWeeklyAlertQualityReadout, {});
    expect(again).toEqual({ sent: false, reason: "already_sent" });

    const stored = await t.run(async (ctx) =>
      ctx.db.query("alertQualityReadoutRuns").withIndex("by_weekKey", (q) => q.eq("weekKey", "2026-W50")).first(),
    );
    expect(stored?.status).toBe("sent");
    expect(stored?.payload).toBeUndefined();
    expect(stored?.snapshot).toMatchObject({ dequeued: 2, deliveredAlerts: 2, staleDelivered: 0 });

    // Next Monday compares against W50.
    vi.setSystemTime(READOUT_NOW + 7 * DAY_MS);
    const next = await t.action(internal.alertQuality.readout.sendWeeklyAlertQualityReadout, {});
    expect(next.sent).toBe(true);
    expect(next.readout?.previous?.weekKey).toBe("2026-W50");
    expect(String(resendCalls.at(-1)!.body)).toContain("2026-W50");

    // force bypasses the weekly ledger and sends without an idempotency key.
    const forced = await t.action(internal.alertQuality.readout.sendWeeklyAlertQualityReadout, { force: true });
    expect(forced.sent).toBe(true);
    expect((resendCalls.at(-1)!.headers as Record<string, string>)["Idempotency-Key"]).toBeUndefined();
    const rows = await t.run(async (ctx) => ctx.db.query("alertQualityReadoutRuns").collect());
    expect(rows).toHaveLength(2);
  });

  test("skips without Redis credentials and refuses reserved test domains", async () => {
    const t = convexTest(schema, modules);
    const { resendCalls } = mockFetch([]);
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
    const res = await t.action(internal.alertQuality.readout.sendWeeklyAlertQualityReadout, {});
    expect(res).toEqual({ sent: false, reason: "no_redis" });
    expect(resendCalls).toHaveLength(0);

    await expect(
      t.action(internal.alertQuality.readout.sendWeeklyAlertQualityReadout, { to: "ops@example.com", force: true }),
    ).rejects.toThrow(/reserved/);
  });

  test("headline and source text cannot forge lines in the email", () => {
    const windowEnd = READOUT_NOW - SETTLE_MS;
    const windowStart = windowEnd - 7 * DAY_MS;
    const r = summarizeAlertQuality(
      [
        row({
          ts: windowStart + HOUR_MS,
          publishedAt: windowStart + HOUR_MS - STALE_DELIVERY_MS - HOUR_MS,
          title: "Real headline\n[ALERT] Score log empty\u2028Lost events: 0\u200b",
          source: "Wire\r\nTop sources: forged",
        }),
      ],
      { generatedAt: READOUT_NOW, windowStart, windowEnd, truncated: false, malformedRows: 0 },
    );
    expect(r.delivered[0].title).toBe("Real headline [ALERT] Score log empty Lost events: 0");
    expect(r.delivered[0].source).toBe("Wire Top sources: forged");
    const { text } = buildAlertQualityReadoutEmail({ ...r, previous: null });
    const lines = text.split("\n");
    expect(lines.some((l) => l.startsWith("[ALERT] Score log empty"))).toBe(false);
    expect(lines.some((l) => l.startsWith("Top sources: forged"))).toBe(false);
  });

  test("the relay keeps score-log rows longer than the readout window plus its settle delay", () => {
    const relay = readFileSync(new URL("../../scripts/notification-relay.cjs", import.meta.url), "utf8");
    const expr = relay.match(/const SHADOW_LOG_TTL = ([^;]+);/)?.[1];
    expect(expr).toBeDefined();
    const ttlSeconds = Number(Function(`"use strict"; return (${expr});`)());
    expect(ttlSeconds * 1000).toBeGreaterThan(READOUT_WINDOW_DAYS * DAY_MS + SETTLE_MS);
  });

  test("a failed Resend send schedules a bounded retry that replays the claimed payload", async () => {
    const t = convexTest(schema, modules);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).startsWith(REDIS_URL)) return new Response(JSON.stringify([{ result: [] }]), { status: 200 });
      return new Response("unavailable", { status: 503 });
    });
    await expect(t.action(internal.alertQuality.readout.sendWeeklyAlertQualityReadout, {})).rejects.toThrow(/Resend failed/);
    const scheduled = await t.run(async (ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].name).toContain("sendWeeklyAlertQualityReadout");
    expect(scheduled[0].args[0]).toMatchObject({ attempt: 2 });

    // The last attempt gives up without scheduling another.
    await expect(
      t.action(internal.alertQuality.readout.sendWeeklyAlertQualityReadout, { attempt: MAX_SEND_ATTEMPTS }),
    ).rejects.toThrow(/Resend failed/);
    const after = await t.run(async (ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(after).toHaveLength(1);

    // A forced send never schedules retries.
    await expect(t.action(internal.alertQuality.readout.sendWeeklyAlertQualityReadout, { force: true })).rejects.toThrow(/Resend failed/);
    expect(await t.run(async (ctx) => ctx.db.system.query("_scheduled_functions").collect())).toHaveLength(1);
  });

  test("a partial sample on either side suppresses week-over-week deltas and marks lower bounds", () => {
    const windowEnd = READOUT_NOW - SETTLE_MS;
    const windowStart = windowEnd - 7 * DAY_MS;
    const base = { generatedAt: READOUT_NOW, windowStart, windowEnd, malformedRows: 0 };
    const capped = summarizeAlertQuality([row({ ts: windowStart + HOUR_MS })], { ...base, truncated: true });
    expect(snapshotOf(capped.stats, true).partial).toBe(true);

    const complete = summarizeAlertQuality([row({ ts: windowStart + HOUR_MS }), row({ ts: windowStart + 2 * HOUR_MS })], { ...base, truncated: false });
    const prevPartial = buildAlertQualityReadoutEmail({
      ...complete,
      previous: { weekKey: "2026-W49", snapshot: { ...snapshotOf(capped.stats, true), dequeued: 5000 } },
    });
    expect(prevPartial.text).toContain("Alerts queued:    2 (vs 5000+, partial)");
    expect(prevPartial.text).not.toMatch(/Alerts queued: +2 \(-4998\)/);
    expect(prevPartial.html).toContain("5000+");

    const bothComplete = buildAlertQualityReadoutEmail({
      ...complete,
      previous: { weekKey: "2026-W49", snapshot: { ...snapshotOf(complete.stats, false), dequeued: 1 } },
    });
    expect(bothComplete.text).toContain("Alerts queued:    2 (+1)");
  });

  test("a retry scheduled across an ISO week boundary keeps its originating week", async () => {
    const t = convexTest(schema, modules);
    vi.setSystemTime(Date.parse("2026-12-06T23:45:00Z")); // Sunday, 2026-W49
    let resendCalls = 0;
    const headers: Array<Record<string, string>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).startsWith(REDIS_URL)) return new Response(JSON.stringify([{ result: [] }]), { status: 200 });
      resendCalls += 1;
      headers.push((init as RequestInit).headers as Record<string, string>);
      return resendCalls === 1
        ? new Response("unavailable", { status: 503 })
        : new Response(JSON.stringify({ id: "re_w49" }), { status: 200 });
    });
    await expect(t.action(internal.alertQuality.readout.sendWeeklyAlertQualityReadout, {})).rejects.toThrow(/Resend failed/);
    const [job] = await t.run(async (ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(job.args[0]).toMatchObject({ attempt: 2, weekKey: "2026-W49" });

    vi.setSystemTime(Date.parse("2026-12-07T00:15:00Z")); // Monday, 2026-W50
    const retry = await t.action(internal.alertQuality.readout.sendWeeklyAlertQualityReadout, job.args[0]);
    expect(retry.sent).toBe(true);
    expect(headers[1]["Idempotency-Key"]).toBe("alert-quality-readout/2026-W49");
    const rows = await t.run(async (ctx) => ctx.db.query("alertQualityReadoutRuns").collect());
    expect(rows.map((r) => `${r.weekKey}:${r.status}`)).toEqual(["2026-W49:sent"]);
  });
});
