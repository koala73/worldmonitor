import { InternalMcpToolError, type ReaderDeps } from './readouts';

const SENTRY_ORIGIN = 'https://us.sentry.io';
const SENTRY_PROJECT_BASE = `${SENTRY_ORIGIN}/api/0/projects/elie-habib/worldmonitor`;
const SENTRY_ISSUE_BASE = `${SENTRY_ORIGIN}/api/0/issues`;
const SENTRY_UA = 'worldmonitor-edge/1.0 (internal-mcp-sentry)';
const ISSUE_ID_RE = /^[0-9]{1,20}$/;
const ALLOWED_STATS_PERIODS = new Set(['', '24h', '14d']);

/**
 * Parses Sentry's RFC 5988 `Link` header and returns the next-page URL ONLY
 * when `rel="next"`, `results="true"`, and the URL stays strictly on the
 * exact `https://us.sentry.io` origin (SSRF/host-swap defense).
 */
export function parseSentryNextLink(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const urlMatch = /<([^>]+)>/.exec(part);
    if (!urlMatch?.[1]) continue;
    const isNext = /;\s*rel="next"/i.test(part);
    const hasResults = /;\s*results="true"/i.test(part);
    if (!isNext || !hasResults) continue;
    try {
      const parsed = new URL(urlMatch[1]);
      if (parsed.origin !== SENTRY_ORIGIN) return null;
      return parsed.toString();
    } catch {
      return null;
    }
  }
  return null;
}

function scrubIssue(raw: Record<string, unknown>): Record<string, unknown> {
  const statusDetails =
    raw.statusDetails && typeof raw.statusDetails === 'object' && !Array.isArray(raw.statusDetails)
      ? (raw.statusDetails as Record<string, unknown>)
      : null;

  return {
    id: String(raw.id ?? ''),
    shortId: typeof raw.shortId === 'string' ? raw.shortId : null,
    title: typeof raw.title === 'string' ? raw.title : '',
    culprit: typeof raw.culprit === 'string' ? raw.culprit : null,
    level: typeof raw.level === 'string' ? raw.level : null,
    status: typeof raw.status === 'string' ? raw.status : null,
    substatus: typeof raw.substatus === 'string' ? raw.substatus : null,
    inRelease: typeof statusDetails?.inRelease === 'string' ? statusDetails.inRelease : null,
    count: typeof raw.count === 'string' || typeof raw.count === 'number' ? Number(raw.count) : 0,
    userCount: typeof raw.userCount === 'number' ? raw.userCount : 0,
    firstSeen: typeof raw.firstSeen === 'string' ? raw.firstSeen : null,
    lastSeen: typeof raw.lastSeen === 'string' ? raw.lastSeen : null,
    permalink: typeof raw.permalink === 'string' ? raw.permalink : null,
    // Intentionally omit `statusDetails.actor`, `assignedTo` email, and raw PII.
  };
}

function scrubLatestEvent(raw: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!raw) return null;
  const tags = Array.isArray(raw.tags)
    ? (raw.tags as Array<{ key?: unknown; value?: unknown }>)
        .filter(
          (t) =>
            typeof t?.key === 'string' &&
            typeof t?.value === 'string' &&
            !['user', 'email', 'ip', 'ip_address', 'authorization', 'cookie'].includes(
              t.key.toLowerCase(),
            ),
        )
        .slice(0, 30)
        .map((t) => ({ key: t.key as string, value: t.value as string }))
    : [];

  return {
    eventID: typeof raw.eventID === 'string' ? raw.eventID : null,
    dateCreated: typeof raw.dateCreated === 'string' ? raw.dateCreated : null,
    title: typeof raw.title === 'string' ? raw.title : null,
    message: typeof raw.message === 'string' ? raw.message.slice(0, 500) : null,
    release:
      raw.release && typeof raw.release === 'object' && !Array.isArray(raw.release)
        ? ((raw.release as Record<string, unknown>).version ?? null)
        : null,
    tags,
    // Explicitly strip `user`, `request.headers`, `request.cookies`, and `contexts`.
  };
}

async function sentryFetchJson(
  url: string,
  token: string,
  fetchImpl: NonNullable<ReaderDeps['fetchImpl']>,
): Promise<{ data: unknown; link: string | null }> {
  const res = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      'User-Agent': SENTRY_UA,
    },
    signal: AbortSignal.timeout(10_000),
  });

  if (res.status === 403) {
    throw new InternalMcpToolError(
      'sentry_forbidden',
      'Sentry API returned 403 Forbidden — SENTRY_READ_TOKEN must be a Personal User Auth Token (sntryu_) with event:read and project:read scopes (organization tokens sntrys_ are rejected on /issues/).',
      403,
    );
  }
  if (!res.ok) {
    throw new InternalMcpToolError(
      `sentry_http_${res.status}`,
      `Sentry API returned HTTP ${res.status}`,
      res.status,
    );
  }
  const data = await res.json();
  return { data, link: res.headers.get('link') };
}

export async function readListSentryIssues(
  args: Record<string, unknown>,
  deps: ReaderDeps = {},
): Promise<unknown> {
  const token = deps.env?.SENTRY_READ_TOKEN ?? process.env.SENTRY_READ_TOKEN;
  if (!token) {
    throw new InternalMcpToolError('unconfigured', 'SENTRY_READ_TOKEN is not set', 503);
  }
  const fetchImpl =
    deps.fetchImpl ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));

  if (typeof args.issueId === 'string') {
    if (!ISSUE_ID_RE.test(args.issueId)) {
      throw new InternalMcpToolError('invalid_args', 'issueId must be 1–20 numeric digits', 400);
    }
    const [issueRes, latestRes] = await Promise.all([
      sentryFetchJson(`${SENTRY_ISSUE_BASE}/${args.issueId}/`, token, fetchImpl),
      sentryFetchJson(`${SENTRY_ISSUE_BASE}/${args.issueId}/events/latest/`, token, fetchImpl).catch(
        () => ({ data: null, link: null }),
      ),
    ]);
    return {
      ok: true,
      issue:
        issueRes.data && typeof issueRes.data === 'object' && !Array.isArray(issueRes.data)
          ? scrubIssue(issueRes.data as Record<string, unknown>)
          : null,
      latestEvent:
        latestRes.data && typeof latestRes.data === 'object' && !Array.isArray(latestRes.data)
          ? scrubLatestEvent(latestRes.data as Record<string, unknown>)
          : null,
    };
  }

  const statsPeriod = typeof args.statsPeriod === 'string' ? args.statsPeriod : '14d';
  if (!ALLOWED_STATS_PERIODS.has(statsPeriod)) {
    throw new InternalMcpToolError(
      'invalid_args',
      `Invalid statsPeriod "${statsPeriod}". Allowed: "", "24h", "14d".`,
      400,
    );
  }

  const status = typeof args.status === 'string' ? args.status : 'unresolved';
  const rawQuery = typeof args.query === 'string' ? args.query.trim() : '';
  const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(50, Math.floor(args.limit))) : 25;

  const queryParts = [`is:${status}`];
  if (rawQuery) queryParts.push(rawQuery);

  const qs = new URLSearchParams({
    query: queryParts.join(' '),
    statsPeriod,
    limit: String(limit),
  });

  const collected: Record<string, unknown>[] = [];
  let nextUrl: string | null = `${SENTRY_PROJECT_BASE}/issues/?${qs.toString()}`;
  let hasMore = false;
  let pages = 0;

  while (nextUrl && collected.length < limit && pages < 3) {
    pages++;
    const page = await sentryFetchJson(nextUrl, token, fetchImpl);
    let truncatedPage = false;
    if (Array.isArray(page.data)) {
      for (const item of page.data) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          if (collected.length >= limit) {
            truncatedPage = true;
            break;
          }
          collected.push(scrubIssue(item as Record<string, unknown>));
        }
      }
    }
    const parsedNext = parseSentryNextLink(page.link);
    hasMore = truncatedPage || parsedNext !== null;
    nextUrl = collected.length < limit ? parsedNext : null;
  }

  return {
    ok: true,
    statsPeriod,
    status,
    count: collected.length,
    hasMore,
    issues: collected,
  };
}
