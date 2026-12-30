/**
 * Stable, non-reversible-enough local account scope for activation records.
 * Clerk user ids must not be persisted in origin-readable storage. FNV-1a 64
 * keeps this leaf synchronous/import-free while producing an opaque key from
 * Clerk's high-entropy id. It is an account partition key, never authentication.
 */
export function deriveActivationAccountKey(userId: string | null | undefined): string | null {
  if (!userId) return null;
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < userId.length; i += 1) {
    hash ^= BigInt(userId.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return `acct:${hash.toString(36)}`;
}
