'use strict';

const ALLOWED_WAR_ROOM_ORIGINS = new Set([
  'https://www.worldmonitor.app',
  'https://worldmonitor.app',
  'https://finance.worldmonitor.app',
  'https://tech.worldmonitor.app',
  'https://happy.worldmonitor.app',
  'https://commodity.worldmonitor.app',
]);
const INVESTIGATION_ID_RE = /^[a-z0-9][a-z0-9_-]{1,95}$/i;

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function resolveSafeWarRoomUrl(rawUrl, investigationId) {
  const id = typeof investigationId === 'string' ? investigationId.trim() : '';
  const fallback = INVESTIGATION_ID_RE.test(id)
    ? `https://www.worldmonitor.app/?investigation=${encodeURIComponent(id)}`
    : 'https://www.worldmonitor.app/dashboard';
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return fallback;
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== 'https:'
      || parsed.username
      || parsed.password
      || !ALLOWED_WAR_ROOM_ORIGINS.has(parsed.origin)
      || parsed.pathname !== '/'
    ) {
      return fallback;
    }
    return parsed.toString();
  } catch {
    return fallback;
  }
}

function buildTripwireAlertContent(event = {}) {
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
  const investigationId = String(event.investigationId ?? payload.investigationId ?? '').trim();
  const title = String(payload.title ?? 'Investigation tripwire triggered').trim().slice(0, 200);
  const condition = String(payload.condition ?? payload.tripwireCondition ?? 'Threshold condition crossed').trim().slice(0, 280);
  const countryCode = String(payload.countryCode ?? event.country ?? 'GLOBAL').trim().toUpperCase();
  const domain = String(payload.domain ?? 'multi-domain').trim();
  const warRoomUrl = resolveSafeWarRoomUrl(payload.warRoomUrl, investigationId);

  const subject = `[WorldMonitor] Tripwire Triggered (${countryCode}): ${title}`.slice(0, 180);
  const text = [
    `Tripwire Triggered · ${domain} · ${countryCode}`,
    '',
    title,
    `Condition: ${condition}`,
    `Open War Room: ${warRoomUrl}`,
  ].join('\n');

  const html = `<!doctype html><html lang="en"><body style="margin:0;background:#0a0a0a;color:#e0e0e0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
<div style="max-width:560px;margin:32px auto;padding:28px;background:#111;border:1px solid #1f1f1f;border-radius:6px;">
  <p style="font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:#f59e0b;margin:0 0 10px;">TRIPWIRE TRIGGERED &middot; ${escapeHtml(domain)} &middot; ${escapeHtml(countryCode)}</p>
  <h1 style="font-size:18px;color:#fff;margin:0 0 12px;line-height:1.35;">${escapeHtml(title)}</h1>
  <p style="font-size:13px;color:#bbb;line-height:1.5;margin:0 0 20px;"><strong>Condition:</strong> ${escapeHtml(condition)}</p>
  <a href="${escapeHtml(warRoomUrl)}" style="display:inline-block;background:#4ade80;color:#0a0a0a;text-decoration:none;font-weight:700;font-size:13px;padding:10px 18px;border-radius:4px;">Open Live War Room &rarr;</a>
  <!--wm-unsubscribe-slot-->
</div></body></html>`;

  return {
    investigationId,
    title,
    condition,
    domain,
    countryCode,
    subject,
    text,
    html,
    warRoomUrl,
    coalesceKey: typeof payload.coalesceKey === 'string' && payload.coalesceKey
      ? payload.coalesceKey
      : `tripwire:${investigationId}`,
  };
}

async function fetchTripwireSubscribers({
  convexSiteUrl,
  relaySecret,
  investigationId,
  fetchImpl = fetch,
}) {
  if (!convexSiteUrl || !relaySecret || !investigationId) return [];
  const res = await fetchImpl(`${String(convexSiteUrl).replace(/\/+$/, '')}/relay/investigations/tripwire-subscribers`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${relaySecret}`,
      'User-Agent': 'worldmonitor-relay/1.0',
    },
    body: JSON.stringify({ investigationId }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`tripwire-subscribers HTTP ${res.status}`);
  }
  const data = await res.json();
  return Array.isArray(data?.subscribers) ? data.subscribers : [];
}

module.exports = {
  buildTripwireAlertContent,
  fetchTripwireSubscribers,
  resolveSafeWarRoomUrl,
};
