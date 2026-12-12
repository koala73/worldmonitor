import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelsData, NotionTargetListResult } from '@/services/notification-channels';

import { initTestI18n } from './helpers/i18n.mts';

const channelMocks = vi.hoisted(() => ({
  setWebhookChannel: vi.fn(),
  setTeamsChannel: vi.fn(),
  sendChannelTest: vi.fn(),
  createPairingToken: vi.fn(),
  getChannelsData: vi.fn(),
  saveAlertRules: vi.fn(),
  deleteChannel: vi.fn(),
  setEmailChannel: vi.fn(),
  startNotionOAuth: vi.fn(),
  listNotionTargets: vi.fn<() => Promise<NotionTargetListResult>>(),
  saveNotionConfig: vi.fn(),
}));

vi.mock('@/services/push-notifications', () => ({
  isWebPushSupported: () => true,
  getPushPermission: () => 'default',
  subscribeToPush: vi.fn(),
  unsubscribeFromPush: vi.fn(),
}));

vi.mock('@/services/notification-channels', () => ({
  getChannelsData: channelMocks.getChannelsData,
  saveAlertRules: channelMocks.saveAlertRules,
  createPairingToken: channelMocks.createPairingToken,
  setEmailChannel: channelMocks.setEmailChannel,
  setWebhookChannel: channelMocks.setWebhookChannel,
  setTeamsChannel: channelMocks.setTeamsChannel,
  sendChannelTest: channelMocks.sendChannelTest,
  startSlackOAuth: vi.fn(),
  startDiscordOAuth: vi.fn(),
  startNotionOAuth: channelMocks.startNotionOAuth,
  listNotionTargets: channelMocks.listNotionTargets,
  saveNotionConfig: channelMocks.saveNotionConfig,
  deleteChannel: channelMocks.deleteChannel,
  setQuietHours: vi.fn(),
  setDigestSettings: vi.fn(),
  setNotificationConfig: vi.fn(),
  IncompatibleDeliveryError: class IncompatibleDeliveryError extends Error {},
  NotionConnectionChangedError: class NotionConnectionChangedError extends Error {},
}));

vi.mock('@/services/clerk', () => ({
  getCurrentClerkUser: () => ({ id: 'user_notion', email: 'notion@worldmonitor.test' }),
}));

vi.mock('@/services/entitlements', () => ({
  hasTier: () => true,
  getEntitlementState: () => ({ features: { tier: 1 } }),
  onEntitlementChange: () => () => {},
  getEntitlementVerificationStatus: () => 'ready',
  onEntitlementVerificationChange: (cb: (status: string) => void) => {
    cb('ready');
    return () => {};
  },
}));

vi.mock('@/services/market-watchlist', () => ({
  getMarketWatchlistEntries: () => [],
}));

vi.mock('@/utils/country-chip-picker', () => ({
  loadFollowedCountriesSafe: () => [],
  mountCountryChipPicker: () => ({
    getValue: () => [],
    setValue: () => {},
    destroy: () => {},
  }),
}));

vi.mock('uqr', () => ({
  renderSVG: () => '<svg></svg>',
}));

import { renderNotificationsSettings } from '@/services/notifications-settings';

const DS_ID = '22222222-2222-2222-2222-222222222222';
const cleanups: Array<() => void> = [];

async function mount(data: ChannelsData): Promise<HTMLElement> {
  channelMocks.getChannelsData.mockResolvedValue(data);
  const container = document.createElement('div');
  const rendered = renderNotificationsSettings({ isSignedIn: true });
  container.innerHTML = rendered.html;
  document.body.appendChild(container);
  cleanups.push(rendered.attach(container));
  await vi.waitFor(() => {
    expect(container.querySelector<HTMLElement>('#usNotifContent')?.style.display).toBe('block');
  });
  return container;
}

describe('notifications settings — Notion OAuth channel', () => {
  beforeAll(async () => {
    await initTestI18n();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    channelMocks.saveAlertRules.mockResolvedValue({ enabled: true });
    channelMocks.saveNotionConfig.mockResolvedValue(undefined);
    channelMocks.sendChannelTest.mockResolvedValue(undefined);
    document.body.innerHTML = '';
  });

  afterAll(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('renders Connect Notion when disconnected', async () => {
    const container = await mount({ channels: [], alertRules: [] });
    const row = container.querySelector<HTMLElement>('[data-channel-type="notion"]');
    expect(row).not.toBeNull();
    expect(row?.querySelector<HTMLButtonElement>('#usConnectNotion')?.textContent).toContain('Connect Notion');
  });

  it('configures a Notion destination + update_latest_brief mode and sends a test page', async () => {
    channelMocks.listNotionTargets.mockResolvedValue({
      targets: [{ id: DS_ID, type: 'data_source', title: 'Daily Intel Briefs', titleProperty: 'title' }],
      hasMore: false,
    });

    const container = await mount({
      channels: [
        {
          channelType: 'notion',
          verified: true,
          linkedAt: 100,
          notionWorkspaceName: 'Mosaik Desk',
        },
      ],
      alertRules: [],
    });

    const row = container.querySelector<HTMLElement>('[data-channel-type="notion"]')!;
    expect(row.textContent).toContain('Mosaik Desk');
    expect(row.textContent).toContain('Choose a destination page or database');

    const configureBtn = row.querySelector<HTMLButtonElement>('#usNotionConfigure')!;
    configureBtn.click();

    await vi.waitFor(() => {
      const saveBtn = container.querySelector<HTMLButtonElement>('#usNotionConfigSave');
      expect(saveBtn?.disabled).toBe(false);
    });

    const targetSelect = container.querySelector<HTMLSelectElement>('#usNotionTarget')!;
    expect(targetSelect.options.length).toBe(1);
    expect(targetSelect.options[0]?.textContent).toContain('Daily Intel Briefs');

    const modeSelect = container.querySelector<HTMLSelectElement>('#usNotionWriteMode')!;
    modeSelect.value = 'update_latest_brief';

    // Next reload reflects saved destination + mode.
    channelMocks.getChannelsData.mockResolvedValue({
      channels: [
        {
          channelType: 'notion',
          verified: true,
          linkedAt: 100,
          notionWorkspaceName: 'Mosaik Desk',
          notionTargetId: DS_ID,
          notionTargetType: 'data_source',
          notionTargetTitle: 'Daily Intel Briefs',
          notionTitleProperty: 'Title',
          notionWriteMode: 'update_latest_brief',
        },
      ],
      alertRules: [],
    });

    container.querySelector<HTMLButtonElement>('#usNotionConfigSave')!.click();

    await vi.waitFor(() => {
      expect(channelMocks.saveNotionConfig).toHaveBeenCalledWith(
        {
          notionTargetId: DS_ID,
          notionTargetType: 'data_source',
          notionTargetTitle: 'Daily Intel Briefs',
          notionTitleProperty: 'title',
          notionWriteMode: 'update_latest_brief',
          expectedLinkedAt: 100,
        },
        'user_notion',
        expect.any(AbortSignal),
      );
    });

    await vi.waitFor(() => {
      const updatedRow = container.querySelector<HTMLElement>('[data-channel-type="notion"]');
      expect(updatedRow?.textContent).toContain('Daily Intel Briefs');
      expect(updatedRow?.textContent).toContain('Update latest brief');
      expect(updatedRow?.querySelector('#usNotionTest')).not.toBeNull();
    });

    const testBtn = container.querySelector<HTMLButtonElement>('#usNotionTest')!;
    testBtn.click();
    await vi.waitFor(() => {
      expect(channelMocks.sendChannelTest).toHaveBeenCalledWith('notion', expect.any(AbortSignal));
      expect(testBtn.textContent).toBe('Test sent');
    });
  });

  it('preserves the saved destination when absent from the returned target batch', async () => {
    const OTHER_PAGE = '55555555-5555-5555-5555-555555555555';
    channelMocks.listNotionTargets.mockResolvedValue({
      targets: [{ id: OTHER_PAGE, type: 'page', title: 'Recently Edited Page' }],
      hasMore: false,
    });

    const container = await mount({
      channels: [
        {
          channelType: 'notion',
          verified: true,
          linkedAt: 100,
          notionWorkspaceName: 'Mosaik Desk',
          notionTargetId: DS_ID,
          notionTargetType: 'data_source',
          notionTargetTitle: 'Older Shared DB',
          notionTitleProperty: 'title',
          notionWriteMode: 'create_page',
        },
      ],
      alertRules: [],
    });

    container.querySelector<HTMLButtonElement>('#usNotionConfigure')!.click();
    await vi.waitFor(() => {
      expect(container.querySelector<HTMLButtonElement>('#usNotionConfigSave')?.disabled).toBe(false);
    });

    const targetSelect = container.querySelector<HTMLSelectElement>('#usNotionTarget')!;
    expect(targetSelect.value).toBe(DS_ID);
    expect(targetSelect.options[0]?.textContent).toContain('Older Shared DB (saved)');

    container.querySelector<HTMLSelectElement>('#usNotionWriteMode')!.value = 'update_latest_brief';
    container.querySelector<HTMLButtonElement>('#usNotionConfigSave')!.click();

    await vi.waitFor(() => {
      expect(channelMocks.saveNotionConfig).toHaveBeenCalledWith(
        {
          notionTargetId: DS_ID,
          notionTargetType: 'data_source',
          notionTargetTitle: 'Older Shared DB',
          notionTitleProperty: 'title',
          notionWriteMode: 'update_latest_brief',
          expectedLinkedAt: 100,
        },
        'user_notion',
        expect.any(AbortSignal),
      );
    });
  });

  it('shows OAuth startup errors, loads paginated targets on demand, and keeps save disabled across Cancel/reopen while saving', async () => {
    // 1. OAuth startup failure surfaces a visible error and restores the button.
    const fakePopup = { closed: false, close: vi.fn(), focus: vi.fn() } as unknown as Window;
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(fakePopup);
    channelMocks.startNotionOAuth.mockRejectedValueOnce(new Error('Notion OAuth is temporarily unavailable.'));

    const disconnectedContainer = await mount({ channels: [], alertRules: [] });
    const connectBtn = disconnectedContainer.querySelector<HTMLButtonElement>('#usConnectNotion')!;
    connectBtn.click();

    await vi.waitFor(() => {
      const row = disconnectedContainer.querySelector<HTMLElement>('[data-channel-type="notion"]');
      expect(row?.querySelector('.us-notif-error')?.textContent).toContain('Notion OAuth is temporarily unavailable.');
      expect(connectBtn.textContent).toBe('Connect Notion');
    });
    openSpy.mockRestore();

    // 2. Paginated targets render Load more and append next batch with cursor; pending save blocks Save across Cancel/reopen.
    const PAGE_1 = '66666666-6666-6666-6666-666666666666';
    const PAGE_2 = '77777777-7777-7777-7777-777777777777';
    channelMocks.listNotionTargets
      .mockResolvedValueOnce({
        targets: [{ id: PAGE_1, type: 'page', title: 'Page 1' }],
        hasMore: true,
        nextCursor: 'cur-next',
      })
      .mockResolvedValueOnce({
        targets: [{ id: PAGE_2, type: 'page', title: 'Page 2' }],
        hasMore: false,
      })
      .mockResolvedValueOnce({
        targets: [{ id: PAGE_1, type: 'page', title: 'Page 1' }, { id: PAGE_2, type: 'page', title: 'Page 2' }],
        hasMore: false,
      });

    let resolveSave!: () => void;
    channelMocks.saveNotionConfig.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveSave = resolve; }));

    const container = await mount({
      channels: [{ channelType: 'notion', verified: true, linkedAt: 100, notionWorkspaceName: 'Mosaik Desk' }],
      alertRules: [],
    });

    container.querySelector<HTMLButtonElement>('#usNotionConfigure')!.click();
    await vi.waitFor(() => {
      const loadMoreWrap = container.querySelector<HTMLElement>('#usNotionLoadMoreWrap');
      expect(loadMoreWrap?.style.display).toBe('flex');
    });

    container.querySelector<HTMLButtonElement>('#usNotionLoadMore')!.click();
    await vi.waitFor(() => {
      expect(channelMocks.listNotionTargets).toHaveBeenCalledWith(expect.any(AbortSignal), { cursor: 'cur-next' });
      const targetSelect = container.querySelector<HTMLSelectElement>('#usNotionTarget')!;
      expect(targetSelect.options.length).toBe(2);
    });

    // Click Save, then Cancel, then reopen Configure before Save finishes → Save stays disabled while in flight.
    container.querySelector<HTMLButtonElement>('#usNotionConfigSave')!.click();
    container.querySelector<HTMLButtonElement>('#usNotionConfigCancel')!.click();
    await vi.waitFor(() => {
      expect(container.querySelector<HTMLButtonElement>('#usNotionConfigure')).not.toBeNull();
    });
    container.querySelector<HTMLButtonElement>('#usNotionConfigure')!.click();
    await vi.waitFor(() => {
      const targetSelect = container.querySelector<HTMLSelectElement>('#usNotionTarget');
      expect(targetSelect?.disabled).toBe(false);
    });
    const reopenedSaveBtn = container.querySelector<HTMLButtonElement>('#usNotionConfigSave')!;
    expect(reopenedSaveBtn.disabled).toBe(true);
    expect(reopenedSaveBtn.textContent).toBe('Saving...');

    resolveSave();
    await vi.waitFor(() => {
      expect(channelMocks.saveNotionConfig).toHaveBeenCalledTimes(1);
    });
  });
});
