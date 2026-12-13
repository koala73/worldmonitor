'use strict';

// Notion public OAuth delivery channel. Shared by the realtime relay
// (scripts/notification-relay.cjs) and the digest cron
// (scripts/seed-digest-notifications.mjs).
//
// Uses Notion's native Markdown API (Notion-Version: 2026-12-01):
//   - Create page:  POST  https://api.notion.com/v1/pages
//   - Update page:  PATCH https://api.notion.com/v1/pages/:page_id/markdown
//   - Token refresh: POST https://api.notion.com/v1/oauth/token

const {
  classifyNotificationLink,
  isFirstPartyNotificationHost,
  NOTIFY_DASHBOARD_URL,
} = require('../shared/notify-fields.cjs');
const { corroborationText } = require('./corroboration-text.cjs');

const NOTION_API_BASE = 'https://api.notion.com/v1';
const NOTION_API_VERSION = '2026-12-01';
const NOTION_MAX_MARKDOWN_CHARS = 95_000;
const NOTION_MAX_TITLE_CHARS = 200;
const NOTION_ID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

function truncateText(text, max) {
  const str = String(text ?? '');
  if (str.length <= max) return str;
  if (max <= 1) return str.slice(0, max);
  return `${str.slice(0, max - 1)}\u2026`;
}

// Escape untrusted third-party text (headlines, sources, user-supplied copy)
// so it cannot inject masked links `[trusted](https://evil)` or break Markdown.
function escapeNotionInline(str) {
  return String(str ?? '')
    .replace(/\r\n?|\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/([\\`*_[\]<>|])/g, '\\$1');
}

function escapeNotionLinkUrl(url) {
  return String(url ?? '').replace(/[()<>[\]\s]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  );
}

// Escape-based neutralization (mirrors escapeDiscordText in scripts/_digest-markdown.mjs):
// escape backslashes first, then every `[` and `<`, so no inline/reference/image
// link or autolink can form in any Markdown dialect while bold, italic, and
// bullet lists still render normally.
function sanitizeSummaryMarkdown(md) {
  return String(md ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\\/g, '\\\\')
    .replace(/\[/g, '\\[')
    .replace(/</g, '\\<')
    .trim();
}

function describeCountry(code) {
  if (typeof code !== 'string' || !/^[A-Za-z]{2}$/.test(code.trim())) return null;
  const iso2 = code.trim().toUpperCase();
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }).of(iso2);
    return name ? `${name} (${iso2})` : iso2;
  } catch {
    return iso2;
  }
}

function formatNotionLink(rawLink, articleLabel = 'Open original report') {
  const classified = classifyNotificationLink(rawLink);
  if (classified.kind === 'absent') return '';
  if (classified.kind === 'dashboard') {
    return `[Open WorldMonitor](${escapeNotionLinkUrl(NOTIFY_DASHBOARD_URL)})`;
  }
  const label = isFirstPartyNotificationHost(classified.host)
    ? articleLabel
    : `${articleLabel} (${classified.host})`;
  return `[${escapeNotionInline(label)}](${escapeNotionLinkUrl(classified.url)})`;
}

function formatStoryLink(rawTitle, rawLink) {
  const safeTitle = escapeNotionInline(rawTitle || 'Untitled story');
  const classified = classifyNotificationLink(rawLink);
  if (classified.kind !== 'article') return safeTitle;
  const hostSuffix = isFirstPartyNotificationHost(classified.host)
    ? ''
    : ` (${escapeNotionInline(classified.host)})`;
  return `[${safeTitle}](${escapeNotionLinkUrl(classified.url)})${hostSuffix}`;
}

function clampMarkdown(markdown) {
  const text = String(markdown ?? '').trim();
  if (text.length <= NOTION_MAX_MARKDOWN_CHARS) return text;
  const cut = text.lastIndexOf('\n', NOTION_MAX_MARKDOWN_CHARS - 20);
  const head = cut > NOTION_MAX_MARKDOWN_CHARS * 0.5
    ? text.slice(0, cut)
    : text.slice(0, NOTION_MAX_MARKDOWN_CHARS - 20);
  return `${head}\n\n… *(truncated)*`;
}

/**
 * Real-time alert page document.
 *
 * @param {{ title: string; severity?: string; countryCode?: string | null;
 *   source?: string; coverage?: string; description?: string; link?: string;
 *   eventType?: string; impact?: string; publishedAt?: string | number }} alert
 */
function buildNotionAlertDocument(alert) {
  const severity = typeof alert?.severity === 'string' && alert.severity.trim()
    ? alert.severity.trim().toUpperCase().slice(0, 20)
    : 'HIGH';
  const rawTitle = String(alert?.title ?? 'WorldMonitor alert').replace(/\s+/g, ' ').trim();
  const title = truncateText(`[${severity}] ${rawTitle}`, NOTION_MAX_TITLE_CHARS);

  const lines = [`# ${escapeNotionInline(rawTitle)}`, ''];
  const meta = [`- **Severity:** ${escapeNotionInline(severity)}`];
  const country = describeCountry(alert?.countryCode);
  if (country) meta.push(`- **Region:** ${escapeNotionInline(country)}`);
  if (alert?.eventType) meta.push(`- **Type:** ${escapeNotionInline(alert.eventType)}`);
  if (alert?.source) meta.push(`- **Source:** ${escapeNotionInline(alert.source)}`);
  if (alert?.coverage) meta.push(`- **Coverage:** ${escapeNotionInline(alert.coverage)}`);
  if (alert?.publishedAt) {
    const dt = new Date(alert.publishedAt);
    if (!Number.isNaN(dt.getTime())) meta.push(`- **Time (UTC):** ${dt.toISOString()}`);
  }
  lines.push(...meta);

  if (alert?.description) {
    lines.push('', escapeNotionInline(alert.description));
  }
  if (alert?.impact) {
    lines.push('', '## Impact', '', sanitizeSummaryMarkdown(alert.impact));
  }
  const linkMd = formatNotionLink(alert?.link, 'Open original report');
  if (linkMd) {
    lines.push('', '---', linkMd);
  }
  return { title, markdown: clampMarkdown(lines.join('\n')) };
}

/**
 * Notice / welcome / quiet-hours batch / tripwire document.
 *
 * @param {{ title: string; lines?: string[]; link?: string; linkTitle?: string }} notice
 */
function buildNotionNoticeDocument(notice) {
  const rawTitle = String(notice?.title ?? 'WorldMonitor notification').replace(/\s+/g, ' ').trim();
  const title = truncateText(rawTitle, NOTION_MAX_TITLE_CHARS);
  const bodyLines = [`# ${escapeNotionInline(rawTitle)}`, ''];
  for (const line of Array.isArray(notice?.lines) ? notice.lines : []) {
    const trimmed = String(line ?? '').trim();
    if (!trimmed) continue;
    bodyLines.push(`- ${escapeNotionInline(trimmed)}`);
  }
  const linkMd = formatNotionLink(notice?.link, notice?.linkTitle || 'Open WorldMonitor');
  if (linkMd) {
    bodyLines.push('', '---', linkMd);
  }
  return { title, markdown: clampMarkdown(bodyLines.join('\n')) };
}

/**
 * Scheduled digest document. Used for both `create_page` (new dated page)
 * and `update_latest_brief` (overwrites the single latest-brief page).
 *
 * @param {{ title?: string; summary?: string; stories?: Array<Record<string, unknown>>;
 *   briefUrl?: string; updatedAt?: string | number; updateMode?: boolean;
 *   labels?: { openBrief?: string; openDashboard?: string; execSummary?: string; stories?: (n: number) => string } }} digest
 */
function buildNotionDigestDocument(digest) {
  const labels = {
    openBrief: digest?.labels?.openBrief || 'Open full brief',
    openDashboard: digest?.labels?.openDashboard || 'Open dashboard',
    execSummary: digest?.labels?.execSummary || 'Executive summary',
    stories: digest?.labels?.stories || ((n) => `${n} ${n === 1 ? 'story' : 'stories'}`),
  };
  const updatedIso = digest?.updatedAt
    ? new Date(digest.updatedAt).toISOString()
    : new Date().toISOString();
  const dateTag = updatedIso.slice(0, 10);
  const rawHeading = String(digest?.title ?? '').replace(/\s+/g, ' ').trim()
    || `WorldMonitor Brief — ${dateTag}`;
  const pageTitle = digest?.updateMode
    ? 'WorldMonitor — Latest Brief'
    : truncateText(rawHeading, NOTION_MAX_TITLE_CHARS);

  const stories = Array.isArray(digest?.stories) ? digest.stories : [];
  const lines = [
    `# ${escapeNotionInline(rawHeading)}`,
    '',
    `*Updated ${updatedIso} · ${escapeNotionInline(labels.stories(stories.length))}*`,
  ];

  if (digest?.summary) {
    lines.push('', `## ${escapeNotionInline(labels.execSummary)}`, '', sanitizeSummaryMarkdown(digest.summary));
  }

  if (stories.length > 0) {
    lines.push('', '## Top stories', '');
    for (const story of stories) {
      const headline = formatStoryLink(story.title, story.link);
      const sev = typeof story.severity === 'string' && story.severity.trim()
        ? `**[${escapeNotionInline(story.severity.trim().toUpperCase())}]** `
        : '';
      const metaParts = [];
      if (typeof story.phase === 'string' && story.phase.trim()) {
        metaParts.push(escapeNotionInline(story.phase.trim()));
      }
      if (Array.isArray(story.sources) && story.sources.length > 0) {
        const srcs = story.sources.slice(0, 4).map((s) => escapeNotionInline(s)).join(', ');
        metaParts.push(srcs);
      }
      const coverage = corroborationText(story.corroboration);
      if (coverage) metaParts.push(`Coverage: ${escapeNotionInline(coverage)}`);
      const suffix = metaParts.length > 0 ? ` — ${metaParts.join(' · ')}` : '';
      lines.push(`- ${sev}${headline}${suffix}`);
    }
  }

  const footerLinks = [];
  if (digest?.briefUrl) {
    const briefLink = formatNotionLink(digest.briefUrl, labels.openBrief);
    if (briefLink) footerLinks.push(briefLink);
  }
  footerLinks.push(`[${escapeNotionInline(labels.openDashboard)}](${escapeNotionLinkUrl(NOTIFY_DASHBOARD_URL)})`);
  lines.push('', '---', footerLinks.join(' · '));

  return { title: pageTitle, markdown: clampMarkdown(lines.join('\n')) };
}

function normalizeNotionId(id) {
  return String(id ?? '').trim().replace(/-/g, '').toLowerCase();
}

function isValidNotionId(id) {
  return NOTION_ID_RE.test(String(id ?? '').trim());
}

function parseRetryAfterMs(res) {
  const header = res?.headers?.get?.('retry-after');
  if (!header) return 1500;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) {
    // Honor the full server-provided delay; fetchWith429Retry decides whether it fits the deadline.
    return Math.max(Math.ceil(seconds * 1000), 1000);
  }
  return 1500;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function fetchWith429Retry(url, init, fetchImpl, sleepFn = sleep, deadlineMs = 15_000) {
  const deadline = Date.now() + deadlineMs;
  const first = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(deadlineMs) });
  if (first.status !== 429) return first;
  const delayMs = parseRetryAfterMs(first);
  const remainingBeforeWait = deadline - Date.now();
  // Return the 429 immediately if the Retry-After wait cannot leave time for a retry.
  if (remainingBeforeWait <= delayMs + 500) return first;
  const waitSignal = AbortSignal.timeout(remainingBeforeWait - 250);
  try {
    await sleepFn(delayMs, waitSignal);
  } catch {
    return first;
  }
  const remainingAfterWait = deadline - Date.now();
  if (remainingAfterWait <= 250) return first;
  return fetchImpl(url, { ...init, signal: AbortSignal.timeout(remainingAfterWait) });
}

async function createNotionPage({
  accessToken,
  targetId,
  targetType = 'page',
  title,
  markdown,
  userAgent = 'worldmonitor-relay/1.0',
  fetchImpl = (...args) => globalThis.fetch(...args),
  sleepFn = sleep,
}) {
  if (!isValidNotionId(targetId)) {
    return { ok: false, status: 0, error: new Error('Invalid Notion target ID') };
  }
  const cleanId = String(targetId).trim();
  const parent = targetType === 'data_source'
    ? { data_source_id: cleanId }
    : { page_id: cleanId };

  // Notion guarantees the primary title property's stable ID is 'title' for
  // both pages and data sources, so keying by 'title' survives column renames.
  const body = {
    parent,
    properties: {
      title: {
        title: [{ type: 'text', text: { content: truncateText(title, NOTION_MAX_TITLE_CHARS) } }],
      },
    },
    markdown_version: 'v2',
    markdown: clampMarkdown(markdown),
  };

  try {
    const res = await fetchWith429Retry(
      `${NOTION_API_BASE}/pages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Notion-Version': NOTION_API_VERSION,
          'Content-Type': 'application/json',
          'User-Agent': userAgent,
        },
        body: JSON.stringify(body),
      },
      fetchImpl,
      sleepFn,
      15_000,
    );
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      // Notion can return HTTP 503 after committing a resource and report its
      // confirmed ID in additional_data.committed_resource_id.
      const committedId = typeof data?.additional_data?.committed_resource_id === 'string'
        ? data.additional_data.committed_resource_id.trim()
        : '';
      if (isValidNotionId(committedId)) {
        return {
          ok: true,
          status: res.status,
          pageId: committedId,
          committedOnError: true,
        };
      }
      return {
        ok: false,
        status: res.status,
        code: typeof data?.code === 'string' ? data.code : undefined,
        message: typeof data?.message === 'string' ? data.message : undefined,
      };
    }
    const rawId = typeof data?.id === 'string' ? data.id.trim() : '';
    return {
      ok: true,
      status: res.status,
      pageId: isValidNotionId(rawId) ? rawId : undefined,
    };
  } catch (error) {
    return { ok: false, status: 0, error };
  }
}

async function replaceNotionPageMarkdown({
  accessToken,
  pageId,
  markdown,
  userAgent = 'worldmonitor-relay/1.0',
  fetchImpl = (...args) => globalThis.fetch(...args),
  sleepFn = sleep,
}) {
  if (!isValidNotionId(pageId)) {
    return { ok: false, status: 0, missingPage: true };
  }
  const cleanId = String(pageId).trim();
  try {
    const res = await fetchWith429Retry(
      `${NOTION_API_BASE}/pages/${encodeURIComponent(cleanId)}/markdown`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Notion-Version': NOTION_API_VERSION,
          'Content-Type': 'application/json',
          'User-Agent': userAgent,
        },
        body: JSON.stringify({
          markdown_version: 'v2',
          type: 'replace_content',
          replace_content: { new_str: clampMarkdown(markdown) },
        }),
      },
      fetchImpl,
      sleepFn,
      15_000,
    );
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const code = typeof data?.code === 'string' ? data.code : '';
      const message = typeof data?.message === 'string' ? data.message : '';
      const missingPage = res.status === 404
        || code === 'object_not_found'
        || (res.status === 400 && /archived|in_trash|deleted/i.test(message));
      return { ok: false, status: res.status, code, message, missingPage };
    }
    return { ok: true, status: res.status, pageId: cleanId };
  } catch (error) {
    return { ok: false, status: 0, error };
  }
}

async function refreshNotionAccessToken({
  refreshToken,
  clientId,
  clientSecret,
  userAgent = 'worldmonitor-relay/1.0',
  fetchImpl = (...args) => globalThis.fetch(...args),
}) {
  if (!refreshToken || !clientId || !clientSecret) {
    return { ok: false, status: 0, permanentAuthFailure: false };
  }
  const basic = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
  try {
    const res = await fetchImpl(`${NOTION_API_BASE}/oauth/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/json',
        'Notion-Version': NOTION_API_VERSION,
        'User-Agent': userAgent,
      },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || typeof data?.access_token !== 'string' || !data.access_token) {
      const code = typeof data?.error === 'string' ? data.error : '';
      const permanentAuthFailure = res.status === 401 || res.status === 403
        || (res.status === 400 && (code === 'invalid_grant' || code === 'unauthorized_client'));
      return { ok: false, status: res.status, code, permanentAuthFailure };
    }
    const expiresAt = typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
      ? Date.now() + data.expires_in * 1000
      : undefined;
    return {
      ok: true,
      status: res.status,
      accessToken: data.access_token,
      refreshToken: typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : undefined,
      expiresAt,
    };
  } catch (error) {
    return { ok: false, status: 0, permanentAuthFailure: false, error };
  }
}

function classifyNotionError(result, deliveryErrorClass) {
  if (result?.status && result.status >= 100 && result.status <= 599) {
    return `HTTP ${result.status}`;
  }
  if (typeof deliveryErrorClass === 'function') {
    return deliveryErrorClass(result?.error, 'Delivery failed');
  }
  return 'Delivery failed';
}

function isCompatibleReloadedChannel(original, reloaded, mode = 'create_page') {
  if (!reloaded || typeof reloaded !== 'object' || !reloaded.tokenEnvelope) return false;
  if (reloaded.verified === false) return false;
  if (original.linkedAt !== undefined && reloaded.linkedAt !== original.linkedAt) return false;
  if (original.notionWorkspaceId !== undefined && reloaded.notionWorkspaceId !== original.notionWorkspaceId) return false;
  if (reloaded.notionTargetId !== original.notionTargetId) return false;
  if ((reloaded.notionTargetType || 'page') !== (original.notionTargetType || 'page')) return false;
  if ((reloaded.notionTargetGeneration ?? 0) !== (original.notionTargetGeneration ?? 0)) return false;
  // For update_latest_brief digests, stop as superseded if the user switched to create_page.
  // Do not apply to create_page / realtime alert sends, which always create new pages.
  if (mode === 'update_latest_brief' && reloaded.notionWriteMode !== undefined && reloaded.notionWriteMode !== 'update_latest_brief') {
    return false;
  }
  return true;
}

/**
 * End-to-end delivery helper with optional OAuth token refresh (Redis-locked)
 * and `create_page` vs `update_latest_brief` write modes.
 */
async function deliverNotionDocument({
  userId,
  channel,
  mode = 'create_page',
  document,
  decrypt,
  encrypt,
  persistState,
  reloadChannel,
  acquireRefreshLock,
  releaseRefreshLock,
  loadPendingLatestPage,
  savePendingLatestPage,
  clearPendingLatestPage,
  loadPendingTokens,
  savePendingTokens,
  clearPendingTokens,
  clientId = process.env.NOTION_CLIENT_ID || '',
  clientSecret = process.env.NOTION_CLIENT_SECRET || '',
  userAgent = 'worldmonitor-relay/1.0',
  fetchImpl = (...args) => globalThis.fetch(...args),
  sleepFn = sleep,
  deliveryErrorClass,
}) {
  if (!channel?.tokenEnvelope || !channel?.notionTargetId) {
    return { ok: false, skipped: true };
  }
  let activeChannel = channel;
  let accessToken;
  try {
    accessToken = decrypt(activeChannel.tokenEnvelope);
  } catch {
    return { ok: false, errorClass: 'Decrypt failed' };
  }

  let refreshAttempted = false;
  let transientRefreshFailure = false;
  let connectionSuperseded = false;

  const persistWithRetry = async (state) => {
    if (typeof persistState !== 'function') return { ok: true, stale: false };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await persistState(state);
        if (res && typeof res === 'object' && res.ok === true && res.updated === false) {
          // Conditional write rejected because connection or target changed; do not retry.
          return { ok: false, stale: true };
        }
        if (res === true || (res && typeof res === 'object' && res.ok === true && res.updated === true)) {
          return { ok: true, stale: false };
        }
        if (attempt === 0) { await sleepFn(250); continue; }
        return { ok: false, stale: false };
      } catch {
        if (attempt === 0) { await sleepFn(250); continue; }
        return { ok: false, stale: false };
      }
    }
    return { ok: false, stale: false };
  };

  const tryRefreshToken = async () => {
    if (refreshAttempted) return null;
    refreshAttempted = true;
    if (!activeChannel.refreshTokenEnvelope || !clientId || !clientSecret) return null;

    let lockToken = null;
    if (typeof acquireRefreshLock === 'function') {
      lockToken = await acquireRefreshLock(userId);
      if (!lockToken) {
        // Another worker holds the refresh lease; wait briefly and reload so a
        // realtime alert can reuse the newly rotated credentials instead of dropping.
        if (typeof reloadChannel === 'function') {
          for (let waitAttempt = 0; waitAttempt < 2; waitAttempt += 1) {
            await sleepFn(1500);
            let reloaded = null;
            try {
              reloaded = await reloadChannel(userId);
            } catch {
              continue;
            }
            if (!isCompatibleReloadedChannel(channel, reloaded, mode)) {
              connectionSuperseded = true;
              return null;
            }
            if (reloaded.tokenEnvelope !== activeChannel.tokenEnvelope) {
              activeChannel = {
                ...activeChannel,
                tokenEnvelope: reloaded.tokenEnvelope,
                refreshTokenEnvelope: reloaded.refreshTokenEnvelope,
                tokenExpiresAt: reloaded.tokenExpiresAt,
                ...(reloaded.notionLatestBriefPageId ? { notionLatestBriefPageId: reloaded.notionLatestBriefPageId } : {}),
              };
              try {
                return decrypt(activeChannel.tokenEnvelope);
              } catch {
                transientRefreshFailure = true;
                return null;
              }
            }
          }
        }
        transientRefreshFailure = true;
        return null;
      }
    }
    try {
      // Re-read credentials AFTER acquiring the lock so if another worker
      // already rotated the token before we acquired the lock, we reuse its
      // replacement rather than submitting the invalidated refresh_token.
      // Never redirect an in-flight delivery to a replaced/removed workspace or target.
      if (typeof reloadChannel === 'function') {
        let reloaded = null;
        try {
          reloaded = await reloadChannel(userId);
        } catch {
          transientRefreshFailure = true;
          return null;
        }
        if (!isCompatibleReloadedChannel(channel, reloaded, mode)) {
          connectionSuperseded = true;
          return null;
        }
        if (reloaded.tokenEnvelope !== activeChannel.tokenEnvelope) {
          activeChannel = {
            ...activeChannel,
            tokenEnvelope: reloaded.tokenEnvelope,
            refreshTokenEnvelope: reloaded.refreshTokenEnvelope,
            tokenExpiresAt: reloaded.tokenExpiresAt,
            ...(reloaded.notionLatestBriefPageId ? { notionLatestBriefPageId: reloaded.notionLatestBriefPageId } : {}),
          };
          try {
            return decrypt(activeChannel.tokenEnvelope);
          } catch {
            transientRefreshFailure = true;
            return null;
          }
        }
        activeChannel = {
          ...activeChannel,
          refreshTokenEnvelope: reloaded.refreshTokenEnvelope,
          tokenExpiresAt: reloaded.tokenExpiresAt,
          ...(reloaded.notionLatestBriefPageId ? { notionLatestBriefPageId: reloaded.notionLatestBriefPageId } : {}),
        };
      }
      // Recover a rotated token pair that an earlier worker received from Notion
      // but could not persist to Convex yet — avoids reusing an invalidated refresh_token.
      if (typeof loadPendingTokens === 'function') {
        const pendingTokens = await Promise.resolve(loadPendingTokens()).catch(() => null);
        if (pendingTokens
          && typeof pendingTokens.tokenEnvelope === 'string'
          && pendingTokens.expectedTokenEnvelope === activeChannel.tokenEnvelope) {
          const recoveredPayload = {
            expectedTokenEnvelope: activeChannel.tokenEnvelope,
            tokenEnvelope: pendingTokens.tokenEnvelope,
            ...(typeof pendingTokens.refreshTokenEnvelope === 'string'
              ? { refreshTokenEnvelope: pendingTokens.refreshTokenEnvelope } : {}),
            ...(typeof pendingTokens.tokenExpiresAt === 'number'
              ? { tokenExpiresAt: pendingTokens.tokenExpiresAt } : {}),
          };
          if (typeof persistState === 'function') {
            const savedRecovered = await persistWithRetry(recoveredPayload);
            if (!savedRecovered.ok) {
              if (savedRecovered.stale) {
                connectionSuperseded = true;
              } else {
                transientRefreshFailure = true;
              }
              return null;
            }
          }
          if (typeof clearPendingTokens === 'function') {
            await Promise.resolve(clearPendingTokens()).catch(() => {});
          }
          activeChannel = {
            ...activeChannel,
            tokenEnvelope: pendingTokens.tokenEnvelope,
            ...(typeof pendingTokens.refreshTokenEnvelope === 'string'
              ? { refreshTokenEnvelope: pendingTokens.refreshTokenEnvelope } : {}),
            ...(typeof pendingTokens.tokenExpiresAt === 'number'
              ? { tokenExpiresAt: pendingTokens.tokenExpiresAt } : {}),
          };
          try {
            return decrypt(activeChannel.tokenEnvelope);
          } catch {
            transientRefreshFailure = true;
            return null;
          }
        }
      }

      if (!activeChannel.refreshTokenEnvelope) return null;
      let refreshToken;
      try {
        refreshToken = decrypt(activeChannel.refreshTokenEnvelope);
      } catch {
        return null;
      }
      const refreshed = await refreshNotionAccessToken({
        refreshToken,
        clientId,
        clientSecret,
        userAgent,
        fetchImpl,
      });
      if (!refreshed.ok || !refreshed.accessToken) {
        if (!refreshed.permanentAuthFailure) transientRefreshFailure = true;
        return null;
      }
      if (typeof persistState === 'function' && typeof encrypt === 'function') {
        const nextTokenEnvelope = encrypt(refreshed.accessToken);
        const nextRefreshEnvelope = refreshed.refreshToken ? encrypt(refreshed.refreshToken) : undefined;
        const tokenStatePayload = {
          expectedTokenEnvelope: activeChannel.tokenEnvelope,
          tokenEnvelope: nextTokenEnvelope,
          ...(nextRefreshEnvelope ? { refreshTokenEnvelope: nextRefreshEnvelope } : {}),
          ...(refreshed.expiresAt !== undefined ? { tokenExpiresAt: refreshed.expiresAt } : {}),
        };
        const saved = await persistWithRetry(tokenStatePayload);
        if (saved.stale) {
          // A lost HTTP response on attempt 1 followed by a retry with the old
          // expectedTokenEnvelope returns updated:false even though our write
          // already committed. Reload once to distinguish replay from replacement.
          let committedByUs = false;
          if (typeof reloadChannel === 'function') {
            try {
              const reloaded = await reloadChannel(userId);
              if (isCompatibleReloadedChannel(channel, reloaded, mode) && reloaded.tokenEnvelope === nextTokenEnvelope) {
                committedByUs = true;
              }
            } catch {
              transientRefreshFailure = true;
              return null;
            }
          }
          if (!committedByUs) {
            connectionSuperseded = true;
            return null;
          }
        } else if (!saved.ok) {
          // Persist the already-encrypted rotated pair to Redis so the next worker
          // recovers it instead of submitting Notion's invalidated old refresh token.
          if (typeof savePendingTokens === 'function') {
            await Promise.resolve(savePendingTokens(tokenStatePayload)).catch(() => {});
          }
          transientRefreshFailure = true;
          return null;
        }
        if (typeof clearPendingTokens === 'function') {
          await Promise.resolve(clearPendingTokens()).catch(() => {});
        }
        activeChannel = {
          ...activeChannel,
          tokenEnvelope: nextTokenEnvelope,
          ...(nextRefreshEnvelope ? { refreshTokenEnvelope: nextRefreshEnvelope } : {}),
          ...(refreshed.expiresAt !== undefined ? { tokenExpiresAt: refreshed.expiresAt } : {}),
        };
      }
      return refreshed.accessToken;
    } finally {
      if (lockToken && typeof releaseRefreshLock === 'function') {
        await releaseRefreshLock(userId, lockToken).catch(() => {});
      }
    }
  };

  if (typeof activeChannel.tokenExpiresAt === 'number' && Date.now() >= activeChannel.tokenExpiresAt - 60_000) {
    const refreshed = await tryRefreshToken();
    if (connectionSuperseded) return { ok: false, skipped: true };
    if (refreshed) accessToken = refreshed;
  }

  let adoptedPendingPageId = null;
  let pendingLookupCached = null;
  const loadPendingIdOnce = async (excludePageId) => {
    if (typeof loadPendingLatestPage !== 'function') return { ok: true, pageId: null };
    if (pendingLookupCached === null) {
      try {
        const raw = await Promise.resolve(loadPendingLatestPage());
        if (raw && typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, 'ok')) {
          if (raw.ok !== true) {
            pendingLookupCached = { ok: false, pageId: null };
          } else {
            const p = raw.pending;
            pendingLookupCached = {
              ok: true,
              pageId: p && isValidNotionId(p.pageId) ? String(p.pageId).trim() : null,
            };
          }
        } else {
          pendingLookupCached = {
            ok: true,
            pageId: raw && isValidNotionId(raw.pageId) ? String(raw.pageId).trim() : null,
          };
        }
      } catch {
        pendingLookupCached = { ok: false, pageId: null };
      }
    }
    if (!pendingLookupCached.ok) return { ok: false, pageId: null };
    const candidate = pendingLookupCached.pageId;
    if (candidate && (!excludePageId || normalizeNotionId(candidate) !== normalizeNotionId(excludePageId))) {
      return { ok: true, pageId: candidate };
    }
    return { ok: true, pageId: null };
  };

  if (mode === 'update_latest_brief' && !activeChannel.notionLatestBriefPageId) {
    const pendingRes = await loadPendingIdOnce(null);
    if (!pendingRes.ok) {
      return { ok: false, status: 0, errorClass: 'Delivery failed' };
    }
    adoptedPendingPageId = pendingRes.pageId;
  }

  const executeWrite = async (token) => {
    if (mode === 'update_latest_brief') {
      const existingPageId = activeChannel.notionLatestBriefPageId || adoptedPendingPageId || null;
      if (existingPageId) {
        const updated = await replaceNotionPageMarkdown({
          accessToken: token,
          pageId: existingPageId,
          markdown: document.markdown,
          userAgent,
          fetchImpl,
          sleepFn,
        });
        if (updated.ok) return { ...updated, createdNewLatestPage: false };
        if (!updated.missingPage) return { ...updated, createdNewLatestPage: false };
        // If Convex still held an archived page ID P while a previous run already
        // created replacement Q (retained in Redis when Convex save failed), adopt Q
        // before creating another page. Defer creation if the pending lookup fails.
        if (activeChannel.notionLatestBriefPageId) {
          const pendingRes = await loadPendingIdOnce(existingPageId);
          if (!pendingRes.ok) {
            return { ok: false, status: 0, createdNewLatestPage: false };
          }
          if (pendingRes.pageId) {
            const replacementUpdate = await replaceNotionPageMarkdown({
              accessToken: token,
              pageId: pendingRes.pageId,
              markdown: document.markdown,
              userAgent,
              fetchImpl,
              sleepFn,
            });
            if (replacementUpdate.ok) {
              adoptedPendingPageId = pendingRes.pageId;
              return { ...replacementUpdate, createdNewLatestPage: false };
            }
            if (!replacementUpdate.missingPage) {
              return { ...replacementUpdate, createdNewLatestPage: false };
            }
            // Notion confirmed the cached replacement Q is also missing; clear cached ID before recreating.
            pendingLookupCached = { ok: true, pageId: null };
          }
        }
        // Previous latest-brief page (and any pending replacement) was deleted or archived — recreate it.
        adoptedPendingPageId = null;
      }
    }
    const created = await createNotionPage({
      accessToken: token,
      targetId: activeChannel.notionTargetId,
      targetType: activeChannel.notionTargetType || 'page',
      title: document.title,
      markdown: document.markdown,
      userAgent,
      fetchImpl,
      sleepFn,
    });
    return {
      ...created,
      createdNewLatestPage: Boolean(created.ok && mode === 'update_latest_brief'),
    };
  };

  let result = await executeWrite(accessToken);
  if (!result.ok && result.status === 401 && !refreshAttempted) {
    const refreshed = await tryRefreshToken();
    if (connectionSuperseded) return { ok: false, skipped: true };
    if (refreshed) {
      result = await executeWrite(refreshed);
    }
  }

  if (result.ok) {
    if (mode === 'update_latest_brief' && (result.createdNewLatestPage || adoptedPendingPageId)) {
      const pageIdToPersist = result.createdNewLatestPage ? result.pageId : adoptedPendingPageId;
      // Require a provider-confirmed Notion page ID before reporting Latest Brief
      // creation as successful; never guess by fixed title to avoid adopting an unrelated page.
      if (!isValidNotionId(pageIdToPersist)) {
        return { ok: false, status: 0, errorClass: 'Delivery failed' };
      }
      if (typeof persistState === 'function') {
        const saved = await persistWithRetry({
          notionLatestBriefPageId: pageIdToPersist,
          expectedTargetId: activeChannel.notionTargetId,
          ...(typeof activeChannel.notionTargetGeneration === 'number'
            ? { expectedTargetGeneration: activeChannel.notionTargetGeneration }
            : {}),
        });
        if (saved.stale) {
          if (typeof clearPendingLatestPage === 'function') {
            await Promise.resolve(clearPendingLatestPage()).catch(() => {});
          }
          return { ok: false, skipped: true };
        }
        if (!saved.ok) {
          if (typeof savePendingLatestPage === 'function') {
            await Promise.resolve(savePendingLatestPage({ pageId: pageIdToPersist })).catch(() => {});
          }
          return { ok: false, status: result.status, pageId: pageIdToPersist, errorClass: 'Delivery failed' };
        }
      }
      if (typeof clearPendingLatestPage === 'function') {
        await Promise.resolve(clearPendingLatestPage()).catch(() => {});
      }
      return { ok: true, status: result.status, pageId: pageIdToPersist, errorClass: null };
    }
    return { ok: true, status: result.status, pageId: result.pageId, errorClass: null };
  }

  if (result.status === 401 && transientRefreshFailure) {
    // Avoid auto-disabling the channel on a transient lock/network refresh blip.
    return { ok: false, status: 0, errorClass: 'Delivery failed' };
  }
  return {
    ok: false,
    status: result.status || 0,
    errorClass: classifyNotionError(result, deliveryErrorClass),
  };
}

module.exports = {
  NOTION_API_BASE,
  NOTION_API_VERSION,
  NOTION_MAX_MARKDOWN_CHARS,
  escapeNotionInline,
  buildNotionAlertDocument,
  buildNotionNoticeDocument,
  buildNotionDigestDocument,
  createNotionPage,
  replaceNotionPageMarkdown,
  refreshNotionAccessToken,
  deliverNotionDocument,
};
