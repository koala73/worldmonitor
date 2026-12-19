// Model test: the X Post budget ledger (real RESERVE/SETTLE Lua via fengari)
// under lost Redis replies and a source-slot deadline. A lost reply means the
// script ran but the caller never saw the answer, so the module retries once.
import { assert, choice, host, knownBug, test, type Choice } from "@anomaly/tear/mbt";
import { makeLuaRedis, type LuaRedis } from "./_lua-redis";
// @ts-expect-error CommonJS module without types
import budgetModule from "../../scripts/lib/x-post-budget.cjs";

const { createXPostBudget, RESERVE_LUA } = budgetModule as { createXPostBudget: (o: Record<string, unknown>) => any; RESERVE_LUA: string };

const START = Date.parse("2026-09-02T12:00:00.000Z");
const DEADLINE = START + 4_000;   // the source slot ends four seconds in
const DAILY = 50;

type Act =
  | { op: "reserve"; posts: number; lose: "none" | "first"; slowRetry: boolean }
  | { op: "settle"; index: number; actual: number; lose: boolean }
  | { op: "ack" }
  | { op: "tick" };

interface App { redis: LuaRedis; budget: any; open: any[]; acks: any[]; loseNext: number; advanceOnLoss: number; n: number; slot: number; lostAdmitted: boolean }

const app = host<App, Act, unknown, { open: number; acks: number; nowMs: number }>({
  open: () => {
    const redis = makeLuaRedis(START);
    const a = { redis, open: [], acks: [], loseNext: 0, advanceOnLoss: 0, n: 0, slot: 0, lostAdmitted: false } as unknown as App;
    a.budget = createXPostBudget({
      dailyLimit: DAILY,
      monthlyLimit: 10_000,
      now: () => redis.clock.nowMs,
      idFactory: () => `r${++a.n}`,
      evalCommand: async (script: string, keys: string[], args: string[]) => {
        const reply = redis.eval(script, keys, args);
        if (a.loseNext > 0) {
          a.loseNext -= 1;
          // Whether the reply that never arrived was an admission (RESERVE answers {1, ...}).
          a.lostAdmitted = Array.isArray(reply) && Number(reply[0]) === 1 && script === RESERVE_LUA;
          redis.clock.nowMs += a.advanceOnLoss;   // the lost reply took this long to time out
          throw new Error("reply lost");
        }
        return reply;
      },
    });
    return a;
  },
  act: async (a, act) => {
    const dayKey = () => [...a.redis.store.keys()].find((k) => k.includes(":day:"));
    if (act.op === "reserve") {
      a.loseNext = act.lose === "first" ? 1 : 0;
      a.advanceOnLoss = act.slowRetry ? 1_500 : 0;
      a.lostAdmitted = false;
      const startedBeforeDeadline = a.redis.clock.nowMs < DEADLINE;
      a.slot += 1;
      // The curated List read's shape (x-news-accounts.cjs): one coverage unit per slot.
      const res = await a.budget.reserve({
        requestedPosts: act.posts,
        consumer: "curated-feed",
        operation: "list-feed",
        coverageTotal: 96 * 5 + 25,
        coverageId: `list-slot:${a.slot}`,
        coverageUnitPosts: act.posts,
        receiptScope: "list:1",
        deadlineMs: DEADLINE,
      });
      a.loseNext = 0;
      if (res.allowed) a.open.push(res.reservation);
      const k = dayKey();
      // #12702's shape: an admission whose reply was lost, retried only after the slot ended.
      const lostAdmissionRetriedLate = a.lostAdmitted && startedBeforeDeadline && a.redis.clock.nowMs >= DEADLINE;
      return { allowed: res.allowed, reason: res.reason ?? null, posts: act.posts, lostAdmissionRetriedLate, dayUsed: Number(k ? a.redis.store.get(k) : 0),
        inflight: [...a.redis.store.keys()].some((x) => x.includes("receipt-inflight")) };
    }
    if (act.op === "settle") {
      const r = a.open.splice(act.index, 1)[0];
      if (!r) return null;
      const actual = Math.min(act.actual, r.reservedPosts);
      a.loseNext = act.lose ? 1 : 0;
      a.advanceOnLoss = 0;
      const res = await a.budget.settle(r, actual, { version: 1, posts: actual });
      a.loseNext = 0;
      if (res.receiptAck) a.acks.push(res.receiptAck);
      const k = dayKey();
      return { settled: res.settled, reason: res.reason ?? null, reserved: r.reservedPosts, actual, dayUsed: Number(k ? a.redis.store.get(k) : 0) };
    }
    if (act.op === "ack") {
      // The poll cycle acknowledges a published receipt so the scope admits the next read.
      if (await a.budget.ackReceipts(a.acks)) a.acks = [];
      return null;
    }
    a.redis.clock.nowMs += 400;
    return null;
  },
  observe: (a) => ({ open: a.open.length, acks: a.acks.length, nowMs: a.redis.clock.nowMs }),
});

// What the callers were told they hold or spent: the ledger must equal it.
interface State { held: number; spent: number }

export default test<Act, State, { app: typeof app }>({
  id: "x-post-budget",
  maxSteps: 10,
  hosts: { app },
  state: () => ({ held: 0, spent: 0 }),
  choices(w): Choice<Act>[] {
    const s = w.snapshots.app;
    const out: Choice<Act>[] = [choice<Act>({ op: "tick" })];
    if (s?.acks) out.push(choice<Act>({ op: "ack" }));
    for (const posts of [5])
      for (const lose of ["none", "first"] as const)
        for (const slowRetry of [false, true])
          if (lose === "first" || !slowRetry) out.push(choice<Act>({ op: "reserve", posts, lose, slowRetry }));
    for (let i = 0; i < (s?.open ?? 0); i++) {
      for (const lose of [false, true]) {
        out.push(choice<Act>({ op: "settle", index: i, actual: 0, lose }));
        out.push(choice<Act>({ op: "settle", index: i, actual: 3, lose }));
      }
    }
    return out;
  },
  act(w, a) { w.hosts.app.send(a); },
  reply(w, sent, raw) {
    const r = raw as Record<string, unknown> | null;
    if (!r) return;
    if (sent.action.op === "reserve" && r.allowed) w.state.held += Number(r.posts);
    if (sent.action.op === "settle" && r.settled) {
      w.state.held -= Number(r.reserved);
      w.state.spent += Number(r.actual);
    }
    if (sent.action.op === "reserve" && r.reason === "source_window_expired" && r.lostAdmissionRetriedLate
      && Number(r.dayUsed) !== w.state.held + w.state.spent) {
      knownBug("expired-replay-keeps-charge", { issue: "koala73/worldmonitor#12702" });
    }
    assert(Number(r.dayUsed) === w.state.held + w.state.spent, "ledger-matches-admissions",
      `Redis day counter ${r.dayUsed} but callers hold ${w.state.held} and spent ${w.state.spent}` +
      (sent.action.op === "reserve" ? ` (reserve answered ${r.allowed ? "allowed" : r.reason})` : ""));
    if (sent.action.op === "reserve" && !r.allowed && w.state.held === 0) {
      assert(!r.inflight, "no-orphan-inflight-lock", `refused with ${r.reason} but left a receipt-inflight lock`);
    }
  },
});
