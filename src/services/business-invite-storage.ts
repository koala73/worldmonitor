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

function parseInvite(raw: string | null): PendingBusinessInvite | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isInvite(parsed)) return null;
    return parsed.kind === 'enterprise'
      ? { grantId: parsed.grantId, token: parsed.token, kind: 'enterprise' }
      : { grantId: parsed.grantId, token: parsed.token };
  } catch {
    return null;
  }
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
  const invite = parseInvite(raw);
  if (!invite) {
    try { store.removeItem(BUSINESS_INVITE_STORAGE_KEY); } catch { /* best effort */ }
  }
  return invite;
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

function removeStoredInvite(): boolean {
  const store = storage();
  if (store) {
    try {
      store.removeItem(BUSINESS_INVITE_STORAGE_KEY);
    } catch {
      try {
        if (parseInvite(store.getItem(BUSINESS_INVITE_STORAGE_KEY))) {
          cleanupPending = true;
          return false;
        }
      } catch {
        cleanupPending = true;
        return false;
      }
    }
  }
  cleanupPending = false;
  return true;
}

export function resetBusinessInviteMemoryForTests(): void {
  cleanupPending = false;
  memoryInvite = null;
}
