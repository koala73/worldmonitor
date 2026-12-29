import { welcomeViewports } from './welcome-experiment-contract';

export const CHECKOUT_AUTH_KEY = 'wm-checkout-auth-v1';
export type CheckoutAuthExperiment = {
  arm: 'chooser' | 'signup';
  assignedAt: number;
  vw: typeof welcomeViewports[number];
};

// Untrusted analytics metadata. Never controls the selected plan or access.
export function parseCheckoutAuthExperiment(input: unknown, now = Date.now()): CheckoutAuthExperiment | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 3) return;
  const { arm, assignedAt, vw } = input as Partial<CheckoutAuthExperiment>;
  if ((arm !== 'chooser' && arm !== 'signup') || !vw || !welcomeViewports.includes(vw) ||
      typeof assignedAt !== 'number' || !Number.isSafeInteger(assignedAt) || assignedAt > now ||
      now - assignedAt >= 14 * 86_400_000) return;
  return { arm, assignedAt, vw };
}
