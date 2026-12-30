// Trusted client-IP derivation, extracted from rate-limit.ts (#5231).
//
// This module MUST stay free of npm imports (node: builtins and repo-relative
// imports only). It sits in the static import closure of server/_shared/redis.ts
// -> usage.ts, which Railway seeders load through the tsx loader in containers
// that install no npm packages beyond tsx itself. A bare npm specifier
// reachable from here crashes those crons with ERR_MODULE_NOT_FOUND at module
// resolution time — that is how #5229 took down seed-bundle-resilience-
// validation by importing this logic's previous home (rate-limit.ts, which
// pulls @upstash/ratelimit). tests/resilience-validation-import-graph.test.mjs
// enforces the invariant.

// Sentinel returned when no trusted client-IP header is present. Routed
// through the Upstash limiter as a single shared bucket so the entire
// "no trusted identity" population is naturally rate-limited together —
// an attacker who strips cf-connecting-ip / x-real-ip can no longer rotate
// identities by toggling x-forwarded-for. See getClientIp / #3531.
export const UNKNOWN_CLIENT_IP = 'unknown';

// Header a Cloudflare Transform Rule injects on every proxied request to prove
// the request actually transited CF. Keep in sync with api/_client-ip.js.
const CF_EDGE_PROOF_HEADER = 'x-wm-edge-proof';

// Vercel's x-real-ip is its direct peer. Only a peer in Cloudflare's published
// proxy ranges proves that an unproven cf-connecting-ip came from a genuine
// Cloudflare hop rather than a direct-origin spoof. Sources:
// https://www.cloudflare.com/ips-v4/ and https://www.cloudflare.com/ips-v6/
// Keep in sync with api/_client-ip.js.
const CLOUDFLARE_IPV4_CIDRS = Object.freeze([
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
]);

const CLOUDFLARE_IPV6_CIDRS = Object.freeze([
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
]);

function parseIpv4(value: string): number | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  let address = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    address = (address * 256) + octet;
  }
  return address >>> 0;
}

function parseIpv6(value: string): number[] | null {
  if (!value || value.includes('.') || value.includes('%')) return null;
  const halves = value.split('::');
  if (halves.length > 2) return null;

  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && head.length !== 8) return null;
  if (halves.length === 2 && head.length + tail.length >= 8) return null;

  const groups = halves.length === 2
    ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail]
    : head;
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return null;
  return groups.map((group) => Number.parseInt(group, 16));
}

function parseIpv4Cidr(cidr: string): [number, number] {
  const [networkText = '', prefixText = ''] = cidr.split('/');
  const network = parseIpv4(networkText);
  if (network === null) throw new Error(`Invalid Cloudflare IPv4 CIDR: ${cidr}`);
  return [network, Number(prefixText)];
}

function parseIpv6Cidr(cidr: string): [number[], number] {
  const [networkText = '', prefixText = ''] = cidr.split('/');
  const network = parseIpv6(networkText);
  if (network === null) throw new Error(`Invalid Cloudflare IPv6 CIDR: ${cidr}`);
  return [network, Number(prefixText)];
}

const CLOUDFLARE_IPV4_RANGES = Object.freeze(CLOUDFLARE_IPV4_CIDRS.map(parseIpv4Cidr));
const CLOUDFLARE_IPV6_RANGES = Object.freeze(CLOUDFLARE_IPV6_CIDRS.map(parseIpv6Cidr));

function isInIpv4Range(address: number, network: number, prefixLength: number): boolean {
  const mask = (0xffffffff << (32 - prefixLength)) >>> 0;
  return ((address & mask) >>> 0) === ((network & mask) >>> 0);
}

function isInIpv6Range(
  address: number[],
  network: number[],
  prefixLength: number,
): boolean {
  const fullGroups = Math.floor(prefixLength / 16);
  for (let i = 0; i < fullGroups; i += 1) {
    if (address[i]! !== network[i]!) return false;
  }
  const remainingBits = prefixLength % 16;
  if (remainingBits === 0) return true;
  const mask = (0xffff << (16 - remainingBits)) & 0xffff;
  return (address[fullGroups]! & mask) === (network[fullGroups]! & mask);
}

function isCloudflareProxyIp(value: string): boolean {
  const ipv4 = parseIpv4(value);
  if (ipv4 !== null) {
    return CLOUDFLARE_IPV4_RANGES.some(([network, prefix]) => isInIpv4Range(ipv4, network, prefix));
  }
  const ipv6 = parseIpv6(value);
  return ipv6 !== null
    && CLOUDFLARE_IPV6_RANGES.some(([network, prefix]) => isInIpv6Range(ipv6, network, prefix));
}

// Compare the edge-proof secret without an early exit on length mismatch.
// Synchronous so getClientIp stays sync (per-request rate-limit hot path,
// several non-awaiting callers). Keep in sync with api/_client-ip.js.
function constantTimeEqual(a: string, b: string): boolean {
  const len = b.length;
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i += 1) diff |= (a.charCodeAt(i) || 0) ^ b.charCodeAt(i);
  return diff === 0;
}

// True only when the request proves it transited Cloudflare. If
// CF_EDGE_PROOF_SECRET is unset, do not trust cf-connecting-ip; fall back to
// x-real-ip/UNKNOWN so a missing deployment secret cannot silently reopen
// GHSA-c267.
export function hasCloudflareTransitProof(request: Request): boolean {
  const secret = (process.env.CF_EDGE_PROOF_SECRET ?? '').trim();
  if (!secret) return false;
  return constantTimeEqual((request.headers.get(CF_EDGE_PROOF_HEADER) ?? '').trim(), secret);
}

/**
 * True when the caller presented `cf-connecting-ip` without a valid
 * `x-wm-edge-proof` while `CF_EDGE_PROOF_SECRET` is configured.
 *
 * That state is either (a) a direct-to-Vercel spoof of the Cloudflare client
 * IP header, or (b) Cloudflare-proxied traffic whose Transform Rule did not
 * cover this route. IP-scoped rate limits must reject it rather than fall
 * through to a shared PoP bucket (#8402). When the secret is unset, returns
 * false so local/dev without the secret keep working.
 */
export function hasUnprovenCloudflareClientIp(request: Request): boolean {
  const secret = (process.env.CF_EDGE_PROOF_SECRET ?? '').trim();
  if (!secret) return false;
  const cf = (request.headers.get('cf-connecting-ip') ?? '').trim();
  if (!cf) return false;
  return !hasCloudflareTransitProof(request);
}

// One-per-isolate warning that the edge-proof is not matching, so a missing
// CF_EDGE_PROOF_SECRET or a Cloudflare rule that stopped covering this route
// cannot regress silently. The dangerous state is cf-connecting-ip PRESENT
// and x-real-ip in Cloudflare's proxy ranges, but the x-wm-edge-proof header
// absent or mismatched. Direct-origin spoofs with non-CF peers must not warn
// or consume the latch. Keep this dependency-free: this module is in the
// static import closure of Railway seeders that install no npm packages
// (#5229), so no Sentry/logger import and no npm specifier may be added here.
// Symbol.for gives both mirror modules one collision-resistant, isolate-wide
// latch even when both are loaded together.
const EDGE_PROOF_MISMATCH_LATCH = Symbol.for(
  'worldmonitor.client-ip.edge-proof-mismatch-warning.v1',
);

interface EdgeProofMismatchLatch {
  warned: boolean;
}

function getEdgeProofMismatchLatch(): EdgeProofMismatchLatch {
  const existing = Reflect.get(globalThis, EDGE_PROOF_MISMATCH_LATCH) as
    | EdgeProofMismatchLatch
    | undefined;
  if (existing) return existing;
  const latch = { warned: false };
  Reflect.set(globalThis, EDGE_PROOF_MISMATCH_LATCH, latch);
  return latch;
}

export function warnEdgeProofNotProving(): void {
  const latch = getEdgeProofMismatchLatch();
  if (latch.warned) return;
  latch.warned = true;
  // One line, greppable in Vercel logs; not a per-request log. Follows the
  // rate-limit degraded-mode console.error precedent (server/_shared/rate-limit.ts).
  console.warn(
    '[client-ip] cf-connecting-ip present but x-wm-edge-proof missing/mismatched — rate-limit buckets keyed by Cloudflare PoP (x-real-ip), not per user. Fix CF_EDGE_PROOF_SECRET or the Cloudflare header transform rule. Issue #6431',
  );
}

// Test seam for the shared isolate-wide latch. Real isolates never call this;
// a fresh isolate starts with the latch clear. Mirrors the
// resetRateLimitFallbackForTest pattern.
export function resetEdgeProofMismatchWarnedForTest(): void {
  getEdgeProofMismatchLatch().warned = false;
}

export function getClientIp(request: Request): string {
  // cf-connecting-ip is only unforgeable for traffic that actually transited
  // Cloudflare (x-real-ip is then the CF edge IP, shared across users). On a
  // direct-to-origin hit (bypassing CF) cf-connecting-ip is fully client-
  // controlled, so a caller sending a fresh value per request rotates the
  // per-IP window and neutralises the limit (GHSA-c267). Trust it only with
  // proof of CF transit. Otherwise fall back to x-real-ip (the real peer IP)
  // then the UNKNOWN_CLIENT_IP sentinel — the spoofable cf-connecting-ip and
  // the client-settable x-forwarded-for (#3531) are deliberately NOT fallbacks.
  //
  // Trim each header value before falling through — a whitespace-only
  // cf-connecting-ip would otherwise short-circuit past x-real-ip.
  const cf = (request.headers.get('cf-connecting-ip') ?? '').trim();
  const xr = (request.headers.get('x-real-ip') ?? '').trim();
  if (cf && hasCloudflareTransitProof(request)) return cf;
  // The precise "looks enforced but is shared" state (#6431): an unproven
  // cf-connecting-ip arrived from a Cloudflare peer, so the user just joined
  // the PoP-shared x-real-ip bucket. A non-CF peer is a direct-origin spoof;
  // it must neither warn nor consume the shared latch.
  if (cf && isCloudflareProxyIp(xr)) warnEdgeProofNotProving();
  return xr || UNKNOWN_CLIENT_IP;
}

/** An IPv6 address as eight numeric groups (a dotted IPv4 tail folded in), or null when unparseable. */
function parseIpv6Groups(ip: string): number[] | null {
  let addr = (ip.split('%')[0] ?? ip).toLowerCase();
  const v4Tail = addr.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4Tail) {
    const octets = v4Tail[2]!.split('.').map(Number);
    if (octets.some((n) => n > 255)) return null;
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    addr = `${v4Tail[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...new Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/** The IPv4 octets of an IPv4-mapped address (::ffff:a.b.c.d, dotted or hex), else null: it is one IPv4 client. */
function mappedIpv4Octets(groups: number[]): number[] | null {
  if (!groups.slice(0, 5).every((n) => n === 0) || groups[5] !== 0xffff) return null;
  const hi = groups[6]!;
  const lo = groups[7]!;
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

// Per-IP rate-limit buckets group IPv6 clients by their /64. One subscriber
// line or VPS normally owns a whole /64, so keying on the full address would
// hand that client 2^64 separate buckets. IPv4 (and IPv4-mapped IPv6) stays a
// single address; anything unparseable is returned unchanged.
export function rateLimitKeyForIp(ip: string): string {
  if (!ip.includes(':')) return ip;
  const groups = parseIpv6Groups(ip);
  if (!groups) return ip;
  const v4 = mappedIpv4Octets(groups);
  if (v4) return v4.join('.');
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}

// The network a caller belongs to, for shares of a bounded shared resource
// (the #9093 error-report queue): IPv6 by /48 and IPv4 by /24. These are wider
// than the rate-limit buckets because a routed /48 is free from tunnel
// brokers and holds 65,536 /64s. Anything unparseable is returned unchanged.
export function reportSourceForIp(ip: string): string {
  let octets: number[] | null;
  if (ip.includes(':')) {
    const groups = parseIpv6Groups(ip);
    if (!groups) return ip;
    octets = mappedIpv4Octets(groups);
    if (!octets) return `${groups.slice(0, 3).map((g) => g.toString(16)).join(':')}::/48`;
  } else {
    const dotted = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!dotted) return ip;
    octets = dotted.slice(1).map(Number);
    if (octets.some((n) => n > 255)) return ip;
  }
  return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
}

// The caller identity for per-IP rate limits: getClientIp, with IPv6 grouped.
export function getClientRateLimitKey(request: Request): string {
  return rateLimitKeyForIp(getClientIp(request));
}
