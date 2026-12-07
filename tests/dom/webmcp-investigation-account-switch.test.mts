import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Browser-agent writes (pin, tripwire, vote) broadcast the server's
// account-private result to the War Room through window events. A response
// that lands after the signed-in account changed belongs to the previous
// account and must not be broadcast into the new account's state.

type Session = { user: { id: string } | null; isPending: boolean };

const auth = vi.hoisted(() => ({
  session: { user: { id: 'user_a' }, isPending: false } as Session,
  listeners: new Set<(s: Session) => void>(),
  set(next: Session) {
    this.session = next;
    for (const cb of this.listeners) cb(next);
  },
}));

const pending = vi.hoisted(() => ({
  resolve: null as null | ((value: unknown) => void),
}));

vi.mock('@/services/auth-state', () => ({
  getAuthState: () => auth.session,
  subscribeAuthState: (cb: (s: Session) => void) => {
    cb(auth.session);
    auth.listeners.add(cb);
    return () => { auth.listeners.delete(cb); };
  },
}));

vi.mock('@/services/panel-gating', () => ({
  hasPremiumAccess: () => true,
}));

vi.mock('@/services/investigations', () => {
  const deferred = () => new Promise((resolve) => { pending.resolve = resolve; });
  return {
    setInvestigationPinned: deferred,
    setInvestigationTripwireSubscription: deferred,
    submitInvestigationVote: deferred,
  };
});

import {
  runWebMcpPinInvestigation,
  runWebMcpTripwireSubscription,
  runWebMcpVoteInvestigation,
} from '@/app/webmcp-dashboard';
import type { AppContext } from '@/app/app-context';
import type { WebMcpInvestigationResult } from '@/services/webmcp';

const ID = 'inv-suez-ais-2026';
const ctx = { isDestroyed: false } as AppContext;

const RUNS: Array<{
  name: string;
  event: string;
  run: () => Promise<WebMcpInvestigationResult>;
  response: unknown;
}> = [
  {
    name: 'pin',
    event: 'wm:investigation-pinned',
    run: () => runWebMcpPinInvestigation(ctx, ID, true, true, 'full'),
    response: { pinned: true, pinnedInvestigationIds: ['inv-account-a-private', ID] },
  },
  {
    name: 'tripwire',
    event: 'wm:investigation-tripwire-updated',
    run: () => runWebMcpTripwireSubscription(ctx, ID, true, true),
    response: { subscribed: true, activeSubscriptionCount: 3, maxSubscriptions: 5 },
  },
  {
    name: 'vote',
    event: 'wm:investigation-voted',
    run: () => runWebMcpVoteInvestigation(ctx, ID, 'signal', true, undefined),
    response: {
      verdict: 'signal',
      voterKind: 'agent',
      tallies: { humanSignal: 0, humanSlop: 0, agentSignal: 1, agentSlop: 0 },
    },
  },
];

async function flushUntilPending(): Promise<void> {
  for (let i = 0; i < 20 && !pending.resolve; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
  expect(pending.resolve).toBeTypeOf('function');
}

describe('WebMCP investigation writes across an account switch', () => {
  let events: string[];
  const listener = (ev: Event) => { events.push(ev.type); };

  beforeEach(() => {
    auth.listeners.clear();
    auth.session = { user: { id: 'user_a' }, isPending: false };
    pending.resolve = null;
    events = [];
    for (const { event } of RUNS) window.addEventListener(event, listener);
  });

  afterEach(() => {
    for (const { event } of RUNS) window.removeEventListener(event, listener);
  });

  for (const { name, event, run, response } of RUNS) {
    it(`${name}: withholds the result when the account changes before the response`, async () => {
      const result = run();
      await flushUntilPending();
      auth.set({ user: { id: 'user_b' }, isPending: false });
      pending.resolve!(response);

      const settled = await result;
      expect(events).toEqual([]);
      expect(settled.ok).toBe(false);
      expect(settled.status).toBe('denied');
      expect(settled.reason).toBe('account_changed');
    });

    it(`${name}: withholds the result when the user signs out before the response`, async () => {
      const result = run();
      await flushUntilPending();
      auth.set({ user: null, isPending: false });
      pending.resolve!(response);

      expect((await result).reason).toBe('account_changed');
      expect(events).toEqual([]);
    });

    it(`${name}: withholds the result when the account switches away and back mid-request`, async () => {
      const result = run();
      await flushUntilPending();
      // The request may have authenticated as user_b; the final check alone sees user_a again.
      auth.set({ user: { id: 'user_b' }, isPending: false });
      auth.set({ user: { id: 'user_a' }, isPending: false });
      pending.resolve!(response);

      expect((await result).reason).toBe('account_changed');
      expect(events).toEqual([]);
      expect(auth.listeners.size).toBe(0);
    });

    it(`${name}: broadcasts the result when the account is unchanged`, async () => {
      const result = run();
      await flushUntilPending();
      pending.resolve!(response);

      const settled = await result;
      expect(settled.ok).toBe(true);
      expect(settled.status).toBe('applied');
      expect(events).toEqual([event]);
      expect(auth.listeners.size).toBe(0);
    });
  }
});
