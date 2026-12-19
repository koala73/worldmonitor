// Model test: the gateway's Idempotency-Key flow (peek, begin, handler, store)
// with overlapping retries, against the real idempotency module and redis
// wrapper over an in-memory Upstash.
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { installFakeUpstash, type FakeUpstash } from "./_fake-upstash";
import { beginIdempotency, peekIdempotency } from "../../server/_shared/idempotency";

type Act = { op: "request"; key: "k1" | "k2"; body: "x" | "y"; status: 200 | 422 | 500 };
type Reply =
  | { kind: "proceed"; key: string; reqBody: string; status: number; respBody: string; overlap: number }
  | { kind: "replay"; key: string; reqBody: string; status: number; respBody: string }
  | { kind: "conflict" | "mismatch" | "invalid" | "disabled"; key: string; reqBody: string };

interface App { fake: FakeUpstash; running: Map<string, number>; n: number }

const app = host<App, Act, Reply, { keys: number }>({
  open: () => ({ fake: installFakeUpstash(), running: new Map(), n: 0 }),
  act: async (a, act) => {
    const mk = () => new Request("https://api.test/api/scenario/v1/run-scenario", { method: "POST", body: act.body });
    const args = { pathname: "/api/scenario/v1/run-scenario", scope: "session:u1", idempotencyKey: act.key, corsHeaders: {} };
    const peek = await peekIdempotency({ ...args, request: mk() });
    if (peek.kind === "replay") {
      return { kind: "replay", key: act.key, reqBody: act.body, status: peek.response.status, respBody: await peek.response.text() };
    }
    if (peek.kind !== "miss" && peek.kind !== "disabled") return { kind: peek.kind, key: act.key, reqBody: act.body };
    const begun = await beginIdempotency({ ...args, request: mk() });
    if (begun.kind === "replay") {
      return { kind: "replay", key: act.key, reqBody: act.body, status: begun.response.status, respBody: await begun.response.text() };
    }
    if (begun.kind !== "proceed") return { kind: begun.kind, key: act.key, reqBody: act.body };
    // The handler runs: count overlapping executions of the same key.
    const overlap = (a.running.get(act.key) ?? 0) + 1;
    a.running.set(act.key, overlap);
    a.n += 1;
    const respBody = JSON.stringify({ run: a.n });
    await Promise.resolve();
    await begun.store(act.status, new TextEncoder().encode(respBody).buffer as ArrayBuffer, "application/json");
    a.running.set(act.key, (a.running.get(act.key) ?? 1) - 1);
    return { kind: "proceed", key: act.key, reqBody: act.body, status: act.status, respBody, overlap };
  },
  observe: (a) => ({ keys: a.fake.data.size }),
});

interface Done { reqBody: string; status: number; respBody: string }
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
          out.push(choice<Act>({ op: "request", key, body, status }, key === "k1" ? 2 : 1));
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
      if (r.status !== 500) w.state.done[r.key] = { reqBody: r.reqBody, status: r.status, respBody: r.respBody };
    } else if (r.kind === "replay") {
      assert(!!done, "replay-only-completed", `${r.key} replayed with no completed run`);
      if (done) {
        assert(done.reqBody === r.reqBody, "replay-same-body", `replayed ${r.key} for a different request body`);
        assert(done.status === r.status && done.respBody === r.respBody, "replay-faithful",
          `replayed ${r.status} ${r.respBody}, original ${done.status} ${done.respBody}`);
      }
    } else if (r.kind === "mismatch") {
      assert(!!done && done.reqBody !== r.reqBody, "mismatch-only-on-different-body", `422 mismatch for ${r.key}/${r.reqBody}`);
    } else if (r.kind === "disabled" || r.kind === "invalid") {
      assert(false, "no-fail-open-when-redis-up", `${r.kind} while Redis is healthy`);
    }
  },
});
