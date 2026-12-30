// Individual ship positions (MMSI + coordinates) stay inside the World Monitor
// apps (#11665). The licence of the incoming AIS feed forbids making position
// reports available to third parties through an interface, so only an
// anonymous app session (`wms_`, with or without a Clerk sign-in) and a
// desktop-scope key may ask for them. Every other caller still gets density
// zones, disruptions and counts.
//
// The gateway applies this to the request it hands the handler, after rate
// limits and sub-request admission have read the caller's own URL. Removing
// the parameters (rather than telling the handler to ignore them) means the
// handler's in-process cache key is the no-positions slot, so a keyed caller
// can never be served a slot an app session filled.

export const VESSEL_SNAPSHOT_PATH = '/api/maritime/v1/get-vessel-snapshot';
const POSITION_PARAMS = ['include_candidates', 'include_tankers'] as const;

const withheld = new WeakSet<Request>();

/**
 * The request without either position parameter, and whether the caller had
 * asked for positions. Every copy is removed, so a repeated parameter cannot
 * outlive the strip.
 */
export function withoutVesselPositionParams(request: Request): { request: Request; asked: boolean } {
  if (request.method !== 'GET' && request.method !== 'HEAD') return { request, asked: false };
  // Parsed, not scanned: `include%5Fcandidates` decodes to the real name.
  const url = new URL(request.url);
  const asked = asksForPositions(url);
  if (!POSITION_PARAMS.some((name) => url.searchParams.has(name))) return { request, asked };
  for (const name of POSITION_PARAMS) url.searchParams.delete(name);
  return {
    request: new Request(url.toString(), { method: request.method, headers: request.headers, signal: request.signal }),
    asked,
  };
}

function asksForPositions(url: URL): boolean {
  return POSITION_PARAMS.some((name) => url.searchParams.getAll(name).includes('true'));
}

/**
 * Whether the request asks for ship positions. The browser cache keys a reply
 * by URL and Origin, not by credential, so such a reply must not be stored:
 * after a credential change the browser would reuse a reply made for the other
 * caller kind.
 */
export function asksForVesselPositions(request: Request): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  return asksForPositions(new URL(request.url));
}

/** Marks the exact request the handler receives, so its reply can say so. */
export function markVesselPositionsWithheld(request: Request): void {
  withheld.add(request);
}

export function wereVesselPositionsWithheld(request: Request | undefined): boolean {
  return Boolean(request && withheld.has(request));
}
