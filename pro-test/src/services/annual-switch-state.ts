import { fetchWithProFailover, resolveProEndpointFallbackUrl } from '../../../shared/checkout-api-origin';
import { createTimeoutSignal } from './timeout-signal';

type Plan = 'pro_monthly' | 'pro_annual';
type Entitlement = { isPro?: unknown; planKey?: unknown };
const plans = new Map<string, Plan>();
// Keep an unresolved switch through dialog dismissal and account changes.
// A fresh page starts from the server's entitlement and checkout guard.
const pending = new Set<string>();
const listeners = new Set<() => void>();

export function subscribeAnnualSwitch(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify() {
  for (const listener of listeners) listener();
}

export function annualSwitchState(userId: string | null) {
  if (!userId) return undefined;
  return pending.has(userId) ? 'pending' : plans.get(userId);
}

export function recordProPlan(userId: string, data: Entitlement): void {
  if (data.isPro === true && (data.planKey === 'pro_monthly' || data.planKey === 'pro_annual')) {
    plans.set(userId, data.planKey);
    if (data.planKey === 'pro_annual') pending.delete(userId);
  } else {
    plans.delete(userId);
  }
  notify();
}

export function beginAnnualSwitch(userId: string): void {
  pending.add(userId);
  notify();
}

export function endAnnualSwitch(userId: string): void {
  pending.delete(userId);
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
