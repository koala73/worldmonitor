export const CLOUD_PREFS_APPLIED_EVENT = 'wm:cloud-prefs-applied';
export const CLOUD_PREFS_READY_EVENT = 'wm:cloud-prefs-ready';
export const CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT = 'wm:cloud-prefs-sign-in-terminal';

export interface CloudPrefsAppliedDetail<K extends string = string> {
  keys: K[];
  syncVersion?: number;
}
