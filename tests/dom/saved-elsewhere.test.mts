/**
 * Saves that either failed without telling the visitor, or wrote back a list
 * loaded before another window changed it.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';

vi.mock('@/utils/user-location', () => ({ resolveUserCountryCode: async () => null }));

import type { AppContext } from '@/app/app-context';
import { EventHandlerManager } from '@/app/event-handlers';
import { PanelLayoutManager } from '@/app/panel-layout';
import { STORAGE_KEYS } from '@/config';
import { initLiveChannelsWindow } from '@/live-channels-window';
import { deleteImportedFramework, loadFrameworkLibrary, renameImportedFramework, saveImportedFramework, setActiveFrameworkForPanel } from '@/services/analysis-framework-store';
import type { McpPanelSpec } from '@/services/mcp-store';
import { suppressTrendingTerm } from '@/services/trending-keywords';
import { saveWidget, type CustomWidgetSpec } from '@/services/widget-store';

const NOT_SAVED = "Couldn't save. Allow site data for this site or free up browser storage, then try again.";
const framework = { id: 'f1', name: 'Mine', description: '', systemPromptAppend: 'Think twice.' };

const toast = (): string | null => document.querySelector('.toast-notification')?.textContent ?? null;

beforeAll(() => initTestI18n());
/** Own the store: happy-dom's localStorage does not route through Storage.prototype. */
class MemoryStorage {
  private readonly store = new Map<string, string>();
  refuseWrites = false;
  getItem(key: string): string | null { return this.store.get(key) ?? null; }
  setItem(key: string, value: string): void {
    if (this.refuseWrites) throw new DOMException('blocked', 'SecurityError');
    this.store.set(key, String(value));
  }
  removeItem(key: string): void { this.store.delete(key); }
}
let storage: MemoryStorage;
const read = <T,>(key: string): T => JSON.parse(storage.getItem(key)!) as T;

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('a save the browser refuses', () => {
  it('fails for a basic widget, as it already did for a Pro one', async () => {
    storage.refuseWrites = true;
    const spec = { id: 'w1', title: 'W', html: '<p>x</p>', tier: 'basic', conversationHistory: [] } as unknown as CustomWidgetSpec;
    await expect(saveWidget(spec)).rejects.toThrow();
    await expect(saveWidget({ ...spec, tier: 'pro' })).rejects.toThrow();
  });

  it('fails for an imported framework, so the import form can say so', () => {
    storage.refuseWrites = true;
    expect(() => saveImportedFramework(framework)).toThrow(NOT_SAVED);
  });

  it('is reported for a connected data panel', async () => {
    const layout = Object.assign(Object.create(PanelLayoutManager.prototype), {
      ctx: { isDestroyed: false, panelSettings: {} },
      importPanel: async () => null,
    }) as { addMcpPanel(spec: McpPanelSpec): void };
    storage.refuseWrites = true;
    layout.addMcpPanel({ id: 'mcp-1', title: 'Data', refreshIntervalMs: 60_000 } as McpPanelSpec);
    expect(toast()).toBe(NOT_SAVED);
  });

  it.each(['cw-1', 'mcp-1', 'markets'])('is reported when closing %s, which returns on the next load', (panelId) => {
    vi.stubGlobal('confirm', () => true);
    const container = document.createElement('div');
    const manager = new EventHandlerManager(
      { container, isDestroyed: false, panels: {}, panelSettings: { [panelId]: { name: 'P', enabled: true, priority: 1 } } } as unknown as AppContext,
      {} as never,
    ) as unknown as { setupEventListeners(): void; applyPanelSettings(): void };
    manager.applyPanelSettings = () => {};
    manager.setupEventListeners();
    storage.refuseWrites = true;
    container.dispatchEvent(new CustomEvent('wm:panel-close', { detail: { panelId } }));
    expect(toast()).toBe(NOT_SAVED);
  });

  it('fails for every change to an imported framework', () => {
    saveImportedFramework(framework);
    storage.refuseWrites = true;
    expect(() => renameImportedFramework('f1', 'Other')).toThrow(NOT_SAVED);
    expect(() => deleteImportedFramework('f1')).toThrow(NOT_SAVED);
    expect(() => setActiveFrameworkForPanel('insights', 'f1')).toThrow(NOT_SAVED);
  });

  it('is reported for a live channel change', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    await initLiveChannelsWindow(container);
    storage.refuseWrites = true;
    container.querySelector<HTMLElement>('.live-news-manage-row-remove-x')!.click();
    expect(toast()).toBe(NOT_SAVED);
  });
});

it('an imported framework with a pasted article for a name keeps a usable name', () => {
  const novel = 'long '.repeat(5000);
  const saved = () => loadFrameworkLibrary().find((f) => f.id === 'f1')!;
  saveImportedFramework({ ...framework, name: novel, description: novel });
  expect(saved().name.length).toBeLessThanOrEqual(100);
  expect(saved().description.length).toBeLessThanOrEqual(500);
  renameImportedFramework('f1', novel);
  expect(saved().name.length).toBeLessThanOrEqual(100);
});

describe('two windows', () => {
  it('a trending term muted in the other window stays muted', () => {
    const key = 'worldmonitor-trending-config-v1';
    suppressTrendingTerm('alpha');
    const other = read<{ blockedTerms: string[] }>(key);
    storage.setItem(key, JSON.stringify({ ...other, blockedTerms: [...other.blockedTerms, 'bravo'] }));

    expect(suppressTrendingTerm('charlie').blockedTerms).toEqual(expect.arrayContaining(['alpha', 'bravo', 'charlie']));
  });

  it('a live channel added in the other window survives a change here', async () => {
    const mine = { id: 'custom-hls-1', name: 'Local TV', hlsUrl: 'https://tv.example/live.m3u8' };
    const write = (order: string[]): string => {
      const value = JSON.stringify({ order, custom: [mine], displayNameOverrides: {} });
      storage.setItem(STORAGE_KEYS.liveChannels, value);
      return value;
    };
    write(['custom-hls-1']);
    const container = document.createElement('div');
    document.body.append(container);
    await initLiveChannelsWindow(container);

    const newValue = write(['custom-hls-1', 'bloomberg']);
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEYS.liveChannels, newValue }));
    document.querySelector<HTMLElement>('[data-channel-id="custom-hls-1"] .live-news-manage-row-name')!.click();
    const row = document.querySelector<HTMLElement>('.live-news-manage-row-editing')!;
    row.querySelector<HTMLInputElement>('.live-news-manage-edit-name')!.value = 'Town TV';
    row.querySelector<HTMLButtonElement>('.live-news-manage-save')!.click();

    const saved = read<{ order: string[]; custom: { name: string }[] }>(STORAGE_KEYS.liveChannels);
    expect(saved.order).toEqual(['custom-hls-1', 'bloomberg']);
    expect(saved.custom[0]!.name).toBe('Town TV');
  });

  it('a live channel edit the browser refused to save survives a storage event from another window', async () => {
    const mine = { id: 'custom-hls-1', name: 'Local TV', hlsUrl: 'https://tv.example/live.m3u8' };
    const write = (name: string): string => {
      const value = JSON.stringify({ order: ['custom-hls-1'], custom: [{ ...mine, name }], displayNameOverrides: {} });
      storage.setItem(STORAGE_KEYS.liveChannels, value);
      return value;
    };
    write('Local TV');
    const container = document.createElement('div');
    document.body.append(container);
    await initLiveChannelsWindow(container);

    // Edit fails to persist in this window
    storage.refuseWrites = true;
    document.querySelector<HTMLElement>('[data-channel-id="custom-hls-1"] .live-news-manage-row-name')!.click();
    const row = document.querySelector<HTMLElement>('.live-news-manage-row-editing')!;
    row.querySelector<HTMLInputElement>('.live-news-manage-edit-name')!.value = 'Unsaved TV';
    row.querySelector<HTMLButtonElement>('.live-news-manage-save')!.click();
    expect(toast()).toBe(NOT_SAVED);

    // Another window writes its copy and fires a storage event
    storage.refuseWrites = false;
    const otherValue = write('Other Window TV');
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEYS.liveChannels, newValue: otherValue }));

    // The unsaved local edit stays visible in this window rather than being silently overwritten
    expect(document.querySelector('[data-channel-id="custom-hls-1"] .live-news-manage-row-name')?.textContent).toBe('Unsaved TV');
  });

  it('removes Channel Management document drag listeners when aborted mid-drag', async () => {
    const channelsPayload = JSON.stringify({
      order: ['custom-hls-1', 'bloomberg'],
      custom: [{ id: 'custom-hls-1', name: 'Local TV', hlsUrl: 'https://tv.example/live.m3u8' }],
      displayNameOverrides: {},
    });
    storage.setItem(STORAGE_KEYS.liveChannels, channelsPayload);
    const container = document.createElement('div');
    document.body.append(container);
    const controller = new AbortController();

    let mouseMoveCalls = 0;
    let mouseUpCalls = 0;
    const origAdd = document.addEventListener.bind(document);
    const addSpy = vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
      if ((type === 'mousemove' || type === 'mouseup') && typeof listener === 'function') {
        const wrapped: EventListener = (event) => {
          if (type === 'mousemove') mouseMoveCalls += 1;
          else mouseUpCalls += 1;
          listener(event);
        };
        return origAdd(type, wrapped, options);
      }
      return origAdd(type, listener, options);
    });

    await initLiveChannelsWindow(container, controller.signal);
    addSpy.mockRestore();

    const row = container.querySelector<HTMLElement>('[data-channel-id="custom-hls-1"]')!;
    row.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientY: 10, bubbles: true }));
    document.dispatchEvent(new MouseEvent('mousemove', { clientY: 40, bubbles: true }));
    expect(mouseMoveCalls).toBe(1);

    const setSpy = vi.spyOn(storage, 'setItem');
    controller.abort();
    container.remove();
    document.dispatchEvent(new MouseEvent('mousemove', { clientY: 80, bubbles: true }));
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

    expect(mouseMoveCalls).toBe(1);
    expect(mouseUpCalls).toBe(0);
    expect(setSpy).not.toHaveBeenCalled();
  });
});
