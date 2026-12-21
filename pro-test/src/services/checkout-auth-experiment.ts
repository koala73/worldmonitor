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
    if (!canMeasure || document.hidden || !vw || !storage()) return;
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
    if (assignment) window.sessionStorage.setItem(CHECKOUT_AUTH_KEY, JSON.stringify({ productId, started: Date.now(), ...assignment }));
    else window.sessionStorage.removeItem(CHECKOUT_AUTH_KEY);
  } catch { /* Do not block authentication. */ }
}

export function consumeAuthAttempt(productId: string) {
  try {
    const raw = window.sessionStorage.getItem(CHECKOUT_AUTH_KEY);
    window.sessionStorage.removeItem(CHECKOUT_AUTH_KEY);
    if (!raw) return;
    const attempt = JSON.parse(raw);
    const age = Date.now() - attempt.started;
    if (!Number.isFinite(age) || age < 0 || age >= 60 * 60_000) return;
    const saved = currentAuthExperiment();
    if (saved && attempt.productId === productId && attempt.arm === saved.arm && attempt.assignedAt === saved.assignedAt) return saved;
  } catch { /* Ignore missing or invalid attribution. */ }
}
