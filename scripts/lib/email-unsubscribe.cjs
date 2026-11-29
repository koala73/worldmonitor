'use strict';

/**
 * One-click unsubscribe (RFC 8058) helpers for the Railway mail workers
 * (seed-digest-notifications.mjs: daily brief; notification-relay.cjs: alerts).
 *
 * The workers never sign tokens. Convex `/relay/channels` returns each email
 * channel with pre-signed `unsubscribeUrls: { brief, alerts, tracking }` pointing at the
 * Convex `/email/unsubscribe` route (see convex/lib/emailUnsubscribe.ts). A
 * URL is only trusted when it is https; anything else (or a missing URL, e.g.
 * EMAIL_UNSUBSCRIBE_SECRET not set yet) drops the header and falls back to a
 * visible Settings link, so mail still goes out.
 */

const SETTINGS_URL = 'https://www.worldmonitor.app/dashboard?settings=notifications';
const UNSUBSCRIBE_SLOT = '<!--wm-unsubscribe-slot-->';

/** @param {unknown} channel @param {'brief' | 'alerts' | 'tracking'} list */
function unsubscribeUrlFor(channel, list) {
  const url = channel && channel.unsubscribeUrls && channel.unsubscribeUrls[list];
  return typeof url === 'string' && url.startsWith('https://') ? url : null;
}

/**
 * Resend tags that let the webhook store an open or click against the user
 * (convex/emailEngagement.ts). Only when the channel carries a tracking
 * opt-out link: /relay/channels withholds it once the user turned recording
 * off, so nobody is recorded without the footer notice and a working opt-out.
 * @param {unknown} channel @param {'brief' | 'alert' | 'digest'} kind
 */
function engagementTagsFor(channel, kind) {
  const userId = channel && channel.userId;
  if (typeof userId !== 'string' || !userId || !unsubscribeUrlFor(channel, 'tracking')) return undefined;
  return [
    { name: 'wm_uid', value: userId },
    { name: 'wm_kind', value: kind },
  ];
}

/**
 * Footer notice that clicks are recorded, with its opt-out link, or null when
 * the channel has no tracking link (the send then also goes out untagged).
 * @param {unknown} channel @param {string} text @param {string} label
 * @returns {{ text: string, label: string, url: string } | null}
 */
function trackingNoticeFor(channel, text, label) {
  const url = unsubscribeUrlFor(channel, 'tracking');
  return url ? { text, label, url } : null;
}

/** @param {string | null | undefined} url */
function listUnsubscribeHeaders(url) {
  if (typeof url !== 'string' || !url.startsWith('https://')) return undefined;
  return {
    'List-Unsubscribe': `<${url}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Fill the footer slot with a visible unsubscribe link (or a Settings link
 * when no one-click URL is available). Appends before the end when the
 * template has no slot, so the link is never silently dropped.
 * `notice` (from trackingNoticeFor) adds the click-recording line after it.
 * @param {string} html @param {string | null | undefined} url @param {string} label
 * @param {{ text: string, label: string, url: string } | null} [notice]
 */
function injectUnsubscribeFooterHtml(html, url, label, notice = null) {
  const href = typeof url === 'string' && url.startsWith('https://') ? url : SETTINGS_URL;
  const text = href === SETTINGS_URL ? 'Manage email notifications' : label;
  let link = `<a href="${escapeAttr(href)}" style="color: #777; text-decoration: underline;">${escapeAttr(text)}</a>`;
  if (notice) {
    link += `<br>${escapeAttr(notice.text)} <a href="${escapeAttr(notice.url)}" style="color: #777; text-decoration: underline;">${escapeAttr(notice.label)}</a>`;
  }
  if (html.includes(UNSUBSCRIBE_SLOT)) return html.replace(UNSUBSCRIBE_SLOT, link);
  return `${html}<p style="font-size: 10px; color: #777; text-align: center;">${link}</p>`;
}

/**
 * @param {string} text @param {string | null | undefined} url @param {string} label
 * @param {{ text: string, label: string, url: string } | null} [notice]
 */
function appendUnsubscribeText(text, url, label, notice = null) {
  const href = typeof url === 'string' && url.startsWith('https://') ? url : SETTINGS_URL;
  const line = href === SETTINGS_URL ? `Manage email notifications: ${href}` : `${label}: ${href}`;
  const noticeLine = notice ? `\n${notice.text} ${notice.label}: ${notice.url}` : '';
  return `${text}\n\n${line}${noticeLine}`;
}

module.exports = {
  SETTINGS_URL,
  UNSUBSCRIBE_SLOT,
  appendUnsubscribeText,
  engagementTagsFor,
  injectUnsubscribeFooterHtml,
  listUnsubscribeHeaders,
  trackingNoticeFor,
  unsubscribeUrlFor,
};
