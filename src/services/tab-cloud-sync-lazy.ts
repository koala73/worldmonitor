/**
 * Lazy loader for the dashboard tab-sync driver (`tab-cloud-sync.ts` +
 * `tab-sync-merge.ts`, ~74 kB src).
 *
 * Anonymous visitors never sync dashboard tabs, so keeping the driver behind a
 * dynamic import keeps both modules out of the deferred App bundle while
 * preserving exact sign-in, departure, and delete semantics for signed-in users.
 */

import { SITE_VARIANT } from '@/config/variant';
import { safeStorageGetChecked } from '@/utils/safe-storage';
import type { TabSyncHost } from './tab-cloud-sync';
import {
  getLoadedTabCloudSyncRuntime,
  registerTabCloudSyncRuntime,
  type TabCloudSyncRuntime,
} from './tab-cloud-sync-registry';

export type { TabSyncHost };

const SIGNED_IN_KEY = `worldmonitor-tabs-signed-in-v1:${SITE_VARIANT}`;

let loadPromise: Promise<TabCloudSyncRuntime> | null = null;
let pageTabsLoaded = false;
let authGeneration = 0;

function loadTabCloudSync(): Promise<TabCloudSyncRuntime> {
  const loaded = getLoadedTabCloudSyncRuntime();
  if (loaded) return Promise.resolve(loaded);
  if (!loadPromise) {
    loadPromise = import('./tab-cloud-sync')
      .then((mod) => {
        registerTabCloudSyncRuntime(mod);
        if (pageTabsLoaded) mod.notePageTabsLoaded();
        return mod;
      })
      .catch((err) => {
        loadPromise = null;
        throw err;
      });
  }
  return loadPromise;
}

export function notePageTabsLoaded(): void {
  pageTabsLoaded = true;
  getLoadedTabCloudSyncRuntime()?.notePageTabsLoaded();
}

export function notifyTabsChangedLocally(): void {
  getLoadedTabCloudSyncRuntime()?.notifyTabsChangedLocally();
}

export function recordTabDeleted(tabId: string): void {
  getLoadedTabCloudSyncRuntime()?.recordTabDeleted(tabId);
}

export function stopTabSync(): void {
  authGeneration += 1;
  getLoadedTabCloudSyncRuntime()?.stopTabSync();
}

/**
 * Prepare and start dashboard tab sync for a signed-in user.
 * Resolves after `prepareTabSyncSignIn` has run (and `startTabSync` if enabled)
 * so callers can sequence `cloudPrefsSignIn` strictly after exclusions are set.
 */
export async function startTabSyncForUser(options: {
  userId: string;
  cloudSyncEnabled: boolean;
  host: TabSyncHost;
  onSyncReady: () => void;
  onSyncDisabledOrStopped: () => void;
  isCurrent: () => boolean;
}): Promise<void> {
  const gen = ++authGeneration;
  let mod: TabCloudSyncRuntime;
  try {
    mod = await loadTabCloudSync();
  } catch (err) {
    console.warn('[tab-sync] Failed to load tab-cloud-sync chunk:', err);
    if (gen === authGeneration && options.isCurrent()) {
      options.onSyncDisabledOrStopped();
    }
    return;
  }
  if (gen !== authGeneration || !options.isCurrent()) return;
  const { willSync } = mod.prepareTabSyncSignIn(options.userId, options.cloudSyncEnabled, options.host);
  if (!willSync) {
    mod.stopTabSync();
    options.onSyncDisabledOrStopped();
    return;
  }
  options.onSyncReady();
  mod.startTabSync(options.userId, options.host, options.onSyncDisabledOrStopped);
}

/**
 * Record a departure on sign-out or initial signed-out settle.
 * Anonymous visits with no prior signed-in marker stay zero-cost (never load
 * the chunk).
 */
export function signOutTabSync(host: TabSyncHost, userId?: string | null): void {
  const gen = ++authGeneration;
  const loaded = getLoadedTabCloudSyncRuntime();
  if (loaded) {
    loaded.signOutTabSync(host, userId);
    return;
  }
  const stored = safeStorageGetChecked(SIGNED_IN_KEY);
  const hasMarker = !stored.ok || Boolean(stored.value);
  if (!userId && !hasMarker) return;
  void loadTabCloudSync()
    .then((mod) => {
      if (gen !== authGeneration) return;
      mod.signOutTabSync(host, userId);
    })
    .catch((err) => {
      console.warn('[tab-sync] Failed to load tab-cloud-sync for sign-out:', err);
    });
}
