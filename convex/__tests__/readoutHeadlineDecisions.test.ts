import { describe, expect, test } from "vitest";
import { runDailyReadoutDispatch } from "../readouts/dispatch";
import { DECISION_AUDIT_MAX_FIELDS } from "../readouts/adapters/redisShadow";
import { REVIEW_AFTER_DAYS, type HeadlineDecisionDay } from "../readouts/specs/headlineDecisions";
import { getSpecById } from "../readouts/specs/registry";
import { DECISION_AUDIT_MAX_FIELDS as WRITER_MAX_FIELDS } from "../../server/worldmonitor/news/v1/_decision-audit";

const spec = getSpecById("headline-decisions")!;
const NOW = Date.parse("2027-01-03T02:00:00Z");
const DAY = "2027-01-02";
const AT = Date.parse("2027-01-02T08:17:00Z");

type Row = Record<string, unknown>;
const row = (k: string, t: string, over: Row = {}): Row => ({
  k, t, s: "Reuters World", p: AT - 600_000, at: AT, kw: "info", kc: 0.3, l: "critical", lt: AT - 60_000, a: "medium", sv: 0, ...over,
});

const MOAB = "US drops 'mother of bombs' on Iran";
const HEZ = "Hezbollah confirms its top military commander was assassinated by Israel";
const CHERNOBYL = "On this day in 1986: the Chernobyl reactor melts down";
const MYANMAR = "Myanmar rings in new year with Rain, the biggest K-pop act to perform since the coup";

const fields: Record<string, Row | string> = {
  "cap:h1": row("cap", MOAB, { cf: 1 }),
  "served:cap:h1": "medium",
  "cap:h2": row("cap", HEZ, { cf: 1 }),
  "cap:h3": row("cap", "Storm Eric cuts power to thousands", { l: "high", cf: 0 }),
  "lock:h4": row("lock", MYANMAR, { kw: "critical", kc: 0.9, l: "info", a: "critical", sv: 1, cf: 0 }),
  "hist:h5": row("hist", CHERNOBYL, { l: "high", a: "info", cf: 0 }),
  "promo:h6": row("promo", "Pope calls for urgent U.S.-Cuba talks", { kw: "low", l: "low", a: "high", sv: 1 }),
  "llm:h7": row("llm", "Blasts are reported across Iran", { kw: "high", kc: 0.8, a: "critical", sv: 1 }),
  "kw:h8": row("kw", "She spent 30 years rewilding Patagonia", { kw: "critical", kc: 0.85, l: null, lt: null, a: "critical", sv: 1, p: AT - 44 * 3_600_000 }),
};
const counts = { builds: "288", "fresh:5:unlabelled": "30", "fresh:5:labelled": "10", "fresh:15:unlabelled": "20", "fresh:15:labelled": "140", "fresh:30:labelled": "300" };

const sentRow = (title: string, sent: number, variant = "full") =>
  JSON.stringify({ ts: AT, importanceScore: 90, severity: "critical", eventType: "rss_alert", title, source: "Reuters", variant, outcome: { matched: 80, sent } });
const vote = (title: string, page: boolean) => JSON.stringify({
  at: AT, variant: "full", title, source: "Reuters", llm: "critical", guarded: false, q: "page-v1",
  jev: { grave: 0.9, happened: 0.9, followup: 0.1, total: 0.1 },
  gemini: page ? { grave: 0.9, happened: 0.9, followup: 0.1, total: 0.1 } : { grave: 0.1, happened: 0.9, followup: 0.1, total: 0.1 },
});

const flat = (hash: Record<string, unknown>) =>
  Object.entries(hash).flatMap(([field, value]) => [field, typeof value === "string" ? value : JSON.stringify(value)]);

interface World {
  fields?: Record<string, Row | string>;
  counts?: Record<string, string>;
  scoreLog?: string[] | "down";
  pageShadow?: string[] | "down";
  /** Length the trial log reports. More than the rows read means the read was cut short. */
  pageShadowLength?: number;
  auditStatus?: number;
  previousSnapshot?: unknown;
  /** Field names each of the four earlier days already holds, newest day first. */
  earlier?: string[][];
}

function context(world: World = {}) {
  return {
    now: NOW,
    date: "2027-01-03",
    period: "2027-01-03",
    budgetMs: 10_000,
    previousSnapshot: world.previousSnapshot,
    env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "t" },
    async fetchImpl(_url: string, init?: RequestInit) {
      const commands = JSON.parse(String(init?.body)) as string[][];
      const key = commands[0]![1]!;
      if (key.startsWith("news:decision-audit:v1:full:")) {
        expect(commands).toEqual([
          ["HGETALL", `news:decision-audit:v1:full:${DAY}`],
          ["HGETALL", `news:decision-audit:v1:full:${DAY}:counts`],
          ...["2027-01-01", "2026-12-31", "2026-12-30", "2026-12-29"].map((d) => ["HKEYS", `news:decision-audit:v1:full:${d}`]),
        ]);
        return Response.json(
          [
            { result: flat(world.fields ?? fields) },
            { result: flat(world.counts ?? counts) },
            ...[0, 1, 2, 3].map((n) => ({ result: world.earlier?.[n] ?? [] })),
          ],
          { status: world.auditStatus ?? 200 },
        );
      }
      const side = key === "shadow:score-log:v5" ? world.scoreLog : world.pageShadow;
      if (side === "down") return Response.json({ error: "down" }, { status: 500 });
      if (key === "shadow:score-log:v5") {
        return Response.json([{ result: side ?? [sentRow(MOAB, 81), sentRow(HEZ, 0), sentRow("Blasts are reported across Iran", 12), sentRow("Oil jumps after Hormuz attack", 5, "finance")] }]);
      }
      // The trial log: LRANGE pages, then LLEN and the counts hash.
      return Response.json(commands.map(([verb]) => ({
        result: verb === "LRANGE" ? (side ?? [vote(MOAB, true), vote(HEZ, false), vote(MYANMAR, false)]) : verb === "LLEN" ? (world.pageShadowLength ?? 3) : [],
      })));
    },
  };
}

const evaluate = (world?: World) => spec.evaluate(context(world));
/** The fields these tests read from a fact list, a table or a headline list. */
interface Slot {
  rows: Array<string[] & { label: string; value: string }>;
  items: Array<{ headline: string; meta: string }>;
}
const slot = (out: Awaited<ReturnType<typeof evaluate>>, title: RegExp) =>
  out.detailSlots.find((s) => "title" in s && typeof s.title === "string" && title.test(s.title)) as unknown as Slot;
const fact = (out: Awaited<ReturnType<typeof evaluate>>, label: RegExp) =>
  slot(out, /^Full edition/).rows.find((r: { label: string }) => label.test(r.label)).value;
const day = (out: Awaited<ReturnType<typeof evaluate>>) =>
  (out.snapshot as { days: HeadlineDecisionDay[] }).days.at(-1)!;

describe("headline decisions daily readout", () => {
  test("the reader and the digest agree on the day's row limit", () => {
    expect(DECISION_AUDIT_MAX_FIELDS).toBe(WRITER_MAX_FIELDS);
  });

  test("counts each rule once per headline and carries the day forward", async () => {
    const out = await evaluate();
    expect(out.verdict).toBe("INCONCLUSIVE");
    expect(out.needsAction).toBe(false);
    expect(out.primaryValue).toBe("cap 3 · lock 1 · retrospective 1");
    expect(out.primaryNumeric).toBe(5);
    expect(out.windowProgress).toBe("day 1 of 14");
    expect(day(out)).toEqual({
      day: DAY, builds: 288, rows: 8, llmAlertLevel: 5,
      cap: 3, capCritical: 2, capServed: 1, capDropped: 1, capJudged: 2, capJudgedPage: 1,
      lock: 1, lockJudgedPage: 0, hist: 1, histJudgedPage: 0, promo: 1, keywordBadges: 1,
      sentCritical: 2, sentHeld: 1, sentNotShown: 0, sidePartial: false, freshUnlabelled: 50, freshSeen: 200,
    });
  });

  test("a headline served in a later build counts as having reached the dashboard", async () => {
    expect(day(await evaluate()).capServed).toBe(1);
    expect(day(await evaluate({ fields: { ...fields, "served:cap:h2": "medium" } })).capServed).toBe(2);
  });

  test("counts an alert only when it was sent, and only from the full edition", async () => {
    const out = await evaluate();
    // HEZ matched rules but reached nobody; the oil headline went out from the finance edition.
    expect(fact(out, /^Sent critical/)).toBe("1 shown lower, 0 not shown, of 2 sent");
  });

  test("counts an alert for a headline the dashboard never showed apart from one it showed lower", async () => {
    // HEZ is held by the cap and was never among the 20 served for its category.
    const out = await evaluate({ scoreLog: [sentRow(MOAB, 81), sentRow(HEZ, 7)] });
    expect(fact(out, /^Sent critical/)).toBe("1 shown lower, 1 not shown, of 2 sent");
    expect(day(out)).toMatchObject({ sentHeld: 1, sentNotShown: 1 });
    expect(slot(out, /^By day/).rows.at(-1).at(-1)).toBe("1 / 1 / 2");
  });

  test("does not count a headline as shown lower when the dashboard first showed it at high", async () => {
    // Recorded unserved at medium, then a diplomacy promotion raised it to high and it was served.
    const out = await evaluate({
      fields: { ...fields, "served:cap:h2": "high" },
      scoreLog: [sentRow(MOAB, 81), sentRow(HEZ, 5)],
    });
    expect(day(out).capServed).toBe(2);
    expect(fact(out, /^Sent critical/)).toBe("1 shown lower, 0 not shown, of 2 sent");
  });

  test("a rule the diplomacy promotion undid is not a case for that rule", async () => {
    // Production, 2027-01-02: the cap took an LLM high to medium, the promotion raised it back to high (#13332).
    const TRUCE = "Airborne Forces say Russian troops exploited New Year's truce to break through Ukrainian defences";
    const out = await evaluate({
      fields: {
        ...fields,
        "cap:h9": row("cap", TRUCE, { l: "high", a: "high", sv: 1, cf: 1 }),
        "served:cap:h9": "high",
        "lock:h10": row("lock", "Ceasefire talks resume in Doha", { kw: "medium", kc: 0.9, l: "high", a: "high", sv: 1, cf: 1 }),
      },
    });
    expect(out.primaryValue).toBe("cap 3 · lock 1 · retrospective 1");
    expect(day(out)).toMatchObject({ cap: 3, capServed: 1, lock: 1, promo: 3, llmAlertLevel: 7 });
    expect(slot(out, /^Held by the cap \(3\)/).items.map((i: { headline: string }) => i.headline)).not.toContain(TRUCE);
    expect(slot(out, /^Kept by the 0\.9 keyword lock \(1\)/).items).toHaveLength(1);
    expect(fact(out, /^Raised by diplomacy/)).toBe("3");
  });

  test("a capped headline first served at the LLM's level did not reach the dashboard below it", async () => {
    // Recorded unserved at medium against an LLM high, then promoted to high and served.
    const out = await evaluate({ fields: { ...fields, "served:cap:h3": "high" } });
    expect(day(out)).toMatchObject({ cap: 3, capServed: 1, capDropped: 1 });
  });

  test("says so when the alert log or the trial log was only partly read", async () => {
    const clean = await evaluate();
    expect(clean.guardrails.find((g) => g.id === "side_logs_partial")?.triggered).toBe(false);

    const alerts = await evaluate({ scoreLog: [sentRow(MOAB, 81), "not json"] });
    expect(fact(alerts, /^Sent critical/)).toBe("1 shown lower, 0 not shown, of 1 sent (alert log partly read)");
    expect(alerts.needsAction).toBe(true);
    expect(alerts.cause).toContain("alert log: 1 unreadable rows");
    expect(alerts.nextAction).toBe("Find what wrote the unreadable rows named above");

    // The trial log is newest first. Cut short before it reaches back to the start of the day, votes are missing.
    const votes = await evaluate({ pageShadowLength: 9_000 });
    expect(votes.cause).toMatch(/trial log: read \d+ of 9000 rows, none older than the day/);
    expect(slot(votes, /^Held by the cap/).items[2].meta).toContain("decision models: no record (log partly read)");
    expect(day(votes).sidePartial).toBe(true);
    expect(votes.nextAction).toContain("TRIAL_LOG_PAGES for the trial log");

    // Cut short after it passed the start of the day, the day is covered.
    const covered = await evaluate({ pageShadowLength: 9_000, pageShadow: [vote(MOAB, true), vote(HEZ, false).replace(String(AT), String(AT - 2 * 86_400_000))] });
    expect(covered.guardrails.find((g) => g.id === "side_logs_partial")?.triggered).toBe(false);
  });

  test("lists what the cap held, critical and served first, with the models' vote and the alert", async () => {
    const list = slot(await evaluate(), /^Held by the cap \(3\)/);
    expect(list.items.map((i: { headline: string }) => i.headline)).toEqual([MOAB, HEZ, "Storm Eric cuts power to thousands"]);
    expect(list.items[0].meta).toBe(
      "LLM critical → shown medium · keyword info · on the dashboard · decision models: page · sent as a critical alert · Reuters World · 01-02 08:17 UTC",
    );
    expect(list.items[1].meta).toContain("left out; in at the LLM's level · decision models: no page");
    expect(list.items[2].meta).toContain("not in the top 20 either way · decision models: no record");
  });

  test("lists the lock, retrospective and unlabelled badge cases", async () => {
    const out = await evaluate();
    expect(slot(out, /^Kept by the 0\.9 keyword lock \(1\)/).items[0]).toEqual({
      headline: MYANMAR,
      meta: "keyword critical shown · LLM info · on the dashboard; left out at the LLM's level · decision models: no page · Reuters World · 01-02 08:17 UTC",
    });
    expect(slot(out, /^Forced to info as a retrospective \(1\)/).items[0].meta).toContain("LLM high → shown info");
    expect(slot(out, /^Critical or high badge with no LLM label \(1\)/).items[0].meta).toBe(
      "keyword critical (0.85) · published 12-31 12:17 UTC · Reuters World",
    );
  });

  test("reports the share of fresh served headlines that had no label yet", async () => {
    expect(fact(await evaluate(), /^Under 15 min/)).toBe("25% of 200 sightings");
  });

  test("adds up cases across recorded days for the review", async () => {
    const earlier = { ...day(await evaluate()), day: "2027-01-01" };
    const out = await evaluate({ previousSnapshot: { days: [earlier] } });
    expect(out.windowProgress).toBe("day 2 of 14");
    const review = slot(out, /^For the review: 2 of 14 days recorded/);
    expect(review.rows[0]).toEqual(["Keyword cap", "6 (2 reached the dashboard)", "2 of 4 LLM-critical cases judged: page"]);
    expect(review.rows[1]).toEqual(["Keyword 0.9 lock", "2", "0 voted to page"]);
    expect(review.rows[2]).toEqual(["Retrospective regex", "2", "0 voted to page"]);
    expect(slot(out, /^By day/).rows).toEqual([
      ["01-01", "5", "3", "1", "1", "1", "1 / 0 / 2"],
      ["01-02", "5", "3", "1", "1", "1", "1 / 0 / 2"],
    ]);
  });

  test("counts a headline on the first day it was recorded, and still joins it to yesterday's alerts", async () => {
    // The digest serves a headline for up to 96 hours, so the same story is recorded on several days.
    const out = await evaluate({ earlier: [["cap:h1", "kw:h8"], [], [], ["cap:h3"]] });
    expect(day(out)).toMatchObject({ rows: 8, cap: 1, capCritical: 1, capServed: 0, keywordBadges: 0, llmAlertLevel: 3 });
    expect(slot(out, /^Held by the cap \(1\)/).items.map((i: { headline: string }) => i.headline)).toEqual([HEZ]);
    expect(slot(out, /^Critical or high badge with no LLM label/)).toBeUndefined();
    // MOAB was first recorded the day before and sent yesterday: still a sent alert shown below high.
    expect(fact(out, /^Sent critical/)).toBe("1 shown lower, 0 not shown, of 2 sent");
    // A different kind for the same headline is a new case.
    expect(day(await evaluate({ earlier: [["llm:h1"]] })).cap).toBe(3);
  });

  test("counts the retrospective cases the decision models voted to page", async () => {
    const out = await evaluate({ pageShadow: [vote(MOAB, true), vote(CHERNOBYL, true)] });
    expect(day(out).histJudgedPage).toBe(1);
    expect(slot(out, /^For the review/).rows[2]).toEqual(["Retrospective regex", "1", "1 voted to page"]);
  });

  test("a served marker counts only for the rule it was written under", async () => {
    // One story, two outlets: the locked headline was served, the capped one never was.
    const out = await evaluate({
      fields: { ...fields, "lock:h2": row("lock", HEZ, { kw: "critical", kc: 0.9, l: "info", a: "critical", sv: 0 }), "served:lock:h2": "critical" },
    });
    expect(day(out)).toMatchObject({ cap: 3, capServed: 1, lock: 2 });
  });

  test("re-running a day replaces that day instead of counting it twice", async () => {
    const first = await evaluate();
    const again = await evaluate({ previousSnapshot: first.snapshot });
    expect((again.snapshot as { days: unknown[] }).days).toHaveLength(1);
  });

  test("asks for the review once 14 days are recorded", async () => {
    const one = day(await evaluate());
    const days = Array.from({ length: REVIEW_AFTER_DAYS - 1 }, (_, i) => ({ ...one, day: `2026-12-${String(19 + i).padStart(2, "0")}` }));
    const out = await evaluate({ previousSnapshot: { days } });
    expect(out.windowProgress).toBe("day 14 of 14");
    expect(out.needsAction).toBe(true);
    expect(out.nextAction).toMatch(/^Review the cases and decide each rule/);
  });

  test("still reports when the alert log and the trial log cannot be read", async () => {
    const out = await evaluate({ scoreLog: "down", pageShadow: "down" });
    expect(out.verdict).toBe("INCONCLUSIVE");
    expect(fact(out, /^Sent critical/)).toBe("alert log not read");
    expect(slot(out, /^Held by the cap/).items[0].meta).toContain("decision models: log not read");
    expect(day(out)).toMatchObject({ cap: 3, sentCritical: null, sentHeld: null, capJudged: 0, sidePartial: true });
    // A day saved without its votes goes into the review totals, so the email has to say it.
    expect(out.guardrails.find((g) => g.id === "side_logs_partial")?.triggered).toBe(true);
    expect(out.cause).toContain("alert log: not read");
    expect(out.cause).toContain("trial log: not read");
    expect(out.needsAction).toBe(true);
    expect(out.nextAction).toBe("Check why the Redis read named above failed");
  });

  test("says nothing is wrong before the first recorded day", async () => {
    const out = await evaluate({ fields: {}, counts: {} });
    expect(out.verdict).toBe("INCONCLUSIVE");
    expect(out.needsAction).toBe(false);
    expect(out.primaryValue).toBe("not started");
    expect((out.snapshot as { days: unknown[] }).days).toEqual([]);
  });

  test("turns red when the digest stops recording after it had started", async () => {
    const earlier = { ...day(await evaluate()), day: "2027-01-01" };
    const out = await evaluate({ fields: {}, counts: {}, previousSnapshot: { days: [earlier] } });
    expect(out.verdict).toBe("BROKEN");
    expect(out.needsAction).toBe(true);
    expect(out.cause).toContain("The digest recorded no decisions yesterday");
    expect(out.windowProgress).toBe("day 1 of 14");
  });

  test("stays red through an outage longer than the days it keeps", async () => {
    const first = await evaluate();
    expect((first.snapshot as { firstRecordedDay?: string }).firstRecordedDay).toBe(DAY);

    // 21 kept days with no build: the day that recorded has left the window.
    const silent = Array.from({ length: 21 }, (_, i) => ({ ...day(first), builds: 0, day: `2026-12-${String(12 + i).padStart(2, "0")}` }));
    const out = await evaluate({ fields: {}, counts: {}, previousSnapshot: { days: silent, firstRecordedDay: "2026-12-01" } });
    expect(out.verdict).toBe("BROKEN");
    expect(out.cause).toContain("The digest recorded no decisions yesterday");
    expect((out.snapshot as { firstRecordedDay?: string }).firstRecordedDay).toBe("2026-12-01");

    // Without the field, it is the first recorded day the snapshot holds.
    const earlier = { ...day(first), day: "2027-01-01" };
    const upgraded = await evaluate({ previousSnapshot: { days: [earlier] } });
    expect((upgraded.snapshot as { firstRecordedDay?: string }).firstRecordedDay).toBe("2027-01-01");

    // A failed read keeps it.
    const failed = await evaluate({ auditStatus: 500, previousSnapshot: { days: silent, firstRecordedDay: "2026-12-01" } });
    expect((failed.snapshot as { firstRecordedDay?: string }).firstRecordedDay).toBe("2026-12-01");
  });

  test("turns red when builds were counted and no headline was recorded", async () => {
    const out = await evaluate({ fields: {} });
    expect(out.verdict).toBe("BROKEN");
    expect(out.needsAction).toBe(true);
    expect(out.cause).toContain("Digest builds were counted but no headline was recorded: 0 headlines in 288 builds");
    expect(out.nextAction).toContain("decision audit write failed");
  });

  test("flags a day that reached its row limit or has unreadable rows", async () => {
    const full = Object.fromEntries(Array.from({ length: DECISION_AUDIT_MAX_FIELDS }, (_, i) => [`llm:x${i}`, row("llm", `Headline ${i}`)]));
    const truncated = await evaluate({ fields: full });
    expect(truncated.needsAction).toBe(true);
    expect(truncated.cause).toContain("the day reached its row limit");
    expect(truncated.nextAction).toBe("Raise DECISION_AUDIT_MAX_FIELDS in both files that pin it");

    // Unreadable rows below the limit: raising the limit would not help.
    const unreadable = { "cap:bad": "not json", "cap:worse": row("cap", "x", { a: "apocalyptic" }) };
    const broken = await evaluate({ fields: { ...fields, ...unreadable } });
    expect(broken.cause).toContain("2 unreadable rows");
    expect(broken.nextAction).toMatch(/^Find what wrote the unreadable rows in news:decision-audit:v1:full:\d{4}-\d{2}-\d{2}$/);
    expect(day(broken).cap).toBe(3);

    const both = await evaluate({ fields: { ...full, ...unreadable } });
    expect(both.nextAction).toMatch(/^Raise DECISION_AUDIT_MAX_FIELDS in both files that pin it, and find what wrote the unreadable rows in news:decision-audit:v1:full:/);
  });

  test("is broken when the audit itself cannot be read, and keeps the earlier days", async () => {
    const earlier = { ...day(await evaluate()), day: "2027-01-01" };
    const out = await evaluate({ auditStatus: 500, previousSnapshot: { days: [earlier] } });
    expect(out.verdict).toBe("BROKEN");
    expect(out.cause).toMatch(/^Could not read the decision audit/);
    expect((out.snapshot as { days: unknown[] }).days).toEqual([earlier]);
  });

  test("appears in the daily digest email", async () => {
    const ctx = context();
    const out = await runDailyReadoutDispatch(
      { runQuery: async () => null, runMutation: async () => { throw Error("Unexpected write"); } },
      { date: ctx.date, dryRun: true },
      { ...ctx, specs: [spec] },
    );
    expect(out.html).toContain("Held by the cap (3)");
    expect(out.html).toContain("US drops &#39;mother of bombs&#39; on Iran");
  });
});
