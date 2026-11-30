import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import {
  INITIAL_SIGNUP_ALERT_STATE,
  SIGNUP_COLLAPSE,
  evaluateSignupWindow,
  runSignupCheck,
  signupWindowBounds,
  stepSignupAlert,
  type SignupAlertState,
} from "../signupHealth";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const modules = import.meta.glob("../**/*.ts");

// ---------------------------------------------------------------------------
// Replay harness: an hourly signup series fed through the same window maths
// and state machine the cron runs, one tick per hour.
// ---------------------------------------------------------------------------

type Rate = (hourStart: number) => number;

/** Integer counts per hour whose running total tracks the rate's running total. */
function deterministicSeries(start: number, hours: number, rate: Rate): Map<number, number> {
  const series = new Map<number, number>();
  let expected = 0;
  let emitted = 0;
  for (let i = 0; i < hours; i++) {
    const h = start + i * HOUR;
    expected += rate(h);
    const n = Math.floor(expected + 1e-9) - emitted;
    emitted += n;
    series.set(h, n);
  }
  return series;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Poisson counts per hour, seeded, so a noisy replay is still reproducible. */
function poissonSeries(start: number, hours: number, rate: Rate, seed: number): Map<number, number> {
  const rand = mulberry32(seed);
  const series = new Map<number, number>();
  for (let i = 0; i < hours; i++) {
    const h = start + i * HOUR;
    const limit = Math.exp(-rate(h));
    let k = 0;
    let p = rand();
    while (p > limit) {
      k++;
      p *= rand();
    }
    series.set(h, k);
  }
  return series;
}

function windowSum(series: Map<number, number>, start: number, end: number): number {
  let sum = 0;
  for (let h = start; h < end; h += HOUR) sum += series.get(h) ?? 0;
  return sum;
}

type ReplayEvent = { at: number; kind: "alert" | "recovery"; current: number; baseline: number };

function replay(series: Map<number, number>, firstTick: number, lastTick: number): ReplayEvent[] {
  let state: SignupAlertState = { ...INITIAL_SIGNUP_ALERT_STATE };
  const events: ReplayEvent[] = [];
  // The cron fires a few minutes past the hour; the window is cut at the hour.
  for (let tick = firstTick; tick <= lastTick; tick += HOUR) {
    const now = tick + 3 * 60 * 1000;
    const bounds = signupWindowBounds(now);
    const current = windowSum(series, bounds.current.start, bounds.current.end);
    const baselineCounts = bounds.baseline.map((w) => windowSum(series, w.start, w.end));
    const step = runSignupCheck(state, current, baselineCounts, now);
    if (step.notify) {
      events.push({ at: tick, kind: step.notify, current, baseline: step.evaluation.baseline });
    }
    state = step.next;
  }
  return events;
}

// The 2026-11 incident: #10493 merged 11-11 19:27 UTC, #10695 fixed it 11-14
// 03:33 UTC. Sign-ups ran ~4/h before and after, ~0.8/h in between.
const SERIES_START = Date.UTC(2026, 9, 25, 0, 0);
const DROP_START = Date.UTC(2026, 10, 11, 20, 0);
const DROP_END = Date.UTC(2026, 10, 14, 3, 0);
const REPLAY_FIRST_TICK = Date.UTC(2026, 10, 2, 0, 0);
const REPLAY_LAST_TICK = Date.UTC(2026, 10, 21, 0, 0);
const SERIES_HOURS = (REPLAY_LAST_TICK - SERIES_START) / HOUR + 1;

const inDrop = (h: number) => h >= DROP_START && h < DROP_END;
const isWeekend = (h: number) => {
  const day = new Date(h).getUTCDay();
  return day === 0 || day === 6;
};
// Mean new accounts per UTC hour of day in production, 2026-09-27 to 11-30
// (hourly counts only). Normalized below to average 1.0.
const HOUR_OF_DAY = [
  4.0, 3.8, 4.0, 4.0, 3.9, 4.6, 4.9, 5.0, 5.3, 5.6, 5.3, 5.5,
  6.2, 6.3, 6.0, 6.4, 6.3, 6.0, 5.4, 5.7, 4.8, 5.6, 4.2, 4.6,
];
const HOUR_OF_DAY_MEAN = HOUR_OF_DAY.reduce((a, b) => a + b, 0) / HOUR_OF_DAY.length;
const diurnal = (h: number) => HOUR_OF_DAY[new Date(h).getUTCHours()] / HOUR_OF_DAY_MEAN;

const incidentRate: Rate = (h) => (inDrop(h) ? 0.8 : 4);
const noisyIncidentRate: Rate = (h) => (inDrop(h) ? 0.8 : 4) * diurnal(h) * (isWeekend(h) ? 0.6 : 1);
const normalWeekRate: Rate = (h) => 4 * diurnal(h) * (isWeekend(h) ? 0.6 : 1);

function assertIncidentShape(events: ReplayEvent[], maxDetectHours: number, maxRecoverHours: number): void {
  const alerts = events.filter((e) => e.kind === "alert");
  const recoveries = events.filter((e) => e.kind === "recovery");
  expect(alerts.length).toBeGreaterThan(0);
  // Nothing before the drop, and the first alert inside the detection bound.
  expect(alerts[0].at).toBeGreaterThan(DROP_START);
  expect(alerts[0].at - DROP_START).toBeLessThanOrEqual(maxDetectHours * HOUR);
  // At most one alert per 12h.
  for (let i = 1; i < alerts.length; i++) {
    expect(alerts[i].at - alerts[i - 1].at).toBeGreaterThanOrEqual(SIGNUP_COLLAPSE.REALERT_MS);
  }
  // Every alert is during the drop or the hours its window still overlaps.
  for (const a of alerts) {
    expect(a.at).toBeLessThan(DROP_END + SIGNUP_COLLAPSE.WINDOW_HOURS * HOUR);
  }
  // Exactly one recovery, after the fix, and no alert after it.
  expect(recoveries).toHaveLength(1);
  expect(recoveries[0].at).toBeGreaterThan(DROP_END);
  expect(recoveries[0].at - DROP_END).toBeLessThanOrEqual(maxRecoverHours * HOUR);
  expect(alerts.every((a) => a.at < recoveries[0].at)).toBe(true);
}

describe("signup collapse replay", () => {
  test("the 11-11 to 11-14 incident trips within 6h, re-alerts every 12h, recovers once", () => {
    const series = deterministicSeries(SERIES_START, SERIES_HOURS, incidentRate);
    const events = replay(series, REPLAY_FIRST_TICK, REPLAY_LAST_TICK);
    assertIncidentShape(events, 6, 6);
    const alerts = events.filter((e) => e.kind === "alert");
    expect(alerts.map((a) => new Date(a.at).toISOString())).toEqual([
      "2026-11-12T02:00:00.000Z",
      "2026-11-12T14:00:00.000Z",
      "2026-11-13T02:00:00.000Z",
      "2026-11-13T14:00:00.000Z",
      "2026-11-14T02:00:00.000Z",
    ]);
  });

  test("the incident on the production hour-of-day curve with 60% weekends trips within 6h", () => {
    const series = deterministicSeries(SERIES_START, SERIES_HOURS, noisyIncidentRate);
    assertIncidentShape(replay(series, REPLAY_FIRST_TICK, REPLAY_LAST_TICK), 6, 12);
  });

  test("with Poisson noise the incident trips within 6h on most seeds and always within 24h", () => {
    // ~4 sign-ups per window while collapsed, ~13 per normal overnight window:
    // at those counts a 30% line is crossed late on some seeds. These bounds
    // pin the measured spread (400 seeds: 72% within 6h, p90 10h, max 22h;
    // these 50 seeds: 58% within 6h, max 16h).
    const SEEDS = 50;
    let within6h = 0;
    let midDropRecoveries = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const series = poissonSeries(SERIES_START, SERIES_HOURS, noisyIncidentRate, seed);
      // Noise alone can raise a false alarm in the week before the drop; the
      // normal-week test pins that rate, so judge the drop only.
      const events = replay(series, REPLAY_FIRST_TICK, REPLAY_LAST_TICK).filter((e) => e.at > DROP_START);
      const alerts = events.filter((e) => e.kind === "alert");
      expect(alerts.length).toBeGreaterThan(0);
      const latency = alerts[0].at - DROP_START;
      expect(latency).toBeLessThanOrEqual(24 * HOUR);
      if (latency <= 6 * HOUR) within6h++;
      for (let i = 1; i < alerts.length; i++) {
        expect(alerts[i].at - alerts[i - 1].at).toBeGreaterThanOrEqual(SIGNUP_COLLAPSE.REALERT_MS);
      }
      const recoveries = events.filter((e) => e.kind === "recovery");
      if (recoveries.some((r) => r.at < DROP_END)) midDropRecoveries++;
      // The episode open at the fix ends in a recovery within 24h (400 seeds:
      // p50 8h, p90 14h). A false mid-drop recovery (7 of 400) makes the rest
      // of the drop a silent episode, which ends with no email by design.
      const firstAfterFix = recoveries.find((r) => r.at > DROP_END);
      if (firstAfterFix) {
        expect(firstAfterFix.at - DROP_END).toBeLessThanOrEqual(24 * HOUR);
      } else {
        expect(recoveries.some((r) => r.at < DROP_END)).toBe(true);
      }
    }
    expect(within6h / SEEDS).toBeGreaterThanOrEqual(0.5); // 29 of these 50
    expect(midDropRecoveries).toBeLessThanOrEqual(5);
  });

  test("a normal week on the production hour-of-day curve with 60% weekends never alerts", () => {
    const series = deterministicSeries(SERIES_START, SERIES_HOURS, normalWeekRate);
    expect(replay(series, REPLAY_FIRST_TICK, REPLAY_LAST_TICK)).toEqual([]);
  });

  test("with Poisson noise, normal weeks rarely alert, and each false alarm ends in a recovery", () => {
    // ~20 sign-ups per 6h window carry Poisson noise, so a 30% line cannot be
    // free of false alarms on 60% weekends. 400 seeds raised one in 16% of
    // 19-day runs (about one per 120 days); these 50 seeds, 18%. The
    // production replay (2026-10-05 to 11-30) raised none: real weekends there
    // are not 60% of weekdays.
    const SEEDS = 50;
    let runsWithAlarm = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const series = poissonSeries(SERIES_START, SERIES_HOURS, normalWeekRate, 1000 + seed);
      const events = replay(series, REPLAY_FIRST_TICK, REPLAY_LAST_TICK);
      if (events.length === 0) continue;
      runsWithAlarm++;
      expect(events[0].kind).toBe("alert");
      expect(events[events.length - 1].kind).toBe("recovery");
      // Never two recoveries in a row: each one closes an announced episode.
      for (let i = 1; i < events.length; i++) {
        if (events[i].kind === "recovery") expect(events[i - 1].kind).toBe("alert");
      }
    }
    expect(runsWithAlarm / SEEDS).toBeLessThanOrEqual(0.25);
  });

  test("a second collapse one week after the first still alerts within 6h", () => {
    // Last week's same window is the first collapse; it must not become the
    // baseline, or the second one reads as insufficient or normal.
    const secondStart = DROP_START + 7 * DAY;
    const secondEnd = secondStart + 12 * HOUR;
    const series = deterministicSeries(SERIES_START, SERIES_HOURS, (h) =>
      inDrop(h) || (h >= secondStart && h < secondEnd) ? 0.8 : 4);
    const second = replay(series, REPLAY_FIRST_TICK, REPLAY_LAST_TICK).filter((e) => e.at > secondStart);
    expect(second[0]?.kind).toBe("alert");
    expect(second[0]!.at - secondStart).toBeLessThanOrEqual(6 * HOUR);
    expect(second.filter((e) => e.kind === "recovery")).toHaveLength(1);
  });

  test("a collapse that lasts 10 days keeps re-alerting every 12h and recovers once", () => {
    // Once collapsed days are most of the 7-day history the baseline itself
    // collapses; the episode keeps the baseline it opened with.
    const longEnd = DROP_START + 10 * DAY;
    const last = longEnd + 2 * DAY;
    const series = deterministicSeries(SERIES_START, (last - SERIES_START) / HOUR + 1, (h) =>
      h >= DROP_START && h < longEnd ? 0.8 : 4);
    const events = replay(series, REPLAY_FIRST_TICK, last);
    const alerts = events.filter((e) => e.kind === "alert");
    expect(alerts[0].at - DROP_START).toBeLessThanOrEqual(6 * HOUR);
    for (let i = 1; i < alerts.length; i++) {
      expect(alerts[i].at - alerts[i - 1].at).toBe(SIGNUP_COLLAPSE.REALERT_MS);
    }
    expect(alerts[alerts.length - 1].at).toBeGreaterThan(longEnd - SIGNUP_COLLAPSE.REALERT_MS);
    const recoveries = events.filter((e) => e.kind === "recovery");
    expect(recoveries).toHaveLength(1);
    expect(recoveries[0].at).toBeGreaterThan(longEnd);
    expect(recoveries[0].at - longEnd).toBeLessThanOrEqual(SIGNUP_COLLAPSE.WINDOW_HOURS * HOUR);
  });

  test("quiet history below the baseline floor never alerts, even at zero", () => {
    const series = deterministicSeries(SERIES_START, SERIES_HOURS, (h) => (h >= DROP_START ? 0 : 1.2));
    expect(replay(series, REPLAY_FIRST_TICK, REPLAY_LAST_TICK)).toEqual([]);
  });
});

describe("signup alert state machine", () => {
  const collapsed = evaluateSignupWindow(2, [24, 24, 24, 24, 24, 24, 24]);
  const clear = evaluateSignupWindow(24, [24, 24, 24, 24, 24, 24, 24]);
  const between = evaluateSignupWindow(10, [24, 24, 24, 24, 24, 24, 24]);
  const T0 = Date.UTC(2026, 10, 12, 2, 3);

  test("thresholds classify the window", () => {
    expect(collapsed.status).toBe("collapsed");
    expect(clear.status).toBe("clear");
    expect(between.status).toBe("between");
    expect(evaluateSignupWindow(0, [7, 7, 7, 7, 7, 7, 7]).status).toBe("insufficient");
    expect(evaluateSignupWindow(0, [8, 8, 8, 8, 8, 8, 8]).status).toBe("collapsed");
  });

  /** Runs ticks one hour apart; `clear` expands to CLEAR_TICKS clear ticks. */
  function runTicks(plan: Array<"collapsed" | "clear" | "between" | { at: number; ev: "collapsed" }>) {
    let state = { ...INITIAL_SIGNUP_ALERT_STATE };
    let at = T0;
    const notices: string[] = [];
    const tick = (ev: typeof collapsed, when: number) => {
      const step = stepSignupAlert(state, ev, when);
      if (step.notify) notices.push(`${step.notify}@${(when - T0) / HOUR}`);
      state = step.next;
    };
    for (const p of plan) {
      if (typeof p === "object") {
        at = p.at;
        tick(collapsed, at);
      } else if (p === "clear") {
        for (let i = 0; i < SIGNUP_COLLAPSE.CLEAR_TICKS; i++) tick(clear, (at += HOUR));
      } else {
        tick(p === "collapsed" ? collapsed : between, (at += HOUR));
      }
    }
    return { notices, state };
  }

  test("a re-collapse within 12h of the last alert is silent, and its clearing sends no recovery", () => {
    const { notices } = runTicks([
      { at: T0, ev: "collapsed" }, // alert
      "clear", // recovery
      "collapsed", // within 12h: silent
      "clear", // silent episode: no recovery
      { at: T0 + 13 * HOUR, ev: "collapsed" }, // 12h passed: alert
    ]);
    expect(notices).toEqual([
      "alert@0",
      `recovery@${SIGNUP_COLLAPSE.CLEAR_TICKS}`,
      "alert@13",
    ]);
  });

  test("a silent re-collapse that lasts past 12h is announced at the 12h mark", () => {
    const { notices } = runTicks([
      { at: T0, ev: "collapsed" },
      "clear",
      "collapsed",
      { at: T0 + 12 * HOUR, ev: "collapsed" },
      "clear",
    ]);
    expect(notices).toEqual([
      "alert@0",
      `recovery@${SIGNUP_COLLAPSE.CLEAR_TICKS}`,
      "alert@12",
      `recovery@${12 + SIGNUP_COLLAPSE.CLEAR_TICKS}`,
    ]);
  });

  test("repeated checks inside one hourly window count as one clear tick", () => {
    let state = stepSignupAlert({ ...INITIAL_SIGNUP_ALERT_STATE }, collapsed, T0).next;
    // Many runs in the same hour (a manual run, a retried cron) never recover.
    for (let i = 1; i <= SIGNUP_COLLAPSE.CLEAR_TICKS + 2; i++) {
      const step = stepSignupAlert(state, clear, T0 + HOUR + i * 60 * 1000);
      expect(step.notify).toBeNull();
      state = step.next;
    }
    expect(state.clearTicks).toBe(1);
    let last: ReturnType<typeof stepSignupAlert> | undefined;
    for (let h = 2; h <= SIGNUP_COLLAPSE.CLEAR_TICKS; h++) {
      last = stepSignupAlert(state, clear, T0 + h * HOUR);
      state = last.next;
    }
    expect(last?.notify).toBe("recovery");
  });

  test("a missed hourly run restarts the clear streak", () => {
    let state = stepSignupAlert({ ...INITIAL_SIGNUP_ALERT_STATE }, collapsed, T0).next;
    // Clear at +1h and +2h, no run at +3h, clear at +4h: only two consecutive
    // hours were seen, so the episode stays open.
    for (const h of [1, 2, 4]) {
      const step = stepSignupAlert(state, clear, T0 + h * HOUR);
      expect(step.notify).toBeNull();
      state = step.next;
    }
    expect(state.active).toBe(true);
    expect(state.clearTicks).toBe(1);
    // Two more consecutive clear hours complete a new streak.
    state = stepSignupAlert(state, clear, T0 + 5 * HOUR).next;
    const last = stepSignupAlert(state, clear, T0 + 6 * HOUR);
    expect(last.notify).toBe("recovery");
  });

  test("a clear streak broken by a tick between the thresholds does not end an episode", () => {
    let state = stepSignupAlert({ ...INITIAL_SIGNUP_ALERT_STATE }, collapsed, T0).next;
    let at = T0;
    for (let i = 0; i < SIGNUP_COLLAPSE.CLEAR_TICKS - 1; i++) {
      const step = stepSignupAlert(state, clear, (at += HOUR));
      expect(step.notify).toBeNull();
      state = step.next;
    }
    state = stepSignupAlert(state, between, (at += HOUR)).next;
    for (let i = 0; i < SIGNUP_COLLAPSE.CLEAR_TICKS - 1; i++) {
      const step = stepSignupAlert(state, clear, (at += HOUR));
      expect(step.notify).toBeNull();
      state = step.next;
    }
    expect(state.active).toBe(true);
    const last = stepSignupAlert(state, clear, (at += HOUR));
    expect(last.notify).toBe("recovery");
    expect(last.next.active).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The cron action against a real users table and a stubbed Resend.
// ---------------------------------------------------------------------------

describe("checkSignupCollapse", () => {
  const NOW = Date.UTC(2026, 10, 12, 2, 4);
  let userSeq = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubEnv("RESEND_API_KEY", "synthetic-resend");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  async function seedUsers(t: ReturnType<typeof convexTest>, windowEnd: number, perBaselineWindow: number, current: number) {
    await t.run(async (ctx) => {
      const insert = async (at: number) => {
        userSeq++;
        await ctx.db.insert("users", { userId: `user_synthetic_${userSeq}`, firstSeenAt: at, lastSeenAt: at });
      };
      for (let d = 1; d <= SIGNUP_COLLAPSE.BASELINE_DAYS; d++) {
        for (let i = 0; i < perBaselineWindow; i++) (await insert(windowEnd - d * DAY - (i + 1) * 10 * 60 * 1000));
      }
      for (let i = 0; i < current; i++) await insert(windowEnd - (i + 1) * 10 * 60 * 1000);
      // Rows just outside every window must not count.
      await insert(windowEnd);
      await insert(windowEnd - SIGNUP_COLLAPSE.WINDOW_HOURS * HOUR - 1);
    });
  }

  type Sent = { to: string[]; subject: string; html: string; key: string | null; raw: string };
  function stubResend(status = 200) {
    const bodies: Sent[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://api.resend.com/emails");
      if (status !== 200) return new Response("down", { status });
      const raw = String(init.body);
      const key = new Headers(init.headers).get("Idempotency-Key");
      bodies.push({ ...JSON.parse(raw), key, raw });
      return Response.json({ id: "synthetic-email" });
    }));
    return bodies;
  }

  /** Resend accepted the email, but the response never arrived (a timeout). */
  function stubResendAcceptedThenTimeout() {
    const accepted: Sent[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const raw = String(init.body);
      accepted.push({ ...JSON.parse(raw), key: new Headers(init.headers).get("Idempotency-Key"), raw });
      throw new DOMException("The operation timed out.", "TimeoutError");
    }));
    return accepted;
  }

  async function insertReturningUsers(t: ReturnType<typeof convexTest>, before: number, n: number) {
    await t.run(async (ctx) => {
      for (let i = 0; i < n; i++) {
        const at = before - (i + 1) * 60 * 1000;
        await ctx.db.insert("users", { userId: `user_return_${before}_${i}`, firstSeenAt: at, lastSeenAt: at });
      }
    });
  }

  const windowEnd = Date.UTC(2026, 10, 12, 2, 0);

  test("emails the owner once per episode and a recovery when it clears", async () => {
    const t = convexTest(schema, modules);
    await seedUsers(t, windowEnd, 24, 2);
    const bodies = stubResend();

    expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({
      status: "collapsed",
      current: 2,
      baseline: 24,
      notified: "alert",
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0].to).toEqual(["elie@worldmonitor.app"]);
    expect(bodies[0].subject).toContain("Sign-ups collapsed");
    expect(bodies[0].html).toMatch(/^<!DOCTYPE html>/);
    expect(bodies[0].html).toContain("2 new accounts");

    // An hour later, still collapsed and inside 12h: no second email.
    vi.setSystemTime(NOW + HOUR);
    expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({ notified: null });
    expect(bodies).toHaveLength(1);

    // Sign-ups return: CLEAR_TICKS hourly clear checks end the episode with
    // one recovery. The 40 returning rows stay inside every window checked.
    await insertReturningUsers(t, windowEnd + 2 * HOUR, 40);
    for (let i = 0; i < SIGNUP_COLLAPSE.CLEAR_TICKS; i++) {
      vi.setSystemTime(NOW + (2 + i) * HOUR);
      const last = i === SIGNUP_COLLAPSE.CLEAR_TICKS - 1;
      expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({
        status: "clear",
        notified: last ? "recovery" : null,
      });
    }
    expect(bodies).toHaveLength(2);
    expect(bodies[1].subject).toContain("Sign-ups recovered");
    vi.setSystemTime(NOW + (2 + SIGNUP_COLLAPSE.CLEAR_TICKS) * HOUR);
    expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({ notified: null });
    expect(bodies).toHaveLength(2);
    // Every email carries its own idempotency key.
    expect(bodies.every((b) => typeof b.key === "string" && b.key.length > 0)).toBe(true);
    expect(new Set(bodies.map((b) => b.key)).size).toBe(bodies.length);
  });

  test("repeated runs in the same hour do not count as separate clear checks", async () => {
    const t = convexTest(schema, modules);
    await seedUsers(t, windowEnd, 24, 2);
    const bodies = stubResend();
    expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({ notified: "alert" });
    await insertReturningUsers(t, windowEnd + HOUR, 40);
    vi.setSystemTime(NOW + HOUR);
    for (let i = 0; i < SIGNUP_COLLAPSE.CLEAR_TICKS + 2; i++) {
      vi.setSystemTime(NOW + HOUR + i * 60 * 1000);
      expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({ status: "clear", notified: null });
    }
    expect(bodies).toHaveLength(1);
  });

  test("a send that timed out after Resend accepted it is retried with the same key and body", async () => {
    const t = convexTest(schema, modules);
    await seedUsers(t, windowEnd, 24, 1);
    const accepted = stubResendAcceptedThenTimeout();
    await expect(t.action(internal.signupHealth.checkSignupCollapse, {})).rejects.toThrow("Resend failed");
    expect(accepted).toHaveLength(1);

    // The next hourly run (new counts, new window) replays the same request,
    // so Resend's idempotency window drops it instead of mailing twice.
    await insertReturningUsers(t, windowEnd + HOUR, 1);
    vi.setSystemTime(NOW + HOUR);
    const bodies = stubResend();
    expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({ notified: "alert" });
    expect(bodies).toHaveLength(1);
    expect(bodies[0].key).toBe(accepted[0].key);
    expect(bodies[0].raw).toBe(accepted[0].raw);

    // A re-alert 12h later is a new email with a new key.
    vi.setSystemTime(NOW + 13 * HOUR);
    await seedUsers(t, windowEnd + 13 * HOUR, 24, 1);
    expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({ notified: "alert" });
    expect(bodies).toHaveLength(2);
    expect(bodies[1].key).not.toBe(bodies[0].key);
  });

  test("an alert that only gets through 11h late waits 12h from delivery, not from the claim", async () => {
    const t = convexTest(schema, modules);
    // Four sign-ups an hour for a week, then none: every run below is a collapse
    // against a baseline of 24.
    await t.run(async (ctx) => {
      for (let at = windowEnd - 8 * DAY; at < windowEnd - SIGNUP_COLLAPSE.WINDOW_HOURS * HOUR; at += 15 * 60 * 1000) {
        userSeq++;
        await ctx.db.insert("users", { userId: `user_synthetic_${userSeq}`, firstSeenAt: at, lastSeenAt: at });
      }
    });
    stubResend(500);
    for (let h = 0; h <= 10; h++) {
      vi.setSystemTime(NOW + h * HOUR);
      await expect(t.action(internal.signupHealth.checkSignupCollapse, {})).rejects.toThrow("Resend failed");
    }
    const bodies = stubResend();
    vi.setSystemTime(NOW + 11 * HOUR);
    expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({ status: "collapsed", notified: "alert" });
    const row = await t.run((ctx) => ctx.db.query("signupAlertState").unique());
    expect(row?.lastAlertAt).toBe(NOW + 11 * HOUR);
    for (let h = 12; h < 23; h++) {
      vi.setSystemTime(NOW + h * HOUR);
      expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({ status: "collapsed", notified: null });
    }
    vi.setSystemTime(NOW + 23 * HOUR);
    expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({ status: "collapsed", notified: "alert" });
    expect(bodies).toHaveLength(2);
  });

  test("a failed send records nothing, so the next tick retries", async () => {
    const t = convexTest(schema, modules);
    await seedUsers(t, windowEnd, 24, 1);
    stubResend(500);
    await expect(t.action(internal.signupHealth.checkSignupCollapse, {})).rejects.toThrow("Resend failed");
    // Only the pending email is stored; the episode has not started.
    const [state] = await t.run((ctx) => ctx.db.query("signupAlertState").collect());
    expect(state?.active).toBe(false);
    expect(state?.lastAlertAt).toBeUndefined();
    expect(state?.pendingNotice?.kind).toBe("alert");

    const bodies = stubResend();
    vi.setSystemTime(NOW + 60 * 1000);
    expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({ notified: "alert" });
    expect(bodies).toHaveLength(1);
  });

  test("a suppressed owner address records nothing, so the alert is retried once it is lifted", async () => {
    const t = convexTest(schema, modules);
    await seedUsers(t, windowEnd, 24, 1);
    await t.run((ctx) => ctx.db.insert("emailSuppressions", {
      normalizedEmail: "elie@worldmonitor.app",
      reason: "bounce",
      suppressedAt: NOW - DAY,
    }));
    const bodies = stubResend();
    expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({ notified: null });
    expect(bodies).toEqual([]);
    const [state] = await t.run((ctx) => ctx.db.query("signupAlertState").collect());
    expect(state?.active).toBe(false);
    expect(state?.lastAlertAt).toBeUndefined();
  });

  // Every write to signupAlertState goes through claimSignupCheck or
  // confirmSignupNotice. Each path that sends nothing must leave a pending
  // email, and the episode it is waiting on, exactly as they were.

  async function rowOf(t: ReturnType<typeof convexTest>) {
    return t.run((ctx) => ctx.db.query("signupAlertState").unique());
  }
  const episodeOf = (row: Awaited<ReturnType<typeof rowOf>>) => {
    if (!row) return null;
    const { _id, _creationTime, lastCheckedAt, lastCurrent, lastBaseline, ...rest } = row;
    return rest;
  };

  test("two overlapping claims return the same email and key", async () => {
    const t = convexTest(schema, modules);
    await seedUsers(t, windowEnd, 24, 1);
    const first = await t.mutation(internal.signupHealth.claimSignupCheck, { now: NOW });
    const second = await t.mutation(internal.signupHealth.claimSignupCheck, { now: NOW + 60 * 1000 });
    expect(first.notice?.kind).toBe("alert");
    expect(second.notice).toEqual(first.notice);
  });

  test("claim, nothing to send while an alert is pending: notice and episode untouched", async () => {
    const t = convexTest(schema, modules);
    await seedUsers(t, windowEnd, 24, 1);
    await t.mutation(internal.signupHealth.claimSignupCheck, { now: NOW });
    const before = await rowOf(t);
    await insertReturningUsers(t, windowEnd + HOUR, 40);
    const later = await t.mutation(internal.signupHealth.claimSignupCheck, { now: NOW + HOUR });
    expect(later).toMatchObject({ status: "clear", notice: null });
    expect(episodeOf(await rowOf(t))).toEqual(episodeOf(before));
  });

  test("claim, wants an alert while a recovery is pending: notice and episode untouched", async () => {
    const t = convexTest(schema, modules);
    await seedUsers(t, windowEnd, 24, 1);
    const nextState = { ...INITIAL_SIGNUP_ALERT_STATE, lastAlertAt: NOW - 20 * HOUR, lastRecoveryAt: NOW };
    await t.run((ctx) => ctx.db.insert("signupAlertState", {
      key: "global",
      ...INITIAL_SIGNUP_ALERT_STATE,
      active: true,
      alertedThisEpisode: true,
      lastAlertAt: NOW - 20 * HOUR,
      clearTicks: 2,
      lastCheckedAt: NOW - HOUR,
      lastCurrent: 30,
      lastBaseline: 24,
      pendingNotice: { kind: "recovery", idempotencyKey: "pending-recovery", subject: "s", html: "h", createdAt: NOW - HOUR, nextState },
    }));
    const before = await rowOf(t);
    const claim = await t.mutation(internal.signupHealth.claimSignupCheck, { now: NOW });
    expect(claim).toMatchObject({ status: "collapsed", notice: null });
    expect(episodeOf(await rowOf(t))).toEqual(episodeOf(before));
  });

  test("claim, an alert over an existing row: writes only the notice and the last-check fields", async () => {
    const t = convexTest(schema, modules);
    await seedUsers(t, windowEnd, 24, 1);
    await t.run((ctx) => ctx.db.insert("signupAlertState", {
      key: "global",
      ...INITIAL_SIGNUP_ALERT_STATE,
      lastCheckedAt: NOW - HOUR,
      lastCurrent: 20,
      lastBaseline: 24,
    }));
    const before = await rowOf(t);
    const { notice } = await t.mutation(internal.signupHealth.claimSignupCheck, { now: NOW });
    expect(notice?.kind).toBe("alert");
    const after = await rowOf(t);
    expect(after?.pendingNotice).toEqual(notice);
    const { pendingNotice: _, ...episodeAfter } = episodeOf(after)!;
    expect(episodeAfter).toEqual(episodeOf(before));
  });

  test("confirm, a different key: nothing changes", async () => {
    const t = convexTest(schema, modules);
    await seedUsers(t, windowEnd, 24, 1);
    await t.mutation(internal.signupHealth.claimSignupCheck, { now: NOW });
    const before = await rowOf(t);
    expect(await t.mutation(internal.signupHealth.confirmSignupNotice, { idempotencyKey: "someone-else", now: NOW + 5 * 60 * 1000 }))
      .toEqual({ applied: false });
    expect(await rowOf(t)).toEqual(before);
  });

  test("confirm, the pending key: applies its state, clears it, keeps the last-check fields", async () => {
    const t = convexTest(schema, modules);
    await seedUsers(t, windowEnd, 24, 1);
    const { notice } = await t.mutation(internal.signupHealth.claimSignupCheck, { now: NOW });
    const before = await rowOf(t);
    expect(await t.mutation(internal.signupHealth.confirmSignupNotice, { idempotencyKey: notice!.idempotencyKey, now: NOW + 5 * 60 * 1000 }))
      .toEqual({ applied: true });
    const after = await rowOf(t);
    expect(after?.pendingNotice).toBeUndefined();
    // The alert is stamped with the confirm time, not the claim time.
    expect(after).toMatchObject({
      ...notice!.nextState,
      lastAlertAt: NOW + 5 * 60 * 1000,
      lastCheckedAt: before?.lastCheckedAt,
      lastCurrent: before?.lastCurrent,
    });
    // A repeated confirm of the same key is a no-op.
    expect(await t.mutation(internal.signupHealth.confirmSignupNotice, { idempotencyKey: notice!.idempotencyKey, now: NOW + 5 * 60 * 1000 }))
      .toEqual({ applied: false });
  });

  test("a run that sends nothing keeps another run's pending email and its key", async () => {
    const t = convexTest(schema, modules);
    await seedUsers(t, windowEnd, 24, 1);
    // Run A claims an alert; Resend accepts it but the response times out.
    const accepted = stubResendAcceptedThenTimeout();
    await expect(t.action(internal.signupHealth.checkSignupCollapse, {})).rejects.toThrow("Resend failed");
    const before = await t.run((ctx) => ctx.db.query("signupAlertState").unique());
    // Run B, an hour later, sees a normal window and has nothing to send.
    await insertReturningUsers(t, windowEnd + HOUR, 40);
    vi.setSystemTime(NOW + HOUR);
    const bodies = stubResend();
    expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({ notified: null });
    const after = await t.run((ctx) => ctx.db.query("signupAlertState").unique());
    expect(after?.pendingNotice).toEqual(before?.pendingNotice);
    expect(after?.active).toBe(before?.active);
    expect(after?.lastAlertAt).toBe(before?.lastAlertAt);
    // Run C, an hour after B, collapses again and replays A's email under A's key.
    await t.run(async (ctx) => {
      for (const u of await ctx.db.query("users").collect()) {
        if (u.userId.startsWith("user_return_")) await ctx.db.delete(u._id);
      }
    });
    vi.setSystemTime(NOW + 2 * HOUR);
    expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({ notified: "alert" });
    expect(bodies).toHaveLength(1);
    expect(bodies[0].key).toBe(accepted[0].key);
  });

  test("a quiet baseline below the floor sends nothing", async () => {
    const t = convexTest(schema, modules);
    await seedUsers(t, windowEnd, 5, 0);
    const bodies = stubResend();
    expect(await t.action(internal.signupHealth.checkSignupCollapse, {})).toMatchObject({
      status: "insufficient",
      notified: null,
    });
    expect(bodies).toEqual([]);
  });
});
