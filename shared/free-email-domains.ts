/**
 * Single source of truth for free/consumer email provider domains.
 *
 * Kept dependency-free so browser (`src/`), edge (`server/`), and Convex
 * (`convex/`) bundles can all share one list without pulling in `mailchecker`
 * (~1 MB disposable-domain list, used only in `convex/lib/emailDomain.ts`).
 */

export const FREE_EMAIL_DOMAINS: ReadonlySet<string> = new Set<string>([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.fr', 'yahoo.co.uk', 'yahoo.co.jp',
  'hotmail.com', 'hotmail.fr', 'hotmail.co.uk', 'outlook.com', 'outlook.fr',
  'live.com', 'live.fr', 'msn.com', 'aol.com', 'icloud.com', 'me.com', 'mac.com',
  'protonmail.com', 'proton.me', 'mail.com', 'zoho.com', 'yandex.com', 'yandex.ru',
  'gmx.com', 'gmx.net', 'gmx.de', 'web.de', 'mail.ru', 'inbox.com',
  'fastmail.com', 'tutanota.com', 'tuta.io', 'hey.com',
  'qq.com', '163.com', '126.com', 'sina.com', 'foxmail.com',
  'rediffmail.com', 'ymail.com', 'rocketmail.com',
  'wanadoo.fr', 'free.fr', 'laposte.net', 'orange.fr', 'sfr.fr',
  't-online.de', 'libero.it', 'virgilio.it',
]);

/** RFC 2606 / local placeholder domains that should never trigger corporate nudges or alerts. */
export const RESERVED_EMAIL_DOMAINS: ReadonlySet<string> = new Set<string>([
  'example.com',
  'example.org',
  'example.net',
  'localhost',
  'invalid',
  'test',
]);

/** True when `domain` is a reserved/placeholder domain or a subdomain of one (e.g. `dept.example.com`, `acme.test`). */
export function isReservedEmailDomain(domain: string): boolean {
  for (const reserved of RESERVED_EMAIL_DOMAINS) {
    if (domain === reserved || domain.endsWith(`.${reserved}`)) return true;
  }
  return false;
}

const OWN_DOMAIN = 'worldmonitor.app';

/**
 * Return the lowercased domain part of an email address, or `null` when
 * malformed (not a string, missing/empty local part, multiple `@`, empty
 * domain, or whitespace in the domain).
 */
export function extractEmailDomain(email: string): string | null {
  if (typeof email !== 'string') return null;
  const trimmed = email.trim();
  const at = trimmed.indexOf('@');
  if (at <= 0) return null;
  if (trimmed.indexOf('@', at + 1) !== -1) return null;
  const domain = trimmed.slice(at + 1).toLowerCase();
  if (domain.length === 0) return null;
  if (/\s/.test(domain)) return null;
  return domain;
}

/**
 * Return the lowercased corporate domain when `email` belongs to a non-free,
 * non-placeholder external organization domain, or `null` otherwise.
 *
 * Browser-safe (no `mailchecker` dependency). Server/Convex callers that also
 * need disposable-domain filtering should layer `mailchecker` on top (see
 * `convex/lib/emailDomain.ts`).
 */
export function extractCorporateEmailDomain(email: string | null | undefined): string | null {
  if (!email) return null;
  const domain = extractEmailDomain(email);
  if (domain === null) return null;
  if (!domain.includes('.') || domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) {
    return null;
  }
  if (FREE_EMAIL_DOMAINS.has(domain)) return null;
  if (isReservedEmailDomain(domain)) return null;
  if (domain === OWN_DOMAIN || domain.endsWith(`.${OWN_DOMAIN}`)) return null;
  return domain;
}
