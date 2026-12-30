export const welcomeChannels = ['github', 'github-readme', 'direct', 'internal', 'search', 'social', 'email', 'paid', 'campaign', 'referral'] as const;
export const welcomeViewports = ['phone', 'stacked', 'narrow-split', 'wide'] as const;
export type WelcomeExperiment = {
  arm: 'control' | 'value';
  assignedAt: number;
  channel: typeof welcomeChannels[number];
  vw: typeof welcomeViewports[number];
};

// Browser-supplied analytics only. Never use for checkout eligibility or pricing.
export function parseWelcomeExperiment(input: unknown, now = Date.now()): WelcomeExperiment | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 4) return;
  const { arm, channel, vw, assignedAt } = input as Partial<WelcomeExperiment>;
  if ((arm !== "control" && arm !== "value") || !channel || !welcomeChannels.includes(channel) ||
      !vw || !welcomeViewports.includes(vw) || typeof assignedAt !== "number" ||
      !Number.isSafeInteger(assignedAt) || assignedAt > now || now - assignedAt >= 30 * 86_400_000) return;
  return { arm, channel, vw, assignedAt };
}
