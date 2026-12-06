const LANDING_UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'] as const;
const LANDING_UTM_MAX_LENGTH = 100;

let landingUtm: Array<[string, string]> = [];
let landingUtmPageviewConsumed = false;

/** Remember the inbound utm_* values before the map URL sync rewrites the
 * address bar. The Umami tracker loads after first paint, so its first
 * pageview can see a URL with no campaign tags; the before-send hook
 * re-attaches these to that one pageview. */
export function rememberLandingUtm(search: string): void {
  const params = new URLSearchParams(search);
  const next: Array<[string, string]> = [];
  for (const key of LANDING_UTM_KEYS) {
    const value = params.get(key);
    if (value) next.push([key, value.slice(0, LANDING_UTM_MAX_LENGTH)]);
  }
  landingUtm = next;
}

export function getLandingUtm(): ReadonlyArray<readonly [string, string]> {
  return landingUtm;
}

export function consumeLandingUtmPageview(): boolean {
  if (landingUtmPageviewConsumed) return false;
  landingUtmPageviewConsumed = true;
  return true;
}

export function resetLandingUtm(): void {
  landingUtm = [];
  landingUtmPageviewConsumed = false;
}
