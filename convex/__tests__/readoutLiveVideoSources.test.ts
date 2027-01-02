import { describe, expect, test } from "vitest";
import { runDailyReadoutDispatch } from "../readouts/dispatch";
import { getSpecById } from "../readouts/specs/registry";

const spec = getSpecById("live-video-sources")!;
const NOW = Date.parse("2027-01-03T02:00:00Z");
const HOUR = 60 * 60_000;
const RUN = "https://github.com/koala73/worldmonitor/actions/runs/7";
const FAILED_RUN = "https://github.com/koala73/worldmonitor/actions/runs/8";

const rtp3 = { slot: "live-news/rtp3", surface: "Live News optional", status: "needs-replacement", dark: false, why: "manifest returned HTTP 404" };
const washington = { slot: "webcams/washington", surface: "Webcam grid cell 4", status: "needs-replacement", dark: true, why: "YouTube player error 150" };
const result = (findings: unknown[], ageHours = 21) => ({ checkedAt: NOW - ageHours * HOUR, slots: 83, unverifiable: 2, findings, runUrl: RUN });
const failure = (ageHours: number, reason = "every audit canary failed twice") => ({ failedAt: NOW - ageHours * HOUR, reason, runUrl: FAILED_RUN });

function context(good: unknown, failed: unknown = null, status = 200) {
  const text = (v: unknown) => (v === null || typeof v === "string" ? v : JSON.stringify(v));
  return {
    now: NOW,
    date: "2027-01-03",
    period: "2027-01-03",
    budgetMs: 10_000,
    env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "t" } as Record<string, string>,
    fetchImpl: async () => Response.json([{ result: [text(good), text(failed)] }], { status }),
  };
}
const evaluate = (...args: Parameters<typeof context>) => spec.evaluate(context(...args));
const digest = (...args: Parameters<typeof context>) => {
  const ctx = context(...args);
  return runDailyReadoutDispatch(
    { runQuery: async () => null, runMutation: async () => { throw Error("Unexpected write"); } },
    { date: ctx.date, dryRun: true },
    { ...ctx, specs: [spec] },
  );
};

describe("Live videos daily readout", () => {
  test("lists each broken slot, where it shows, why, and how to fix it", async () => {
    const out = await digest(result([rtp3]));
    expect(out.subject).not.toContain("ALERT");
    expect(out.renderedData.needsYou).toEqual([expect.objectContaining({
      severity: "amber",
      label: "Live videos need a new stream",
      cause: "1 of 83 live videos need a new stream: live-news/rtp3",
      nextAction: 'Follow "Fix a slot" in issue #8545',
    })]);
    for (const body of [out.html, out.text]) {
      expect(body).toContain("live-news/rtp3");
      expect(body).toContain("Live News optional · nothing plays · manifest returned HTTP 404");
      expect(body).toContain(RUN);
    }
  });

  test("is red when a default video has nothing to play", async () => {
    const out = await digest(result([washington, rtp3]));
    expect(out.subject).toMatch(/^\[WM\] \[ALERT\]/);
    expect(out.renderedData.needsYou[0]).toMatchObject({ severity: "red", label: "A default live video has nothing to play" });
  });

  test("stays quiet when every live video plays, even after an older failed check", async () => {
    for (const older of [null, failure(45)]) {
      const ev = await evaluate(result([]), older);
      expect(ev).toMatchObject({ verdict: "PASS", needsAction: false, primaryNumeric: 0 });
      expect(ev.cause).toBeUndefined();
    }
  });

  test("says the check failed, and still lists the last known broken slots", async () => {
    const out = await digest(result([rtp3], 45), failure(20));
    expect(out.renderedData.needsYou[0]).toMatchObject({
      severity: "amber",
      cause: expect.stringContaining("The check on 2027-01-02 06:00 UTC failed: every audit canary failed twice. Last result: 2027-01-01 05:00 UTC"),
      nextAction: expect.stringContaining("Open the failed run"),
    });
    expect(out.html).toContain(FAILED_RUN);
    expect(out.html).toContain("live-news/rtp3");
    expect((await evaluate(result([], 45), failure(20))).verdict).toBe("INCONCLUSIVE");
  });

  test("reports a check that never ran, with no failure on record", async () => {
    expect((await evaluate(result([], 30))).verdict).toBe("PASS");
    const ev = await evaluate(result([], 45));
    expect(ev).toMatchObject({ verdict: "INCONCLUSIVE", needsAction: true });
    expect(ev.cause).toContain("No check has reported on schedule");
  });

  test("turns red after three days without a result", async () => {
    expect((await evaluate(result([], 72), failure(20))).verdict).toBe("INCONCLUSIVE");
    expect((await evaluate(result([], 73), failure(20))).verdict).toBe("BROKEN");
    const never = await evaluate(null);
    expect(never).toMatchObject({ verdict: "BROKEN", primaryValue: "no result" });
  });

  test.each([
    ["malformed JSON", "{"],
    ["a finding it cannot read", result([rtp3, { slot: "webcams/paris" }])],
  ])("never reads %s as healthy or as a shorter list", async (_name, good) => {
    expect((await evaluate(good)).verdict).toBe("BROKEN");
  });

  test("caps the list and counts the rest", async () => {
    const out = await digest(result(Array.from({ length: 30 }, (_, i) => ({ ...rtp3, slot: `live-news/ch-${i}` }))));
    expect(out.text).toContain("live-news/ch-24");
    expect(out.text).not.toContain("live-news/ch-25");
    expect(out.text).toContain("and 5 more in issue #8545");
    expect(out.renderedData.needsYou[0]!.cause).toContain("live-news/ch-4 and 25 more");
  });

  test("says the read failed, not the streams, when Redis cannot be read", async () => {
    const ev = await evaluate(result([]), null, 401);
    expect(ev).toMatchObject({ verdict: "BROKEN", needsAction: true });
    expect(ev.cause).toContain("Could not read the live video check");
    expect((await spec.evaluate({ ...context(result([])), env: { UPSTASH_REDIS_REST_URL: "", UPSTASH_REDIS_REST_TOKEN: "" } })).verdict).toBe("BROKEN");
  });
});
