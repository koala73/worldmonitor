export const CLOUD_PREFS_APPLIED_EVENT = 'wm:cloud-prefs-applied';

export interface CloudPrefsAppliedDetail<K extends string = string> {
  keys: K[];
  syncVersion?: number;
}
