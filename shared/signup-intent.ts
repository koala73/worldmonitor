// Client-reported context for cohort reporting only. Never use it for access,
// prices or trial eligibility. Absence is distinct from a known generic opener.
const intents = ['workspace-save', 'follow', 'trial', 'plan', 'other'] as const;
export type SignupIntent = typeof intents[number];

export function parseSignupIntent(raw: unknown): SignupIntent | undefined {
  return intents.find(intent => intent === raw);
}
