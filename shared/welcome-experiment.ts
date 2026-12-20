import { parseWelcomeExperiment, type WelcomeExperiment } from './welcome-experiment-contract';
import type { ViewportBand } from './analytics-viewport';
import { WELCOME_EXPERIMENT_KEY } from './welcome-experiment-key';

function welcomeExperimentEnabled() {
  return import.meta.env?.VITE_WELCOME_PRO_EXPERIMENT !== 'off' && import.meta.env?.VITE_ANALYTICS_ENABLED !== 'false';
}

function storage() {
  if (!welcomeExperimentEnabled()) return;
  const store = window.localStorage;
  if (store.getItem('wm-analytics-opt-out') === '1' || store.getItem('umami.disabled')) {
    store.removeItem(WELCOME_EXPERIMENT_KEY);
    return;
  }
  return store;
}

// Keep only coarse context. Never forward arbitrary stored fields or reroll a
// returning visitor after this experiment's observation window closes.
export function welcomeExperiment(): WelcomeExperiment | undefined {
  try {
    const raw = storage()?.getItem(WELCOME_EXPERIMENT_KEY);
    if (!raw) return;
    return parseWelcomeExperiment(JSON.parse(raw));
  } catch { /* No analytics when browser storage is unavailable. */ }
}

export function assignWelcomeExperiment(channel: WelcomeExperiment['channel'], vw: ViewportBand) {
  try {
    const store = storage();
    if (!store) return;
    const fresh = store.getItem(WELCOME_EXPERIMENT_KEY) === null;
    if (fresh) {
      const arm = Math.random() < 0.5 ? 'control' : 'value';
      store.setItem(WELCOME_EXPERIMENT_KEY, JSON.stringify({ arm, assignedAt: Date.now(), channel, vw }));
    }
    const assignment = welcomeExperiment();
    if (assignment) return { assignment, fresh };
  } catch { /* Keep the existing pricing link on storage failure. */ }
}
