// Model test: TeamDashboardsStore under interleaved sign-ins, reloads, load
// completions (in any order) and retry timers. Loads and timers are held by the
// host so tear decides when each one settles.
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { TeamDashboardsStore } from "../../src/services/team-dashboards-store";

type User = "A" | "B";
type Act =
  | { op: "principal"; user: User | null }
  | { op: "reload"; fresh: boolean }
  | { op: "settle"; index: number; ok: boolean }
  | { op: "timer" };

interface Load { seq: number; user: User; resolve: (v: unknown) => void; reject: (e: unknown) => void }
interface App {
  store: TeamDashboardsStore;
  loads: Load[];
  timers: { run: () => void; cancelled: boolean }[];
  seq: number;
}
interface Snap {
  principal: string | null;
  data: { owner: string; seq: number } | null;
  pending: { seq: number; user: User }[];
  timers: number;
}

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

const app = host<App, Act, unknown, Snap>({
  open: () => {
    const a = { loads: [], timers: [], seq: 0 } as unknown as App;
    a.store = new TeamDashboardsStore({
      load: (userId) => new Promise((resolve, reject) => {
        a.seq += 1;
        a.loads.push({ seq: a.seq, user: userId as User, resolve, reject });
      }),
      onChange: () => {},
      schedule: (run) => {
        const t = { run, cancelled: false };
        a.timers.push(t);
        return () => { t.cancelled = true; };
      },
    });
    return a;
  },
  act: async (a, act) => {
    switch (act.op) {
      case "principal": a.store.setPrincipal(act.user); break;
      case "reload": void a.store.reload({ fresh: act.fresh }); break;
      case "settle": {
        const l = a.loads.splice(act.index, 1)[0];
        if (!l) return null;
        if (act.ok) l.resolve({ owner: l.user, seq: l.seq });
        else l.reject(new Error("load failed"));
        break;
      }
      case "timer": {
        const live = a.timers.filter((t) => !t.cancelled);
        a.timers = live;
        const t = a.timers.shift();
        t?.run();
        break;
      }
    }
    await flush();
    return { principal: a.store.userId, data: (a.store.dashboards as unknown as Snap["data"]) ?? null };
  },
  observe: (a) => ({
    principal: a.store.userId,
    data: (a.store.dashboards as unknown as Snap["data"]) ?? null,
    pending: a.loads.map((l) => ({ seq: l.seq, user: l.user })),
    timers: a.timers.filter((t) => !t.cancelled).length,
  }),
});

interface State { principal: string | null; lastSeq: number }

export default test<Act, State, { app: typeof app }>({
  id: "team-dashboards-store",
  maxSteps: 14,
  hosts: { app },
  state: () => ({ principal: null, lastSeq: 0 }),
  choices(w): Choice<Act>[] {
    const s = w.snapshots.app;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "principal", user: "A" }),
      choice<Act>({ op: "principal", user: "B" }),
      choice<Act>({ op: "principal", user: null }),
      choice<Act>({ op: "reload", fresh: false }),
      choice<Act>({ op: "reload", fresh: true }, 2),
    ];
    const n = s?.pending.length ?? 0;
    for (let i = 0; i < n; i++) {
      out.push(choice<Act>({ op: "settle", index: i, ok: true }, 2));
      out.push(choice<Act>({ op: "settle", index: i, ok: false }));
    }
    if ((s?.timers ?? 0) > 0) out.push(choice<Act>({ op: "timer" }, 2));
    return out;
  },
  act(w, a) { w.hosts.app.send(a); },
  reply(w, _sent, reply) {
    const s = reply as Pick<Snap, "principal" | "data"> | null;
    if (!s) return;
    // Data never goes backwards for the same signed-in user.
    if (s.principal !== w.state.principal) {
      w.state.principal = s.principal;
      w.state.lastSeq = 0;
    }
    if (s.data) {
      assert(s.data.seq >= w.state.lastSeq, "no-stale-overwrite",
        `load #${s.data.seq} overwrote newer load #${w.state.lastSeq}`);
      w.state.lastSeq = s.data.seq;
    }
  },
  check(w) {
    const s = w.snapshots.app;
    if (s.data) {
      assert(s.data.owner === s.principal, "data-belongs-to-principal",
        `showing ${s.data.owner}'s dashboards while ${s.principal} is signed in`);
    }
    // At most one pending retry timer.
    assert(s.timers <= 1, "single-retry-timer", `${s.timers} retry timers armed`);
  },
});
