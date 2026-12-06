import { createTimeoutSignal } from '@/services/timeout-signal';
// @notification-source: rss (list-feed-digest)
//   /api/notify fetch in this file forwards RSS NewsItem objects as
//   rss_alert notifications. `payload.description` is set when the upstream
//   NewsItem carried a snippet (post-RSS-description-fix, 2026-04-24), so
//   the relay can render a context line without a second Redis lookup.
//   Enforced by tests/notification-relay-payload-audit.test.mjs.
import type { NewsItem } from '@/types';
import type { OrefAlert } from '@/services/oref-alerts';
import { getSourceTier } from '@/config/source-provenance';
import { isDesktopRuntime, getRemoteApiBaseUrl } from '@/services/runtime';
import { getClerkToken } from '@/services/clerk';
import { SITE_VARIANT } from '@/config/variant';
import { effectivePubDateMs } from '@/services/feed-date';
import { isRunningTally } from '../../shared/running-tally.js';
import { isLiveBlogTopicHeader } from '../../shared/live-blog-topic.js';
import { isNonEventAlertHeadline } from '../../shared/non-event-alert.js';
import {
  assessCorroboration,
  evidenceFromItem,
  type Corroboration,
} from '@/utils/corroboration-flag';
import type { PhysicalBadgeVerdict } from '@/services/physical-verdict-badge';
import {
  isStorageAvailable,
  safeStorageGetChecked,
  safeStorageSet,
  safeStorageSetChecked,
} from '@/utils/safe-storage';

export interface BreakingAlert {
  id: string;
  headline: string;
  source: string;
  link?: string;
  threatLevel: 'critical' | 'high';
  timestamp: Date;
  origin: 'rss_alert' | 'keyword_spike' | 'hotspot_escalation' | 'military_surge' | 'oref_siren';
  importanceScore?: number;
  /**
   * ISO-3166 alpha-2 country attribution, when the producer knows it (OREF
   * sirens are always IL). Forwarded to the relay so country-scoped rules
   * filter correctly — unattributed non-news events are dropped for scoped
   * rules since #5359.
   */
  countryCode?: string;
  /**
   * RSS article description (cleaned, ≤400 chars). Present on rss_alert
   * origins when the upstream NewsItem carried a snippet. Enables the relay
   * to render a context line under the push/Telegram title without a second
   * lookup. Absent/empty → relay renders title-only today.
   */
  description?: string;
  /** Computed once at creation: an alert is an immutable snapshot, so it cannot drift. */
  corroboration: Corroboration;
  /** Optional explicit coordinates from a caller/feed; heuristic RSS coords stay off the banner. */
  lat?: number;
  lon?: number;
  locationName?: string;
  /** Marks high-impact/located alerts eligible for non-blocking physical badge enrichment. */
  physicalLookup?: boolean;
  /** Pre-resolved physical corroboration summary when supplied upfront or cached. */
  physicalVerdict?: PhysicalBadgeVerdict;
}

export interface AlertSettings {
  enabled: boolean;
  soundEnabled: boolean;
  desktopNotificationsEnabled: boolean;
  sensitivity: 'critical-only' | 'critical-and-high';
}

// When VITE_RELAY_GATES_READY=1 the Railway relay has taken over external notifications
// (Telegram/Slack/Email). The client /api/notify call is suppressed to prevent duplicates.
// See Appendix E of docs/internal/news-alerts-enhancements-from-trendradar.md.
const RELAY_GATES_READY = import.meta.env.VITE_RELAY_GATES_READY === '1';
const IMPORTANCE_SCORE_MIN = 30; // Items below this threshold are too low-signal for the banner

const SETTINGS_KEY = 'wm-breaking-alerts-v1';
const DEDUPE_KEY = 'wm-breaking-alerts-dedupe';
const RECENCY_GATE_MS = 15 * 60 * 1000;
const FUTURE_DATE_TOLERANCE_MS = 60 * 60 * 1000;
const PER_EVENT_COOLDOWN_MS = 30 * 60 * 1000;
const GLOBAL_COOLDOWN_MS = 60 * 1000;
// Suppress RSS-based alerts during initial feed fetch after app load.
// OREF siren alerts bypass this — real-time sirens must never be delayed.
const STARTUP_GRACE_MS = 10 * 1000;

const DEFAULT_SETTINGS: AlertSettings = {
  enabled: true,
  soundEnabled: true,
  desktopNotificationsEnabled: true,
  sensitivity: 'critical-and-high',
};

const dedupeMap = new Map<string, number>();
let dedupeLoaded = false;
let lastGlobalAlertMs = 0;
let lastGlobalAlertLevel: 'critical' | 'high' | null = null;
let storageListener: ((e: StorageEvent) => void) | null = null;
let cachedSettings: AlertSettings | null = null;
let initTimestamp = 0;

function simpleHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    hash = ((hash << 5) - hash + ch) | 0;
  }
  return Math.abs(hash).toString(36);
}

function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^\w\s]/g, '').trim().slice(0, 80);
}

function extractHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function makeAlertKey(headline: string, source: string, link?: string): string {
  const parts = normalizeTitle(headline) + '|' + source + '|' + extractHostname(link ?? '');
  return simpleHash(parts);
}

// ─── Persist dedup map to localStorage ─────────────────────────────────────
// Prevents the same article from re-firing on every page load/refresh.

function loadDedupeMap(): void {
  dedupeLoaded = true;
  try {
    // Best effort: a dedupe map that cannot be read only means an alert the
    // reader already saw may fire once more.
    const raw = safeStorageGetChecked(DEDUPE_KEY).value;
    if (!raw) return;
    const entries: Array<[string, number]> = JSON.parse(raw);
    const now = Date.now();
    for (const [key, ts] of entries) {
      if (now - ts < PER_EVENT_COOLDOWN_MS) {
        dedupeMap.set(key, ts);
      }
    }
  } catch {}
}

function ensureDedupeLoaded(): void {
  if (!dedupeLoaded) loadDedupeMap();
}

function saveDedupeMap(): void {
  // Best effort, as above: nothing downstream records that this landed.
  const entries = [...dedupeMap.entries()];
  safeStorageSet(DEDUPE_KEY, JSON.stringify(entries));
}

// ─── Settings ──────────────────────────────────────────────────────────────

export function getAlertSettings(): AlertSettings {
  if (cachedSettings) return cachedSettings;
  const read = safeStorageGetChecked(SETTINGS_KEY);
  if (read.value) {
    try {
      cachedSettings = { ...DEFAULT_SETTINGS, ...JSON.parse(read.value) };
      return cachedSettings!;
    } catch {}
  }
  const defaults = { ...DEFAULT_SETTINGS };
  // Only pin the cache when storage actually answered. A failed read that
  // cached the defaults would hold `enabled: true` for the rest of the page
  // view even after storage recovered, so a stored opt-out never took effect.
  if (read.ok) cachedSettings = defaults;
  return defaults;
}

/**
 * Returns whether the change was persisted.
 *
 * These settings are an opt-out from a notification that fans out to push,
 * Telegram, Slack and email, so absence is intent, not a default. Swallowing
 * a `QuotaExceededError` here left `cachedSettings` claiming the new value:
 * the caller re-rendered the switch from that cache, the user saw the opt-out
 * take effect, and the next page load read the old `enabled: true` and
 * resumed alerting. `wm-breaking-alerts-v1` is also a CLOUD_SYNC_KEY, so the
 * opt-out never reached the user's other devices either.
 */
export function updateAlertSettings(partial: Partial<AlertSettings>): boolean {
  const current = getAlertSettings();
  const updated = { ...current, ...partial };
  // `safeStorageSetChecked` reports `true` when there is no store at all
  // (right for cloud-prefs, where nothing durable disagrees). Here the next
  // load reads the defaults, so a store-less write did not save the opt-out.
  const persisted = isStorageAvailable() && safeStorageSetChecked(SETTINGS_KEY, JSON.stringify(updated));
  // Do not let the in-memory copy assert a change that storage rejected. On
  // failure leave the cache alone: `current` may be defaults from a failed
  // read, and caching them would hide a stored opt-out once storage recovers.
  if (persisted) cachedSettings = updated;
  return persisted;
}

// ─── Gate checks ───────────────────────────────────────────────────────────

function isRecent(item: { pubDate: Date; pubDateMissing?: boolean }): boolean {
  // Routes through effectivePubDateMs so items with pubDateMissing get 0.
  // The gate `effective >= now - RECENCY_GATE_MS` excludes missing-date items,
  // and the upper bound stops far-future publisher dates from bypassing the
  // freshness window indefinitely.
  const effectiveMs = effectivePubDateMs(item);
  const now = Date.now();
  return effectiveMs >= (now - RECENCY_GATE_MS) && effectiveMs <= (now + FUTURE_DATE_TOLERANCE_MS);
}

function isInStartupGrace(): boolean {
  return initTimestamp > 0 && (Date.now() - initTimestamp) < STARTUP_GRACE_MS;
}

function pruneDedupeMap(): void {
  const now = Date.now();
  for (const [key, ts] of dedupeMap) {
    if (now - ts >= PER_EVENT_COOLDOWN_MS) dedupeMap.delete(key);
  }
}

function isDuplicate(key: string): boolean {
  ensureDedupeLoaded();
  const lastFired = dedupeMap.get(key);
  if (lastFired === undefined) return false;
  return (Date.now() - lastFired) < PER_EVENT_COOLDOWN_MS;
}

function isGlobalCooldown(candidateLevel: 'critical' | 'high'): boolean {
  if ((Date.now() - lastGlobalAlertMs) >= GLOBAL_COOLDOWN_MS) return false;
  if (candidateLevel === 'critical' && lastGlobalAlertLevel !== 'critical') return false;
  return true;
}

function dispatchAlert(alert: BreakingAlert): void {
  ensureDedupeLoaded();
  console.log('[breaking-news-alerts] dispatching:', alert.origin, alert.threatLevel, alert.headline.slice(0, 60));
  pruneDedupeMap();
  dedupeMap.set(alert.id, Date.now());
  lastGlobalAlertMs = Date.now();
  lastGlobalAlertLevel = alert.threatLevel;
  saveDedupeMap();
  document.dispatchEvent(new CustomEvent('wm:breaking-news', { detail: alert }));

  if (!RELAY_GATES_READY) {
    void (async () => {
      const token = await getClerkToken();
      if (!token) { console.warn('[breaking-news-alerts] no Clerk token, skipping notify'); return; }
      // source: rss (list-feed-digest) — RSS-origin producer; carries
      // `description` when the upstream NewsItem had a snippet so the relay
      // can render a context line without a secondary Redis lookup.
      const body = JSON.stringify({
        eventType: alert.origin,
        payload: {
          title: alert.headline,
          source: alert.source,
          link: alert.link,
          ...(alert.description ? { description: alert.description } : {}),
          ...(alert.countryCode ? { countryCode: alert.countryCode } : {}),
        },
        severity: alert.threatLevel,
        variant: SITE_VARIANT,
      });
      if (isDesktopRuntime()) {
        // On desktop the fetch patch intercepts /api/* and routes to the local sidecar.
        // Use XHR to send directly to the cloud relay endpoint, bypassing the interceptor.
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${getRemoteApiBaseUrl()}/api/notify`);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.setRequestHeader('Authorization', `Bearer ${token}`);
        xhr.send(body);
      } else {
        fetch('/api/notify', {
          signal: createTimeoutSignal(15_000),
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body,
        }).then((res) => {
          if (!res.ok) console.warn('[breaking-news-alerts] notify returned', res.status, alert.origin);
          else console.log('[breaking-news-alerts] notify queued:', alert.origin, alert.threatLevel);
        }).catch((err) => { console.warn('[breaking-news-alerts] notify network error:', err); });
      }
    })();
  }
}

export function checkBatchForBreakingAlerts(items: NewsItem[]): void {
  const settings = getAlertSettings();
  if (!settings.enabled) return;

  // During startup grace period, suppress RSS alerts so the initial feed fetch
  // doesn't surface stale articles as "breaking". Articles with updated pubDate
  // (e.g. CBS "updated 2m ago" on a hours-old story) would otherwise fire every
  // time the app is opened.
  if (isInStartupGrace()) return;

  let best: BreakingAlert | null = null;
  // Effective timestamp of the current best, captured so the tie-break
  // comparison below is symmetric (effectivePubDateMs on both sides). The
  // BreakingAlert type doesn't carry pubDateMissing — it's a render-time
  // shape — so without this local, comparing the candidate's effective
  // time against best.timestamp.getTime() would silently treat any
  // future missing-date best as fresh. Today isRecent filters that out
  // upstream; the local makes the gate defense-in-depth.
  let bestEffectiveMs = -Infinity;

  for (const item of items) {
    if (!item.isAlert) continue;
    if (!item.threat) continue;
    if (!isRecent(item)) continue;

    const notNewEvent = isRunningTally(item.title)
      || isLiveBlogTopicHeader(item.title, item.source)
      || isNonEventAlertHeadline(item.title, item.link, [item.publisher, item.originPublisher, item.source]);
    const level = item.threat.level === 'critical' && notNewEvent ? 'high' : item.threat.level;
    if (level !== 'critical' && level !== 'high') continue;
    if (settings.sensitivity === 'critical-only' && level !== 'critical') continue;

    // Tier 3+ sources (think tanks, specialty) need LLM confirmation to fire alerts.
    // Keyword-only "war" matches on analysis articles are too noisy.
    const tier = getSourceTier(item.source);
    if (tier >= 3 && item.threat.source === 'keyword') continue;

    const key = makeAlertKey(item.title, item.source, item.link);
    if (isDuplicate(key)) continue;

    // Sustained/fading stories are already well-covered; only break/develop phases
    // warrant a banner interrupt. Unspecified (no storyMeta) passes through.
    const phase = item.storyMeta?.phase;
    if (phase === 'sustained' || phase === 'fading') continue;

    // Items below the importance threshold are too low-signal for the banner.
    if (item.importanceScore !== undefined && item.importanceScore < IMPORTANCE_SCORE_MIN) continue;

    const itemEffectiveMs = effectivePubDateMs(item);
    const isBetter = !best
      || (level === 'critical' && best.threatLevel !== 'critical')
      || (level === best.threatLevel && itemEffectiveMs > bestEffectiveMs);

    if (isBetter) {
      bestEffectiveMs = itemEffectiveMs;
      const hasLocationHint =
        Boolean(item.locationName) ||
        (typeof item.lat === 'number' &&
          Number.isFinite(item.lat) &&
          typeof item.lon === 'number' &&
          Number.isFinite(item.lon));
      best = {
        id: key,
        headline: item.title,
        source: item.source,
        link: item.link,
        threatLevel: level as 'critical' | 'high',
        timestamp: item.pubDate,
        origin: 'rss_alert',
        importanceScore: item.importanceScore,
        ...(item.snippet ? { description: item.snippet } : {}),
        ...(item.locationName ? { locationName: item.locationName } : {}),
        ...(level === 'critical' || hasLocationHint ? { physicalLookup: true } : {}),
        corroboration: assessCorroboration(evidenceFromItem(item)),
      };
    }
  }

  if (best && !isGlobalCooldown(best.threatLevel)) dispatchAlert(best);
}

export function dispatchOrefBreakingAlert(alerts: OrefAlert[]): void {
  const settings = getAlertSettings();
  if (!settings.enabled || !alerts.length) return;

  const title = alerts[0]?.title || 'Siren alert';
  const allLocations = alerts.flatMap(a => a.data);
  const shown = allLocations.slice(0, 3);
  const overflow = allLocations.length - shown.length;
  const locationSuffix = shown.length
    ? ' — ' + shown.join(', ') + (overflow > 0 ? ` +${overflow} areas` : '')
    : '';
  const headline = title + locationSuffix;

  const keyParts = alerts.map(a => a.id || `${a.cat}|${a.title}|${a.alertDate}`).sort();
  const dedupeKey = 'oref:' + simpleHash(keyParts.join(','));

  if (isDuplicate(dedupeKey)) return;

  const source = 'OREF Pikud HaOref';
  dispatchAlert({
    id: dedupeKey,
    headline,
    source,
    threatLevel: 'critical',
    timestamp: new Date(),
    origin: 'oref_siren',
    countryCode: 'IL',
    corroboration: assessCorroboration(evidenceFromItem({ source })),
  });
}

export function initBreakingNewsAlerts(): void {
  if (initTimestamp > 0) return;
  initTimestamp = Date.now();
  ensureDedupeLoaded();
  if (!storageListener) {
    storageListener = (e: StorageEvent) => {
      if (e.key === SETTINGS_KEY) {
        cachedSettings = null;
      }
    };
    window.addEventListener('storage', storageListener);
  }
}

export function ensureBreakingNewsAlertsInitialized(): void {
  if (initTimestamp === 0) initBreakingNewsAlerts();
}

export function destroyBreakingNewsAlerts(): void {
  if (storageListener) {
    window.removeEventListener('storage', storageListener);
    storageListener = null;
  }
  dedupeMap.clear();
  dedupeLoaded = false;
  cachedSettings = null;
  lastGlobalAlertMs = 0;
  lastGlobalAlertLevel = null;
  initTimestamp = 0;
}
