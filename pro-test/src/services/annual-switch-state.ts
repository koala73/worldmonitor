import { fetchWithProFailover, resolveProEndpointFallbackUrl } from '../../../shared/checkout-api-origin';
import { createTimeoutSignal } from './timeout-signal';

type Plan = 'pro_monthly' | 'pro_annual';
type Entitlement = { isPro?: unknown; planKey?: unknown };
const PENDING_STORAGE_KEY = 'wm:pro-annual-switch-pending';
const PENDING_TTL_MS = 5 * 60_000;
const plans = new Map<string, Plan>();
// Keep an unresolved switch through dialog dismissal, account changes, and
// same-tab reloads (bounded by PENDING_TTL_MS).
const pending = new Map<string, number>();
const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
let hydrated = false;
const listeners = new Set<() => void>();

function clearPendingTimer(userId: string): void {
  const existing = pendingTimers.get(userId);
  if (existing !== undefined) {
    clearTimeout(existing);
    pendingTimers.delete(userId);
  }
}

function schedulePendingExpiry(userId: string, exp: number): void {
  clearPendingTimer(userId);
  const delay = Math.max(0, exp - Date.now());
  const timer = setTimeout(() => {
    pendingTimers.delete(userId);
    const current = pending.get(userId);
    if (current !== undefined && current <= Date.now()) {
      pending.delete(userId);
      writePendingStorage();
      notify();
    }
  }, delay);
  (timer as unknown as { unref?: () => void }).unref?.();
  pendingTimers.set(userId, timer);
}

function readPendingStorage(): void {
  if (hydrated) return;
  hydrated = true;
  try {
    const store = typeof sessionStorage !== 'undefined' ? sessionStorage : null;
    const raw = store?.getItem(PENDING_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return;
    const now = Date.now();
    for (const [uid, exp] of Object.entries(parsed)) {
      if (typeof exp === 'number' && Number.isFinite(exp) && exp > now) {
        pending.set(uid, exp);
        schedulePendingExpiry(uid, exp);
      }
    }
  } catch { /* storage unavailable */ }
}

function writePendingStorage(): void {
  try {
    const store = typeof sessionStorage !== 'undefined' ? sessionStorage : null;
    if (!store) return;
    const now = Date.now();
    const active: Record<string, number> = {};
    for (const [uid, exp] of pending) {
      if (exp > now) active[uid] = exp;
      else pending.delete(uid);
    }
    if (Object.keys(active).length === 0) store.removeItem(PENDING_STORAGE_KEY);
    else store.setItem(PENDING_STORAGE_KEY, JSON.stringify(active));
  } catch { /* storage unavailable */ }
}

export function subscribeAnnualSwitch(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify() {
  for (const listener of listeners) listener();
}

export function annualSwitchState(userId: string | null) {
  if (!userId) return undefined;
  readPendingStorage();
  const exp = pending.get(userId);
  if (exp !== undefined) {
    if (exp > Date.now()) return 'pending';
    clearPendingTimer(userId);
    pending.delete(userId);
    writePendingStorage();
  }
  return plans.get(userId);
}

export function recordProPlan(userId: string, data: Entitlement): void {
  readPendingStorage();
  if (data.isPro === true && (data.planKey === 'pro_monthly' || data.planKey === 'pro_annual')) {
    plans.set(userId, data.planKey);
    if (data.planKey === 'pro_annual' && pending.delete(userId)) {
      clearPendingTimer(userId);
      writePendingStorage();
    }
  } else {
    plans.delete(userId);
  }
  notify();
}

export function beginAnnualSwitch(userId: string): void {
  readPendingStorage();
  const exp = Date.now() + PENDING_TTL_MS;
  pending.set(userId, exp);
  schedulePendingExpiry(userId, exp);
  writePendingStorage();
  notify();
}

export function endAnnualSwitch(userId: string): void {
  readPendingStorage();
  clearPendingTimer(userId);
  if (pending.delete(userId)) writePendingStorage();
  notify();
}

export function resetAnnualSwitchStateForTest(): void {
  for (const timer of pendingTimers.values()) clearTimeout(timer);
  pendingTimers.clear();
  plans.clear();
  pending.clear();
  hydrated = false;
  try {
    const store = typeof sessionStorage !== 'undefined' ? sessionStorage : null;
    store?.removeItem(PENDING_STORAGE_KEY);
  } catch { /* storage unavailable */ }
  notify();
}

export async function checkAnnualSwitch(options: {
  apiBase: string;
  getToken: () => Promise<string | null>;
  getUserId: () => Promise<string | null>;
}, userId: string): Promise<'active' | 'pending' | 'changed'> {
  try {
    if (await options.getUserId() !== userId) return 'changed';
    const token = await options.getToken();
    if (await options.getUserId() !== userId) return 'changed';
    if (!token) return 'pending';
    const response = await fetchWithProFailover(
      `${options.apiBase}/me/entitlement?verify=annual`,
      resolveProEndpointFallbackUrl(options.apiBase, '/me/entitlement?verify=annual'),
      url => fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
        signal: createTimeoutSignal(8_000),
      }),
    );
    const data: Entitlement | null = response.ok ? await response.json() : null;
    if (await options.getUserId() !== userId) return 'changed';
    if (data?.isPro === true && data.planKey === 'pro_annual') {
      recordProPlan(userId, data);
      return 'active';
    }
  } catch {
    if (await options.getUserId().catch(() => userId) !== userId) return 'changed';
  }
  return 'pending';
}
