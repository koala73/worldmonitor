import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  type AiFlowSettings,
  setAiFlowSetting,
  subscribeAiFlowChange,
} from '@/services/ai-flow-settings';

const BROWSER_MODEL_KEY = 'wm-ai-flow-browser-model';
const CLOUD_LLM_KEY = 'wm-ai-flow-cloud-llm';
const HEADLINE_MEMORY_KEY = 'wm-headline-memory';

/** What this tab sees when another tab writes: the shared value moves, then a `storage` event arrives. */
function writeFromAnotherTab(key: string, newValue: string | null): void {
  const oldValue = localStorage.getItem(key);
  if (newValue === null) localStorage.removeItem(key);
  else localStorage.setItem(key, newValue);
  window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue }));
}

describe('AI settings changed in another tab (#12861)', () => {
  let changes: Array<keyof AiFlowSettings | undefined>;
  let unsubscribe: () => void;

  function subscribe(): void {
    unsubscribe = subscribeAiFlowChange((key) => changes.push(key));
  }

  beforeEach(() => {
    localStorage.clear();
    changes = [];
    unsubscribe = () => {};
  });
  afterEach(() => {
    unsubscribe();
    localStorage.clear();
  });

  it.each([
    ['browserModel', BROWSER_MODEL_KEY, 'true'],
    ['headlineMemory', HEADLINE_MEMORY_KEY, 'true'],
    ['cloudLlm', CLOUD_LLM_KEY, 'false'],
  ] as const)('reports %s when it is switched and switched back', (setting, key, flipped) => {
    subscribe();
    writeFromAnotherTab(key, flipped);
    expect(changes).toEqual([setting]);
    writeFromAnotherTab(key, flipped === 'true' ? 'false' : 'true');
    expect(changes).toEqual([setting, setting]);
  });

  it('ignores a write that leaves the setting as it was', () => {
    subscribe();
    writeFromAnotherTab(CLOUD_LLM_KEY, 'true'); // the default, now stored
    writeFromAnotherTab(BROWSER_MODEL_KEY, 'false');
    expect(changes).toEqual([]);
  });

  it('ignores other storage keys and the settings no AI consumer reads', () => {
    subscribe();
    writeFromAnotherTab('wm-unrelated', 'true');
    writeFromAnotherTab('wm-map-news-flash', 'false');
    writeFromAnotherTab('wm-badge-animation', 'true');
    expect(changes).toEqual([]);
  });

  it('reports only the settings that changed when another tab clears storage', () => {
    localStorage.setItem(BROWSER_MODEL_KEY, 'true');
    localStorage.setItem(CLOUD_LLM_KEY, 'true');
    subscribe();
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(changes).toEqual(['browserModel']);
  });

  it('reports a change made in this tab once, and still sees the other tab undo it', () => {
    subscribe();
    setAiFlowSetting('browserModel', true);
    expect(changes).toEqual(['browserModel']);
    writeFromAnotherTab(BROWSER_MODEL_KEY, 'false');
    expect(changes).toEqual(['browserModel', 'browserModel']);
  });

  it('stops listening after unsubscribe', () => {
    subscribe();
    unsubscribe();
    writeFromAnotherTab(BROWSER_MODEL_KEY, 'true');
    setAiFlowSetting('headlineMemory', true);
    expect(changes).toEqual([]);
  });
});
