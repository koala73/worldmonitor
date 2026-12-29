/** Tab-scoped invitation state shared by dashboard capture and sign-in recovery. */
export const BUSINESS_INVITE_STORAGE_KEY = 'wm-business-invite-pending';

export interface PendingBusinessInvite {
  grantId: string;
  token: string;
  /** Absent for a Business seat invite. */
  kind?: 'enterprise';
}

let memoryInvite: PendingBusinessInvite | null = null;
let cleanupPending = false;

function storage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

function isInvite(value: unknown): value is PendingBusinessInvite {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.grantId === 'string' && record.grantId.length > 0
    && typeof record.token === 'string' && record.token.length > 0
    && (record.kind === undefined || record.kind === 'enterprise');
}

function sameInvite(a: PendingBusinessInvite, b: PendingBusinessInvite): boolean {
  return a.grantId === b.grantId && a.token === b.token && a.kind === b.kind;
}

export function storePendingBusinessInvite(invite: PendingBusinessInvite): void {
  cleanupPending = false;
  memoryInvite = invite;
  try {
    storage()?.setItem(BUSINESS_INVITE_STORAGE_KEY, JSON.stringify(invite));
  } catch {
    // Quota or privacy-mode denial: the module copy still serves this page load.
    try { storage()?.removeItem(BUSINESS_INVITE_STORAGE_KEY); } catch { /* storage blocked */ }
  }
}

/** The invite waiting for a signed-in account, or null. */
export function loadPendingBusinessInvite(): PendingBusinessInvite | null {
  if (cleanupPending) return null;
  return memoryInvite ??= readStoredInvite();
}

/** A hosted sign-in leaves this document and discards any memory-only invite. */
export function canResumeBusinessInviteAfterReload(): boolean {
  if (cleanupPending) return removeStoredInvite();
  if (!memoryInvite) return true;
  const stored = readStoredInvite();
  return stored !== null && sameInvite(memoryInvite, stored);
}

function readStoredInvite(): PendingBusinessInvite | null {
  const store = storage();
  if (!store) return null;
  let raw: string | null;
  try {
    raw = store.getItem(BUSINESS_INVITE_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (!isInvite(parsed)) {
    try { store.removeItem(BUSINESS_INVITE_STORAGE_KEY); } catch { /* best effort */ }
    return null;
  }
  return parsed.kind === 'enterprise'
    ? { grantId: parsed.grantId, token: parsed.token, kind: 'enterprise' }
    : { grantId: parsed.grantId, token: parsed.token };
}

/**
 * Forget `invite` once an accept attempt has settled. A different invite
 * captured while that attempt was in flight stays pending.
 */
export function clearPendingBusinessInvite(invite: PendingBusinessInvite): void {
  const current = loadPendingBusinessInvite();
  if (!current || !sameInvite(current, invite)) return;
  memoryInvite = null;
  removeStoredInvite();
}

function hasValidStoredInvite(store: Storage): boolean {
  const raw = store.getItem(BUSINESS_INVITE_STORAGE_KEY);
  if (!raw) return false;
  try {
    return isInvite(JSON.parse(raw));
  } catch {
    return false;
  }
}

function removeStoredInvite(): boolean {
  const store = storage();
  if (!store) {
    cleanupPending = false;
    return true;
  }
  try {
    store.removeItem(BUSINESS_INVITE_STORAGE_KEY);
    cleanupPending = false;
    return true;
  } catch {
    try {
      if (!hasValidStoredInvite(store)) {
        cleanupPending = false;
        return true;
      }
    } catch {
      // Cannot verify storage is empty/invalid; fail closed until cleanup succeeds.
    }
    cleanupPending = true;
    return false;
  }
}

export function resetBusinessInviteMemoryForTests(): void {
  cleanupPending = false;
  memoryInvite = null;
}
