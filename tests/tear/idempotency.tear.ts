// Model test: the gateway's Idempotency-Key flow (peek, begin, handler, store)
// with overlapping retries, against the real idempotency module and redis
// wrapper over an in-memory Upstash. Faults take Redis down for one pipeline
// ("down": nothing ran) or drop one reply after the commands ran ("lost").
import { assert, choice, host, knownBug, test, type Choice } from "@anomaly/tear/mbt";
import { installFakeUpstash, requestScope, type Fault as FakeFault, type FakeUpstash } from "./_fake-upstash";
import { beginIdempotency, peekIdempotency } from "../../server/_shared/idempotency";

type Fault = "none" | "down-begin" | "lost-begin" | "down-store" | "lost-store";
type Act = { op: "request"; key: "k1" | "k2"; body: "x" | "y"; status: 200 | 422 | 500; fault: Fault };
type Reply =
  | { kind: "proceed"; key: string; reqBody: string; status: number; respBody: string; overlap: number; stored: boolean }
  | { kind: "unguarded"; key: string; reqBody: string }
  | { kind: "replay"; key: string; reqBody: string; status: number; respBody: string; origin: Done | null }
  | { kind: "conflict"; key: string; reqBody: string; runningElsewhere: number; orphaned: boolean }
  | { kind: "mismatch" | "invalid"; key: string; reqBody: string };

interface Done { reqBody: string; status: number; respBody: string }
interface App {
  fake: FakeUpstash; running: Map<string, number>; n: number; reqs: number;
  // Every handler run: its response body, the request that produced it.
  runs: Map<string, Done & { key: string }>;
  // A lock left by a claim whose reply was lost, and the key version it was written at.
  orphans: Map<string, { redisKey: string; version: number }>;
}

const isBegin = (cmds: unknown[][]) => cmds.some((c) => c[0] === "SET" && c.includes("NX"));
const isStore = (cmds: unknown[][]) => cmds.some((c) => c[0] === "SET" && String(c[2]).includes('"completed"'));

const app = host<App, Act, Reply, { keys: number }>({
  open: () => ({ fake: installFakeUpstash(), running: new Map(), n: 0, reqs: 0, runs: new Map(), orphans: new Map() }),
  act: async (a, act) => {
    const reqId = `q${++a.reqs}`;
    let fault: FakeFault | null = null;
    if (act.fault !== "none") {
      const [mode, where] = act.fault.split("-") as ["down" | "lost", "begin" | "store"];
      fault = { mode, match: where === "begin" ? isBegin : isStore, owner: reqId };
      a.fake.faults.push(fault);
    }
    const reply = await requestScope.run(reqId, () => handle(a, act));
    if (fault && !fault.firedOn) a.fake.faults.splice(a.fake.faults.indexOf(fault), 1);   // never reached Redis
    if (fault?.firedOn && fault.firedOut && act.fault === "lost-begin") {
      // The claim took the lock but its reply was lost: nobody owns that lock.
      const i = fault.firedOn.findIndex((c) => c[0] === "SET" && c.includes("NX"));
      if (i >= 0 && (fault.firedOut[i] as { result?: unknown }).result === "OK") {
        const redisKey = String(fault.firedOn[i][1]);
        a.orphans.set(act.key, { redisKey, version: a.fake.version.get(redisKey) ?? 0 });
      }
    }
    return reply;
  },
  observe: (a) => ({ keys: a.fake.data.size }),
});

// Whether a 409 comes from the ownerless lock a lost claim reply left (#12705).
function isOrphanLock(a: App, key: string): boolean {
  const o = a.orphans.get(key);
  return !!o && a.fake.data.has(o.redisKey) && (a.fake.version.get(o.redisKey) ?? 0) === o.version;
}

// A replay is the stored record of some run: find that run if its completion was ever written.
function originOf(a: App, respBody: string): Done | null {
  const run = a.runs.get(respBody);
  if (!run) return null;
  for (const v of a.fake.written) {
    try { const rec = JSON.parse(v); if (rec.state === "completed" && rec.body === respBody) return run; } catch { /* not JSON */ }
  }
  return null;
}

async function handle(a: App, act: Act): Promise<Reply> {
  {
    const mk = () => new Request("https://api.test/api/scenario/v1/run-scenario", { method: "POST", body: act.body });
    const args = { pathname: "/api/scenario/v1/run-scenario", scope: "session:u1", idempotencyKey: act.key, corsHeaders: {} };
    const run = async () => {
      const overlap = (a.running.get(act.key) ?? 0) + 1;
      a.running.set(act.key, overlap);
      const id = ++a.n;   // read before yielding, so overlapping runs get distinct bodies
      await Promise.resolve();
      return { overlap, respBody: JSON.stringify({ run: id }) };
    };
    const done = () => a.running.set(act.key, (a.running.get(act.key) ?? 1) - 1);

    const peek = await peekIdempotency({ ...args, request: mk() });
    if (peek.kind === "replay") {
      {
      const respBody = await peek.response.text();
      return { kind: "replay", key: act.key, reqBody: act.body, status: peek.response.status, respBody, origin: originOf(a, respBody) };
    }
    }
    if (peek.kind === "conflict") return { kind: "conflict", key: act.key, reqBody: act.body, runningElsewhere: a.running.get(act.key) ?? 0, orphaned: isOrphanLock(a, act.key) };
    if (peek.kind === "mismatch" || peek.kind === "invalid") return { kind: peek.kind, key: act.key, reqBody: act.body };
    const begun = await beginIdempotency({ ...args, request: mk() });
    if (begun.kind === "replay") {
      {
      const respBody = await begun.response.text();
      return { kind: "replay", key: act.key, reqBody: act.body, status: begun.response.status, respBody, origin: originOf(a, respBody) };
    }
    }
    if (begun.kind === "conflict") return { kind: "conflict", key: act.key, reqBody: act.body, runningElsewhere: a.running.get(act.key) ?? 0, orphaned: isOrphanLock(a, act.key) };
    if (begun.kind === "mismatch" || begun.kind === "invalid") return { kind: begun.kind, key: act.key, reqBody: act.body };
    if (begun.kind === "disabled") {
      // Fail-open: the gateway runs the handler without idempotency.
      await run();
      done();
      return { kind: "unguarded", key: act.key, reqBody: act.body };
    }
    const { overlap, respBody } = await run();
    a.runs.set(respBody, { key: act.key, reqBody: act.body, status: act.status, respBody });
    await begun.store(act.status, new TextEncoder().encode(respBody).buffer as ArrayBuffer, "application/json");
    done();
    // Whether this run's completion landed (a fault may have hit this store).
    const stored = [...a.fake.data.values()].some((v) => {
      try { const rec = JSON.parse(v); return rec.state === "completed" && rec.body === respBody; } catch { return false; }
    });
    return { kind: "proceed", key: act.key, reqBody: act.body, status: act.status, respBody, overlap, stored };
  }
}
interface State { done: Record<string, Done> }

export default test<Act, State, { app: typeof app }>({
  id: "idempotency-key",
  maxSteps: 10,
  concurrency: 2,
  hosts: { app },
  state: () => ({ done: {} }),
  choices(): Choice<Act>[] {
    const out: Choice<Act>[] = [];
    for (const key of ["k1", "k2"] as const)
      for (const body of ["x", "y"] as const)
        for (const status of [200, 422, 500] as const)
          out.push(choice<Act>({ op: "request", key, body, status, fault: "none" }, key === "k1" ? 4 : 2));
    for (const fault of ["down-begin", "lost-begin", "down-store", "lost-store"] as const)
      out.push(choice<Act>({ op: "request", key: "k1", body: "x", status: 200, fault }));
    return out;
  },
  act(w, a) { w.hosts.app.send(a); },
  reply(w, _sent, raw) {
    const r = raw as Reply;
    const done = w.state.done[r.key];
    if (r.kind === "proceed") {
      assert(r.overlap === 1, "one-execution-per-key", `${r.overlap} handlers ran at once for ${r.key}`);
      assert(!done, "no-re-execution-after-completion",
        `${r.key} executed again after completing with ${done?.status}`);
      if (r.stored) w.state.done[r.key] = { reqBody: r.reqBody, status: r.status, respBody: r.respBody };
    } else if (r.kind === "replay") {
      // A peer may replay a completion that a lost store later deleted: judge it by the
      // run whose record it is, when the record was written for this key.
      const original = done ?? (r.origin && (r.origin as Done & { key?: string }).key === r.key ? r.origin : null);
      assert(!!original, "replay-only-completed", `${r.key} replayed with no completed run`);
      if (original) {
        assert(original.reqBody === r.reqBody, "replay-same-body", `replayed ${r.key} for a different request body`);
        assert(original.status === r.status && original.respBody === r.respBody, "replay-faithful",
          `replayed ${r.status} ${r.respBody}, original ${original.status} ${original.respBody}`);
      }
    } else if (r.kind === "mismatch") {
      assert(!!done && done.reqBody !== r.reqBody, "mismatch-only-on-different-body", `422 mismatch for ${r.key}/${r.reqBody}`);
    } else if (r.kind === "conflict") {
      // 409 says "a request with this key is still being processed".
      if (r.runningElsewhere === 0 && r.orphaned) knownBug("lost-claim-leaves-ownerless-lock", { issue: "koala73/worldmonitor#12705" });
      assert(r.runningElsewhere > 0, "conflict-only-while-processing",
        `409 for ${r.key} while no request with that key is running`);
    }
  },
});
