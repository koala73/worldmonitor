import { runRedisPipeline } from './redis.js';
import { canonicalGatewayQueryString, sha256Hex } from './mcp-internal-hmac.js';

export const SUB_REQUEST_MARKER_HEADER = 'x-wm-sub-request';
const ADMISSION_TTL_SECONDS = 30;
const ADMISSION_PREFIX = 'sub-request-admission:v1:';

export type SubRequestAdmissionResult =
  | { status: 'admitted'; callerIpKey: string | null }
  | { status: 'invalid' | 'unavailable' };

const admittedCallerIpKeys = new WeakMap<Request, string>();

export function bindAdmittedCallerIpKey(request: Request, key: string): void {
  admittedCallerIpKeys.set(request, key);
}

export function getAdmittedCallerIpKey(request: Request): string | undefined {
  return admittedCallerIpKeys.get(request);
}

// Bind admission to GET and credentials. Store their digests: credentials and
// trusted principal identifiers must never enter the Redis value or key.
async function requestDigest(request: Request): Promise<string> {
  const url = new URL(request.url);
  return sha256Hex(JSON.stringify([
    request.method,
    url.origin,
    url.pathname,
    canonicalGatewayQueryString(url),
    request.headers.get('authorization'),
    request.headers.get('x-worldmonitor-key'),
    request.headers.get('x-api-key'),
  ]));
}

/** Issue only after the caller has paid the endpoint/global admission. */
export async function issueSubRequestAdmission(
  request: Request,
  principal: string | null = null,
  callerIpKey: string | null = null,
): Promise<string | null> {
  if (request.method !== 'GET') return null;
  const token = crypto.randomUUID();
  const value = JSON.stringify({
    request: await requestDigest(request),
    callerIpKey,
    principal: principal ? await sha256Hex(principal) : null,
  });
  const [stored] = await runRedisPipeline([
    ['SET', `${ADMISSION_PREFIX}${token}`, value, 'EX', ADMISSION_TTL_SECONDS, 'NX'],
  ], true);
  return stored?.result === 'OK' && !stored.error ? token : null;
}

/** GETDEL makes concurrent replays fail. Invalid proofs never waive a limit. */
export async function consumeSubRequestAdmission(
  request: Request,
  principal: string | null = null,
): Promise<SubRequestAdmissionResult> {
  const token = request.headers.get(SUB_REQUEST_MARKER_HEADER);
  if (request.method !== 'GET' || !token || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(token)) return { status: 'invalid' };
  const results = await runRedisPipeline([['GETDEL', `${ADMISSION_PREFIX}${token}`]], true);
  if (results.length === 0 || results[0]?.error) return { status: 'unavailable' };
  const stored = results[0]?.result;
  if (typeof stored !== 'string') return { status: 'invalid' };

  let value: { request?: unknown; principal?: unknown; callerIpKey?: unknown };
  try {
    value = JSON.parse(stored) as typeof value;
  } catch {
    return { status: 'invalid' };
  }
  if (value?.request !== await requestDigest(request)) return { status: 'invalid' };
  if (value.principal !== null && typeof value.principal !== 'string') return { status: 'invalid' };
  if (principal && value.principal !== await sha256Hex(principal)) return { status: 'invalid' };
  return { status: 'admitted', callerIpKey: typeof value.callerIpKey === 'string' ? value.callerIpKey : null };
}
