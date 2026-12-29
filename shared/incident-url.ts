const TRACKING = new Set(['at_medium', 'at_locale', 'at_campaign', 'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'xtor', 'ref']);

// Retention stores canonical links. Operators can revoke the original feed URL.
export function canonicalIncidentUrl(raw: string): string {
  const url = new URL(raw.trim().replace(/^https?:\/\/[^/?#*]+\/[^*?#]*\*(?=https?:\/\/)/i, ''));
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid report URL');
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (/^utm_/i.test(key) || TRACKING.has(key.toLowerCase())) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  return url.href;
}
