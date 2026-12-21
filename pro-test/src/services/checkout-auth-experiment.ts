import { CHECKOUT_AUTH_KEY, parseCheckoutAuthExperiment, type CheckoutAuthExperiment } from '../../../shared/checkout-auth-experiment';
import { viewportAnalyticsFields } from '../../../shared/analytics-viewport';
import { createTimeoutSignal } from './timeout-signal';

function storage() {
  if (import.meta.env?.VITE_CHECKOUT_AUTH_EXPERIMENT !== 'on' || import.meta.env?.VITE_ANALYTICS_ENABLED === 'false') return;
  const store = window.localStorage;
  if (store.getItem('wm-analytics-opt-out') === '1' || store.getItem('umami.disabled')) {
    store.removeItem(CHECKOUT_AUTH_KEY);
    return;
  }
  return store;
}

export function currentAuthExperiment(): CheckoutAuthExperiment | undefined {
  try {
    const raw = storage()?.getItem(CHECKOUT_AUTH_KEY);
    if (raw) return parseCheckoutAuthExperiment(JSON.parse(raw));
  } catch { /* Storage failure leaves checkout available. */ }
}

export async function enrollCheckoutAuth(canMeasure: boolean) {
  try {
    const existing = currentAuthExperiment();
    if (existing) return { assignment: existing, fresh: false };
    const { vw } = viewportAnalyticsFields();
    if (!canMeasure || document.hidden || !vw || !storage() || !window.navigator.locks?.request) return;
    // Serialize simultaneous first selections without waiting on a suspended tab.
    return await window.navigator.locks.request(CHECKOUT_AUTH_KEY, { signal: createTimeoutSignal(500) }, lock => {
      const store = storage();
      if (!lock || !store) return;
      const fresh = store.getItem(CHECKOUT_AUTH_KEY) === null;
      if (fresh) {
        const arm = Math.random() < 0.5 ? 'chooser' : 'signup';
        store.setItem(CHECKOUT_AUTH_KEY, JSON.stringify({ arm, assignedAt: Date.now(), vw }));
      }
      const assignment = currentAuthExperiment();
      if (assignment) return { assignment, fresh };
    });
  } catch { /* Keep the standard chooser. */ }
}

// Only a matching sign-in return in this tab can carry an arm to checkout.
export function rememberAuthAttempt(productId: string, assignment?: CheckoutAuthExperiment) {
  try {
    if (!assignment) {
      window.sessionStorage.removeItem(CHECKOUT_AUTH_KEY);
      return;
    }
    const attemptId = crypto.randomUUID();
    window.sessionStorage.setItem(CHECKOUT_AUTH_KEY, JSON.stringify({ productId, attemptId, started: Date.now(), ...assignment }));
    return attemptId;
  } catch { /* Do not block authentication. */ }
}

// Only the redirect can bind an attempt. A pricing click may reuse that binding
// after a failed request, without extending the original one-hour window.
export function authAttempt(productId: string, userId: string, source: 'retry' | { returnId?: string }) {
  try {
    const store = window.sessionStorage;
    const raw = store.getItem(CHECKOUT_AUTH_KEY);
    if (!raw || !userId) return;
    const attempt = JSON.parse(raw);
    const age = Date.now() - attempt.started;
    const saved = currentAuthExperiment();
    if (!saved || !Number.isFinite(age) || age < 0 || age >= 60 * 60_000 ||
        attempt.arm !== saved.arm || attempt.assignedAt !== saved.assignedAt) {
      store.removeItem(CHECKOUT_AUTH_KEY);
      return;
    }
    if (attempt.productId !== productId) return;
    if (source !== 'retry' && (!source.returnId || source.returnId !== attempt.attemptId)) return;
    if (source !== 'retry' && attempt.userId === undefined) {
      store.setItem(CHECKOUT_AUTH_KEY, JSON.stringify({ ...attempt, userId }));
    } else if (attempt.userId !== userId) return;
    return saved;
  } catch { /* Ignore missing or invalid attribution. */ }
}
