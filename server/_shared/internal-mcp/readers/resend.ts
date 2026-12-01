import { InternalMcpToolError, type ReaderDeps } from './readouts';

const RESEND_API_BASE = 'https://api.resend.com';
const RESEND_UA = 'worldmonitor-edge/1.0 (internal-mcp-resend)';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_OWNER_EMAILS = ['elie@worldmonitor.app'];
const MAX_RESEND_LIST_PAGES = 5;
const RESEND_PAGE_SIZE = 100;

function getOwnerAllowlist(deps: ReaderDeps): Set<string> {
  const extra = (deps.env?.INTERNAL_MCP_OWNER_EMAILS ?? process.env.INTERNAL_MCP_OWNER_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return new Set([...DEFAULT_OWNER_EMAILS, ...extra]);
}

function normalizeEmailAddress(raw: string): string {
  const angleMatch = /<([^>]+)>/.exec(raw);
  return (angleMatch?.[1] ?? raw).trim().toLowerCase();
}

function toStringArray(val: unknown): string[] {
  if (typeof val === 'string') return [val];
  if (Array.isArray(val)) return val.filter((x): x is string => typeof x === 'string');
  return [];
}

function redactAddress(raw: string, allowlist: Set<string>): string {
  const norm = normalizeEmailAddress(raw);
  if (allowlist.has(norm)) return norm;
  const at = norm.indexOf('@');
  return at > 0 ? `[redacted]@${norm.slice(at + 1)}` : '[redacted]';
}

function allRecipientsAllowed(email: Record<string, unknown>, allowlist: Set<string>): boolean {
  const recipients = [
    ...toStringArray(email.to),
    ...toStringArray(email.cc),
    ...toStringArray(email.bcc),
  ];
  if (recipients.length === 0) return false;
  return recipients.every((addr) => allowlist.has(normalizeEmailAddress(addr)));
}

function hasAnyAllowedRecipient(email: Record<string, unknown>, allowlist: Set<string>): boolean {
  const recipients = [
    ...toStringArray(email.to),
    ...toStringArray(email.cc),
    ...toStringArray(email.bcc),
  ];
  return recipients.some((addr) => allowlist.has(normalizeEmailAddress(addr)));
}

async function resendGetJson(
  url: string,
  apiKey: string,
  fetchImpl: NonNullable<ReaderDeps['fetchImpl']>,
): Promise<Record<string, unknown>> {
  const res = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'User-Agent': RESEND_UA,
    },
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.status === 401 && body?.name === 'restricted_api_key') {
    throw new InternalMcpToolError(
      'resend_restricted_key',
      'Resend returned 401 restricted_api_key — configure RESEND_READ_API_KEY (or RESEND_BROADCASTS_API_KEY) with read permissions; RESEND_API_KEY is send-only.',
      401,
    );
  }
  if (!res.ok) {
    throw new InternalMcpToolError(
      `resend_http_${res.status}`,
      `Resend API returned HTTP ${res.status}`,
      res.status,
    );
  }
  return body ?? {};
}

export async function readListResendEmails(
  args: Record<string, unknown>,
  deps: ReaderDeps = {},
): Promise<unknown> {
  // Never fall back to send-only RESEND_API_KEY.
  const apiKey =
    deps.env?.RESEND_READ_API_KEY ??
    process.env.RESEND_READ_API_KEY ??
    deps.env?.RESEND_BROADCASTS_API_KEY ??
    process.env.RESEND_BROADCASTS_API_KEY;
  if (!apiKey) {
    throw new InternalMcpToolError(
      'unconfigured',
      'RESEND_READ_API_KEY (or RESEND_BROADCASTS_API_KEY) is required for list_resend_emails',
      503,
    );
  }

  const allowlist = getOwnerAllowlist(deps);
  const fetchImpl =
    deps.fetchImpl ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));

  if (typeof args.emailId === 'string') {
    if (!UUID_RE.test(args.emailId)) {
      throw new InternalMcpToolError('invalid_args', 'emailId must be a valid UUID', 400);
    }
    const email = await resendGetJson(`${RESEND_API_BASE}/emails/${args.emailId}`, apiKey, fetchImpl);
    const bodyAllowed = allRecipientsAllowed(email, allowlist);
    return {
      ok: true,
      bodyIncluded: bodyAllowed,
      email: {
        id: email.id ?? args.emailId,
        from: email.from ?? null,
        to: toStringArray(email.to).map((a) => (bodyAllowed ? normalizeEmailAddress(a) : redactAddress(a, allowlist))),
        cc: toStringArray(email.cc).map((a) => (bodyAllowed ? normalizeEmailAddress(a) : redactAddress(a, allowlist))),
        bcc: toStringArray(email.bcc).map((a) => (bodyAllowed ? normalizeEmailAddress(a) : redactAddress(a, allowlist))),
        subject: email.subject ?? null,
        created_at: email.created_at ?? null,
        last_event: email.last_event ?? null,
        ...(bodyAllowed ? { html: email.html ?? null, text: email.text ?? null } : {}),
      },
    };
  }

  const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(50, Math.floor(args.limit))) : 25;
  const recipientFilter = args.recipientFilter === 'all' ? 'all' : 'owner';
  const subjectContains =
    typeof args.subjectContains === 'string' ? args.subjectContains.trim().toLowerCase() : '';
  const isFiltered = recipientFilter === 'owner' || subjectContains.length > 0;
  const pageSize = isFiltered ? RESEND_PAGE_SIZE : limit;

  const emails: Array<{
    id: unknown;
    from: unknown;
    to: string[];
    subject: unknown;
    created_at: unknown;
    last_event: unknown;
  }> = [];

  let afterCursor: string | null = null;
  let pagesScanned = 0;
  let scannedCount = 0;
  let hasMoreUpstream = false;
  let truncatedPage = false;

  while (pagesScanned < MAX_RESEND_LIST_PAGES && emails.length < limit) {
    pagesScanned++;
    const qs = new URLSearchParams({ limit: String(pageSize) });
    if (afterCursor) qs.set('after', afterCursor);

    const payload = await resendGetJson(`${RESEND_API_BASE}/emails?${qs.toString()}`, apiKey, fetchImpl);
    const rows = Array.isArray(payload.data) ? (payload.data as Record<string, unknown>[]) : [];
    scannedCount += rows.length;

    for (const row of rows) {
      if (recipientFilter === 'owner' && !hasAnyAllowedRecipient(row, allowlist)) continue;
      if (subjectContains) {
        const subj = typeof row.subject === 'string' ? row.subject.toLowerCase() : '';
        if (!subj.includes(subjectContains)) continue;
      }
      if (emails.length >= limit) {
        truncatedPage = true;
        break;
      }
      emails.push({
        id: row.id ?? null,
        from: row.from ?? null,
        to: toStringArray(row.to).map((a) => redactAddress(a, allowlist)),
        subject: row.subject ?? null,
        created_at: row.created_at ?? null,
        last_event: row.last_event ?? null,
      });
    }

    const lastRow = rows.length > 0 ? rows[rows.length - 1] : null;
    const nextCursor = typeof lastRow?.id === 'string' && lastRow.id.length > 0 ? lastRow.id : null;
    const pageHasMore =
      typeof payload.has_more === 'boolean' ? payload.has_more : rows.length >= pageSize;
    hasMoreUpstream = pageHasMore && nextCursor !== null && nextCursor !== afterCursor;

    if (!hasMoreUpstream || emails.length >= limit) break;
    afterCursor = nextCursor;
  }

  const hasMore = truncatedPage || hasMoreUpstream;
  const truncated = hasMoreUpstream && emails.length < limit;

  return {
    ok: true,
    recipientFilter,
    count: emails.length,
    scannedCount,
    pagesScanned,
    hasMore,
    truncated,
    emails,
  };
}
