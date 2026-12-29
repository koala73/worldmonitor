/**
 * Holds a Business seat or Enterprise account invite from the moment its link
 * loads until a signed-in account can accept it.
 *
 * Business invite emails link to /dashboard?accept-business-invite=<grantId>&token=<t>.
 * Enterprise invite emails link to /dashboard?accept-enterprise-invite=<memberId>&token=<t>
 * and are captured with `kind: 'enterprise'`; the id travels in `grantId`.
 * The dashboard's map URL sync rewrites the query string from map state shortly
 * after boot, so an invitee who arrives signed out and then creates an account
 * would reach the accept hook with both params gone. Capture runs at the start
 * of App.init(), before that sync and before the auth subscription.
 *
 * sessionStorage, not localStorage: the token is a single-use credential, so it
 * stays in the tab that opened the link. It still survives the full page load
 * Clerk performs when sign-up completes. A module copy covers the same page
 * load when storage is unavailable (Android WebView exposes it as null).
 */

import { storePendingBusinessInvite, type PendingBusinessInvite } from './business-invite-storage.ts';

export {
  BUSINESS_INVITE_STORAGE_KEY,
  clearPendingBusinessInvite,
  loadPendingBusinessInvite,
  resetBusinessInviteMemoryForTests,
  type PendingBusinessInvite,
} from './business-invite-storage.ts';

const GRANT_PARAM = 'accept-business-invite';
const ENTERPRISE_PARAM = 'accept-enterprise-invite';
const TOKEN_PARAM = 'token';

/**
 * Read the invite params from the current URL, store them, and remove them
 * from the visible URL. A link carrying only one of the two params is left
 * alone: `token` alone is too generic to claim.
 */
export function captureBusinessInviteFromUrl(): PendingBusinessInvite | null {
  if (typeof window === 'undefined') return null;
  let url: URL;
  try {
    url = new URL(window.location.href);
  } catch {
    return null;
  }
  const enterpriseId = url.searchParams.get(ENTERPRISE_PARAM);
  const idParam = enterpriseId ? ENTERPRISE_PARAM : GRANT_PARAM;
  const grantId = enterpriseId ?? url.searchParams.get(GRANT_PARAM);
  const token = url.searchParams.get(TOKEN_PARAM);
  if (!grantId || !token) return null;

  const invite: PendingBusinessInvite = enterpriseId
    ? { grantId, token, kind: 'enterprise' }
    : { grantId, token };
  storePendingBusinessInvite(invite);

  url.searchParams.delete(idParam);
  url.searchParams.delete(TOKEN_PARAM);
  try {
    window.history.replaceState(window.history.state, '', url.toString());
  } catch {
    // History API unavailable; the values are already captured.
  }
  return invite;
}

/**
 * Rejection kinds acceptBusinessInvite (convex/payments/businessSeats.ts) and
 * enterpriseSeats.acceptInvite (convex/enterpriseSeats.ts) throw.
 */
const INVITE_ERROR_KINDS = [
  'ALREADY_MEMBER_OF_ANOTHER_ACCOUNT',
  'CONTRACT_ENDED',
  'INVITE_NOT_FOUND',
  'INVITE_EMAIL_MISMATCH',
  'INVITE_EXPIRED',
  'BUSINESS_NOT_ACTIVE',
  'INVITE_ALREADY_USED',
  'INVALID_INVITE_TOKEN',
  'GRANT_NOT_FOUND',
  'INVITEE_EMAIL_UNAVAILABLE',
  'INVITEE_EMAIL_UNVERIFIED',
  'INVITEE_DOMAIN_NOT_CORPORATE',
] as const;

/**
 * The `kind` of an acceptBusinessInvite rejection. Object-data ConvexErrors
 * carry it on `err.data.kind`; the message is not guaranteed to contain it in
 * production, so it is only a fallback for a known kind.
 */
export function businessInviteErrorKind(err: unknown): string | null {
  const data = (err as { data?: unknown } | null | undefined)?.data;
  if (data && typeof data === 'object' && 'kind' in data) {
    const kind = (data as Record<string, unknown>).kind;
    if (typeof kind === 'string') return kind;
  }
  const msg = err instanceof Error ? err.message : '';
  return INVITE_ERROR_KINDS.find((kind) => msg.includes(kind)) ?? null;
}

export interface BusinessInviteAttempt {
  /** The server accepted the invite, whatever happened to the account afterwards. */
  accepted: boolean;
  /** Clerk no longer has the account that sent the request. */
  accountChanged: boolean;
  /** The rejection kind when the request failed, from businessInviteErrorKind. */
  errorKind?: string | null;
}

/**
 * Whether the invite should stay pending after an accept attempt settles.
 * An accepted invite is done. A rejection the account caused, either a
 * different signed-in address, an email not yet verified, or an account
 * switch before the answer came back, leaves it for the invited account to
 * accept in this tab. Any other rejection is final for this invite.
 */
export function keepInviteAfterAttempt(attempt: BusinessInviteAttempt): boolean {
  if (attempt.accepted) return false;
  if (attempt.accountChanged) return true;
  return attempt.errorKind === 'INVITE_EMAIL_MISMATCH' || attempt.errorKind === 'INVITEE_EMAIL_UNVERIFIED';
}
