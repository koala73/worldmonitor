import { isValid as mailcheckerIsValid } from "mailchecker";
import { FREE_EMAIL_DOMAINS } from "../../shared/free-email-domains";
import { extractDomain } from "./emailShape";

// Re-exported so this module stays the address-semantics entry point for
// existing callers, while the pure shape parse and free-provider list live in
// dependency-free modules that browser/edge bundles can import without pulling
// in `mailchecker`'s ~1MB disposable-domain list (#6335).
export { extractDomain, FREE_EMAIL_DOMAINS };

/**
 * Case-insensitive equality of the two addresses' domains. Returns `false` if
 * either address is malformed (no domain to compare).
 */
export function sameDomain(a: string, b: string): boolean {
  const da = extractDomain(a);
  const db = extractDomain(b);
  return da !== null && db !== null && da === db;
}

/**
 * True only when `email` is well-formed AND its domain is a real corporate
 * domain: not a free/consumer provider, not disposable/temporary, and it
 * contains a dot. This keeps Business seat invitations limited to corporate
 * addresses: both the owner and each invitee must pass it.
 */
export function isCorporateDomain(email: string): boolean {
  const domain = extractDomain(email);
  if (domain === null) return false;
  // A corporate domain must have a TLD (a dot). Bare hostnames ("a@b") fail.
  if (!domain.includes(".")) return false;
  // Free/consumer provider -> not corporate.
  if (FREE_EMAIL_DOMAINS.has(domain)) return false;
  // Disposable / throwaway (or otherwise invalid) -> not corporate.
  // mailchecker.isValid() returns false for disposable and malformed addresses.
  if (!mailcheckerIsValid(email.trim())) return false;
  return true;
}
