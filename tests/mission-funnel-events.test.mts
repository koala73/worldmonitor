/**
 * Mission conversion funnel — Release 0 instrumentation
 * (ONBOARDING_STRATEGY.md, plan 2026-08-30-001, U1/U8).
 *
 * Contract under test:
 *  1. The event vocabulary is pinned — renaming a funnel event breaks a test
 *     here, not a dashboard silently.
 *  2. `panel-viewed` fires once per panel per tab session (KTD5): the second
 *     view of the same panel emits nothing, and the dedupe survives a page
 *     reload via sessionStorage.
 *  3. Every funnel event carries variant + device class; mission id rides
 *     along when a preset is active and is absent otherwise.
 *  4. Ids travelling to Umami are bucketed against closed vocabularies —
 *     crafted mission ids / panel keys collapse to 'unknown' (the
 *     bucketProductIdForAnalytics rule, applied to the new fields).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

class MemoryStorage {
  private readonly store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.has(key) ? (this.store.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
}

type TrackedCall = { name: string; data?: Record<string, unknown> };

function installWindow(opts: { innerWidth?: number; sessionStorage?: MemoryStorage } = {}): {
  calls: TrackedCall[];
  sessionStorage: MemoryStorage;
  localStorage: MemoryStorage;
} {
  const calls: TrackedCall[] = [];
  const sessionStorage = opts.sessionStorage ?? new MemoryStorage();
  const localStorage = new MemoryStorage();
  const fakeWindow: Record<string, unknown> = {
    sessionStorage,
    localStorage,
    innerWidth: opts.innerWidth ?? 1280,
    umami: {
      track: (name: string, data?: Record<string, unknown>) => calls.push({ name, data }),
      identify: () => {},
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
  // mission-presets reads the bare `localStorage` global, not window.localStorage.
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: localStorage });
  return { calls, sessionStorage, localStorage };
}

function cleanupWindow(): void {
  delete (globalThis as { window?: unknown }).window;
  delete (globalThis as { localStorage?: unknown }).localStorage;
}

const FUNNEL_EVENTS = [
  'mission-picker-shown',
  'mission-picker-dismissed',
  'mission-selected',
  'panel-viewed',
  'pro-preview-viewed',
  'pro-preview-cta',
  'pro-preview-dismissed',
  'mission-returned-after-purchase',
] as const;

describe('funnel event vocabulary (U8)', () => {
  it('pins every mission-funnel event in the typed EVENTS catalog', () => {
    const src = read('src/services/analytics.ts');
    for (const ev of FUNNEL_EVENTS) {
      assert.ok(src.includes(`'${ev}': true`), `event '${ev}' missing from EVENTS catalog`);
    }
  });

  it('documents every funnel event in docs/analytics/mission-funnel-events.md', () => {
    const doc = read('docs/analytics/mission-funnel-events.md');
    for (const ev of FUNNEL_EVENTS) {
      assert.ok(doc.includes(`\`${ev}\``), `event '${ev}' missing from the funnel reference doc`);
    }
  });
});

describe('panel-viewed session dedupe (KTD5)', () => {
  afterEach(cleanupWindow);

  it('fires once per panel; a second view of the same panel emits nothing', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const { calls } = installWindow();
    analytics.resetMissionFunnelAnalyticsForTesting();

    analytics.trackPanelView('cii');
    analytics.trackPanelView('cii');
    analytics.trackPanelView('economic');

    const panelEvents = calls.filter((c) => c.name === 'panel-viewed');
    assert.equal(panelEvents.length, 2, 'same panel must not re-fire within a session');
    assert.equal(panelEvents[0]!.data!.panelKey, 'cii');
    assert.equal(panelEvents[1]!.data!.panelKey, 'economic');
  });

  it('persists the dedupe in sessionStorage so a reload does not re-fire', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const shared = new MemoryStorage();
    installWindow({ sessionStorage: shared });
    analytics.resetMissionFunnelAnalyticsForTesting();
    analytics.trackPanelView('cii');
    cleanupWindow();

    // Simulated reload: fresh window + fresh in-memory state, same per-tab
    // sessionStorage. keepSession clears only the memory set — clearing
    // sessionStorage too would erase the very state under test.
    const { calls } = installWindow({ sessionStorage: shared });
    analytics.resetMissionFunnelAnalyticsForTesting({ keepSession: true });
    analytics.trackPanelView('cii');
    assert.equal(
      calls.filter((c) => c.name === 'panel-viewed').length,
      0,
      'reload must not re-emit a panel already viewed this tab session',
    );
  });
});

describe('funnel context fields', () => {
  afterEach(cleanupWindow);

  it('panel-viewed carries missionId when a preset is active, omits it when none', async () => {
    const analytics = await import('../src/services/analytics.ts');
    const presets = await import('../src/services/mission-presets.ts');
    analytics.resetAnalyticsForTesting();
    const { calls } = installWindow();
    analytics.resetMissionFunnelAnalyticsForTesting();

    analytics.trackPanelView('economic');
    presets.saveMissionPreset('crisis-desk');
    analytics.trackPanelView('cii');

    const [withoutMission, withMission] = calls.filter((c) => c.name === 'panel-viewed');
    assert.equal('missionId' in withoutMission!.data!, false, 'no mission stored → no missionId field');
    assert.equal(withMission!.data!.missionId, 'crisis-desk');
  });

  it('carries variant and device class on every funnel event', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const { calls } = installWindow({ innerWidth: 500 });
    analytics.resetMissionFunnelAnalyticsForTesting();

    analytics.trackPanelView('cii');
    analytics.trackMissionPickerShown('manual', 'mobile');
    analytics.trackMissionPickerDismissed('auto', 'mobile', 'outside');
    analytics.trackMissionSelected('crisis-desk');

    for (const call of calls) {
      assert.equal(typeof call.data!.variant, 'string', `${call.name} missing variant`);
      assert.equal(call.data!.deviceClass, 'mobile', `${call.name} wrong deviceClass`);
    }
  });

  it('mission-picker-dismissed records trigger, surface, reason, and funnel context', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const { calls } = installWindow({ innerWidth: 390 });
    analytics.resetMissionFunnelAnalyticsForTesting();

    for (const reason of ['close', 'escape', 'outside', 'keep-default'] as const) {
      analytics.trackMissionPickerDismissed('auto', 'mobile', reason);
    }

    const dismissed = calls.filter((c) => c.name === 'mission-picker-dismissed');
    assert.equal(dismissed.length, 4);
    assert.deepEqual(
      dismissed.map((c) => c.data!.reason),
      ['close', 'escape', 'outside', 'keep-default'],
    );
    assert.equal(dismissed[0]!.data!.trigger, 'auto');
    assert.equal(dismissed[0]!.data!.surface, 'mobile');
    assert.equal(dismissed[0]!.data!.deviceClass, 'mobile');
    assert.equal(typeof dismissed[0]!.data!.variant, 'string');
  });

  it('classifies device by the shared mobile breakpoint', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const { calls } = installWindow({ innerWidth: 1280 });
    analytics.resetMissionFunnelAnalyticsForTesting();
    analytics.trackMissionPickerShown('auto', 'desktop');
    assert.equal(calls[0]!.data!.deviceClass, 'desktop');
  });

  it('shares MOBILE_BREAKPOINT_PX with src/utils/breakpoints', () => {
    const analytics = read('src/services/analytics.ts');
    const utils = read('src/utils/index.ts');
    const breakpoints = read('src/utils/breakpoints.ts');
    assert.match(breakpoints, /export const MOBILE_BREAKPOINT_PX = 768;/);
    assert.match(analytics, /import \{ MOBILE_BREAKPOINT_PX \} from ['"]\.\.\/utils\/breakpoints['"]/);
    assert.match(utils, /import \{ MOBILE_BREAKPOINT_PX \} from ['"]\.\/breakpoints['"]/);
  });
});

describe('follow-cap funnel wiring (U6)', () => {
  it('the FREE_CAP branch emits the followed-countries gate-hit before the upgrade trigger', () => {
    const src = read('src/utils/follow-button.ts');
    const capIdx = src.indexOf("case 'FREE_CAP':");
    const gateIdx = src.indexOf("trackGateHit('limits.followed_countries')");
    const triggerIdx = src.indexOf("_upgradeTrigger('follow-cap')");
    assert.ok(capIdx >= 0 && gateIdx > capIdx && triggerIdx > gateIdx,
      'gate-hit emission lost from the follow-cap upgrade moment');
  });
});

describe('pro-preview-viewed integrity (review: denominator must not inflate)', () => {
  afterEach(cleanupWindow);

  it('deduplicates viewed once per preview per tab session', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const { calls } = installWindow();
    analytics.resetProPreviewViewedForTesting();

    analytics.trackProPreviewInvitation('osint-newsroom', 'gdelt-intel');
    analytics.trackProPreviewInvitation('osint-newsroom', 'gdelt-intel');
    assert.equal(calls.filter((c) => c.name === 'pro-preview-invitation').length, 1);
    analytics.trackProPreviewViewed('osint-newsroom', 'gdelt-intel');
    analytics.trackProPreviewViewed('osint-newsroom', 'gdelt-intel');
    analytics.trackProPreviewViewed('crisis-desk', 'cii');
    analytics.trackProPreviewViewed('crisis-desk', 'cii');

    assert.deepEqual(
      calls.filter((c) => c.name === 'pro-preview-viewed').map((c) => c.data!.missionId),
      ['osint-newsroom', 'crisis-desk'],
      'a second render of the same preview must not re-count',
    );
  });

  it('counts an assigned exposure once even after an anonymous view in the same tab', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const { calls } = installWindow();
    analytics.resetProPreviewViewedForTesting();
    analytics.trackProPreviewViewed('osint-newsroom', 'gdelt-intel');
    analytics.trackProPreviewViewed('osint-newsroom', 'gdelt-intel', 'historical');
    analytics.trackProPreviewViewed('osint-newsroom', 'gdelt-intel', 'historical');
    assert.deepEqual(calls.filter(c => c.name === 'pro-preview-viewed').map(c => c.data?.previewArm), [undefined, 'historical']);
  });

  it('suppresses viewed inside the agent panel-suppression window', async () => {
    const analytics = await import('../src/services/analytics.ts');
    const privacy = await import('../src/services/agent-analytics-privacy.ts');
    analytics.resetAnalyticsForTesting();
    const { calls } = installWindow();
    analytics.resetProPreviewViewedForTesting();

    privacy.suppressNextAgentPanelView('gdelt-intel');
    analytics.trackProPreviewViewed('osint-newsroom', 'gdelt-intel');
    assert.equal(calls.filter((c) => c.name === 'pro-preview-viewed').length, 0,
      'an agent-mounted preview must not count as a human view');
  });

  it('mission-returned-after-purchase carries the surface when known', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const { calls } = installWindow();
    analytics.trackMissionReturnedAfterPurchase('osint-newsroom', 'gdelt-intel', 'mission-preview');
    analytics.trackMissionReturnedAfterPurchase('crisis-desk', 'cii');
    const events = calls.filter((c) => c.name === 'mission-returned-after-purchase');
    assert.equal(events[0]!.data!.surface, 'mission-preview');
    assert.equal('surface' in events[1]!.data!, false);
  });
});

describe('closed-vocabulary bucketing', () => {
  afterEach(cleanupWindow);

  it('collapses crafted mission ids and malformed panel keys to "unknown"', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    installWindow();
    assert.equal(analytics.bucketMissionIdForAnalytics('crisis-desk'), 'crisis-desk');
    assert.equal(analytics.bucketMissionIdForAnalytics('evil-injected'), 'unknown');
    assert.equal(analytics.bucketPanelKeyForAnalytics('cii'), 'cii');
    assert.equal(analytics.bucketPanelKeyForAnalytics('__proto__'), 'unknown');
    assert.equal(analytics.bucketPanelKeyForAnalytics('<script>alert(1)</script>'), 'unknown');
    assert.equal(analytics.bucketPanelKeyForAnalytics('a'.repeat(60)), 'unknown');
    // Generated per-instance ids collapse to stable family buckets, not
    // one Umami row per widget.
    assert.equal(
      analytics.bucketPanelKeyForAnalytics('cw-8b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d'),
      'custom-widget',
    );
    assert.equal(
      analytics.bucketPanelKeyForAnalytics('mcp-8b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d'),
      'mcp-panel',
    );
  });

  it('pins the shared mission vocabulary against mission-presets', async () => {
    const analytics = await import('../src/services/analytics.ts');
    const presets = await import('../src/services/mission-presets.ts');
    // Every real preset id must pass the analytics bucket unchanged...
    for (const preset of presets.MISSION_PRESETS) {
      assert.equal(analytics.bucketMissionIdForAnalytics(preset.id), preset.id,
        `analytics KNOWN_MISSION_IDS is missing '${preset.id}' — update the duplicated vocabulary`);
    }
    const domain = await import('../shared/mission-domain.ts');
    const analyticsIds = [...domain.MISSION_PRESET_IDS];
    const catalogIds = new Set(presets.MISSION_PRESETS.map((preset) => preset.id));
    for (const id of analyticsIds) {
      assert.ok(catalogIds.has(id as never), `analytics keeps dropped mission id '${id}'`);
    }
    assert.equal(presets.MISSION_PRESET_STORAGE_KEY, domain.MISSION_PRESET_STORAGE_KEY);
    const src = read('src/services/analytics.ts');
    assert.match(src, /MISSION_PRESET_STORAGE_KEY[\s\S]*?from ['"]\.\.\/\.\.\/shared\/mission-domain['"]/,
      'analytics must import MISSION_PRESET_STORAGE_KEY from shared/mission-domain');
  });

  it('passes every real panel key in the catalog through the structural guard unchanged', async () => {
    // The registry mixes kebab-case and camelCase ids (gccNews,
    // regionalStartups); a guard that rejects a live key silently collapses
    // that panel's whole funnel row to 'unknown'.
    const analytics = await import('../src/services/analytics.ts');
    const panels = await import('../src/config/panels.ts');
    const keys = new Set<string>(Object.keys(panels.ALL_PANELS));
    for (const variantKeys of Object.values(panels.VARIANT_DEFAULTS)) {
      for (const key of variantKeys) keys.add(key);
    }
    assert.ok(keys.size > 50, `catalog sweep looks vacuous (${keys.size} keys)`);
    for (const key of keys) {
      assert.equal(analytics.bucketPanelKeyForAnalytics(key), key,
        `real panel key '${key}' collapses to 'unknown' — widen PANEL_KEY_PATTERN`);
    }
  });

  it('mission-selected buckets its mission id', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const { calls } = installWindow();
    analytics.resetMissionFunnelAnalyticsForTesting();
    analytics.trackMissionSelected('not-a-real-mission');
    assert.equal(calls[0]!.data!.missionId, 'unknown');
    assert.equal(calls[0]!.data!.source, 'user');
  });

  it('pro-preview helpers bucket both ids and carry the funnel context', async () => {
    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    const { calls } = installWindow();
    analytics.resetMissionFunnelAnalyticsForTesting();
    analytics.resetProPreviewViewedForTesting();
    // macro pair: gdelt-intel may still sit inside the agent-suppression TTL
    // armed by the suppression test above (module-level, 5s).
    analytics.trackProPreviewViewed('macro-market-watch', 'macro-signals');
    analytics.trackProPreviewCta('macro-market-watch', 'macro-signals');
    analytics.trackProPreviewDismissed('macro-market-watch', 'macro-signals');
    analytics.trackMissionReturnedAfterPurchase('macro-market-watch', 'Crafted Panel!');

    assert.deepEqual(
      calls.map((c) => c.name),
      ['pro-preview-viewed', 'pro-preview-cta', 'pro-preview-dismissed', 'mission-returned-after-purchase'],
    );
    assert.equal(calls[0]!.data!.missionId, 'macro-market-watch');
    assert.equal(calls[0]!.data!.panelKey, 'macro-signals');
    assert.equal(calls[3]!.data!.panelKey, 'unknown');
    analytics.trackProPreviewInvitation('macro-market-watch', 'macro-signals');
    assert.equal(calls[2]!.data!.previewLayout, 'collapsible');
    assert.equal(calls[4]!.data!.previewLayout, 'collapsible');
  });
});
