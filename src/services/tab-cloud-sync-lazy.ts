/**
 * Lazy loader for the dashboard tab-sync driver (`tab-cloud-sync.ts` +
 * `tab-sync-merge.ts`, ~74 kB src).
 *
 * Anonymous visitors never sync dashboard tabs, so keeping the driver behind a
 * dynamic import keeps both modules out of the deferred App bundle while
 * preserving exact sign-in, departure, and delete semantics for signed-in users.
 */

import { SITE_VARIANT } from '@/config/variant';
import { readStoredTabs, type TabsState } from '@/services/tab-store';
import { safeStorageGetChecked } from '@/utils/safe-storage';
import type { TabSyncHost } from './tab-cloud-sync';
import {
  getLoadedTabCloudSyncRuntime,
  registerTabCloudSyncRuntime,
  type TabCloudSyncRuntime,
} from './tab-cloud-sync-registry';

export type { TabSyncHost };

const META_KEY = `worldmonitor-tabs-sync-v1:${SITE_VARIANT}`;
const SIGNED_IN_KEY = `worldmonitor-tabs-signed-in-v1:${SITE_VARIANT}`;
const DEPARTED_KEY = `worldmonitor-tabs-departed-v1:${SITE_VARIANT}`;
/** Must match `UNKNOWN_ACCOUNT` in `tab-cloud-sync.ts`. */
const UNKNOWN_ACCOUNT = '\u0000unknown';

/** The signed-in account this page runs no tab sync for (turned off, not loaded, or given up). */
let unsyncedAccount: string | null = null;

/**
 * An account is signed in and account sync carries tab changes between
 * windows. With sync not running for it, the windows share the stored tabs
 * themselves, as they do signed out.
 */
export function tabsBelongToAccount(): boolean {
  const signedIn = safeStorageGetChecked(SIGNED_IN_KEY);
  if (!signedIn.ok) return true;
  return Boolean(signedIn.value) && markerAccount(signedIn.value) !== unsyncedAccount;
}

let loadPromise: Promise<TabCloudSyncRuntime> | null = null;
let pageTabsOwnerCaptured = false;
let capturedPageTabsOwner: string | null = null;
let capturedPageTabsSnapshot: TabsState | null = null;
let capturedPageTabsDeparted: string[] | null = null;
let authGeneration = 0;
let pendingSignInGen: number | null = null;
let pendingSignInUserId: string | null = null;
let pendingSignInInheritedDepartedMarker: string | null = null;
let pendingDeletedTabIds: string[] = [];
let pendingLocalChangeGen: number | null = null;
let pendingDeparture: Promise<void> | null = null;
const pendingDepartureMarkers = new Set<string>();

function markerAccount(marker: string | null): string {
  if (!marker) return '';
  const at = marker.lastIndexOf('#');
  return at < 0 ? marker : marker.slice(0, at);
}

/**
 * Snapshot which account owns the tabs the layout just loaded from storage,
 * mirroring `tab-cloud-sync.ts#notePageTabsLoaded` without importing the
 * driver chunk. Replayed verbatim once the chunk loads so another window
 * switching accounts in the meantime cannot overwrite this page's owner.
 */
function readCurrentPageTabsOwner(): string | null {
  const stored = safeStorageGetChecked(META_KEY);
  if (!stored.ok) return UNKNOWN_ACCOUNT;
  if (stored.value) {
    try {
      const parsed: unknown = JSON.parse(stored.value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const userId = (parsed as { userId?: unknown }).userId;
        if (typeof userId === 'string' && userId.length > 0) return userId;
      }
    } catch { /* unparseable meta falls through to signed-in marker */ }
  }
  const signedIn = safeStorageGetChecked(SIGNED_IN_KEY);
  return signedIn.ok ? markerAccount(signedIn.value) || null : UNKNOWN_ACCOUNT;
}

function cloneTabsState(state: TabsState): TabsState {
  return JSON.parse(JSON.stringify(state)) as TabsState;
}

function clearPendingSignInMutations(): void {
  pendingSignInGen = null;
  pendingSignInUserId = null;
  pendingSignInInheritedDepartedMarker = null;
  pendingDeletedTabIds = [];
  pendingLocalChangeGen = null;
}

function metaNeedsDepartureHashes(liveTabs: TabsState): boolean {
  const stored = safeStorageGetChecked(META_KEY);
  if (!stored.ok || !stored.value) return false;
  try {
    const parsed: unknown = JSON.parse(stored.value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const rec = parsed as {
      signedOut?: unknown;
      heldBack?: unknown;
      heldBackHashes?: Record<string, unknown>;
      foreign?: Record<string, unknown>;
      foreignHashes?: Record<string, unknown>;
    };
    const heldBack = rec.signedOut === true && Array.isArray(rec.heldBack) ? rec.heldBack : null;
    for (const tab of liveTabs.tabs) {
      const needsHeld = heldBack !== null
        && heldBack.includes(tab.id)
        && typeof rec.heldBackHashes?.[tab.id] !== 'string';
      const needsForeign = typeof rec.foreign?.[tab.id] === 'string'
        && typeof rec.foreignHashes?.[tab.id] !== 'string';
      if (needsHeld || needsForeign) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function readCurrentDepartedMarkers(): string[] {
  const markers = new Set<string>(pendingDepartureMarkers);
  const queued = safeStorageGetChecked(DEPARTED_KEY);
  if (queued.ok && queued.value) {
    try {
      const parsed: unknown = JSON.parse(queued.value);
      if (Array.isArray(parsed)) {
        for (const m of parsed) {
          if (typeof m === 'string' && m.length > 0) markers.add(m);
        }
      }
    } catch { /* unparseable queue leaves only pending/meta departures */ }
  }
  const stored = safeStorageGetChecked(META_KEY);
  if (stored.ok && stored.value) {
    try {
      const parsed: unknown = JSON.parse(stored.value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const departed = (parsed as { departed?: unknown }).departed;
        if (Array.isArray(departed)) {
          for (const m of departed) {
            if (typeof m === 'string' && m.length > 0) markers.add(m);
          }
        }
      }
    } catch { /* unparseable meta leaves only pending/queued departures */ }
  }
  return [...markers];
}

function loadTabCloudSync(): Promise<TabCloudSyncRuntime> {
  const loaded = getLoadedTabCloudSyncRuntime();
  if (loaded) return Promise.resolve(loaded);
  if (!loadPromise) {
    loadPromise = import('./tab-cloud-sync')
      .then((mod) => {
        registerTabCloudSyncRuntime(mod);
        if (pageTabsOwnerCaptured) {
          mod.notePageTabsLoaded(capturedPageTabsOwner, capturedPageTabsSnapshot, capturedPageTabsDeparted);
        }
        return mod;
      })
      .catch((err) => {
        loadPromise = null;
        throw err;
      });
  }
  return loadPromise;
}

export function notePageTabsLoaded(liveTabs?: TabsState | null): void {
  const loaded = getLoadedTabCloudSyncRuntime();
  if (loaded) {
    loaded.notePageTabsLoaded(
      undefined,
      liveTabs,
      liveTabs && pendingDepartureMarkers.size > 0 ? readCurrentDepartedMarkers() : undefined,
    );
    return;
  }
  pageTabsOwnerCaptured = true;
  capturedPageTabsOwner = readCurrentPageTabsOwner();
  capturedPageTabsSnapshot = liveTabs ? cloneTabsState(liveTabs) : null;
  capturedPageTabsDeparted = liveTabs ? readCurrentDepartedMarkers() : null;
  if (capturedPageTabsSnapshot && metaNeedsDepartureHashes(capturedPageTabsSnapshot)) {
    void loadTabCloudSync().catch(() => {});
  }
}

export function notifyTabsChangedLocally(): void {
  if (pendingSignInGen === authGeneration) {
    pendingLocalChangeGen = authGeneration;
    return;
  }
  getLoadedTabCloudSyncRuntime()?.notifyTabsChangedLocally();
}

function readDepartedSignInMarker(userId: string): string | null {
  const markerRead = safeStorageGetChecked(SIGNED_IN_KEY);
  if (!markerRead.ok || !markerRead.value) return null;
  const marker = markerRead.value;
  if (markerAccount(marker) !== userId) return null;
  const metaRead = safeStorageGetChecked(META_KEY);
  if (!metaRead.ok || !metaRead.value) return null;
  try {
    const parsed: unknown = JSON.parse(metaRead.value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const departed = (parsed as { departed?: unknown }).departed;
    return Array.isArray(departed) && departed.includes(marker) ? marker : null;
  } catch {
    return null;
  }
}

export function recordTabDeleted(tabId: string): void {
  if (pendingSignInGen === authGeneration) {
    if (pendingSignInUserId) {
      const departedMarker = readDepartedSignInMarker(pendingSignInUserId);
      // Drop deletes only when a *concurrent* departure landed after this
      // sign-in started; an inherited departure from an earlier sign-out will
      // be renewed and cleared by `prepareTabSyncSignIn`.
      if (departedMarker !== null && departedMarker !== pendingSignInInheritedDepartedMarker) {
        return;
      }
    }
    if (!pendingDeletedTabIds.includes(tabId)) pendingDeletedTabIds.push(tabId);
    return;
  }
  getLoadedTabCloudSyncRuntime()?.recordTabDeleted(tabId);
}

export function stopTabSync(): void {
  authGeneration += 1;
  clearPendingSignInMutations();
  getLoadedTabCloudSyncRuntime()?.stopTabSync();
}

/**
 * Prepare and start dashboard tab sync for a signed-in user.
 * Resolves after `prepareTabSyncSignIn` has run (and `startTabSync` if enabled)
 * so callers can sequence `cloudPrefsSignIn` strictly after exclusions are set.
 */
/** Bound chunk import wait inside the 8s cloud-prefs preference handoff window. */
const TAB_SYNC_LOAD_TIMEOUT_MS = 6_000;

function loadTabCloudSyncWithTimeout(): Promise<TabCloudSyncRuntime> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      loadPromise = null;
      reject(new Error(`tab-cloud-sync chunk did not load within ${TAB_SYNC_LOAD_TIMEOUT_MS}ms`));
    }, TAB_SYNC_LOAD_TIMEOUT_MS);
  });
  return Promise.race([loadTabCloudSync(), timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

export async function startTabSyncForUser(options: {
  userId: string;
  cloudSyncEnabled: boolean;
  host: TabSyncHost;
  onSyncReady: () => void;
  onSyncDisabledOrStopped: () => void;
  isCurrent: () => boolean;
}): Promise<void> {
  const gen = ++authGeneration;
  unsyncedAccount = null;
  clearPendingSignInMutations();
  pendingSignInGen = gen;
  pendingSignInUserId = options.userId;
  pendingSignInInheritedDepartedMarker = readDepartedSignInMarker(options.userId);

  if (pendingDeparture) {
    await pendingDeparture;
    if (gen !== authGeneration || !options.isCurrent()) {
      if (pendingSignInGen === gen) clearPendingSignInMutations();
      return;
    }
    pendingSignInInheritedDepartedMarker = readDepartedSignInMarker(options.userId);
  }

  let mod: TabCloudSyncRuntime;
  try {
    mod = await loadTabCloudSyncWithTimeout();
  } catch (err) {
    console.warn('[tab-sync] Failed to load tab-cloud-sync chunk:', err);
    if (pendingSignInGen === gen) clearPendingSignInMutations();
    if (gen === authGeneration && options.isCurrent()) {
      unsyncedAccount = options.userId;
      options.onSyncDisabledOrStopped();
    }
    return;
  }
  if (gen !== authGeneration || !options.isCurrent()) {
    if (pendingSignInGen === gen) clearPendingSignInMutations();
    return;
  }

  const queuedDeletes = pendingSignInGen === gen ? pendingDeletedTabIds.splice(0) : [];
  const hadLocalChange = pendingLocalChangeGen === gen;
  if (pendingSignInGen === gen) clearPendingSignInMutations();

  const { willSync, windowsShareTabs } = mod.prepareTabSyncSignIn(options.userId, options.cloudSyncEnabled, options.host);
  for (const tabId of queuedDeletes) {
    mod.recordTabDeleted(tabId);
  }
  if (!willSync) {
    mod.stopTabSync();
    // With sync on, a refusal can mean the stored tabs are not this page's.
    if (!options.cloudSyncEnabled || windowsShareTabs) unsyncedAccount = options.userId;
    options.onSyncDisabledOrStopped();
    return;
  }
  options.onSyncReady();
  mod.startTabSync(options.userId, options.host, (reason) => {
    if (gen === authGeneration && reason !== 'wrong-account') unsyncedAccount = options.userId;
    options.onSyncDisabledOrStopped();
  });
  if (hadLocalChange) {
    mod.notifyTabsChangedLocally();
  }
}

/**
 * Record a departure on sign-out or initial signed-out settle.
 * Anonymous visits with no prior signed-in marker stay zero-cost (never load
 * the chunk). When the chunk is not yet loaded, captures the departing
 * account's tab state synchronously before awaiting the dynamic import so
 * edits made while loading are never attributed to the previous account.
 */
export function signOutTabSync(host: TabSyncHost, userId?: string | null): void {
  authGeneration += 1;
  unsyncedAccount = null;
  const departingDeletesAccount = (
    pendingSignInUserId !== null
    && (!userId || userId === pendingSignInUserId)
    && pendingDeletedTabIds.length > 0
  )
    ? pendingSignInUserId
    : null;
  const departingDeletes = departingDeletesAccount ? pendingDeletedTabIds.splice(0) : [];
  clearPendingSignInMutations();

  const loaded = getLoadedTabCloudSyncRuntime();
  if (loaded && !pendingDeparture && departingDeletes.length === 0) {
    loaded.signOutTabSync(host, userId);
    return;
  }

  const stored = safeStorageGetChecked(SIGNED_IN_KEY);
  const capturedMarker = stored.ok ? stored.value : null;
  const hasMarker = !stored.ok || Boolean(capturedMarker);
  if (!userId && !hasMarker && departingDeletes.length === 0) return;

  let capturedLocal: TabsState | null = null;
  let captureThrew = false;
  try {
    const live = host.captureTabs();
    capturedLocal = live ? cloneTabsState(live) : null;
  } catch {
    captureThrew = true;
  }
  const capturedStored = !capturedLocal && !captureThrew ? readStoredTabs() : undefined;
  const frozenHost: TabSyncHost = {
    ...host,
    captureTabs: () => {
      if (captureThrew) throw new Error('Tab capture failed at departure');
      return capturedLocal;
    },
  };

  if (capturedMarker) pendingDepartureMarkers.add(capturedMarker);
  const prev = pendingDeparture;
  const departureTask = (async () => {
    if (prev) await prev;
    try {
      const mod = await loadTabCloudSync();
      mod.signOutTabSync(frozenHost, userId, {
        storedTabs: capturedStored,
        capturedMarker,
        pendingDeletes: departingDeletes,
        pendingDeletesAccount: departingDeletesAccount,
      });
    } catch (err) {
      console.warn('[tab-sync] Failed to load tab-cloud-sync for sign-out:', err);
    }
  })();

  const tracked: Promise<void> = departureTask.finally(() => {
    if (capturedMarker) pendingDepartureMarkers.delete(capturedMarker);
    if (pendingDeparture === tracked) pendingDeparture = null;
  });
  pendingDeparture = tracked;
}

/** Test seam: wait for any queued lazy departure to finish. */
export function __flushPendingTabSyncDepartureForTests(): Promise<void> {
  return pendingDeparture ?? Promise.resolve();
}
