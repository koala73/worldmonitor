import { isViewportBand, viewportAnalyticsFields, type ViewportBand } from '../../../shared/analytics-viewport';

// Current homepage visit, independent of the long-lived first-touch checkout cookie.
const channels = ['github', 'github-readme', 'direct', 'internal', 'search', 'social', 'email', 'paid', 'campaign', 'referral'] as const;
const placements = ['nav', 'menu', 'hero', 'pricing', 'final'] as const;
type Placement = typeof placements[number];
type Fields = { placement: Placement; channel: typeof channels[number]; vw?: ViewportBand };
const marker = 'wm-welcome-pro-v1';
const ttl = 30_000;

function acquisition(): Fields['channel'] {
  const params = new URLSearchParams(location.search);
  const medium = params.get('utm_medium')?.toLowerCase();
  if (medium && /^(cpc|ppc|paid|paid_social|paid_search|display)$/.test(medium)) return 'paid';
  if (params.get('utm_source') === 'github') return medium === 'readme' ? 'github-readme' : 'github';
  if (medium === 'email') return 'email';
  if (medium === 'social') return 'social';
  if (medium === 'organic') return 'search';
  if (medium || params.get('utm_source') || params.get('utm_campaign')) return 'campaign';
  if (!document.referrer) return 'direct';
  let host: string;
  try { host = new URL(document.referrer).hostname; } catch { return 'referral'; }
  if (host === 'github.com') return 'github';
  if (/(^|\.)worldmonitor\.app$/.test(host)) return 'internal';
  if (/(^|\.)(google\.[a-z]{2,3}(\.[a-z]{2})?|bing\.com|duckduckgo\.com|search\.yahoo\.com)$/.test(host)) return 'search';
  if (/(^|\.)(x\.com|t\.co|twitter\.com|facebook\.com|reddit\.com|linkedin\.com|instagram\.com|youtube\.com)$/.test(host)) return 'social';
  return 'referral';
}

function enabled() {
  try {
    return localStorage.getItem('wm-analytics-opt-out') !== '1' && !localStorage.getItem('umami.disabled');
  } catch { return false; }
}

function track(event: 'welcome-pro-impression' | 'welcome-pro-click' | 'welcome-pro-arrival', fields: Fields) {
  if (!enabled()) return;
  function send() {
    try {
      const tracker = (window as Window & { umami?: { track(name: string, data: Fields): unknown } }).umami;
      if (!tracker) return false;
      if (enabled()) void Promise.resolve(tracker.track(event, fields)).catch(() => {});
    } catch { /* Analytics must never interrupt navigation. */ }
    return true;
  }
  if (!send()) document.querySelector('script[data-website-id]')?.addEventListener('load', send, { once: true });
}

function placement(link: Element): Placement | undefined {
  if (link.getAttribute('href') === '/pro#pricing') {
    if (link.closest('nav[data-wm-nav="primary"]')) return link.closest('details') ? 'menu' : 'nav';
    if (link.getAttribute('data-umami-event-target') === 'welcome-hero-pro') return 'hero';
    if (link.getAttribute('data-umami-event-target') === 'welcome-pricing-pro') return 'pricing';
  }
  if (link.getAttribute('href') === '/pro' && link.getAttribute('data-umami-event-target') === 'welcome-final-pro') return 'final';
}

export function installWelcomeProIntent() {
  if (location.pathname !== '/') return;
  const channel = acquisition();
  const fields = (placement: Placement): Fields => ({
    placement, channel, ...viewportAnalyticsFields(),
  });
  let pending: { fields: Fields; at: number } | undefined;
  function clear() {
    pending = undefined;
    try { sessionStorage.removeItem(marker); } catch { /* unavailable */ }
  }
  clear();
  window.addEventListener('pageshow', event => { if (event.persisted) clear(); });
  window.addEventListener('click', (event) => {
    pending = undefined;
    const link = event.target instanceof Element && event.target.closest('a');
    if (!link || event.button !== 0 || !enabled()) return;
    // Umami cancels tagged anchors in document capture, then navigates after welcome-cta.
    if (event.defaultPrevented && !(link.getAttribute('data-umami-event') === 'welcome-cta' && 'umami' in window)) return;
    const slot = placement(link);
    if (!slot) return;
    const data = fields(slot);
    track('welcome-pro-click', data);
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || link.hasAttribute('download')
      || (link.target && link.target !== '_self')) return;
    pending = { fields: data, at: Date.now() };
  });
  // Only a departing tab writes a handoff. New tabs can clone sessionStorage at open.
  window.addEventListener('pagehide', () => {
    if (!pending || !enabled() || Date.now() - pending.at > ttl) return;
    try { sessionStorage.setItem(marker, JSON.stringify(pending)); } catch { /* unavailable */ }
    pending = undefined;
  });

  if (typeof IntersectionObserver === 'undefined') return;
  const seen = new Set<Placement>();
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const slot = placement(entry.target);
      if (!slot || seen.has(slot) || !entry.isIntersecting || entry.intersectionRatio < 0.5
        || !entry.boundingClientRect.width || !entry.boundingClientRect.height || document.hidden || !enabled()) continue;
      seen.add(slot);
      track('welcome-pro-impression', fields(slot));
    }
  }, { threshold: 0.5 });
  function observe() {
    observer.disconnect();
    if (!document.hidden) document.querySelectorAll('a[href="/pro#pricing"], a[href="/pro"]').forEach(link => {
      if (placement(link)) observer.observe(link);
    });
  }
  document.addEventListener('visibilitychange', observe);
  observe();
  // Locale changes replace the entire prerendered tree on the first React commit.
  const root = document.getElementById('root');
  if (root) new MutationObserver(observe).observe(root, { childList: true });
}

export function consumeWelcomeProArrival() {
  try {
    const raw = sessionStorage.getItem(marker);
    sessionStorage.removeItem(marker);
    if (!raw || !enabled() || location.pathname !== '/pro' || location.search) return;
    const referrer = new URL(document.referrer);
    if (referrer.origin !== location.origin || referrer.pathname !== '/') return;
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming;
    if (navigation?.type !== 'navigate') return;
    const { fields: { placement, channel, vw }, at } = JSON.parse(raw);
    if (!Number.isSafeInteger(at) || at > Date.now() || Date.now() - at > ttl
      || !placements.includes(placement) || !channels.includes(channel) || !isViewportBand(vw)
      || location.hash !== (placement === 'final' ? '' : '#pricing')) return;
    track('welcome-pro-arrival', { placement, channel, vw });
  } catch { /* Missing referrer, blocked storage or invalid marker. */ }
}
