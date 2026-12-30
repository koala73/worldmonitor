// Model test: wm-session's mint dedupe and the anonymous/key-session handoff.
// Anonymous ensureWmSession() calls and key-session mints overlap, and each
// POST /api/wm-session is answered whenever tear chooses. The fake fetch is an
// honest browser that keeps every cookie: a reply's hadSession says whether a
// cookie existed when that request was sent.
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";

type How = "ok" | "ok-short" | "refused" | "key-rejected" | "network";
type Act =
  | { op: "ensure" }
  | { op: "key" }
  | { op: "deliver"; index: number; how: How };

interface Pending { anon: boolean; cookieAtSend: boolean; resolve: (r: Response) => void; reject: (e: unknown) => void }
interface App {
  m: typeof import("../../src/services/wm-session");
  pending: Pending[];
  jar: boolean;
  anonInFlight: number;
  maxAnonInFlight: number;
  anonFailures: number;
  ensureFalseWithoutFailure: number;
  n: number;
}
interface Snap { pending: number; maxAnonInFlight: number; dead: boolean; ensureFalseWithoutFailure: number }

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

const session = host<App, Act, unknown, Snap>({
  open: async () => {
    const store = new Map<string, string>();
    (globalThis as Record<string, unknown>).sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    const m = await import("../../src/services/wm-session");
    m.__resetWmSessionForTests();
    m.__setWmSessionSentryEnqueueForTests(() => {});
    const a = { m, pending: [], jar: false, anonInFlight: 0, maxAnonInFlight: 0, anonFailures: 0,
      ensureFalseWithoutFailure: 0, n: 0 } as unknown as App;
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      const anon = !init?.body;
      if (anon) { a.anonInFlight += 1; a.maxAnonInFlight = Math.max(a.maxAnonInFlight, a.anonInFlight); }
      a.pending.push({ anon, cookieAtSend: a.jar, resolve, reject });
    })) as typeof fetch;
    return a;
  },
  act: async (a, act) => {
    if (act.op === "ensure") {
      void a.m.ensureWmSession().then((ok) => { if (!ok && a.anonFailures === 0) a.ensureFalseWithoutFailure += 1; });
    } else if (act.op === "key") {
      void a.m.establishWmKeySessionOutcome({ widgetKey: "wk_test" });
    } else {
      const p = a.pending.splice(act.index, 1)[0];
      if (p) {
        if (p.anon) a.anonInFlight -= 1;
        if (p.anon && !act.how.startsWith("ok")) a.anonFailures += 1;
        const json = (body: unknown, status: number) =>
          new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
        if (act.how.startsWith("ok")) {
          a.jar = true;
          a.n += 1;
          // "ok-short" expires inside the refresh margin, so the next ensure mints again.
          const exp = Date.now() + (act.how === "ok" ? 3_600_000 : 60_000);
          p.resolve(json({ ok: true, exp, hadSession: p.cookieAtSend, token: `wms_${a.n}` }, 200));
        } else if (act.how === "refused") p.resolve(json({ error: "nope" }, 503));
        else if (act.how === "key-rejected") p.resolve(json({ error: "Invalid session key" }, 401));
        else p.reject(new TypeError("Failed to fetch"));
      }
    }
    await flush();
    return null;
  },
  observe: (a) => ({ pending: a.pending.length, maxAnonInFlight: a.maxAnonInFlight, dead: a.m.isWmSessionDead(),
    ensureFalseWithoutFailure: a.ensureFalseWithoutFailure }),
});

export default test<Act, Record<string, never>, { session: typeof session }>({
  id: "wm-session",
  maxSteps: 14,
  hosts: { session },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const s = w.snapshots.session;
    const out: Choice<Act>[] = [choice<Act>({ op: "ensure" }, 2), choice<Act>({ op: "key" })];
    for (let i = 0; i < (s?.pending ?? 0); i++) {
      out.push(choice<Act>({ op: "deliver", index: i, how: "ok" }, 2));
      out.push(choice<Act>({ op: "deliver", index: i, how: "ok-short" }, 2));
      for (const how of ["refused", "key-rejected", "network"] as const) out.push(choice<Act>({ op: "deliver", index: i, how }));
    }
    return out;
  },
  act(w, a) { w.hosts.session.send(a); },
  check(w) {
    const s = w.snapshots.session;
    assert(s.maxAnonInFlight <= 1, "one-anonymous-mint", `${s.maxAnonInFlight} anonymous mints in flight at once`);
    assert(!s.dead, "honest-browser-never-dead", "an honest browser that keeps cookies was declared dead");
    assert(s.ensureFalseWithoutFailure === 0, "ensure-false-only-after-a-failed-mint",
      "ensureWmSession() returned false although no anonymous mint failed");
  },
});
