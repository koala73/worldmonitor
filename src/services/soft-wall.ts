import { toIso2 } from '@/utils/country-codes';
import type { SoftWallTrigger } from '@/services/analytics';

export type { SoftWallTrigger };

export const SOFT_WALL_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
export const SOFT_WALL_INTENT_TTL_MS = 15 * 60 * 1000;
export const COUNTRY_BRIEF_SOFT_WALL_THRESHOLD = 3;
export const WORKSPACE_SAVE_TOGGLE_THRESHOLD = 2;

const LAST_VIEWED_COUNTRY_KEY = 'wm-soft-wall-last-country-v1';
const BRIEF_OPENS_SESSION_KEY = 'wm-soft-wall-brief-opens-v1';
const FOLLOW_BAR_DISMISSED_SESSION_KEY = 'wm-soft-wall-follow-bar-dismissed-v1';
const PENDING_FOLLOW_KEY = 'wm-soft-wall-pending-follow-v1';
const PENDING_ATTRIBUTION_KEY = 'wm-soft-wall-attribution-v1';
const WORKSPACE_TOGGLES_SESSION_KEY = 'wm-soft-wall-workspace-toggles-v1';

const COOLDOWN_KEYS: Record<'country-brief-3rd' | 'workspace-save', string> = {
  'country-brief-3rd': 'wm-soft-wall-cooldown-country-brief-3rd-v1',
  'workspace-save': 'wm-soft-wall-cooldown-workspace-save-v1',
};

export interface SoftWallStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ViewedCountry {
  code: string;
  name: string;
}

export interface PendingCountryFollowIntent {
  countryCode: string;
  countryName: string;
  savedAt: number;
}

export interface PendingSoftWallAttribution {
  trigger: SoftWallTrigger;
  savedAt: number;
}

export interface SoftWallStores {
  session?: SoftWallStorage | null;
  local?: SoftWallStorage | null;
  now?: () => number;
}

function defaultSessionStorage(): SoftWallStorage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

function defaultLocalStorage(): SoftWallStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function getSession(stores?: SoftWallStores): SoftWallStorage | null {
  return stores?.session === undefined ? defaultSessionStorage() : stores.session;
}

function getLocal(stores?: SoftWallStores): SoftWallStorage | null {
  return stores?.local === undefined ? defaultLocalStorage() : stores.local;
}

function getNow(stores?: SoftWallStores): number {
  return (stores?.now ?? Date.now)();
}

function safeGet(storage: SoftWallStorage | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(storage: SoftWallStorage | null, key: string, value: string): void {
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

function safeRemove(storage: SoftWallStorage | null, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage access errors.
  }
}

export function recordCountryBriefViewed(
  code: string,
  name: string,
  stores?: SoftWallStores,
): void {
  const iso = toIso2(code);
  if (!iso) return;
  const cleanName = name.trim() || iso;
  safeSet(
    getSession(stores),
    LAST_VIEWED_COUNTRY_KEY,
    JSON.stringify({ code: iso, name: cleanName }),
  );
}

export function getLastViewedCountry(stores?: SoftWallStores): ViewedCountry | null {
  const raw = safeGet(getSession(stores), LAST_VIEWED_COUNTRY_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ViewedCountry>;
    const iso = typeof parsed.code === 'string' ? toIso2(parsed.code) : null;
    if (!iso) return null;
    const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : iso;
    return { code: iso, name };
  } catch {
    return null;
  }
}

const memoryCooldowns = new Map<'country-brief-3rd' | 'workspace-save', number>();

export function isSoftWallOnCooldown(
  trigger: 'country-brief-3rd' | 'workspace-save',
  stores?: SoftWallStores,
): boolean {
  const now = getNow(stores);
  const raw = safeGet(getLocal(stores), COOLDOWN_KEYS[trigger]);
  if (raw) {
    const ts = Number(raw);
    if (Number.isFinite(ts) && now - ts < SOFT_WALL_COOLDOWN_MS) return true;
  }
  if (!stores) {
    const memTs = memoryCooldowns.get(trigger);
    if (memTs !== undefined && now - memTs < SOFT_WALL_COOLDOWN_MS) return true;
  }
  return false;
}

export function markSoftWallCooldown(
  trigger: 'country-brief-3rd' | 'workspace-save',
  stores?: SoftWallStores,
): void {
  const now = getNow(stores);
  const local = getLocal(stores);
  let persisted = false;
  if (local) {
    try {
      local.setItem(COOLDOWN_KEYS[trigger], String(now));
      persisted = true;
    } catch {
      persisted = false;
    }
  }
  if (!persisted && !stores) {
    memoryCooldowns.set(trigger, now);
  }
}

export function isFollowBarDismissedForSession(stores?: SoftWallStores): boolean {
  return safeGet(getSession(stores), FOLLOW_BAR_DISMISSED_SESSION_KEY) === '1';
}

export function dismissFollowBarForSession(stores?: SoftWallStores): void {
  safeSet(getSession(stores), FOLLOW_BAR_DISMISSED_SESSION_KEY, '1');
}

export function recordAnonymousCountryBriefOpen(stores?: SoftWallStores): {
  openCount: number;
  shouldShowBanner: boolean;
} {
  const session = getSession(stores);
  const prev = Number(safeGet(session, BRIEF_OPENS_SESSION_KEY) ?? '0');
  const openCount = (Number.isFinite(prev) && prev > 0 ? prev : 0) + 1;
  safeSet(session, BRIEF_OPENS_SESSION_KEY, String(openCount));

  if (openCount < COUNTRY_BRIEF_SOFT_WALL_THRESHOLD) {
    return { openCount, shouldShowBanner: false };
  }
  if (isSoftWallOnCooldown('country-brief-3rd', stores)) {
    return { openCount, shouldShowBanner: false };
  }
  markSoftWallCooldown('country-brief-3rd', stores);
  return { openCount, shouldShowBanner: true };
}

export function capturePendingCountryFollow(
  countryCode: string,
  countryName: string,
  stores?: SoftWallStores,
): boolean {
  const iso = toIso2(countryCode);
  if (!iso) return false;
  const intent: PendingCountryFollowIntent = {
    countryCode: iso,
    countryName: countryName.trim() || iso,
    savedAt: getNow(stores),
  };
  safeSet(getSession(stores), PENDING_FOLLOW_KEY, JSON.stringify(intent));
  return true;
}

function readFreshPendingFollow(stores?: SoftWallStores): PendingCountryFollowIntent | null {
  const session = getSession(stores);
  const raw = safeGet(session, PENDING_FOLLOW_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PendingCountryFollowIntent>;
    const iso = typeof parsed.countryCode === 'string' ? toIso2(parsed.countryCode) : null;
    const savedAt = typeof parsed.savedAt === 'number' ? parsed.savedAt : NaN;
    if (!iso || !Number.isFinite(savedAt)) {
      safeRemove(session, PENDING_FOLLOW_KEY);
      return null;
    }
    if (getNow(stores) - savedAt > SOFT_WALL_INTENT_TTL_MS) {
      safeRemove(session, PENDING_FOLLOW_KEY);
      return null;
    }
    return {
      countryCode: iso,
      countryName:
        typeof parsed.countryName === 'string' && parsed.countryName.trim()
          ? parsed.countryName.trim()
          : iso,
      savedAt,
    };
  } catch {
    safeRemove(session, PENDING_FOLLOW_KEY);
    return null;
  }
}

export function peekPendingCountryFollow(
  stores?: SoftWallStores,
): PendingCountryFollowIntent | null {
  return readFreshPendingFollow(stores);
}

export function consumePendingCountryFollow(
  stores?: SoftWallStores,
): PendingCountryFollowIntent | null {
  const intent = readFreshPendingFollow(stores);
  if (!intent) return null;
  safeRemove(getSession(stores), PENDING_FOLLOW_KEY);
  return intent;
}

export function clearPendingCountryFollow(stores?: SoftWallStores): void {
  safeRemove(getSession(stores), PENDING_FOLLOW_KEY);
}

export function recordSoftWallAttribution(
  trigger: SoftWallTrigger,
  stores?: SoftWallStores,
): void {
  const payload: PendingSoftWallAttribution = {
    trigger,
    savedAt: getNow(stores),
  };
  safeSet(getSession(stores), PENDING_ATTRIBUTION_KEY, JSON.stringify(payload));
}

export function consumeSoftWallAttribution(stores?: SoftWallStores): SoftWallTrigger | null {
  const session = getSession(stores);
  const raw = safeGet(session, PENDING_ATTRIBUTION_KEY);
  if (!raw) return null;
  safeRemove(session, PENDING_ATTRIBUTION_KEY);
  try {
    const parsed = JSON.parse(raw) as Partial<PendingSoftWallAttribution>;
    const savedAt = typeof parsed.savedAt === 'number' ? parsed.savedAt : NaN;
    if (!Number.isFinite(savedAt) || getNow(stores) - savedAt > SOFT_WALL_INTENT_TTL_MS) {
      return null;
    }
    if (
      parsed.trigger === 'country-brief-follow' ||
      parsed.trigger === 'country-brief-3rd' ||
      parsed.trigger === 'workspace-save'
    ) {
      return parsed.trigger;
    }
    return null;
  } catch {
    return null;
  }
}

export function recordAnonymousWorkspaceCustomization(
  kind: 'toggle' | 'mission-preset',
  stores?: SoftWallStores,
): boolean {
  if (isSoftWallOnCooldown('workspace-save', stores)) {
    return false;
  }
  const session = getSession(stores);
  const prev = Number(safeGet(session, WORKSPACE_TOGGLES_SESSION_KEY) ?? '0');
  const next =
    kind === 'mission-preset'
      ? Math.max(prev, WORKSPACE_SAVE_TOGGLE_THRESHOLD)
      : (Number.isFinite(prev) && prev > 0 ? prev : 0) + 1;
  safeSet(session, WORKSPACE_TOGGLES_SESSION_KEY, String(next));

  if (next < WORKSPACE_SAVE_TOGGLE_THRESHOLD) {
    return false;
  }
  return true;
}

export function markWorkspaceSavePromptShown(stores?: SoftWallStores): void {
  markSoftWallCooldown('workspace-save', stores);
}
