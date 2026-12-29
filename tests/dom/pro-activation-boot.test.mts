import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userId: null as string | null,
  authListener: null as (() => void) | null,
  unsubscribedCount: 0,
  controllerInits: 0,
  controllerDestroys: 0,
  failNextImport: false,
}));

vi.mock('@/services/auth-state', () => ({
  getAuthState: () => ({ user: state.userId ? { id: state.userId } : null }),
  subscribeAuthState: (cb: () => void) => {
    state.authListener = cb;
    return () => {
      state.unsubscribedCount += 1;
      if (state.authListener === cb) state.authListener = null;
    };
  },
}));

vi.mock('@/app/pro-activation-controller', () => ({
  ProActivationController: class {
    constructor() {
      if (state.failNextImport) {
        state.failNextImport = false;
        throw new Error('simulated controller failure');
      }
    }
    init(): void { state.controllerInits += 1; }
    destroy(): void { state.controllerDestroys += 1; }
  },
}));

import type { AppContext } from '@/app/app-context';
import { markProActivationPending, ProActivationBoot } from '@/app/pro-activation-boot';
import { PENDING_MARKER_KEY } from '@/services/pro-activation-pending';

const flush = () => new Promise((r) => setTimeout(r, 0));

const makeCtx = () => ({ isDestroyed: false } as unknown as AppContext);
const options = { reloadPending: false, openAiAnalyst: () => {} };

beforeEach(() => {
  state.userId = null;
  state.authListener = null;
  state.unsubscribedCount = 0;
  state.controllerInits = 0;
  state.controllerDestroys = 0;
  state.failNextImport = false;
  localStorage.clear();
});

describe('ProActivationBoot', () => {
  it('keeps the checkout buyer on the marker when another account is signed in', () => {
    state.userId = 'user_other';
    markProActivationPending('pro_monthly', Date.now(), 'acct:buyer');
    expect(JSON.parse(localStorage.getItem(PENDING_MARKER_KEY)!)).toMatchObject({ accountKey: 'acct:buyer' });
  });

  it('stays unloaded while signed out with no pending checkout marker', async () => {
    const boot = new ProActivationBoot(makeCtx(), options);
    boot.init();
    expect(state.authListener).not.toBeNull();
    state.authListener?.();
    await flush();
    expect(state.controllerInits).toBe(0);
    boot.destroy();
    expect(state.unsubscribedCount).toBe(1);
  });

  it('loads the controller on sign-in and unsubscribes once initialized', async () => {
    const boot = new ProActivationBoot(makeCtx(), options);
    boot.init();
    state.userId = 'user_123';
    state.authListener?.();
    await flush();

    expect(state.controllerInits).toBe(1);
    expect(state.authListener).toBeNull();

    boot.destroy();
    expect(state.controllerDestroys).toBe(1);
  });

  it('loads immediately when markProActivationPending wrote a durable marker', async () => {
    markProActivationPending('pro_monthly', 1_700_000_000_000);
    expect(localStorage.getItem(PENDING_MARKER_KEY)).not.toBeNull();

    const boot = new ProActivationBoot(makeCtx(), options);
    boot.init();
    await flush();

    expect(state.controllerInits).toBe(1);
    boot.destroy();
    expect(state.controllerDestroys).toBe(1);
  });

  it('keeps the auth listener attached on failure so a later auth event retries', async () => {
    state.userId = 'user_retry';
    state.failNextImport = true;

    const boot = new ProActivationBoot(makeCtx(), options);
    boot.init();
    await flush();

    expect(state.controllerInits).toBe(0);
    expect(state.authListener).not.toBeNull();

    state.authListener?.();
    await flush();
    expect(state.controllerInits).toBe(1);
    expect(state.authListener).toBeNull();
    boot.destroy();
  });

  it('skips initialization if destroyed before the lazy import settles', async () => {
    state.userId = 'user_fast_destroy';
    const boot = new ProActivationBoot(makeCtx(), options);
    boot.init();
    boot.destroy();
    await flush();
    expect(state.controllerInits).toBe(0);
  });
});
