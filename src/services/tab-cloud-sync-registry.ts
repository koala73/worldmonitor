/**
 * Tiny zero-dependency registry linking the lazy `tab-cloud-sync-lazy.ts`
 * facade with `tab-cloud-sync.ts` once the latter is evaluated (whether via
 * dynamic import or direct unit-test import).
 */

import type * as TabCloudSyncNS from './tab-cloud-sync';

export type TabCloudSyncRuntime = Pick<
  typeof TabCloudSyncNS,
  | 'notePageTabsLoaded'
  | 'notifyTabsChangedLocally'
  | 'recordTabDeleted'
  | 'prepareTabSyncSignIn'
  | 'startTabSync'
  | 'stopTabSync'
  | 'signOutTabSync'
>;

let registered: TabCloudSyncRuntime | null = null;

export function registerTabCloudSyncRuntime(runtime: TabCloudSyncRuntime): void {
  registered = runtime;
}

export function getLoadedTabCloudSyncRuntime(): TabCloudSyncRuntime | null {
  return registered;
}
