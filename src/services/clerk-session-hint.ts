import { isDesktopRuntime } from '@/config/desktop-runtime';

/**
 * Before the deferred Clerk SDK loads, the header must choose between a
 * working Sign In button and a placeholder (#12481). This reads only Clerk's
 * readable cookies, so the choice costs no network request.
 *
 * It errs toward "may be signed in". A false positive keeps the placeholder
 * until Clerk loads, as before; a false negative shows Sign In and then swaps
 * it for the avatar. So any session token counts, expired or not (the token
 * lives about a minute, so a returning user's is usually expired), as does a
 * client UAT above zero. Clerk writes `0` once it confirms a signed-out browser.
 * Both names may carry an instance suffix (`__client_uat_Az-SfkGd` in production).
 */
export function hasClerkSessionCookie(cookieHeader: string): boolean {
  if (typeof cookieHeader !== 'string') return false;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (/^__session(_[\w-]+)?$/.test(name) && value !== '') return true;
    if (/^__client_uat(_[\w-]+)?$/.test(name) && /^\d+$/.test(value) && Number(value) > 0) return true;
  }
  return false;
}

function readDocumentCookie(): string {
  if (typeof document === 'undefined') return '';
  try {
    const cookie = document.cookie;
    return typeof cookie === 'string' ? cookie : '';
  } catch {
    // A sandboxed frame without allow-same-origin throws on read.
    return '';
  }
}

/**
 * True when this browser may hold a Clerk session the SDK has not loaded yet.
 * The desktop app runs Clerk outside browser cookies, so it never has a cookie
 * to read and is always treated as possibly signed in.
 */
export function mayHaveClerkSession(): boolean {
  return isDesktopRuntime() || hasClerkSessionCookie(readDocumentCookie());
}
