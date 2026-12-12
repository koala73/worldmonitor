import { toIso2 } from '@/utils/country-codes';
import { normalizeSoftWallTrigger, type SoftWallTrigger } from '@/services/analytics';
import { getBeat, normalizeBeatId, type BeatId } from '../../shared/beats';

export type { SoftWallTrigger };

export const SOFT_WALL_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
export const SOFT_WALL_INTENT_TTL_MS = 15 * 60 * 1000;
export const COUNTRY_BRIEF_SOFT_WALL_THRESHOLD = 3;
export const WORKSPACE_SAVE_TOGGLE_THRESHOLD = 2;

export const WM_BEAT_SOFT_WALL_OPEN_TRIAL = 'wm-beat-soft-wall-open-trial';
export const WM_BEAT_SOFT_WALL_DISMISSED = 'wm-beat-soft-wall-dismissed';
export const WM_LATEST_BRIEF_OPEN_TRIAL = 'wm-latest-brief-open-trial';

export interface BeatSoftWallOpenTrialDetail {
  userId: string;
  beatId: BeatId;
}

export interface LatestBriefOpenTrialDetail {
  userId: string;
}

/**
 * Canonical mapping from horizontal intelligence dashboard panels to their
 * flagship beat. Used to attach earned beat soft-walls and record the most
 * recently engaged beat for Day-0 onboarding pre-selection.
 */
export const HORIZONTAL_PANEL_BEATS: Readonly<Record<string, BeatId>> = {
  // Energy & Oil/Gas
  'energy-complex': 'energy',
  energy: 'energy',
  'oil-inventories': 'energy',
  'energy-crisis': 'energy',
  'energy-disruptions': 'energy',
  'energy-risk-overview': 'energy',
  'pipeline-status': 'energy',
  'storage-facility-map': 'energy',
  'fuel-shortages': 'energy',
  'grid-disruption-clock': 'energy',
  // Shipping & Chokepoints
  'supply-chain': 'shipping',
  'chokepoint-strip': 'shipping',
  'hormuz-tracker': 'shipping',
  'ukmto-incidents': 'shipping',
  'china-corridors': 'shipping',
  // Commodities & Supply Chains
  commodities: 'commodities',
  'commodities-news': 'commodities',
  'gold-intelligence': 'commodities',
  'fao-food-price-index': 'commodities',
  'fuel-prices': 'commodities',
  'trade-policy': 'commodities',
  // Conflict, Military & Airspace
  'military-correlation': 'conflict',
  'escalation-correlation': 'conflict',
  'ucdp-events': 'conflict',
  'satellite-fires': 'conflict',
  'strategic-posture': 'conflict',
  // Cyber & Critical Infrastructure
  cascade: 'cyber',
  security: 'cyber',
  'service-status': 'cyber',
  // Macro, Rates & Geopolitical Markets
  economic: 'macro',
  'macro-signals': 'macro',
  'macro-tiles': 'macro',
  'economic-calendar': 'macro',
  'economic-correlation': 'macro',
  fsi: 'macro',
  'yield-curve': 'macro',
  fx: 'macro',
  'economic-news': 'macro',
};

export function getBeatForPanel(panelId: string): BeatId | null {
  return Object.prototype.hasOwnProperty.call(HORIZONTAL_PANEL_BEATS, panelId)
    ? (HORIZONTAL_PANEL_BEATS[panelId] ?? null)
    : null;
}

const LAST_VIEWED_COUNTRY_KEY = 'wm-soft-wall-last-country-v1';
const LAST_VIEWED_BEAT_KEY = 'wm-soft-wall-last-beat-v1';
const BRIEF_OPENS_SESSION_KEY = 'wm-soft-wall-brief-opens-v1';
const FOLLOW_BAR_DISMISSED_SESSION_KEY = 'wm-soft-wall-follow-bar-dismissed-v1';
const PENDING_FOLLOW_KEY = 'wm-soft-wall-pending-follow-v1';
const PENDING_BEAT_FOLLOW_KEY = 'wm-soft-wall-pending-beat-follow-v1';
const PENDING_ATTRIBUTION_KEY = 'wm-soft-wall-attribution-v1';
const WORKSPACE_TOGGLES_SESSION_KEY = 'wm-soft-wall-workspace-toggles-v1';

export type CooldownTrigger = 'country-brief-3rd' | 'workspace-save' | 'beat-panel-follow';

const COOLDOWN_KEYS: Record<CooldownTrigger, string> = {
  'country-brief-3rd': 'wm-soft-wall-cooldown-country-brief-3rd-v1',
  'workspace-save': 'wm-soft-wall-cooldown-workspace-save-v1',
  'beat-panel-follow': 'wm-soft-wall-cooldown-beat-panel-follow-v1',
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
  accountId?: string;
}

export interface PendingBeatFollowIntent {
  beatId: BeatId;
  beatLabel: string;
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

export function recordBeatPanelViewed(
  beatId: BeatId,
  stores?: SoftWallStores,
): void {
  const normalized = normalizeBeatId(beatId);
  if (!normalized) return;
  safeSet(getSession(stores), LAST_VIEWED_BEAT_KEY, normalized);
}

export function getLastViewedBeat(stores?: SoftWallStores): BeatId | null {
  const raw = safeGet(getSession(stores), LAST_VIEWED_BEAT_KEY);
  return normalizeBeatId(raw);
}

const memoryCooldowns = new Map<CooldownTrigger, number>();

export function isSoftWallOnCooldown(
  trigger: CooldownTrigger,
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
  trigger: CooldownTrigger,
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
      ...(typeof parsed.accountId === 'string' && parsed.accountId ? { accountId: parsed.accountId } : {}),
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

export function claimPendingCountryFollow(
  accountId: string,
  stores?: SoftWallStores,
): PendingCountryFollowIntent | null {
  const intent = readFreshPendingFollow(stores);
  if (!intent || intent.accountId === accountId) return intent;
  const session = getSession(stores);
  if (intent.accountId) {
    safeRemove(session, PENDING_FOLLOW_KEY);
    return null;
  }
  const claimed = { ...intent, accountId };
  const stamped = JSON.stringify(claimed);
  safeSet(session, PENDING_FOLLOW_KEY, stamped);
  if (safeGet(session, PENDING_FOLLOW_KEY) === stamped) return claimed;
  // The stamp did not stick. Keep the follow for this account in memory only, so
  // an unbound copy is never left for the next account on this tab to claim.
  safeRemove(session, PENDING_FOLLOW_KEY);
  return safeGet(session, PENDING_FOLLOW_KEY) === null ? claimed : null;
}

export function consumePendingCountryFollow(
  stores?: SoftWallStores,
): PendingCountryFollowIntent | null {
  const intent = readFreshPendingFollow(stores);
  if (!intent) return null;
  safeRemove(getSession(stores), PENDING_FOLLOW_KEY);
  return intent;
}

export function capturePendingBeatFollow(
  beatId: BeatId,
  stores?: SoftWallStores,
): boolean {
  const normalized = normalizeBeatId(beatId);
  if (!normalized) return false;
  const beat = getBeat(normalized);
  const intent: PendingBeatFollowIntent = {
    beatId: normalized,
    beatLabel: beat?.label ?? normalized,
    savedAt: getNow(stores),
  };
  safeSet(getSession(stores), PENDING_BEAT_FOLLOW_KEY, JSON.stringify(intent));
  return true;
}

function readFreshPendingBeatFollow(stores?: SoftWallStores): PendingBeatFollowIntent | null {
  const session = getSession(stores);
  const raw = safeGet(session, PENDING_BEAT_FOLLOW_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PendingBeatFollowIntent>;
    const normalized = normalizeBeatId(parsed.beatId);
    const savedAt = typeof parsed.savedAt === 'number' ? parsed.savedAt : NaN;
    if (!normalized || !Number.isFinite(savedAt)) {
      safeRemove(session, PENDING_BEAT_FOLLOW_KEY);
      return null;
    }
    if (getNow(stores) - savedAt > SOFT_WALL_INTENT_TTL_MS) {
      safeRemove(session, PENDING_BEAT_FOLLOW_KEY);
      return null;
    }
    const beat = getBeat(normalized);
    return {
      beatId: normalized,
      beatLabel:
        typeof parsed.beatLabel === 'string' && parsed.beatLabel.trim()
          ? parsed.beatLabel.trim()
          : (beat?.label ?? normalized),
      savedAt,
    };
  } catch {
    safeRemove(session, PENDING_BEAT_FOLLOW_KEY);
    return null;
  }
}

export function peekPendingBeatFollow(
  stores?: SoftWallStores,
): PendingBeatFollowIntent | null {
  return readFreshPendingBeatFollow(stores);
}

export function consumePendingBeatFollow(
  stores?: SoftWallStores,
): PendingBeatFollowIntent | null {
  const intent = readFreshPendingBeatFollow(stores);
  if (!intent) return null;
  safeRemove(getSession(stores), PENDING_BEAT_FOLLOW_KEY);
  return intent;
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
    return typeof parsed.trigger === 'string' ? normalizeSoftWallTrigger(parsed.trigger) : null;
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
