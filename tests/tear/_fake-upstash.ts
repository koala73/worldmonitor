// In-memory stand-in for the Upstash REST /pipeline endpoint, installed as
// globalThis.fetch inside the tear host process. Supports the commands the
// modules under test send. TTLs are accepted and ignored (no clock).
import { AsyncLocalStorage } from "node:async_hooks";
import { COMPARE_AND_DELETE_SCRIPT } from "../../shared/compare-and-delete-script.cjs";

// The request a pipeline belongs to, so a fault fires only on its own request.
export const requestScope = new AsyncLocalStorage<string>();
export type Fault = { match: (cmds: unknown[][]) => boolean; mode: "down" | "lost"; owner?: string; firedOn?: unknown[][] };
export interface FakeUpstash {
  data: Map<string, string>; calls: number; failNext: number; faults: Fault[];
  // Every value ever written, including ones later deleted.
  written: Set<string>;
}

export function installFakeUpstash(): FakeUpstash {
  const fake: FakeUpstash = { data: new Map(), calls: 0, failNext: 0, faults: [], written: new Set() };
  process.env.UPSTASH_REDIS_REST_URL = "https://fake-upstash.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "fake";
  delete process.env.VERCEL_ENV;
  const run = (cmd: unknown[]): unknown => {
    const [name, key, ...rest] = cmd.map(String);
    const d = fake.data;
    switch (name.toUpperCase()) {
      case "GET": return d.has(key) ? d.get(key) : null;
      case "SET": {
        const flags = rest.slice(1).map((f) => f.toUpperCase());
        if (flags.includes("NX") && d.has(key)) return null;
        if (flags.includes("XX") && !d.has(key)) return null;
        d.set(key, rest[0]);
        fake.written.add(rest[0]);
        return "OK";
      }
      case "DEL": return d.delete(key) ? 1 : 0;
      case "EVAL": {
        // EVAL script numkeys key arg: only the idempotency owned-marker release.
        if (key !== COMPARE_AND_DELETE_SCRIPT) throw new Error("fake upstash: unsupported script");
        const [, k, owner] = rest;
        return d.get(k) === owner && d.delete(k) ? 1 : 0;
      }
      case "INCR": case "DECR": case "INCRBY": {
        const by = name.toUpperCase() === "DECR" ? -1 : name.toUpperCase() === "INCRBY" ? Number(rest[0]) : 1;
        const n = Number(d.get(key) ?? 0) + by;
        d.set(key, String(n));
        return n;
      }
      case "EXPIRE": case "PEXPIRE": return d.has(key) ? 1 : 0;
      default: throw new Error("fake upstash: unsupported " + name);
    }
  };
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    fake.calls += 1;
    await Promise.resolve();
    if (fake.failNext > 0) { fake.failNext -= 1; return new Response("down", { status: 503 }); }
    const cmds = JSON.parse(String(init?.body ?? "[]")) as unknown[][];
    // A one-shot fault on the first pipeline it matches: "down" never runs the
    // commands, "lost" runs them and drops the reply.
    const owner = requestScope.getStore();
    const fi = fake.faults.findIndex((f) => f.match(cmds) && (!f.owner || f.owner === owner));
    const fault = fi >= 0 ? fake.faults.splice(fi, 1)[0] : null;
    if (fault) fault.firedOn = cmds;
    if (fault?.mode === "down") return new Response("down", { status: 503 });
    const out = cmds.map((c) => { try { return { result: run(c) }; } catch (e) { return { error: String(e) }; } });
    await Promise.resolve();
    if (fault?.mode === "lost") throw new TypeError("fetch failed: reply lost");
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return fake;
}
