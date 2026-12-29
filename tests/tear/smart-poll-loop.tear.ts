// Model test: startSmartPollLoop with pauseWhenHidden + refreshOnVisible under
// visibility changes, manual triggers, timer firings, polls that succeed, ask
// for backoff, throw or never notice their abort, and stop(). Timers, the
// visibility API and the poll promises are all held by the host.
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { startSmartPollLoop, type SmartPollLoopHandle } from "../../src/services/smart-poll-loop";

type Act =
  | { op: "tick" }
  | { op: "visibility"; hidden: boolean }
  | { op: "trigger" }
  | { op: "settle"; how: "ok" | "backoff" | "throw" }
  | { op: "stop" };

interface Timer { id: number; at: number; fn: () => void }
interface App {
  now: number;
  timers: Timer[];
  nextId: number;
  hidden: boolean;
  listeners: Set<() => void>;
  polls: { resolve: (v: boolean | void) => void; reject: (e: unknown) => void; signal?: AbortSignal; startedHidden: boolean }[];
  started: number;
  startedWhileHidden: number;
  startedAfterStop: number;
  maxInFlight: number;
  stopped: boolean;
  loop: SmartPollLoopHandle;
}
interface Snap { stopped: boolean; hidden: boolean; inFlight: number; timers: number; startedWhileHidden: number; startedAfterStop: number; maxInFlight: number; started: number }

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

const loop = host<App, Act, { started: number }, Snap>({
  open: () => {
    const a = { now: 0, timers: [], nextId: 1, hidden: false, listeners: new Set(), polls: [], started: 0,
      startedWhileHidden: 0, startedAfterStop: 0, maxInFlight: 0, stopped: false } as unknown as App;
    const g = globalThis as Record<string, unknown>;
    g.setTimeout = ((fn: () => void, ms = 0) => { const id = a.nextId++; a.timers.push({ id, at: a.now + ms, fn }); return id; }) as unknown;
    g.clearTimeout = ((id: number) => { a.timers = a.timers.filter((t) => t.id !== id); }) as unknown;
    g.document = {
      get visibilityState() { return a.hidden ? "hidden" : "visible"; },
      addEventListener: (_: string, cb: () => void) => a.listeners.add(cb),
      removeEventListener: (_: string, cb: () => void) => a.listeners.delete(cb),
    };
    a.loop = startSmartPollLoop((ctx) => new Promise<boolean | void>((resolve, reject) => {
      a.started += 1;
      if (a.hidden) a.startedWhileHidden += 1;
      if (a.stopped) a.startedAfterStop += 1;
      a.polls.push({ resolve, reject, signal: ctx.signal, startedHidden: a.hidden });
      a.maxInFlight = Math.max(a.maxInFlight, a.polls.length);
    }), { intervalMs: 60_000, pauseWhenHidden: true, refreshOnVisible: true, jitterFraction: 0, visibilityDebounceMs: 300 });
    return a;
  },
  act: async (a, act) => {
    switch (act.op) {
      case "tick": {
        if (a.timers.length === 0) break;
        const t = a.timers.reduce((m, x) => (x.at < m.at ? x : m));
        a.timers = a.timers.filter((x) => x !== t);
        a.now = Math.max(a.now, t.at);
        t.fn();
        break;
      }
      case "visibility":
        if (a.hidden !== act.hidden) { a.hidden = act.hidden; for (const cb of [...a.listeners]) cb(); }
        break;
      case "trigger": a.loop.trigger(); break;
      case "stop": a.stopped = true; a.loop.stop(); break;
      case "settle": {
        // Polls ignore their abort signal: they settle only when tear says so.
        const p = a.polls.shift();
        if (!p) break;
        if (act.how === "ok") p.resolve(true);
        else if (act.how === "backoff") p.resolve(false);
        else p.reject(new Error("poll failed"));
        break;
      }
    }
    await flush();
    return { started: a.started };
  },
  observe: (a) => ({ stopped: a.stopped, hidden: a.hidden, inFlight: a.polls.length, timers: a.timers.length,
    startedWhileHidden: a.startedWhileHidden, startedAfterStop: a.startedAfterStop, maxInFlight: a.maxInFlight, started: a.started }),
});

export default test<Act, Record<string, never>, { loop: typeof loop }>({
  id: "smart-poll-loop",
  maxSteps: 16,
  hosts: { loop },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const s = w.snapshots.loop;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "tick" }, 3),
      choice<Act>({ op: "visibility", hidden: !(s?.hidden ?? false) }, 2),
      choice<Act>({ op: "trigger" }),
    ];
    if (!s?.stopped) out.push(choice<Act>({ op: "stop" }));
    if ((s?.inFlight ?? 0) > 0) {
      out.push(choice<Act>({ op: "settle", how: "ok" }, 2));
      out.push(choice<Act>({ op: "settle", how: "backoff" }));
      out.push(choice<Act>({ op: "settle", how: "throw" }));
    }
    return out;
  },
  act(w, a) { w.hosts.loop.send(a); },
  check(w) {
    const s = w.snapshots.loop;
    assert(s.maxInFlight <= 1, "one-poll-at-a-time", `${s.maxInFlight} polls ran at once`);
    assert(s.startedWhileHidden === 0, "no-poll-while-hidden", `${s.startedWhileHidden} polls started while hidden`);
    assert(s.startedAfterStop === 0, "no-poll-after-stop", `${s.startedAfterStop} polls started after stop()`);
    if (s.stopped) assert(s.timers === 0, "no-timers-after-stop", `${s.timers} timers armed after stop()`);
    // A running, visible loop with nothing in flight always has a timer armed,
    // so it polls again without outside help.
    if (!s.stopped && !s.hidden && s.inFlight === 0) {
      assert(s.timers > 0, "loop-stays-alive", "visible, idle and nothing scheduled: the loop has stalled");
    }
  },
});
