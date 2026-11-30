import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Command } from '@/config/commands';

const trackMock = vi.fn();

vi.mock('@/services/analytics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/analytics')>();
  return {
    ...actual,
    track: (...args: unknown[]) => trackMock(...args),
  };
});

import { EventHandlerManager } from '@/app/event-handlers';
import { SearchSelectionDispatcher } from '@/app/search-selection-dispatcher';

describe('search telemetry instrumentation (#11544)', () => {
  let manager: EventHandlerManager | null = null;

  beforeEach(() => {
    trackMock.mockReset();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    manager?.destroy();
    manager = null;
  });

  it('emits search-open with source=keyboard when Cmd/Ctrl+K opens search, not when closing', () => {
    let modalOpen = false;
    const openSearch = vi.fn(() => {
      modalOpen = !modalOpen;
    });
    const ctx = {
      searchModal: { isOpen: () => modalOpen },
      panels: {},
      panelSettings: {},
      mapLayers: {},
      newsPanels: {},
      isDesktopApp: false,
      container: document.body,
    } as never;

    manager = new EventHandlerManager(ctx, { openSearch } as never);
    manager.setupSearchControls();

    // First Cmd+K opens modal -> emits search-open
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, cancelable: true }));
    expect(openSearch).toHaveBeenCalledTimes(1);
    expect(trackMock).toHaveBeenCalledWith('search-open', { source: 'keyboard' });

    // Second Cmd+K closes modal -> does NOT emit search-open
    trackMock.mockClear();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }));
    expect(openSearch).toHaveBeenCalledTimes(2);
    expect(trackMock).not.toHaveBeenCalled();

    // Cmd+Shift+K is ignored
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, shiftKey: true, cancelable: true }));
    expect(openSearch).toHaveBeenCalledTimes(2);
    expect(trackMock).not.toHaveBeenCalled();
  });

  it('does not count a cancelling second Cmd+K while searchModal is still lazy-loading', () => {
    const openSearch = vi.fn();
    const ctx = {
      searchModal: null,
      panels: {},
      panelSettings: {},
      mapLayers: {},
      newsPanels: {},
      isDesktopApp: false,
      container: document.body,
    } as never;

    manager = new EventHandlerManager(ctx, { openSearch } as never);
    manager.setupSearchControls();

    // 1st Cmd+K before load -> emits search-open
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, cancelable: true }));
    expect(trackMock).toHaveBeenCalledTimes(1);

    // 2nd Cmd+K before load cancels pending open -> does NOT emit search-open
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, cancelable: true }));
    expect(trackMock).toHaveBeenCalledTimes(1);
  });

  it('emits search-result-selected with closed command:<category> vocabulary from applyCommand', async () => {
    const trackSearchResultSelected = vi.fn();
    const mapLayers: Record<string, boolean> = { conflicts: false };
    const dispatcher = new SearchSelectionDispatcher({
      ctx: {
        map: {
          setView: vi.fn(),
          setCenter: vi.fn(),
          setLayers: vi.fn(),
          enableLayer: vi.fn(),
          setTimeRange: vi.fn(),
          isGlobeMode: () => false,
          isDeckGLActive: () => true,
        },
        panelSettings: { markets: { enabled: true } },
        mapLayers,
        newsPanels: {},
        unifiedSettings: { open: vi.fn() },
      } as never,
      getVariant: () => 'full',
      hasPremiumAccess: () => true,
      openCountryBriefByCode: vi.fn(() => true),
      enablePanel: vi.fn(() => true),
      trackSearchResultSelected,
      trackCountrySelected: vi.fn(),
      runWithAgentAnalyticsSuppressed: (cb) => cb(),
      suppressNextAgentPanelView: vi.fn(),
      resolveExecutableNewsPanel: vi.fn(() => null),
      openArticle: vi.fn(() => true),
      saveToStorage: vi.fn(),
      setTheme: vi.fn(),
      openExternalLink: vi.fn(),
      setTimeout: (cb, delay) => setTimeout(cb, delay),
      clearTimeout: (timer) => clearTimeout(timer),
    });

    const cases: Array<[Command, string]> = [
      [{ id: 'nav:mena', keywords: ['mena'], label: 'Map: MENA', icon: '', category: 'navigate' }, 'command:nav'],
      [{ id: 'country-map:UA', keywords: ['ukraine'], label: 'Ukraine', icon: '', category: 'navigate' }, 'command:nav'],
      [{ id: 'panel:markets', keywords: ['markets'], label: 'Panel: Markets', icon: '', category: 'panels' }, 'command:panel'],
      [{ id: 'layer:conflicts', keywords: ['conflicts'], label: 'Conflicts', icon: '', category: 'layers' }, 'command:layer'],
      [{ id: 'layers:minimal', keywords: ['minimal'], label: 'Minimal', icon: '', category: 'layers' }, 'command:layers'],
      [{ id: 'country:UA', keywords: ['ukraine'], label: 'Ukraine', icon: '', category: 'country' }, 'command:country'],
      [{ id: 'view:dark', keywords: ['dark'], label: 'Dark', icon: '', category: 'view' }, 'command:view'],
      [{ id: 'time:24h', keywords: ['24h'], label: '24h', icon: '', category: 'actions' }, 'command:actions'],
    ];

    for (const [cmd, expectedType] of cases) {
      trackSearchResultSelected.mockClear();
      dispatcher.handleCommand(cmd);
      expect(trackSearchResultSelected).toHaveBeenCalledWith(expectedType, { includeAttribution: true });
    }

    // Programmatic/WebMCP path preserves privacy restriction (includeAttribution: false)
    trackSearchResultSelected.mockClear();
    const programmaticCmd: Command = {
      id: 'view:dark',
      keywords: ['dark'],
      label: 'Dark',
      icon: '',
      category: 'view',
    };
    const match = {
      kind: 'command' as const,
      score: 3,
      title: 'Dark',
      subtitle: 'View',
      command: programmaticCmd,
    };
    await dispatcher.selectProgrammaticMatch(match, () => match);
    expect(trackSearchResultSelected).toHaveBeenCalledWith('command:view', { includeAttribution: false });
  });
});
