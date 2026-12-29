/**
 * The two NewsPanel call sites that send a language to the LLM.
 *
 * Separate file from `i18n-zh-tw-behaviour.test.mts` because reaching them
 * needs `@/services` mocked at the module level, and that barrel is on the
 * import path of half the things the other file exercises.
 *
 * What makes these different from the other accessor swaps: the tag is not
 * read here, it is SENT. `translateText(text, lang)` and `generateSummary(…,
 * lang, …)` both put it in front of a model as the language to write in, so a
 * stripped `zh` produces Simplified prose for a Traditional reader no matter
 * how correct the UI around it is. The same value keys the summary cache, so
 * the two scripts have to miss each other's entries as well.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18nEngine } from '@/services/i18n';
import en from '@/locales/en.json';

import { useChineseCatalogue } from './helpers/i18n.mts';

// Parameters are declared so the assertions below can index the recorded call
// by position — `vi.fn(async () => …)` records an empty tuple type.
const translateText = vi.fn(async (_text: string, _targetLang: string): Promise<string | null> => '翻譯結果');
const generateSummary = vi.fn(
  async (_headlines: string[], _onProgress: undefined, _panelId: string, _lang: string, _options?: unknown) =>
    ({ summary: '摘要', provider: 'test', model: 'test', cached: false }),
);

// A full stub rather than `importOriginal`: the real barrel starts workers and
// network clients on import, none of which these two paths touch.
vi.mock('@/services', () => ({
  analysisWorker: { clusterNews: vi.fn(async () => []) },
  enrichWithVelocityML: vi.fn(async (clusters: unknown) => clusters),
  activityTracker: {
    register: vi.fn(),
    unregister: vi.fn(),
    onChange: vi.fn(),
    markAsSeen: vi.fn(),
    markItemsSeen: vi.fn(),
    updateItems: vi.fn(() => []),
    getPreviousVisitTime: vi.fn(() => 0),
    shouldHighlight: vi.fn(() => false),
    isNewItem: vi.fn(() => false),
  },
}));
vi.mock('@/services/summarization', () => ({
  generateSummary,
  translateText,
}));
vi.mock('@/services/related-assets', () => ({
  getClusterAssetContext: vi.fn(() => null),
  MAX_DISTANCE_KM: 100,
  preloadRelatedAssetTables: vi.fn(async () => {}),
}));

// Translation is Pro; the panel re-checks access on these four signals.
const access = vi.hoisted(() => ({ premium: false, desktop: false, ollama: false, listeners: new Set<() => void>() }));
function subscribeAccess(listener: () => void) {
  access.listeners.add(listener);
  return () => { access.listeners.delete(listener); };
}
vi.mock('@/services/auth-state', () => ({ getAuthState: () => ({ user: null }), subscribeAuthState: subscribeAccess }));
vi.mock('@/services/entitlements', () => ({ onEntitlementChange: subscribeAccess }));
vi.mock('@/services/widget-store', () => ({ subscribeWidgetAccess: subscribeAccess }));
vi.mock('@/services/panel-gating', () => ({ hasPremiumAccess: () => access.premium }));
vi.mock('@/services/runtime-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/runtime-config')>()),
  subscribeRuntimeConfig: subscribeAccess,
  isFeatureAvailable: (id: string) => id === 'aiOllama' && access.ollama,
}));
vi.mock('@/services/desktop-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/desktop-runtime')>()),
  isDesktopRuntime: () => access.desktop,
}));

/** The private methods under test, reached without widening the public API. */
interface NewsPanelInternals {
  handleTranslate(element: HTMLElement, text: string): Promise<void>;
  handleSummarize(): Promise<void>;
  currentHeadlines: string[];
  currentBodies: string[];
  lastHeadlineSignature: string;
}

let NewsPanel: typeof import('@/components/NewsPanel')['NewsPanel'];

beforeAll(async () => {
  await useChineseCatalogue('zh-TW');
  i18nEngine.addResourceBundle('en', en);
  ({ NewsPanel } = await import('@/components/NewsPanel'));
});

beforeEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  translateText.mockClear();
  generateSummary.mockClear();
  access.premium = true;
  access.desktop = false;
  access.ollama = false;
  access.listeners.clear();
});

function newPanel(): NewsPanelInternals {
  const panel = new NewsPanel('news', 'News');
  // Both handlers bail on `!this.element?.isConnected` after the await, which
  // is the guard against writing into a panel the user has since closed.
  document.body.appendChild(panel.getElement());
  return panel as unknown as NewsPanelInternals;
}

/** A headline row shaped the way `handleTranslate` walks it. */
function headlineRow(): HTMLElement {
  const item = document.createElement('div');
  item.className = 'item';
  const title = document.createElement('div');
  title.className = 'item-title';
  title.textContent = 'Sanctions package agreed';
  const button = document.createElement('button');
  button.className = 'item-translate-btn';
  item.append(title, button);
  document.body.appendChild(item);
  return button;
}

describe('headline translation target', () => {
  it('disables translation and ignores duplicate activation while a request runs', async () => {
    await useChineseCatalogue('zh-TW');
    const panel = newPanel();
    const button = headlineRow() as HTMLButtonElement;
    let complete!: (value: string) => void;
    translateText.mockImplementationOnce(() => new Promise<string>((resolve) => { complete = resolve; }));

    const pending = panel.handleTranslate(button, 'Sanctions package agreed');
    const disabledWhilePending = button.disabled;
    await panel.handleTranslate(button, 'Sanctions package agreed');
    const requestsWhilePending = translateText.mock.calls.length;
    complete('翻譯結果');
    await pending;

    expect(disabledWhilePending).toBe(true);
    expect(requestsWhilePending).toBe(1);
    expect(button.disabled).toBe(false);
    expect(button.closest('.item')!.querySelector('[role="status"]')).toBeNull();
    expect(button.closest('.item')!.querySelector('.item-title')!.textContent).toBe('翻譯結果');
  });

  for (const failure of ['empty', 'rejected']) {
    it(`shows an actionable error for ${failure} translation and clears it on retry`, async () => {
      await useChineseCatalogue('zh-TW');
      const panel = newPanel();
      const button = headlineRow();
      if (failure === 'empty') translateText.mockResolvedValueOnce(null);
      else translateText.mockRejectedValueOnce(new Error('Provider unavailable'));

      await panel.handleTranslate(button, 'Sanctions package agreed');

      const status = button.closest('.item')!.querySelector('[role="status"]');
      expect(status?.textContent).toBe('翻譯不可用。請檢查 AI 提供商設定並重試。');
      expect(button.textContent).toBe('文');
      expect(button.style.pointerEvents).toBe('auto');
      expect(button.closest('.item')!.querySelector('.item-title')!.textContent).toBe('Sanctions package agreed');

      await panel.handleTranslate(button, 'Sanctions package agreed');

      expect(button.closest('.item')!.querySelector('[role="status"]')).toBeNull();
      expect(button.closest('.item')!.querySelector('.item-title')!.textContent).toBe('翻譯結果');
      expect(button.textContent).toBe('✓');
    });
  }

  it('asks for Traditional Chinese, not the stripped code', async () => {
    await useChineseCatalogue('zh-TW');
    const panel = newPanel();

    await panel.handleTranslate(headlineRow(), 'Sanctions package agreed');

    expect(translateText).toHaveBeenCalledWith('Sanctions package agreed', 'zh-TW');
  });

  it('still asks for Simplified when that is the catalogue', async () => {
    await useChineseCatalogue('zh');
    const panel = newPanel();

    await panel.handleTranslate(headlineRow(), 'Sanctions package agreed');

    expect(translateText).toHaveBeenCalledWith('Sanctions package agreed', 'zh');
  });
});

describe('panel summary target and cache key', () => {
  async function summarize(panel: NewsPanelInternals): Promise<void> {
    panel.currentHeadlines = ['Sanctions package agreed', 'Talks resume in Vienna'];
    panel.currentBodies = [];
    panel.lastHeadlineSignature = 'sig-1';
    await panel.handleSummarize();
  }

  it('sends the full tag as the language to write in', async () => {
    await useChineseCatalogue('zh-TW');
    await summarize(newPanel());

    expect(generateSummary).toHaveBeenCalledTimes(1);
    expect(generateSummary.mock.calls[0]?.[3]).toBe('zh-TW');
  });

  it('caches under a key the other script cannot read', async () => {
    await useChineseCatalogue('zh-TW');
    await summarize(newPanel());
    const traditionalKeys = Object.keys(localStorage).filter((k) => k.startsWith('panel_summary_'));

    await useChineseCatalogue('zh');
    generateSummary.mockClear();
    await summarize(newPanel());
    const allKeys = Object.keys(localStorage).filter((k) => k.startsWith('panel_summary_'));

    // The Simplified run must have gone to the model rather than reading the
    // Traditional summary back out of storage.
    expect(generateSummary).toHaveBeenCalledTimes(1);
    expect(traditionalKeys).toHaveLength(1);
    expect(traditionalKeys[0]).toMatch(/_zh-TW$/);
    expect(allKeys).toHaveLength(2);
  });
});

describe('headline translation is a Pro control', () => {
  const ITEM = {
    source: 'Reuters',
    title: 'Sanctions package agreed',
    link: 'https://example.org/sanctions',
    pubDate: new Date(),
    isAlert: false,
  };

  function renderFlat() {
    const panel = new NewsPanel('news', 'News');
    document.body.appendChild(panel.getElement());
    (panel as unknown as { clusteredMode: boolean }).clusteredMode = false;
    panel.renderNews([ITEM as never]);
    return panel;
  }
  const button = () => document.querySelector<HTMLElement>('.item-translate-btn');
  const setPremium = (premium: boolean) => {
    access.premium = premium;
    for (const listener of access.listeners) listener();
  };

  it('offers no translate control to a free reader', async () => {
    access.premium = false;
    renderFlat();
    await vi.waitFor(() => expect(document.querySelector('.item-title')).not.toBeNull());
    expect(button()).toBeNull();
  });

  it('offers the control once Pro access resolves, and removes it when access ends', async () => {
    access.premium = false;
    renderFlat();
    await vi.waitFor(() => expect(document.querySelector('.item-title')).not.toBeNull());
    setPremium(true);
    await vi.waitFor(() => expect(button()).not.toBeNull());
    setPremium(false);
    await vi.waitFor(() => expect(button()).toBeNull());
  });

  it('offers the control to a free desktop reader with a local model', async () => {
    Object.assign(access, { premium: false, desktop: true, ollama: true });
    renderFlat();
    await vi.waitFor(() => expect(button()).not.toBeNull());
  });

  it('sends no translation for a free reader even from a stale control', async () => {
    access.premium = false;
    const panel = newPanel();
    await panel.handleTranslate(headlineRow(), 'Sanctions package agreed');
    expect(translateText).not.toHaveBeenCalled();
  });

  it('stops listening for access changes once destroyed', () => {
    const panel = renderFlat();
    expect(access.listeners.size).toBeGreaterThan(0);
    panel.destroy();
    expect(access.listeners.size).toBe(0);
  });
});
