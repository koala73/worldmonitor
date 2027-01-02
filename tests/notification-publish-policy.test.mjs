// #10873: what ais-relay publishes to the notification queue, and how often.
// Realtime rules deliver critical events only, so the severity here decides
// whether a subscriber is woken up; the dedup key decides whether an unchanged
// condition repeats every tick.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const policy = require('../scripts/lib/notification-publish-policy.cjs');

const NOW = Date.parse('2026-11-16T12:00:00Z');

describe('market move severity', () => {
  it('caps a single stock at high, whatever the move', () => {
    assert.equal(policy.marketMoveSeverity({ assetClass: 'equity', symbol: 'NU', changePct: 12 }), 'high');
    assert.equal(policy.marketMoveSeverity({ assetClass: 'equity', symbol: 'NVDA', changePct: -35 }), 'high');
  });

  it('keeps an equity index crash critical', () => {
    assert.equal(policy.marketMoveSeverity({ assetClass: 'equity', symbol: '^GSPC', changePct: -10.4 }), 'critical');
    assert.equal(policy.marketMoveSeverity({ assetClass: 'equity', symbol: '^TASI.SR', changePct: 7 }), 'high');
  });

  it('never makes the VIX critical', () => {
    assert.equal(policy.marketMoveSeverity({ assetClass: 'commodity', symbol: '^VIX', changePct: 32 }), 'high');
  });

  // 2026-11-28: "^VXN: -13% decline" reached 14 realtime subscribers as critical.
  it('never makes the Nasdaq-100 volatility index or the 10-year yield critical', () => {
    assert.equal(policy.marketMoveSeverity({ assetClass: 'equity', symbol: '^VXN', changePct: -13 }), 'high');
    assert.equal(policy.marketMoveSeverity({ assetClass: 'equity', symbol: '^TNX', changePct: 11 }), 'high');
    assert.equal(policy.isGlobalMarketMove({ assetClass: 'equity', symbol: '^VXN' }), false);
    assert.equal(policy.isGlobalMarketMove({ assetClass: 'equity', symbol: '^TNX' }), false);
  });

  it('keeps a 10% commodity move and a 20% crypto move critical', () => {
    assert.equal(policy.marketMoveSeverity({ assetClass: 'commodity', symbol: 'CL=F', changePct: -11 }), 'critical');
    assert.equal(policy.marketMoveSeverity({ assetClass: 'crypto', symbol: 'BTC', changePct: -21 }), 'critical');
    assert.equal(policy.marketMoveSeverity({ assetClass: 'crypto', symbol: 'BTC', changePct: 12 }), 'high');
  });

  it('publishes nothing below the move floor', () => {
    assert.equal(policy.marketMoveSeverity({ assetClass: 'equity', symbol: '^GSPC', changePct: 4.9 }), null);
    assert.equal(policy.marketMoveSeverity({ assetClass: 'crypto', symbol: 'ETH', changePct: 9 }), null);
    assert.equal(policy.marketMoveSeverity({ assetClass: 'equity', symbol: 'X', changePct: Number.NaN }), null);
  });

  it('holds one move for a session, not an hour', () => {
    assert.equal(policy.marketMoveDedupTtlSeconds('equity'), 4 * 24 * 3600);
    assert.equal(policy.marketMoveDedupTtlSeconds('commodity'), 4 * 24 * 3600);
    assert.equal(policy.marketMoveDedupTtlSeconds('crypto'), 24 * 3600);
  });

  it('keys a daily move by its trade session, so a move at the close cannot block the next open', () => {
    const sec = (iso) => Date.parse(iso) / 1000;
    const close = policy.marketMoveSessionKey('equity', sec('2026-11-16T20:55:00Z'));
    const nextOpen = policy.marketMoveSessionKey('equity', sec('2026-11-17T14:35:00Z'));
    assert.equal(close, '2026-11-16');
    assert.notEqual(close, nextOpen);
    assert.equal(policy.marketMoveSessionKey('crypto', sec('2026-11-16T20:55:00Z')), undefined);
  });

  it('keeps a closed market on its last session all weekend, past midnight UTC', () => {
    const fridayClose = Date.parse('2026-11-13T21:00:00Z') / 1000;
    const keys = ['2026-11-14T00:05:00Z', '2026-11-15T12:00:00Z', '2026-11-16T08:00:00Z']
      .map((at) => policy.marketMoveSessionKey('equity', fridayClose, Date.parse(at)));
    assert.deepEqual(new Set(keys), new Set(['2026-11-13']));
    // The dedup outlives the closure the stable key spans.
    assert.ok(policy.marketMoveDedupTtlSeconds('equity') >= 3 * 24 * 3600);
  });

  it('falls back to the wall-clock date without a trade time', () => {
    assert.equal(policy.marketMoveSessionKey('commodity', undefined, NOW), '2026-11-16');
    assert.equal(policy.marketMoveSessionKey('commodity', 0, NOW), '2026-11-16');
  });

  it('treats every catalog index as an index, caret or not', () => {
    const stocks = JSON.parse(readFileSync(new URL('../shared/stocks.json', import.meta.url), 'utf8'));
    const indexes = stocks.symbols.filter((s) => /\b(?:composite|index|ftse|nikkei|hang seng|dax|cac|s&p|nasdaq|dow|kospi|sensex|nifty|tasi|ibex|aex|smi|stoxx)\b/i.test(s.name));
    assert.ok(indexes.some((s) => s.symbol === '000001.SS'));
    for (const { symbol, name } of indexes) {
      if (policy.isVolatilitySymbol(symbol)) continue;
      assert.equal(policy.isEquityIndexSymbol(symbol), true, `${symbol} (${name})`);
    }
    assert.equal(policy.marketMoveSeverity({ assetClass: 'equity', symbol: 'FTSEMIB.MI', changePct: -11 }), 'critical');
    // Market-wide trackers the name keywords miss.
    for (const symbol of ['DFMGI.AE', 'NQ=F', 'QQQ', 'QAT', 'UAE']) {
      assert.equal(policy.isEquityIndexSymbol(symbol), true, symbol);
      assert.equal(policy.marketMoveSeverity({ assetClass: 'equity', symbol, changePct: -11 }), 'critical', symbol);
    }
    assert.equal(policy.marketMoveSeverity({ assetClass: 'equity', symbol: '600519.SS', changePct: -11 }), 'high');
  });

  it('marks only index, commodity and crypto moves as global', () => {
    assert.equal(policy.isGlobalMarketMove({ assetClass: 'equity', symbol: '^N225' }), true);
    assert.equal(policy.isGlobalMarketMove({ assetClass: 'commodity', symbol: 'GC=F' }), true);
    assert.equal(policy.isGlobalMarketMove({ assetClass: 'crypto', symbol: 'BTC' }), true);
    assert.equal(policy.isGlobalMarketMove({ assetClass: 'equity', symbol: 'NU' }), false);
    assert.equal(policy.isGlobalMarketMove({ assetClass: 'commodity', symbol: '^VIX' }), false);
    assert.equal(policy.isGlobalMarketMove({ title: 'NU: +12% surge' }), false);
  });
});

describe('shipping stress', () => {
  it('dedups on the band for a day', () => {
    const a = policy.shippingStressNotification(91, 'critical');
    const b = policy.shippingStressNotification(95, 'critical');
    assert.equal(a.payload.coalesceKey, 'shipping_stress:critical');
    assert.equal(b.payload.coalesceKey, a.payload.coalesceKey);
    assert.equal(a.dedupTtl, 86_400);
    assert.equal(policy.shippingStressNotification(80, 'critical').severity, 'high');
    assert.equal(policy.shippingStressNotification(74, 'elevated'), null);
  });
});

describe('weather alert title', () => {
  const swicWind = {
    source: 'swic',
    event: 'Wind',
    headline: 'Wind',
    severity: 'Extreme',
    areaDesc: 'Alakol district',
    countryCode: 'KZ',
    expires: '2026-11-17T15:00:00Z',
  };

  it('names what, where and until when for a bare WMO title', () => {
    assert.equal(
      policy.weatherAlertNotifyTitle(swicWind, NOW),
      'Extreme wind warning: Alakol district, Kazakhstan (until 17 Nov 15:00 UTC)',
    );
  });

  it('sentence-cases a title-case WMO event name but keeps acronyms', () => {
    const snow = { source: 'swic', event: 'Snow and Ice red', headline: 'Snow and Ice red', severity: 'Extreme',
      areaDesc: 'Backa', countryCode: 'RS', expires: '' };
    assert.equal(policy.weatherAlertNotifyTitle(snow, NOW), 'Extreme snow and ice red warning: Backa, Serbia');
    assert.equal(
      policy.weatherAlertNotifyTitle({ ...snow, severity: '', event: 'Coastal Event', headline: 'Coastal Event' }, NOW),
      'Coastal event warning: Backa, Serbia',
    );
    assert.equal(
      policy.weatherAlertNotifyTitle({ ...snow, event: 'High UV Index', headline: 'High UV Index' }, NOW),
      'Extreme high UV index warning: Backa, Serbia',
    );
  });

  it('keeps the casing of a headline fallback, which carries the area name', () => {
    const title = policy.weatherAlertNotifyTitle({
      source: 'eccc', event: 'CAP Alert', headline: 'Wind — Banff National Park', severity: 'Severe',
      areaDesc: 'Banff, AB', countryCode: 'CA', expires: '',
    }, NOW);
    assert.equal(title, 'Severe wind — Banff National Park warning: Banff, AB, Canada');
  });

  it('does not throw on a non-string event from a malformed upstream record', () => {
    const base = { source: 'swic', headline: '', severity: 'Extreme', areaDesc: 'Backa', countryCode: 'RS', expires: '' };
    assert.equal(policy.weatherAlertNotifyTitle({ ...base, event: 42 }, NOW), 'Extreme 42 warning: Backa, Serbia');
    assert.equal(policy.weatherAlertNotifyTitle({ ...base, event: ['Wind'] }, NOW), 'Extreme wind warning: Backa, Serbia');
  });

  it('rebuilds a literal "CAP Alert" title from the area and country', () => {
    const title = policy.weatherAlertNotifyTitle({
      source: 'swic', event: 'CAP Alert', headline: 'CAP Alert', severity: 'Severe',
      areaDesc: 'Antioquia', countryCode: 'CO', expires: '',
    }, NOW);
    assert.equal(title, 'Severe weather warning: Antioquia, Colombia');
  });

  it('does not repeat the country when the area already names it', () => {
    const title = policy.weatherAlertNotifyTitle({ ...swicWind, areaDesc: 'Almaty Region, Kazakhstan' }, NOW);
    assert.equal(title, 'Extreme wind warning: Almaty Region, Kazakhstan (until 17 Nov 15:00 UTC)');
  });

  it('keeps an event that already reads as a warning, and drops a past expiry', () => {
    const title = policy.weatherAlertNotifyTitle({
      source: 'eccc', event: 'Snowfall warning', headline: 'Snowfall warning — Banff', severity: 'Severe',
      areaDesc: 'Banff, AB', countryCode: 'CA', expires: '2026-11-15T00:00:00Z',
    }, NOW);
    assert.equal(title, 'Severe snowfall warning: Banff, AB, Canada');
  });

  it('keeps an NWS headline, which already carries the office and expiry', () => {
    const headline = 'Blizzard Warning issued November 16 at 3:00AM CST until November 17 at 6:00PM CST by NWS Bismarck ND';
    assert.equal(policy.weatherAlertNotifyTitle({ source: 'nws', headline, event: 'Blizzard Warning', countryCode: 'US' }, NOW), headline);
  });

  it('dedups an active alert until it expires, between 1h and 24h', () => {
    assert.equal(policy.weatherAlertDedupTtlSeconds({ expires: '2026-11-16T18:00:00Z' }, NOW), 6 * 3600);
    assert.equal(policy.weatherAlertDedupTtlSeconds({ expires: '2026-11-16T12:10:00Z' }, NOW), 3600);
    assert.equal(policy.weatherAlertDedupTtlSeconds({ expires: '2026-11-20T00:00:00Z' }, NOW), 86_400);
    assert.equal(policy.weatherAlertDedupTtlSeconds({ expires: '' }, NOW), 6 * 3600);
  });
});

describe('weather coalesce key', () => {
  it('sends an upgrade to Extreme once more, and an unchanged band never again', () => {
    const severe = policy.weatherAlertCoalesceKey('weather:eccc:CA:wind:area', 'Severe');
    const extreme = policy.weatherAlertCoalesceKey('weather:eccc:CA:wind:area', 'Extreme');
    assert.notEqual(severe, extreme);
    assert.equal(severe, policy.weatherAlertCoalesceKey('weather:eccc:CA:wind:area', 'Moderate'));
    assert.equal(policy.weatherAlertCoalesceKey(undefined, 'Extreme'), undefined);
  });
});

describe('news country', () => {
  it('names the country only when the headline names exactly one', () => {
    assert.equal(policy.primaryNewsCountryCode(['ua']), 'UA');
    assert.equal(policy.primaryNewsCountryCode(['UA', 'UA']), 'UA');
    assert.equal(policy.primaryNewsCountryCode(['UA', 'RU']), undefined);
    assert.equal(policy.primaryNewsCountryCode([]), undefined);
    assert.equal(policy.primaryNewsCountryCode(undefined), undefined);
  });

  it('resolvePrimaryNewsCountryCode falls back to a single affected target on non-roundup multi-country headlines', () => {
    assert.equal(policy.resolvePrimaryNewsCountryCode('Ukraine declares emergency', ['UA'], []), 'UA');
    assert.equal(policy.resolvePrimaryNewsCountryCode('US and Israel launch strikes on Iran', ['US', 'IL', 'IR'], ['IR']), 'IR');
    assert.equal(policy.resolvePrimaryNewsCountryCode('US and UK agree on sanctions', ['US', 'GB'], []), undefined);
    assert.equal(policy.resolvePrimaryNewsCountryCode('Strikes hit Tehran and Tel Aviv', ['IR', 'IL'], ['IR', 'IL']), undefined);
    assert.equal(policy.resolvePrimaryNewsCountryCode('US strikes Iran; air raid sirens in Israel', ['US', 'IR', 'IL'], ['IR']), undefined);
    assert.equal(policy.resolvePrimaryNewsCountryCode('US-Iran War Live Updates: strikes hit Iran', ['US', 'IR'], ['IR']), undefined);
    assert.equal(policy.resolvePrimaryNewsCountryCode('Israeli strikes kill 14 in Gaza, and other Mideast news', ['IL', 'PS'], ['PS']), undefined);
  });
});

describe('ais-relay wiring', () => {
  const src = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');

  it('keys equity and commodity moves by session, and weather by severity band', () => {
    assert.match(src, /marketAlertCoalesceKey\('equity', q\.symbol, dir, severity, notifyPolicy\.marketMoveSessionKey\('equity', lastTradeAtBySymbol\.get\(q\.symbol\)\)\)/);
    assert.match(src, /marketAlertCoalesceKey\('commodity', q\.symbol \|\| q\.name, dir, severity, notifyPolicy\.marketMoveSessionKey\('commodity', lastTradeAtBySymbol\.get\(q\.symbol\)\)\)/);
    assert.match(src, /resolve\(\{ price: data\.c, changePercent: data\.dp, lastTradeAt: data\.t \}\)/);
    assert.match(src, /notifyPolicy\.weatherAlertCoalesceKey\(weatherAlertFamilyKey\(a\), a\.severity\)/);
  });

  it('alerts on fresh equity quotes only, never a retained one', () => {
    assert.match(src, /const movingStocks = quotes\.filter\(q => lastTradeAtBySymbol\.has\(q\.symbol\) && /);
  });

  it('routes every market severity through the policy', () => {
    assert.equal((src.match(/notifyPolicy\.marketMoveSeverity\(/g) || []).length, 3);
    assert.doesNotMatch(src, /Math\.abs\(q\.change\) >= (10|20) \? 'critical'/);
  });

  it('publishes shipping stress through the band-keyed builder', () => {
    assert.match(src, /notifyPolicy\.shippingStressNotification\(stressScore, stressLevel\)/);
  });

  // The CorridorRisk score sits at its 85 ceiling with 100% disruption on
  // every corridor (captured 2026-09-10 and 2026-11-17), so a band alert on it
  // said nothing; chokepoint_disruption (#9217) alerts on measured transits.
  it('never publishes the third-party corridor score as an alert', () => {
    assert.doesNotMatch(src, /eventType: 'corridor_risk'|corridorRiskNotification/);
    assert.equal(policy.corridorRiskNotification, undefined);
  });

  it('never publishes a cyber indicator as critical', () => {
    const block = src.slice(src.indexOf("eventType: 'cyber_threat'"), src.indexOf("eventType: 'cyber_threat'") + 600);
    assert.match(block, /severity: 'high'/);
  });

  it('titles weather alerts and dedups them until they expire', () => {
    assert.match(src, /title: notifyPolicy\.weatherAlertNotifyTitle\(a\)/);
    assert.match(src, /dedupTtl: notifyPolicy\.weatherAlertDedupTtlSeconds\(a\)/);
  });

  it('keeps rss_alert unattributed for the relay, adding only primaryCountryCode', () => {
    const start = src.indexOf("eventType: 'rss_alert'");
    const block = src.slice(start, src.indexOf('severity: level', start));
    assert.match(block, /primaryCountryCode/);
    assert.doesNotMatch(block, /^\s*(?:\.\.\.\(.*)?\bcountryCode\b\s*[:,}]/m);
  });
});
