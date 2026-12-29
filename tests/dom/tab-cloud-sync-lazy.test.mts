import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabsState } from '@/services/tab-store';
import type { TabSyncHost } from '@/services/tab-cloud-sync';

function makeTab(id: string, name: string): TabsState['tabs'][number] {
  return {
    id,
    name,
    panelOrder: ['politics'],
    panelSettings: { politics: { name: 'Politics', enabled: true, priority: 1 } },
    bottomSet: [],
  };
}

function makeHost(getState: () => TabsState | null): TabSyncHost {
  return {
    captureTabs: () => getState(),
    applyTabs: () => true,
    currentPanelSettings: () => ({}),
    defaultTabName: () => 'Default',
    defaultPanelOrder: () => ['politics'],
    newTabId: () => 'tab-new',
  };
}

describe('tab-cloud-sync-lazy race guards', () => {
  beforeEach(() => {
    vi.doUnmock('@/services/tab-cloud-sync');
    vi.resetModules();
    localStorage.clear();
  });

  it('leaves tabs to account sync only while it runs for the signed-in account', async () => {
    let stop!: (reason: string) => void;
    const willSync = { value: true, windowsShareTabs: false };
    vi.doMock('@/services/tab-cloud-sync', () => ({
      notePageTabsLoaded: vi.fn(),
      notifyTabsChangedLocally: vi.fn(),
      recordTabDeleted: vi.fn(),
      prepareTabSyncSignIn: vi.fn(() => ({ willSync: willSync.value, windowsShareTabs: willSync.windowsShareTabs })),
      startTabSync: vi.fn((_user: string, _host: TabSyncHost, onStopped: typeof stop) => { stop = onStopped; }),
      stopTabSync: vi.fn(),
      signOutTabSync: vi.fn(),
    }));
    const { SITE_VARIANT } = await import('@/config/variant');
    const marker = `worldmonitor-tabs-signed-in-v1:${SITE_VARIANT}`;
    const lazy = await import('@/services/tab-cloud-sync-lazy');
    const start = (cloudSyncEnabled: boolean) => lazy.startTabSyncForUser({
      userId: 'user-a',
      cloudSyncEnabled,
      host: makeHost(() => null),
      onSyncReady: () => {},
      onSyncDisabledOrStopped: () => {},
      isCurrent: () => true,
    });

    expect(lazy.tabsBelongToAccount()).toBe(false);
    localStorage.setItem(marker, 'user-a#1');
    await start(true);
    expect(lazy.tabsBelongToAccount()).toBe(true);
    stop('wrong-account');
    expect(lazy.tabsBelongToAccount()).toBe(true);
    stop('unavailable');
    expect(lazy.tabsBelongToAccount()).toBe(false);
    localStorage.setItem(marker, 'user-b#1');
    expect(lazy.tabsBelongToAccount()).toBe(true);

    localStorage.setItem(marker, 'user-a#2');
    willSync.value = false;
    await start(true);
    expect(lazy.tabsBelongToAccount()).toBe(true);
    willSync.windowsShareTabs = true;
    await start(true);
    expect(lazy.tabsBelongToAccount()).toBe(false);
    willSync.windowsShareTabs = false;
    await start(false);
    expect(lazy.tabsBelongToAccount()).toBe(false);
  });

  it('replays tab deletes made while the first tab-cloud-sync import is still pending', async () => {
    let releaseImport!: () => void;
    const importGate = new Promise<void>((resolve) => {
      releaseImport = resolve;
    });

    const calls: string[] = [];
    const fakeRuntime = {
      notePageTabsLoaded: vi.fn(),
      notifyTabsChangedLocally: vi.fn(() => { calls.push('notify'); }),
      recordTabDeleted: vi.fn((tabId: string) => { calls.push(`delete:${tabId}`); }),
      prepareTabSyncSignIn: vi.fn(() => {
        calls.push('prepare');
        return { willSync: true };
      }),
      startTabSync: vi.fn(() => { calls.push('start'); }),
      stopTabSync: vi.fn(() => { calls.push('stop'); }),
      signOutTabSync: vi.fn(),
    };

    vi.doMock('@/services/tab-cloud-sync', async () => {
      await importGate;
      return fakeRuntime;
    });

    const lazy = await import('@/services/tab-cloud-sync-lazy');
    const host = makeHost(() => ({ activeTabId: 'tab-1', tabs: [makeTab('tab-1', 'Main')] }));

    const startPromise = lazy.startTabSyncForUser({
      userId: 'user-a',
      cloudSyncEnabled: true,
      host,
      onSyncReady: () => { calls.push('ready'); },
      onSyncDisabledOrStopped: () => { calls.push('disabled'); },
      isCurrent: () => true,
    });

    // User deletes a synced tab and edits another while the chunk is loading.
    lazy.recordTabDeleted('tab-deleted-during-load');
    lazy.recordTabDeleted('tab-deleted-during-load');
    lazy.notifyTabsChangedLocally();

    releaseImport();
    await startPromise;

    expect(calls).toEqual([
      'prepare',
      'delete:tab-deleted-during-load',
      'ready',
      'start',
      'notify',
    ]);
  });

  it('captures the departing account tab state before awaiting the lazy import', async () => {
    let releaseImport!: () => void;
    const importGate = new Promise<void>((resolve) => {
      releaseImport = resolve;
    });

    const captureBox: { value: TabsState | null } = { value: null };
    const calls: string[] = [];
    const fakeRuntime = {
      notePageTabsLoaded: vi.fn(),
      notifyTabsChangedLocally: vi.fn(),
      recordTabDeleted: vi.fn(),
      prepareTabSyncSignIn: vi.fn(() => {
        calls.push('prepare-next');
        return { willSync: true };
      }),
      startTabSync: vi.fn(() => { calls.push('start-next'); }),
      stopTabSync: vi.fn(),
      signOutTabSync: vi.fn((host: TabSyncHost) => {
        calls.push('signOut');
        captureBox.value = host.captureTabs();
      }),
    };

    vi.doMock('@/services/tab-cloud-sync', async () => {
      await importGate;
      return fakeRuntime;
    });

    const { SITE_VARIANT } = await import('@/config/variant');
    localStorage.setItem(`worldmonitor-tabs-signed-in-v1:${SITE_VARIANT}`, 'user-prev#1');

    let liveTabs: TabsState = {
      activeTabId: 'tab-prev',
      tabs: [makeTab('tab-prev', 'Prev Account Tab')],
    };
    const host = makeHost(() => liveTabs);

    const lazy = await import('@/services/tab-cloud-sync-lazy');
    lazy.signOutTabSync(host);

    // Visitor creates a new tab while signed out before the chunk finishes loading,
    // and even signs in as user-next before the import resolves.
    liveTabs = {
      activeTabId: 'tab-visitor',
      tabs: [makeTab('tab-prev', 'Prev Account Tab'), makeTab('tab-visitor', 'Signed-Out Work')],
    };
    const nextSignIn = lazy.startTabSyncForUser({
      userId: 'user-next',
      cloudSyncEnabled: true,
      host,
      onSyncReady: () => {},
      onSyncDisabledOrStopped: () => {},
      isCurrent: () => true,
    });

    releaseImport();
    await nextSignIn;
    await lazy.__flushPendingTabSyncDepartureForTests();

    expect(calls).toEqual(['signOut', 'prepare-next', 'start-next']);
    expect(captureBox.value?.tabs.map((t) => t.id)).toEqual(['tab-prev']);
  });

  it('captures page tab owner when notePageTabsLoaded runs before another window switches accounts', async () => {
    let releaseImport!: () => void;
    const importGate = new Promise<void>((resolve) => {
      releaseImport = resolve;
    });

    const noteCalls: Array<string | null | undefined> = [];
    const fakeRuntime = {
      notePageTabsLoaded: vi.fn((owner?: string | null) => { noteCalls.push(owner); }),
      notifyTabsChangedLocally: vi.fn(),
      recordTabDeleted: vi.fn(),
      prepareTabSyncSignIn: vi.fn(() => ({ willSync: true })),
      startTabSync: vi.fn(),
      stopTabSync: vi.fn(),
      signOutTabSync: vi.fn(),
    };

    vi.doMock('@/services/tab-cloud-sync', async () => {
      await importGate;
      return fakeRuntime;
    });

    const { SITE_VARIANT } = await import('@/config/variant');
    const metaKey = `worldmonitor-tabs-sync-v1:${SITE_VARIANT}`;
    localStorage.setItem(metaKey, JSON.stringify({ userId: 'user-a', base: {}, tombstones: [], carried: {} }));

    const lazy = await import('@/services/tab-cloud-sync-lazy');
    lazy.notePageTabsLoaded();

    // Another window switches accounts and overwrites META_KEY before our chunk loads.
    localStorage.setItem(metaKey, JSON.stringify({ userId: 'user-b', base: {}, tombstones: [], carried: {} }));

    const host = makeHost(() => ({ activeTabId: 'tab-1', tabs: [makeTab('tab-1', 'Main')] }));
    const startPromise = lazy.startTabSyncForUser({
      userId: 'user-b',
      cloudSyncEnabled: true,
      host,
      onSyncReady: () => {},
      onSyncDisabledOrStopped: () => {},
      isCurrent: () => true,
    });

    releaseImport();
    await startPromise;

    expect(noteCalls).toEqual(['user-a']);
  });

  it('retains queued tab deletions when the user signs out before the lazy import finishes', async () => {
    let releaseImport!: () => void;
    const importGate = new Promise<void>((resolve) => {
      releaseImport = resolve;
    });

    const receivedSnapshots: Array<{ userId?: string | null; capturedMarker?: string | null; pendingDeletes?: readonly string[] }> = [];
    const fakeRuntime = {
      notePageTabsLoaded: vi.fn(),
      notifyTabsChangedLocally: vi.fn(),
      recordTabDeleted: vi.fn(),
      prepareTabSyncSignIn: vi.fn(() => ({ willSync: true })),
      startTabSync: vi.fn(),
      stopTabSync: vi.fn(),
      signOutTabSync: vi.fn((_host: TabSyncHost, userId?: string | null, snapshot?: { capturedMarker?: string | null; pendingDeletes?: readonly string[] }) => {
        receivedSnapshots.push({
          userId,
          capturedMarker: snapshot?.capturedMarker,
          pendingDeletes: snapshot?.pendingDeletes,
        });
      }),
    };

    vi.doMock('@/services/tab-cloud-sync', async () => {
      await importGate;
      return fakeRuntime;
    });

    const { SITE_VARIANT } = await import('@/config/variant');
    const signedInKey = `worldmonitor-tabs-signed-in-v1:${SITE_VARIANT}`;
    localStorage.setItem(signedInKey, 'user-a#1');

    const host = makeHost(() => ({ activeTabId: 'tab-1', tabs: [makeTab('tab-1', 'Main')] }));
    const lazy = await import('@/services/tab-cloud-sync-lazy');

    const startPromise = lazy.startTabSyncForUser({
      userId: 'user-a',
      cloudSyncEnabled: true,
      host,
      onSyncReady: () => {},
      onSyncDisabledOrStopped: () => {},
      isCurrent: () => false,
    });

    lazy.recordTabDeleted('tab-deleted-before-signout');
    lazy.signOutTabSync(host, 'user-a');

    // Another window signs in user-b before the lazy import finishes.
    localStorage.setItem(signedInKey, 'user-b#2');

    releaseImport();
    await startPromise;
    await lazy.__flushPendingTabSyncDepartureForTests();

    expect(receivedSnapshots).toEqual([
      {
        userId: 'user-a',
        capturedMarker: 'user-a#1',
        pendingDeletes: ['tab-deleted-before-signout'],
      },
    ]);
  });

  it('preserves a newer account sign-in marker when a deferred departure finishes against the real driver', async () => {
    const { SITE_VARIANT } = await import('@/config/variant');
    const signedInKey = `worldmonitor-tabs-signed-in-v1:${SITE_VARIANT}`;
    const metaKey = `worldmonitor-tabs-sync-v1:${SITE_VARIANT}`;

    localStorage.setItem(signedInKey, 'user-b#2');
    localStorage.setItem(metaKey, JSON.stringify({
      userId: 'user-a',
      base: { 'tab-1': { version: 1, hash: 'h1' }, 'tab-del': { version: 1, hash: 'h2' } },
      tombstones: [],
      carried: {},
    }));

    const driver = await import('@/services/tab-cloud-sync');
    driver.__resetTabSyncForTests();

    const host = makeHost(() => ({ activeTabId: 'tab-1', tabs: [makeTab('tab-1', 'Main')] }));
    driver.signOutTabSync(host, null, {
      capturedMarker: 'user-a#1',
      pendingDeletes: ['tab-del'],
    });

    // user-b#2 in another window must remain intact; user-a's tombstone and departure are recorded.
    expect(localStorage.getItem(signedInKey)).toBe('user-b#2');
    const savedMeta = JSON.parse(localStorage.getItem(metaKey) ?? '{}') as {
      tombstones?: string[];
      departed?: string[];
    };
    expect(savedMeta.tombstones).toContain('tab-del');
    expect(savedMeta.departed).toContain('user-a#1');
  });

  it('retains pending departure tombstones in memory when META_KEY write fails and flushes them on retry', async () => {
    const { SITE_VARIANT } = await import('@/config/variant');
    const signedInKey = `worldmonitor-tabs-signed-in-v1:${SITE_VARIANT}`;
    const metaKey = `worldmonitor-tabs-sync-v1:${SITE_VARIANT}`;

    localStorage.setItem(signedInKey, 'user-a#1');
    localStorage.setItem(metaKey, JSON.stringify({
      userId: 'user-a',
      base: { 'tab-1': { version: 1, hash: 'h1' }, 'tab-del': { version: 1, hash: 'h2' } },
      tombstones: [],
      carried: {},
    }));

    const driver = await import('@/services/tab-cloud-sync');
    driver.__resetTabSyncForTests();

    const origSetItem = localStorage.setItem.bind(localStorage);
    let failMetaWrites = true;
    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation((
      key: string,
      value: string,
    ) => {
      if (failMetaWrites && key === metaKey) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return origSetItem(key, value);
    });

    try {
      const host = makeHost(() => ({ activeTabId: 'tab-1', tabs: [makeTab('tab-1', 'Main')] }));
      driver.signOutTabSync(host, 'user-a', {
        capturedMarker: 'user-a#1',
        pendingDeletes: ['tab-del'],
      });

      // First write failed; tombstones are not yet persisted.
      const beforeRetry = JSON.parse(localStorage.getItem(metaKey) ?? '{}') as { tombstones?: string[] };
      expect(beforeRetry.tombstones).toEqual([]);

      // Storage recovers; retrying sign-out flushes both the departure and retained tombstone.
      failMetaWrites = false;
      driver.signOutTabSync(host, 'user-a', { capturedMarker: 'user-a#1' });

      const afterRetry = JSON.parse(localStorage.getItem(metaKey) ?? '{}') as {
        tombstones?: string[];
        departed?: string[];
      };
      expect(afterRetry.tombstones).toContain('tab-del');
      expect(afterRetry.departed).toContain('user-a#1');
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it('persists pre-departure deletes even when another window already recorded departure, while ignoring post-departure deletes', async () => {
    let releaseImport!: () => void;
    const importGate = new Promise<void>((resolve) => {
      releaseImport = resolve;
    });

    const realDriver = await vi.importActual<typeof import('@/services/tab-cloud-sync')>('@/services/tab-cloud-sync');
    realDriver.__resetTabSyncForTests();

    vi.doMock('@/services/tab-cloud-sync', async () => {
      await importGate;
      return realDriver;
    });

    const { SITE_VARIANT } = await import('@/config/variant');
    const signedInKey = `worldmonitor-tabs-signed-in-v1:${SITE_VARIANT}`;
    const metaKey = `worldmonitor-tabs-sync-v1:${SITE_VARIANT}`;

    localStorage.setItem(signedInKey, 'user-a#1');
    localStorage.setItem(metaKey, JSON.stringify({
      userId: 'user-a',
      base: {
        'tab-1': { version: 1, hash: 'h1' },
        'tab-pre-del': { version: 1, hash: 'h2' },
        'tab-post-del': { version: 1, hash: 'h3' },
      },
      tombstones: [],
      carried: {},
    }));

    const lazy = await import('@/services/tab-cloud-sync-lazy');
    const host = makeHost(() => ({
      activeTabId: 'tab-1',
      tabs: [makeTab('tab-1', 'Main'), makeTab('tab-new-after-depart', 'Post Depart')],
    }));

    const startPromise = lazy.startTabSyncForUser({
      userId: 'user-a',
      cloudSyncEnabled: true,
      host,
      onSyncReady: () => {},
      onSyncDisabledOrStopped: () => {},
      isCurrent: () => false,
    });

    // 1. User deletes tab-pre-del BEFORE another window marks user-a#1 departed.
    lazy.recordTabDeleted('tab-pre-del');

    // 2. Another window records user-a#1 as departed with heldBack: ['tab-1'].
    localStorage.setItem(metaKey, JSON.stringify({
      userId: 'user-a',
      base: {
        'tab-1': { version: 1, hash: 'h1' },
        'tab-pre-del': { version: 1, hash: 'h2' },
        'tab-post-del': { version: 1, hash: 'h3' },
      },
      tombstones: [],
      carried: {},
      heldBack: ['tab-1'],
      signedOut: true,
      departed: ['user-a#1'],
    }));

    // 3. A delete AFTER user-a#1 is already departed must not be attributed to user-a.
    lazy.recordTabDeleted('tab-post-del');

    // 4. This window now signs out user-a and finishes loading the driver.
    lazy.signOutTabSync(host, 'user-a');
    releaseImport();
    await startPromise;
    await lazy.__flushPendingTabSyncDepartureForTests();

    const savedMeta = JSON.parse(localStorage.getItem(metaKey) ?? '{}') as {
      tombstones?: string[];
      heldBack?: string[];
      departed?: string[];
    };
    expect(savedMeta.tombstones).toEqual(['tab-pre-del']);
    // Departure recording remains idempotent: existing heldBack is not overwritten.
    expect(savedMeta.heldBack).toEqual(['tab-1']);
    expect(savedMeta.departed).toEqual(['user-a#1']);
  });

  it('replays deletes during a new sign-in when an earlier departure marker was inherited before sign-in started', async () => {
    let releaseImport!: () => void;
    const importGate = new Promise<void>((resolve) => {
      releaseImport = resolve;
    });

    const realDriver = await vi.importActual<typeof import('@/services/tab-cloud-sync')>('@/services/tab-cloud-sync');
    realDriver.__resetTabSyncForTests();
    const startTabSyncSpy = vi.spyOn(realDriver, 'startTabSync').mockImplementation(() => {});

    vi.doMock('@/services/tab-cloud-sync', async () => {
      await importGate;
      return realDriver;
    });

    const { SITE_VARIANT } = await import('@/config/variant');
    const signedInKey = `worldmonitor-tabs-signed-in-v1:${SITE_VARIANT}`;
    const metaKey = `worldmonitor-tabs-sync-v1:${SITE_VARIANT}`;

    // Earlier sign-out left user-a#1 in both SIGNED_IN_KEY and meta.departed.
    localStorage.setItem(signedInKey, 'user-a#1');
    localStorage.setItem(metaKey, JSON.stringify({
      userId: 'user-a',
      base: {
        'tab-1': { version: 1, hash: 'h1' },
        'tab-new-signin-del': { version: 1, hash: 'h2' },
      },
      tombstones: [],
      carried: {},
      signedOut: true,
      departed: ['user-a#1'],
    }));

    const lazy = await import('@/services/tab-cloud-sync-lazy');
    const host = makeHost(() => ({ activeTabId: 'tab-1', tabs: [makeTab('tab-1', 'Main')] }));

    try {
      const startPromise = lazy.startTabSyncForUser({
        userId: 'user-a',
        cloudSyncEnabled: false,
        host,
        onSyncReady: () => {},
        onSyncDisabledOrStopped: () => {},
        isCurrent: () => true,
      });

      // User deletes a tab during the new sign-in before the driver chunk loads.
      lazy.recordTabDeleted('tab-new-signin-del');

      releaseImport();
      await startPromise;

      const savedMeta = JSON.parse(localStorage.getItem(metaKey) ?? '{}') as {
        tombstones?: string[];
        departed?: string[];
      };
      expect(savedMeta.tombstones).toEqual(['tab-new-signin-del']);
      expect(savedMeta.departed).toBeUndefined();
      expect(localStorage.getItem(signedInKey)).not.toBe('user-a#1');
    } finally {
      startTabSyncSpy.mockRestore();
    }
  });

  it('parses DEPARTED_KEY JSON array in lazy boot capture so a queue drained before chunk load still stamps the boot hash', async () => {
    let releaseImport!: () => void;
    const importGate = new Promise<void>((resolve) => {
      releaseImport = resolve;
    });

    const realDriver = await vi.importActual<typeof import('@/services/tab-cloud-sync')>('@/services/tab-cloud-sync');
    realDriver.__resetTabSyncForTests();
    const startTabSyncSpy = vi.spyOn(realDriver, 'startTabSync').mockImplementation(() => {});

    vi.doMock('@/services/tab-cloud-sync', async () => {
      await importGate;
      return realDriver;
    });

    const { SITE_VARIANT } = await import('@/config/variant');
    const metaKey = `worldmonitor-tabs-sync-v1:${SITE_VARIANT}`;
    const departedKey = `worldmonitor-tabs-departed-v1:${SITE_VARIANT}`;
    const liveTabs = { activeTabId: 'tab-1', tabs: [makeTab('tab-1', 'A synced')] };

    // A's departure exists only in DEPARTED_KEY (JSON array) when the layout mounts.
    localStorage.setItem(departedKey, JSON.stringify(['user-a#1']));
    localStorage.setItem(metaKey, JSON.stringify({
      userId: 'user-a',
      base: {},
      tombstones: [],
      carried: {},
    }));

    const lazy = await import('@/services/tab-cloud-sync-lazy');
    lazy.notePageTabsLoaded(liveTabs);

    // Another window drains DEPARTED_KEY before this window's driver chunk loads,
    // recording user-a#1 in META_KEY with heldBack=['tab-1'] and no hash.
    localStorage.removeItem(departedKey);
    localStorage.setItem(metaKey, JSON.stringify({
      userId: 'user-a',
      base: {},
      tombstones: [],
      carried: {},
      signedOut: true,
      heldBack: ['tab-1'],
      departed: ['user-a#1'],
    }));

    // Signed-out user edits tab-1, then user-b signs in (triggering chunk load).
    const host = makeHost(() => ({ activeTabId: 'tab-1', tabs: [makeTab('tab-1', 'B edit')] }));
    try {
      const startPromise = lazy.startTabSyncForUser({
        userId: 'user-b',
        cloudSyncEnabled: true,
        host,
        onSyncReady: () => {},
        onSyncDisabledOrStopped: () => {},
        isCurrent: () => true,
      });

      releaseImport();
      await startPromise;

      const savedMeta = JSON.parse(localStorage.getItem(metaKey) ?? '{}') as {
        heldBackHashes?: Record<string, string>;
      };
      expect(savedMeta.heldBackHashes?.['tab-1']).toBeTruthy();
    } finally {
      startTabSyncSpy.mockRestore();
    }
  });

  it('bounds a hanging tab-cloud-sync chunk load so sign-in handoff does not wait indefinitely', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.doMock('@/services/tab-cloud-sync', () => new Promise(() => {}));

    try {
      const lazy = await import('@/services/tab-cloud-sync-lazy');
      const onSyncReady = vi.fn();
      const onSyncDisabledOrStopped = vi.fn();
      const host = makeHost(() => ({ activeTabId: 'tab-1', tabs: [makeTab('tab-1', 'Main')] }));

      const startPromise = lazy.startTabSyncForUser({
        userId: 'user-timeout',
        cloudSyncEnabled: true,
        host,
        onSyncReady,
        onSyncDisabledOrStopped,
        isCurrent: () => true,
      });

      await vi.advanceTimersByTimeAsync(6_000);
      await startPromise;

      expect(onSyncReady).not.toHaveBeenCalled();
      expect(onSyncDisabledOrStopped).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
    }
  });
});
