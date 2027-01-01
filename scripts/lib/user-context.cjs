'use strict';

const CATALOG_SYMBOLS = new Set(require('../shared/market-catalog-symbols.generated.json'));

const CONVEX_SITE_URL =
  process.env.CONVEX_SITE_URL ??
  (process.env.CONVEX_URL ?? '').replace('.convex.cloud', '.convex.site');
const RELAY_SECRET = process.env.CONVEX_NOTIFICATION_RELAY_SECRET ?? '';

/**
 * Fetch the raw user preferences blob from Convex via the relay endpoint.
 *
 * With `includeBriefLanguage`, the relay wraps the blob as
 * `{ data, briefLanguage }`. An older Convex deploy ignores the flag and
 * returns the bare blob; that reads as English.
 *
 * @param {string} userId
 * @param {string} variant
 * @param {{ includeBriefLanguage?: boolean, timeoutMs?: number }} [opts]
 * @returns {Promise<{ data: object|null, error: boolean, briefLanguage?: string }>}
 *   data=null + error=false means no prefs saved; error=true means transient failure
 */
async function fetchUserPreferences(userId, variant, opts = {}) {
  const includeBriefLanguage = opts.includeBriefLanguage === true;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 10_000;
  if (!CONVEX_SITE_URL || !RELAY_SECRET) {
    console.warn('[user-context] CONVEX_SITE_URL or CONVEX_NOTIFICATION_RELAY_SECRET not set');
    return { data: null, error: true };
  }
  try {
    const res = await fetch(`${CONVEX_SITE_URL}/relay/user-preferences`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${RELAY_SECRET}`,
        'User-Agent': 'worldmonitor-relay/1.0',
      },
      body: JSON.stringify(includeBriefLanguage ? { userId, variant, includeBriefLanguage: true } : { userId, variant }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      console.warn(`[user-context] fetchUserPreferences: ${res.status}`);
      return { data: null, error: true };
    }
    const body = await res.json();
    if (!includeBriefLanguage) return { data: body, error: false };
    if (body && typeof body === 'object' && !Array.isArray(body) && 'briefLanguage' in body) {
      const briefLanguage = typeof body.briefLanguage === 'string' ? body.briefLanguage : 'en';
      return { data: body.data ?? null, error: false, briefLanguage };
    }
    return { data: body, error: false, briefLanguage: 'en' };
  } catch (err) {
    console.warn(`[user-context] fetchUserPreferences failed: ${err.message}`);
    return { data: null, error: true };
  }
}

// Cloud preferences store every value as a localStorage string. Arrays and
// objects are JSON-encoded, so read both those strings and already-decoded
// values. Malformed JSON is treated as a missing preference.
function parsePreferenceValue(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

// Display names for built-in framework ids from
// src/services/analysis-framework-store.ts. Imported frameworks carry their
// own name in wm-analysis-frameworks.
const BUILT_IN_FRAMEWORK_NAMES = {
  'dalio-macro': 'Ray Dalio Macroeconomic Cycles',
  'buffett-value': 'Warren Buffett Value & Risk',
  'geopolitical-equilibrium': 'Adversarial Geopolitical Equilibrium',
  'pmesii': 'PMESII-PT Analysis',
  'red-team': "Red Team Devil's Advocate",
};

// The longest catalog feed name is 40 characters. Longer entries are dropped,
// not cut, because a cut name can match a different panel or feed.
const MAX_PREFERENCE_TEXT_LENGTH = 100;

// Cloud preference entries are attacker-controlled JSON, so every element that
// reaches a prompt must be a short, non-empty, single-line string.
function normalizePreferenceText(value) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return text.length <= MAX_PREFERENCE_TEXT_LENGTH ? text : '';
}

function normalizeStringList(values, limit) {
  return values.map(normalizePreferenceText).filter(Boolean).slice(0, limit);
}

/**
 * Extract actionable user context from the raw Convex preferences blob.
 *
 * @param {Record<string, unknown> | null} prefs - Raw data blob from userPreferences
 * @returns {{ tickers: string[], airports: string[], airlines: string[], frameworkName: string | null, enabledPanels: string[], disabledFeeds: string[] }}
 */
function extractUserContext(prefs) {
  const ctx = {
    tickers: [],
    airports: [],
    airlines: [],
    frameworkName: null,
    enabledPanels: [],
    disabledFeeds: [],
  };
  if (!prefs || typeof prefs !== 'object') return ctx;

  const watchlist = parsePreferenceValue(prefs['wm-market-watchlist-v1']);
  const selectedCatalog = parsePreferenceValue(prefs['wm-market-catalog-selection-v1']);
  const customTickers = Array.isArray(watchlist)
    ? normalizeStringList(watchlist.map(w => w?.symbol), watchlist.length)
    : [];
  const catalogTickers = Array.isArray(selectedCatalog)
    ? selectedCatalog.filter(symbol => typeof symbol === 'string')
      .map(symbol => symbol.trim().replace(/\s+/g, ''))
      .filter(symbol => CATALOG_SYMBOLS.has(symbol))
    : [];
  ctx.tickers = [...new Set([...customTickers, ...catalogTickers])].slice(0, 20);

  const aviation = parsePreferenceValue(prefs['aviation:watchlist:v1']);
  if (aviation && typeof aviation === 'object') {
    // Keep only non-empty strings: a decoded preference element can be any
    // JSON value, and formatUserProfile joins these arrays, so an object with
    // no primitive representation would throw inside the shared relay loop.
    if (Array.isArray(aviation.airports)) ctx.airports = normalizeStringList(aviation.airports, 10);
    if (Array.isArray(aviation.airlines)) ctx.airlines = normalizeStringList(aviation.airlines, 10);
  }

  const frameworks = parsePreferenceValue(prefs['wm-analysis-frameworks']);
  const panelFrameworks = parsePreferenceValue(prefs['wm-panel-frameworks']);
  let importedFrameworks = [];
  let selectedFrameworkId = null;
  if (Array.isArray(frameworks)) {
    importedFrameworks = frameworks;
  } else if (frameworks && typeof frameworks === 'object') {
    if (Array.isArray(frameworks.frameworks)) importedFrameworks = frameworks.frameworks;
    if (typeof frameworks.activeId === 'string' && importedFrameworks.some(f => f?.id === frameworks.activeId)) {
      selectedFrameworkId = frameworks.activeId;
    }
  }
  if (!selectedFrameworkId && panelFrameworks && typeof panelFrameworks === 'object' && !Array.isArray(panelFrameworks)) {
    selectedFrameworkId = [panelFrameworks.insights, ...Object.values(panelFrameworks)]
      .find(v => typeof v === 'string' && v.trim());
  }
  if (selectedFrameworkId) {
    const imported = importedFrameworks.find(f => f && typeof f === 'object' && f.id === selectedFrameworkId && typeof f.name === 'string' && f.name);
    const builtIn = Object.hasOwn(BUILT_IN_FRAMEWORK_NAMES, selectedFrameworkId)
      ? BUILT_IN_FRAMEWORK_NAMES[selectedFrameworkId]
      : undefined;
    ctx.frameworkName = normalizePreferenceText(imported ? imported.name : builtIn ?? selectedFrameworkId) || null;
  }

  const panels = parsePreferenceValue(prefs['worldmonitor-panels']);
  if (Array.isArray(panels)) {
    ctx.enabledPanels = normalizeStringList(panels, 30);
  } else if (panels && typeof panels === 'object') {
    ctx.enabledPanels = normalizeStringList(
      Object.entries(panels)
        .filter(([, config]) => config === true || (config && typeof config === 'object' && config.enabled === true))
        .map(([key]) => key),
      30,
    );
  }

  const disabled = parsePreferenceValue(prefs['worldmonitor-disabled-feeds']);
  if (Array.isArray(disabled)) {
    ctx.disabledFeeds = normalizeStringList(disabled, 20);
  }

  return ctx;
}

/**
 * Build a concise user profile string for LLM prompts.
 *
 * @param {{ tickers: string[], airports: string[], airlines: string[], frameworkName: string | null, enabledPanels: string[], disabledFeeds: string[] }} ctx
 * @param {string} variant
 * @returns {string}
 */
function formatUserProfile(ctx, variant) {
  const lines = [];
  lines.push(`Variant: ${variant}`);
  if (ctx.tickers.length > 0) lines.push(`Watches: ${ctx.tickers.join(', ')}`);
  if (ctx.airports.length > 0) lines.push(`Monitors airports: ${ctx.airports.join(', ')}`);
  if (ctx.airlines.length > 0) lines.push(`Monitors airlines: ${ctx.airlines.join(', ')}`);
  if (ctx.frameworkName) lines.push(`Analysis framework: ${ctx.frameworkName}`);
  if (ctx.enabledPanels.length > 0) lines.push(`Active domains: ${ctx.enabledPanels.slice(0, 15).join(', ')}`);
  if (ctx.disabledFeeds.length > 0) lines.push(`Ignores: ${ctx.disabledFeeds.slice(0, 10).join(', ')}`);
  return lines.join('\n');
}

module.exports = { fetchUserPreferences, extractUserContext, formatUserProfile };
