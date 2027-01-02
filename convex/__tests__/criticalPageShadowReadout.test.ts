import { describe, expect, test, vi } from "vitest";
import { okAdapterResult } from "../readouts/adapters/index";
import {
  type PageShadowRow,
  type PageShadowSnapshot,
  fetchPageShadowSnapshot,
  parsePageShadowCounts,
  parsePageShadowRow,
} from "../readouts/adapters/redisShadow";
import { runDailyReadoutDispatch } from "../readouts/dispatch";
import { renderDailyDigestEmail } from "../readouts/renderDigest";
import type { DigestRenderedData } from "../readouts/types";
import {
  PAGE_SHADOW_QUESTION_SET,
  criticalPageShadowSpec,
  evaluateCriticalPageShadow,
  groupPageShadowRows,
  pageDecision,
  pageVote,
} from "../readouts/specs/criticalPageShadow";
import { getSpecById } from "../readouts/specs/registry";

const PAGE = { grave: 0.9, happened: 0.9, followup: 0.1, total: 0.1 };
const QUIET = { grave: 0.1, happened: 0.1, followup: 0.1, total: 0.1 };
const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_NOW = Date.parse("2027-01-05T02:00:00Z");

function makeRow(overrides: Partial<PageShadowRow> & { title: string }): PageShadowRow {
  return {
    at: BASE_NOW - 3600_000,
    variant: "full",
    source: "Reuters",
    llm: "critical",
    guarded: false,
    jev: PAGE,
    gemini: PAGE,
    q: PAGE_SHADOW_QUESTION_SET,
    ...overrides,
  };
}

function okSnap(snapshot: PageShadowSnapshot) {
  return okAdapterResult(
    "redis-shadow",
    snapshot,
    {
      complete: !snapshot.truncated && snapshot.malformedRows === 0,
      partial: snapshot.truncated || snapshot.malformedRows > 0,
      truncated: snapshot.truncated,
      slicesRead: 1,
      slicesTotal: 1,
      malformedRows: snapshot.malformedRows,
      notes: [],
    },
    { asOfMs: BASE_NOW, ageMs: 0, stale: false },
  );
}

describe("criticalPageShadow Redis adapter", () => {
  test("parses counts and paginates LRANGE until listLength is reached", async () => {
    const row1 = makeRow({ title: "Strike hits port", at: BASE_NOW - 2000 });
    const row2 = makeRow({ title: "Shares dip after strike", at: BASE_NOW - 1000, jev: QUIET, gemini: null });
    const row3 = makeRow({ title: "Tanker hit in Hormuz", at: BASE_NOW - 500 });

    const seenCommands: string[][][] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const commands = JSON.parse(String(init?.body)) as string[][];
      seenCommands.push(commands);
      if (seenCommands.length === 1) {
        return new Response(
          JSON.stringify([
            {
              result: [
                "2027-01-04:asked",
                "20000",
                "2027-01-04:failed",
                "120",
                "2027-01-04:skipped",
                "30",
                "2027-01-03:asked",
                "18500",
                "garbage:field",
                "999",
              ],
            },
            { result: 3 },
            { result: [JSON.stringify(row1), JSON.stringify(row2)] },
          ]),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify([{ result: [JSON.stringify(row3), "not-json"] }]),
        { status: 200 },
      );
    };

    const res = await fetchPageShadowSnapshot({
      redisUrl: "https://redis.example",
      redisToken: "secret",
      pageSize: 2,
      maxPages: 5,
      fetchImpl,
      now: BASE_NOW,
    });

    expect(res.error).toBeNull();
    expect(seenCommands).toHaveLength(2);
    expect(seenCommands[1]).toEqual([["LRANGE", "classify:page-shadow:v1", "2", "3"]]);
    expect(res.value?.rows).toHaveLength(3);
    expect(res.value?.malformedRows).toBe(1);
    expect(res.value?.truncated).toBe(false);
    expect(res.value?.days).toEqual([
      { day: "2027-01-03", asked: 18500, failed: 0, skipped: 0 },
      { day: "2027-01-04", asked: 20000, failed: 120, skipped: 30 },
    ]);
    expect(res.value?.totalAsked).toBe(38500);
    expect(res.value?.totalFailed).toBe(120);
    expect(res.value?.totalSkipped).toBe(30);
  });

  test("marks truncated when listLength exceeds pageSize * maxPages", async () => {
    const row = makeRow({ title: "Story A" });
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify([
          { result: ["2027-01-04:asked", "5000"] },
          { result: 5 },
          { result: [JSON.stringify(row), JSON.stringify(row)] },
        ]),
        { status: 200 },
      );

    const res = await fetchPageShadowSnapshot({
      redisUrl: "https://redis.example",
      redisToken: "secret",
      pageSize: 2,
      maxPages: 1,
      fetchImpl,
      now: BASE_NOW,
    });

    expect(res.error).toBeNull();
    expect(res.value?.truncated).toBe(true);
    expect(res.coverage.truncated).toBe(true);
  });

  test("parsePageShadowRow and parsePageShadowCounts handle malformed shapes safely", () => {
    expect(parsePageShadowRow("{bad")).toBeNull();
    expect(parsePageShadowRow({ at: "nope", title: "x", llm: "high" })).toBeNull();
    expect(
      parsePageShadowRow({
        at: BASE_NOW,
        title: "Valid cascade skip",
        llm: "high",
        guarded: false,
        jev: QUIET,
        gemini: null,
        q: "page-v1",
      }),
    ).toMatchObject({ title: "Valid cascade skip", gemini: null });
    expect(parsePageShadowCounts(["2027-01-04:asked", "-5", "bad", "10"])).toEqual([]);
  });
});

describe("criticalPageShadow readout spec", () => {
  test("is registered in READOUT_SPECS and uses cascade semantics", () => {
    expect(getSpecById("critical-page-shadow")).toBe(criticalPageShadowSpec);
    expect(pageVote(PAGE)).toBe(true);
    expect(pageVote(QUIET)).toBe(false);
    expect(pageVote({ error: "timeout" })).toBeNull();
    expect(pageVote(null)).toBeNull();

    expect(pageDecision({ jev: PAGE, gemini: PAGE })).toBe(true);
    expect(pageDecision({ jev: PAGE, gemini: QUIET })).toBe(false);
    expect(pageDecision({ jev: PAGE, gemini: null })).toBeNull();
    expect(pageDecision({ jev: QUIET, gemini: null })).toBe(false);
    expect(pageDecision({ jev: { error: "http_500" }, gemini: null })).toBeNull();
  });

  test("stays quiet for the first day after merge, then flags a trial that never started", () => {
    const emptySnap = () =>
      okSnap({
        rows: [],
        days: [],
        totalAsked: 0,
        totalFailed: 0,
        totalSkipped: 0,
        listLength: 0,
        truncated: false,
        malformedRows: 0,
      });
    // PR #13177 merged 2026-12-30 19:02 UTC; the day of grace has not passed yet.
    const early = evaluateCriticalPageShadow(
      emptySnap(),
      { period: "2026-12-31", date: "2026-12-31", now: Date.parse("2026-12-31T12:00:00Z") },
    );
    expect(early.verdict).toBe("INCONCLUSIVE");
    expect(early.needsAction).toBe(false);
    expect(early.primaryValue).toBe("not started");
    expect(early.guardrails.every((g) => !g.triggered)).toBe(true);
    expect(early.immediateAlerts).toEqual([]);

    // 2027-01-05: over 24h after merge and still no classify:page-shadow:v1 rows.
    const ev = evaluateCriticalPageShadow(
      emptySnap(),
      { period: "2027-01-05", date: "2027-01-05", now: BASE_NOW },
    );
    expect(ev.verdict).toBe("INCONCLUSIVE");
    expect(ev.needsAction).toBe(true);
    expect(ev.primaryValue).toBe("not started");
    expect(ev.nextAction).toContain("NEWS_PAGE_SHADOW_UNTIL");
    expect(ev.nextAction).toContain("OPENROUTER_API_KEY");
    expect(ev.cause).toContain("NEWS_PAGE_SHADOW_UNTIL");
    expect(ev.cause).not.toContain("is unset");
    expect(ev.guardrails.find((g) => g.id === "trial_not_started")?.triggered).toBe(true);
    expect(ev.guardrails.find((g) => g.id === "loss_rate")?.triggered).toBe(false);
    expect(ev.immediateAlerts).toEqual([]);
  });

  test("does not flag a trial whose earlier rows expired after it ran", () => {
    const ev = evaluateCriticalPageShadow(
      okSnap({
        rows: [],
        days: [],
        totalAsked: 0,
        totalFailed: 0,
        totalSkipped: 0,
        listLength: 0,
        truncated: false,
        malformedRows: 0,
      }),
      {
        period: "2027-02-20",
        date: "2027-02-20",
        now: Date.parse("2027-02-20T02:00:00Z"),
        previousSnapshot: { started: true },
      },
    );
    expect(ev.verdict).toBe("INCONCLUSIVE");
    expect(ev.needsAction).toBe(false);
    expect(ev.guardrails.find((g) => g.id === "trial_not_started")?.triggered).toBe(false);
  });

  test("keeps the start marker across eight failed reads so recovery does not re-flag a finished trial", () => {
    let snapshot: unknown = { started: true };
    for (let day = 1; day <= 8; day++) {
      const ev = evaluateCriticalPageShadow(
        {
          source: "redis-shadow",
          value: null,
          coverage: { complete: false, partial: true, truncated: false, notes: [] },
          freshness: { asOfMs: null, ageMs: null, stale: true },
          error: {
            code: "fetch_failed",
            message: "redis down",
            retryable: true,
          },
        },
        {
          period: `2027-02-0${day + 1}`,
          date: `2027-02-0${day + 1}`,
          now: Date.parse(`2027-02-0${day + 1}T02:00:00Z`),
          previousSnapshot: snapshot,
        },
      );
      expect(ev.verdict).toBe("BROKEN");
      expect(ev.snapshot).toEqual({ started: true });
      snapshot = ev.snapshot;
    }
    const recovered = evaluateCriticalPageShadow(
      okSnap({
        rows: [],
        days: [],
        totalAsked: 0,
        totalFailed: 0,
        totalSkipped: 0,
        listLength: 0,
        truncated: false,
        malformedRows: 0,
      }),
      {
        period: "2027-03-01",
        date: "2027-03-01",
        now: Date.parse("2027-03-01T02:00:00Z"),
        previousSnapshot: snapshot,
      },
    );
    expect(recovered.verdict).toBe("INCONCLUSIVE");
    expect(recovered.needsAction).toBe(false);
    expect(recovered.guardrails.find((g) => g.id === "trial_not_started")?.triggered).toBe(false);
  });

  test("reports healthy mid-trial progress, disagreements, and renders in daily digest email", () => {
    const t0 = BASE_NOW - 3.5 * DAY_MS;
    const rows: PageShadowRow[] = [
      makeRow({ title: "Both agree strike", at: t0, llm: "critical", guarded: false, jev: PAGE, gemini: PAGE }),
      makeRow({ title: "Today only recap", at: t0 + DAY_MS, llm: "critical", guarded: false, jev: QUIET, gemini: null }),
      makeRow({ title: "Models only blackout", at: t0 + 2 * DAY_MS, llm: "high", guarded: false, jev: PAGE, gemini: PAGE }),
      makeRow({ title: "Jev only headline", at: t0 + 2.5 * DAY_MS, llm: "high", guarded: false, jev: PAGE, gemini: QUIET }),
      makeRow({ title: "Rule lowered recap", at: t0 + 3 * DAY_MS, llm: "critical", guarded: true, jev: QUIET, gemini: null }),
      makeRow({ title: "Old question set ignored", at: t0, q: "page-v0", jev: PAGE, gemini: PAGE }),
      makeRow({ title: "Both agree strike", at: BASE_NOW - 1000, llm: "high", jev: QUIET, gemini: null }),
    ];

    const groups = groupPageShadowRows(rows);
    expect(groups.bothPage.map((r) => r.title)).toEqual(["Both agree strike"]);
    expect(groups.todayOnly.map((r) => r.title)).toEqual(["Today only recap"]);
    expect(groups.modelsOnly.map((r) => r.title)).toEqual(["Models only blackout"]);
    expect(groups.oneModel.map((r) => r.title)).toEqual(["Jev only headline"]);

    const ev = evaluateCriticalPageShadow(
      okSnap({
        rows,
        days: [
          { day: "2027-01-02", asked: 19000, failed: 50, skipped: 0 },
          { day: "2027-01-03", asked: 20500, failed: 40, skipped: 10 },
          { day: "2027-01-04", asked: 20100, failed: 30, skipped: 0 },
        ],
        totalAsked: 59600,
        totalFailed: 120,
        totalSkipped: 10,
        listLength: rows.length,
        truncated: false,
        malformedRows: 0,
      }),
      { period: "2027-01-05", date: "2027-01-05", now: BASE_NOW },
    );

    expect(ev.verdict).toBe("INCONCLUSIVE");
    expect(ev.needsAction).toBe(false);
    expect(ev.windowProgress).toBe("3.0/14d");
    expect(ev.guardrails.every((g) => !g.triggered)).toBe(true);
    expect(ev.detailSlots.some((s) => s.kind === "table")).toBe(true);
    expect(ev.detailSlots.some((s) => s.kind === "list" && s.title.includes("only today's path"))).toBe(true);
    expect(ev.detailSlots.some((s) => s.kind === "list" && s.title.includes("only models page"))).toBe(true);

    const digestInput: DigestRenderedData = {
      date: "2027-01-05",
      generatedAt: BASE_NOW,
      subject: "[WM] Daily readout 2027-01-05",
      counts: {
        readyToClose: 0,
        kill: 0,
        broken: 0,
        guardrailAlerts: 0,
        inconclusiveAction: 0,
        running: 1,
      },
      activeRows: [
        {
          experimentId: ev.experimentId,
          title: criticalPageShadowSpec.title,
          linkedIssue: criticalPageShadowSpec.linkedIssue,
          cadence: "daily",
          verdict: ev.verdict,
          phase: ev.phase,
          primaryLabel: ev.primaryLabel,
          primaryValue: ev.primaryValue,
          vsPassKill: ev.vsPassKill,
          windowProgress: ev.windowProgress,
          lastEvaluatedAt: ev.evaluatedAt,
          period: ev.period,
          nextDueDate: null,
          changeSinceYesterday: "first run",
        },
      ],
      needsYou: [],
      finalReadouts: [],
      detailSections: [
        {
          experimentId: ev.experimentId,
          title: criticalPageShadowSpec.title,
          linkedIssue: criticalPageShadowSpec.linkedIssue,
          verdict: ev.verdict,
          phase: ev.phase,
          period: ev.period,
          evaluatedAt: ev.evaluatedAt,
          slots: ev.detailSlots,
        },
      ],
    };
    const html = renderDailyDigestEmail(digestInput);
    expect(html.html).toContain("Critical headline page shadow");
    expect(html.html).toContain("Today only recap");
    expect(html.html).toContain("Models only blackout");
  });

  test("does not flag stalled on day 0 when trial started today", () => {
    const ev = evaluateCriticalPageShadow(
      okSnap({
        rows: [makeRow({ title: "First story", at: BASE_NOW - 10 * 60_000 })],
        days: [{ day: "2027-01-05", asked: 400, failed: 0, skipped: 0 }],
        totalAsked: 400,
        totalFailed: 0,
        totalSkipped: 0,
        listLength: 1,
        truncated: false,
        malformedRows: 0,
      }),
      { period: "2027-01-05", date: "2027-01-05", now: BASE_NOW },
    );

    expect(ev.needsAction).toBe(false);
    expect(ev.guardrails.find((g) => g.id === "stalled_ingestion")?.triggered).toBe(false);
  });

  test("flags stalled_ingestion when yesterday had 0 asked mid-trial", () => {
    const ev = evaluateCriticalPageShadow(
      okSnap({
        rows: [
          makeRow({ title: "Day 1", at: BASE_NOW - 3 * DAY_MS }),
          makeRow({ title: "Day 2", at: BASE_NOW - 2 * DAY_MS }),
        ],
        days: [
          { day: "2027-01-02", asked: 19000, failed: 10, skipped: 0 },
          { day: "2027-01-03", asked: 19500, failed: 10, skipped: 0 },
        ],
        totalAsked: 38500,
        totalFailed: 20,
        totalSkipped: 0,
        listLength: 2,
        truncated: false,
        malformedRows: 0,
      }),
      { period: "2027-01-05", date: "2027-01-05", now: BASE_NOW },
    );

    expect(ev.verdict).toBe("INCONCLUSIVE");
    expect(ev.needsAction).toBe(true);
    expect(ev.guardrails.find((g) => g.id === "stalled_ingestion")?.triggered).toBe(true);
  });

  test("marks BROKEN and raises immediate alert when loss rate exceeds 5%", () => {
    const ev = evaluateCriticalPageShadow(
      okSnap({
        rows: [makeRow({ title: "Some headline", at: BASE_NOW - DAY_MS })],
        days: [{ day: "2027-01-04", asked: 10000, failed: 400, skipped: 200 }],
        totalAsked: 10000,
        totalFailed: 400,
        totalSkipped: 200,
        listLength: 1,
        truncated: false,
        malformedRows: 0,
      }),
      { period: "2027-01-05", date: "2027-01-05", now: BASE_NOW },
    );

    expect(ev.verdict).toBe("BROKEN");
    expect(ev.needsAction).toBe(true);
    expect(ev.guardrails.find((g) => g.id === "loss_rate")?.triggered).toBe(true);
    expect(ev.immediateAlerts).toHaveLength(1);
    expect(ev.immediateAlerts[0]?.eventKey).toBe("critical_page_shadow_loss_over_5pct");
  });

  test("flags ready to export and score after normal 14-day expiry (span slightly under 14d) without false stall alert", () => {
    // Started Dec 21 at 08:00Z, ended Jan 4 at 00:00Z (13.67d span); evaluated on Jan 5
    // after collection naturally stopped at NEWS_PAGE_SHADOW_UNTIL.
    const ev = evaluateCriticalPageShadow(
      okSnap({
        rows: [
          makeRow({ title: "Start story", at: Date.parse("2026-12-21T08:00:00Z") }),
          makeRow({ title: "End story", at: Date.parse("2027-01-03T23:55:00Z"), llm: "high", jev: PAGE, gemini: PAGE }),
        ],
        days: [
          { day: "2026-12-21", asked: 12000, failed: 20, skipped: 0 },
          { day: "2027-01-03", asked: 20000, failed: 30, skipped: 10 },
        ],
        totalAsked: 280000,
        totalFailed: 500,
        totalSkipped: 100,
        listLength: 2,
        truncated: false,
        malformedRows: 0,
      }),
      { period: "2027-01-05", date: "2027-01-05", now: BASE_NOW },
    );

    expect(ev.verdict).toBe("INCONCLUSIVE");
    expect(ev.needsAction).toBe(true);
    expect(ev.nextAction).toContain("report-critical-page-shadow.mjs --export");
    expect(ev.guardrails.find((g) => g.id === "stalled_ingestion")?.triggered).toBe(false);
  });

  test("does not trigger readyToScore on day 14's partial UTC day, and hides scoring instructions when loss > 5%", () => {
    // Started Dec 21 08:00Z; evaluated Jan 3 02:00Z (13 calendar days + partial Jan 3 bucket = 14 buckets, only 13 completed days).
    const days14 = Array.from({ length: 14 }, (_, i) => {
      const d = new Date(Date.parse("2026-12-21T00:00:00Z") + i * DAY_MS).toISOString().slice(0, 10);
      return { day: d, asked: i === 13 ? 1500 : 20000, failed: 10, skipped: 0 };
    });
    const early = evaluateCriticalPageShadow(
      okSnap({
        rows: [
          makeRow({ title: "Start", at: Date.parse("2026-12-21T08:00:00Z") }),
          makeRow({ title: "Now", at: Date.parse("2027-01-03T01:50:00Z") }),
        ],
        days: days14,
        totalAsked: 261500,
        totalFailed: 140,
        totalSkipped: 0,
        listLength: 2,
        truncated: false,
        malformedRows: 0,
      }),
      { period: "2027-01-03", date: "2027-01-03", now: Date.parse("2027-01-03T02:00:00Z") },
    );
    expect(early.needsAction).toBe(false);
    expect(early.detailSlots.some((s) => s.kind === "note" && s.title === "Ready for blind scoring")).toBe(false);

    // 14+ days elapsed, but loss > 5% invalidates the trial — must NOT show "Ready for blind scoring".
    const invalid = evaluateCriticalPageShadow(
      okSnap({
        rows: [
          makeRow({ title: "Start", at: Date.parse("2026-12-21T08:00:00Z") }),
          makeRow({ title: "End", at: Date.parse("2027-01-03T23:55:00Z") }),
        ],
        days: [{ day: "2026-12-21", asked: 200000, failed: 12000, skipped: 0 }],
        totalAsked: 200000,
        totalFailed: 12000,
        totalSkipped: 0,
        listLength: 2,
        truncated: false,
        malformedRows: 0,
      }),
      { period: "2027-01-05", date: "2027-01-05", now: BASE_NOW },
    );
    expect(invalid.verdict).toBe("BROKEN");
    expect(invalid.detailSlots.some((s) => s.kind === "note" && s.title === "Ready for blind scoring")).toBe(false);
  });

  test("surfaces partial or malformed Redis reads as needsAction with an explicit warning slot", () => {
    const ev = evaluateCriticalPageShadow(
      okSnap({
        rows: [makeRow({ title: "Day 1", at: BASE_NOW - 2 * DAY_MS })],
        days: [
          { day: "2027-01-03", asked: 20000, failed: 10, skipped: 0 },
          { day: "2027-01-04", asked: 20000, failed: 10, skipped: 0 },
        ],
        totalAsked: 40000,
        totalFailed: 20,
        totalSkipped: 0,
        listLength: 25000,
        truncated: true,
        malformedRows: 3,
      }),
      { period: "2027-01-05", date: "2027-01-05", now: BASE_NOW },
    );

    expect(ev.needsAction).toBe(true);
    expect(ev.guardrails.find((g) => g.id === "truncated_read")?.triggered).toBe(true);
    expect(ev.detailSlots[0]).toMatchObject({ kind: "alert_card", label: "Partial shadow read", severity: "amber" });
  });

  test("does not report not-started when counts are empty but Redis rows were malformed or truncated", () => {
    const ev = evaluateCriticalPageShadow(
      okSnap({
        rows: [],
        days: [],
        totalAsked: 0,
        totalFailed: 0,
        totalSkipped: 0,
        listLength: 4,
        truncated: false,
        malformedRows: 4,
      }),
      { period: "2027-01-05", date: "2027-01-05", now: BASE_NOW },
    );

    expect(ev.primaryValue).not.toBe("not started");
    expect(ev.needsAction).toBe(true);
    expect(ev.guardrails.find((g) => g.id === "truncated_read")?.triggered).toBe(true);
    expect(ev.detailSlots[0]).toMatchObject({ kind: "alert_card", label: "Partial shadow read" });
  });

  test("puts a never-started trial in the digest Needs You list with its fix", async () => {
    const now = Date.parse("2027-01-05T02:00:00Z");
    const emptyRedis: typeof fetch = async () =>
      Response.json([{ result: [] }, { result: 0 }, { result: [] }]);
    const out = await runDailyReadoutDispatch(
      { runQuery: async () => null, runMutation: async () => { throw Error("Unexpected write"); } },
      { date: "2027-01-05", dryRun: true },
      {
        specs: [criticalPageShadowSpec],
        now,
        env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "t" },
        fetchImpl: emptyRedis,
      },
    );
    expect(out.renderedData.counts.inconclusiveAction).toBe(1);
    expect(out.renderedData.needsYou).toHaveLength(1);
    expect(out.renderedData.needsYou[0]).toMatchObject({
      experimentId: "critical-page-shadow",
      severity: "amber",
      label: "Trial has not started since merge",
      nextAction: expect.stringContaining("NEWS_PAGE_SHADOW_UNTIL"),
    });
    for (const body of [out.html, out.text]) {
      expect(body).toContain("check NEWS_PAGE_SHADOW_UNTIL");
      expect(body).toContain("Set NEWS_PAGE_SHADOW_UNTIL on ais-relay");
    }
  });

  test("returns BROKEN when Redis credentials are missing", async () => {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
    try {
      const ev = await criticalPageShadowSpec.evaluate({
        period: "2027-01-05",
        date: "2027-01-05",
        now: BASE_NOW,
        budgetMs: 30_000,
        env: {},
      });

      expect(ev.verdict).toBe("BROKEN");
      expect(ev.needsAction).toBe(true);
      expect(ev.guardrails[0]?.id).toBe("source_error");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
