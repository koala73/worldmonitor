import { afterEach, expect, it, vi } from 'vitest';
import { EventHandlerManager } from '@/app/event-handlers';
import { STORAGE_KEYS } from '@/config';
import { saveMcpPanel } from '@/services/mcp-store';
import { saveWidget } from '@/services/widget-store';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it('retries a failed title write without overwriting preferences saved in another window', () => {
  const id = 'cw-watch';
  const live = { name: 'Old', enabled: true, priority: 3 };
  const ctx = { panelSettings: { [id]: live } };
  const sync = Reflect.get(EventHandlerManager.prototype, 'syncPanelName').bind({ ctx }) as (id: string, title: string) => void;
  const stored = { ...live, enabled: false, priority: 1 };
  localStorage.setItem(STORAGE_KEYS.panels, JSON.stringify({ [id]: stored }));
  vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw new DOMException('full', 'QuotaExceededError'); });

  sync(id, 'New');
  expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.panels)!)[id]).toEqual(stored);
  sync(id, 'New');
  expect(live.name).toBe('New');
  expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.panels)!)[id]).toEqual({ ...stored, name: 'New' });
});

it('reports failed basic widget and MCP saves before their titles can be published', async () => {
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
  const common = { title: 'New', createdAt: 1, updatedAt: 2 };
  await expect(saveWidget({
    ...common, id: 'cw-watch', tier: 'basic', html: '<p>Watch</p>', prompt: 'Watch', accentColor: null, conversationHistory: [],
  })).rejects.toThrow('Failed to save basic widget');
  expect(saveMcpPanel({
    ...common, id: 'mcp-watch', serverUrl: 'https://example.com', customHeaders: {}, toolName: 'watch', toolArgs: {}, refreshIntervalMs: 60000,
  })).toBe(false);
});
