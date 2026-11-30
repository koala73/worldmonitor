/**
 * RFC 2606 and RFC 6761 names Resend will not put in a broadcast audience.
 * The domain is the substring after the last "@", compared case-insensitively,
 * including subdomains. `example.com.au` and `myexample.com` do not match.
 */
const RESERVED_SUFFIXES = [
  "example.com",
  "example.org",
  "example.net",
  "example",
  "test",
  "invalid",
  "localhost",
] as const;

export function reservedTestEmailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 0 || at === email.length - 1) return null;
  let domain = email.slice(at + 1).trim().toLowerCase();
  while (domain.endsWith(".")) domain = domain.slice(0, -1);
  if (domain.length === 0 || /\s/.test(domain)) return null;
  for (const suffix of RESERVED_SUFFIXES) {
    if (domain === suffix || domain.endsWith(`.${suffix}`)) return domain;
  }
  return null;
}

export function isReservedTestEmailDomain(email: string): boolean {
  return reservedTestEmailDomain(email) !== null;
}

export function formatReservedDomainCounts(counts: ReadonlyMap<string, number>): string {
  return [...counts.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([domain, count]) => `${domain}:${count}`)
    .join(",");
}
