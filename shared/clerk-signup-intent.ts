import { parseSignupIntent, type SignupIntent } from './signup-intent';

// Clerk copies sign-up unsafeMetadata onto the newly created user. Pass no
// account IDs, URLs or selected content. Do not persist a pending attribution.
export function signupIntentProps(intent: SignupIntent) {
  try {
    if (!parseSignupIntent(intent) || window.localStorage.getItem('wm-analytics-opt-out') === '1'
      || window.localStorage.getItem('umami.disabled')) return {};
    return { unsafeMetadata: { wmSignupIntent: intent } };
  } catch {
    return {};
  }
}
