/**
 * A pasted article must not be stored in browser storage, drawn as a label, or
 * cut without a word when it is sent. Each field stops where its text stops
 * being used; the two question boxes stop at the length the server reads.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';

vi.mock('@/services/analytics', async (original) => ({ ...await original<object>(), track: vi.fn() }));
vi.mock('@/services/premium-fetch', () => ({ premiumFetch: vi.fn(async () => Response.json({})) }));
vi.mock('@/utils/user-location', () => ({ resolveUserCountryCode: async () => null }));

import { AirlineIntelPanel } from '@/components/AirlineIntelPanel';
import { AviationCommandBar } from '@/components/AviationCommandBar';
import { ChatAnalystPanel } from '@/components/ChatAnalystPanel';
import { DeductionPanel } from '@/components/DeductionPanel';
import { closeMcpConnectModal, openMcpConnectModal } from '@/components/McpConnectModal';
import { TelegramIntelPanel } from '@/components/TelegramIntelPanel';
import { closeWidgetChatModal, openWidgetChatModal } from '@/components/WidgetChatModal';
import { STORAGE_KEYS } from '@/config';
import { initLiveChannelsWindow } from '@/live-channels-window';

type Panel = { getElement(): HTMLElement };
const mount = (panel: Panel): void => { document.body.append(panel.getElement()); };

beforeAll(() => initTestI18n());
afterEach(() => {
  closeMcpConnectModal();
  closeWidgetChatModal();
  document.body.replaceChildren();
  localStorage.clear();
});

async function openChannels(): Promise<void> {
  localStorage.setItem(STORAGE_KEYS.liveChannels, JSON.stringify({
    order: ['custom-hls-1'],
    custom: [{ id: 'custom-hls-1', name: 'Local TV', hlsUrl: 'https://tv.example/live.m3u8' }],
    displayNameOverrides: {},
  }));
  const container = document.createElement('div');
  document.body.append(container);
  await initLiveChannelsWindow(container);
}

describe('free-text fields refuse a pasted article', () => {
  it.each<[string, string, number, () => void | Promise<void>]>([
    ['aviation command', '#aviation-cmd-input', 200, () => { new AviationCommandBar().open(); }],
    ['flight tracker', '#trackQueryInput', 20, async () => {
      const panel = new AirlineIntelPanel();
      mount(panel);
      (panel as unknown as { notifyConnected(): void }).notifyConnected();
      panel.getElement().querySelector<HTMLElement>('.panel-tab[data-tab="tracking"]')!.click();
    }],
    ['analyst question', '.chat-analyst-input', 500, () => mount(new ChatAnalystPanel())],
    ['deduction question', '.deduction-input', 500, () => mount(new DeductionPanel())],
    ['deduction context', '.deduction-geo-input', 2000, () => mount(new DeductionPanel())],
    ['widget request', '.widget-chat-input', 2000, () => openWidgetChatModal({ mode: 'create', tier: 'pro', onComplete: vi.fn() })],
    ['connected panel title', '.mcp-panel-title', 100, () => openMcpConnectModal({ onComplete: vi.fn() })],
    ['connected panel server', '.mcp-server-url', 2048, () => openMcpConnectModal({ onComplete: vi.fn() })],
    ['connected panel key', '.mcp-api-key', 8192, () => openMcpConnectModal({ onComplete: vi.fn() })],
    ['connected panel headers', '.mcp-auth-header', 8192, () => openMcpConnectModal({ onComplete: vi.fn() })],
    ['connected panel arguments', '.mcp-tool-args', 20000, () => openMcpConnectModal({ onComplete: vi.fn() })],
    ['Telegram channel', '.telegram-intel-input', 200, () => mount(new TelegramIntelPanel())],
    ['new live channel name', '#liveChannelsName', 100, openChannels],
    ['new live channel link', '#liveChannelsHandle', 2048, openChannels],
    ['new live channel stream', '#liveChannelsHlsUrl', 2048, openChannels],
    ['edited live channel link', '.live-news-manage-edit-handle', 2048, async () => {
      await openChannels();
      document.querySelector<HTMLElement>('.live-news-manage-row-name')!.click();
    }],
    ['edited live channel name', '.live-news-manage-edit-name', 100, async () => {
      await openChannels();
      document.querySelector<HTMLElement>('.live-news-manage-row-name')!.click();
    }],
  ])('%s', async (_name, selector, limit, open) => {
    await open();
    const field = await vi.waitFor(() => {
      const found = document.querySelector<HTMLInputElement>(selector);
      expect(found).not.toBeNull();
      return found!;
    });
    expect(field.maxLength).toBe(limit);
  });
});
