import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  overlayTab,
  reconcileOverlayForTab,
  type OverlayReconcileHandlers,
} from '../src/app/mobile-overlay-reconcile.ts';

const layout = readFileSync(new URL('../src/app/panel-layout.ts', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/styles/main.css', import.meta.url), 'utf8');
const shell = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const globe = readFileSync(new URL('../src/components/GlobeMap.ts', import.meta.url), 'utf8');

/**
 * Records the effect sequence `reconcileOverlayForTab` performs. The ORDER is
 * part of the contract — a dirty Settings overlay must be closed through its
 * own handler before the tab bar moves — so the recorder keeps one flat log
 * rather than per-effect counters.
 */
function recorder(initialTop: string | null) {
  const effects: string[] = [];
  let top = initialTop;
  const handlers: OverlayReconcileHandlers = {
    top: () => top as never,
    dismiss: (id) => {
      effects.push(`dismiss:${id}`);
      top = null;
    },
    settingsHasPendingChanges: () => false,
    closeSettings: () => effects.push('closeSettings'),
    setActive: (tab) => effects.push(`setActive:${tab}`),
  };
  return {
    handlers,
    effects,
    setTop(next: string | null) {
      top = next;
    },
  };
}

describe('mobile primary-tab overlay reconciliation', () => {
  it('reports no overlay to reconcile when nothing is open', () => {
    const r = recorder(null);
    assert.equal(reconcileOverlayForTab('search', r.handlers), undefined);
    assert.deepEqual(r.effects, []);
  });

  it('toggles Search closed when its own tab is re-tapped', () => {
    const r = recorder('search');
    assert.equal(reconcileOverlayForTab('search', r.handlers), null);
    assert.deepEqual(r.effects, ['dismiss:search', 'setActive:today']);
  });

  it('treats the pending search overlay as the same family', () => {
    const r = recorder('search-pending');
    assert.equal(reconcileOverlayForTab('search', r.handlers), null);
    assert.deepEqual(r.effects, ['dismiss:search-pending', 'setActive:today']);
  });

  it('toggles every More-family overlay closed when More is re-tapped', () => {
    for (const overlay of ['menu', 'region', 'settings', 'settings-pending']) {
      const r = recorder(overlay);
      assert.equal(reconcileOverlayForTab('more', r.handlers), null, overlay);
      assert.deepEqual(r.effects, [`dismiss:${overlay}`, 'setActive:today'], overlay);
    }
  });

  it('dismisses the open overlay when navigating to a non-overlay tab', () => {
    for (const tab of ['today', 'map', 'alerts']) {
      const r = recorder('menu');
      assert.equal(reconcileOverlayForTab(tab, r.handlers), undefined, tab);
      assert.deepEqual(r.effects, ['dismiss:menu'], tab);
    }
  });

  it('hands the open overlay back for in-place replacement across tab families', () => {
    // Search open, More tapped: More replaces it in place, so it must stay
    // registered — dismissing here would pop a history entry the replacement
    // still needs.
    const r = recorder('search');
    assert.equal(reconcileOverlayForTab('more', r.handlers), 'search');
    assert.deepEqual(r.effects, []);

    const r2 = recorder('settings-pending');
    assert.equal(reconcileOverlayForTab('search', r2.handlers), 'settings-pending');
    assert.deepEqual(r2.effects, []);
  });

  it('closes a dirty Settings overlay through its own handler instead of replacing it', () => {
    // close('replacement') would discard the draft without confirmation, so
    // this path must route through UnifiedSettings.close() and return null so
    // the caller opens nothing.
    const r = recorder('settings');
    r.handlers.settingsHasPendingChanges = () => true;

    assert.equal(reconcileOverlayForTab('search', r.handlers), null);
    assert.deepEqual(r.effects, ['closeSettings', 'setActive:more']);
  });

  it('never dismisses a dirty Settings overlay, on any tab', () => {
    for (const tab of ['today', 'map', 'search', 'alerts', 'more']) {
      const r = recorder('settings');
      r.handlers.settingsHasPendingChanges = () => true;
      reconcileOverlayForTab(tab, r.handlers);
      assert.ok(
        !r.effects.some((e) => e.startsWith('dismiss:')),
        `tab ${tab} dismissed a dirty Settings overlay`,
      );
    }
  });

  it('pops an open Settings page before it dismisses or replaces Settings', () => {
    const r = recorder('settings-section');
    assert.equal(reconcileOverlayForTab('more', r.handlers), null);
    assert.deepEqual(r.effects, ['dismiss:settings-section', 'dismiss:settings', 'setActive:today']);

    const r2 = recorder('settings-section');
    assert.equal(reconcileOverlayForTab('map', r2.handlers), undefined);
    assert.deepEqual(r2.effects, ['dismiss:settings-section', 'dismiss:settings']);

    const r3 = recorder('settings-section');
    assert.equal(reconcileOverlayForTab('search', r3.handlers), 'settings');
    assert.deepEqual(r3.effects, ['dismiss:settings-section']);
  });

  it('closes dirty Settings through its own handler while a page is open', () => {
    const r = recorder('settings-section');
    r.handlers.settingsHasPendingChanges = () => true;
    assert.equal(reconcileOverlayForTab('today', r.handlers), null);
    assert.deepEqual(r.effects, ['closeSettings', 'setActive:more']);
  });

  it('highlights the More tab for every Settings overlay and Search for search', () => {
    for (const id of ['menu', 'region', 'settings', 'settings-section', 'settings-pending'] as const) {
      assert.equal(overlayTab(id), 'more', id);
    }
    assert.equal(overlayTab('search'), 'search');
    assert.equal(overlayTab('search-pending'), 'search');
    assert.equal(overlayTab('map-popup'), null);
    assert.equal(overlayTab(null), null);
  });

  it('only consults the pending-changes flag for Settings itself', () => {
    // A stale flag from a previously-open Settings must not divert the menu or
    // region overlays into the draft-protection branch.
    const r = recorder('menu');
    r.handlers.settingsHasPendingChanges = () => true;
    assert.equal(reconcileOverlayForTab('more', r.handlers), null);
    assert.deepEqual(r.effects, ['dismiss:menu', 'setActive:today']);
  });
});

describe('mobile P0 navigation shell (#5201)', () => {
  // The tab bar is markup and CSS with no runtime seam to call; the dashboard
  // itself is exercised on mobile viewports by the Playwright suite.
  it('renders the five primary destinations in a real navigation landmark', () => {
    assert.match(layout, /<nav class="mobile-tab-bar"[^>]*aria-label="Primary"/);
    for (const tab of ['today', 'map', 'search', 'alerts', 'more']) {
      assert.match(layout, new RegExp(`data-mobile-tab="${tab}"`));
    }
  });

  it('retires the mobile footer, hamburger, and search FAB it replaces', () => {
    assert.doesNotMatch(layout, /id="searchMobileFab"/);
    assert.doesNotMatch(layout, /id="hamburgerBtn"/);
    assert.doesNotMatch(css, /\.hamburger-btn/);
    assert.doesNotMatch(css, /\.search-mobile-fab/);
  });

  it('keeps every bottom sheet clear of the fixed tab bar', () => {
    // A sheet that ends under the tab bar buries its primary action.
    for (const selector of [
      /\.map-popup\.map-popup-sheet\s*\{[^}]*padding-bottom:\s*calc\(58px/,
      /\.region-bottom-sheet\s*\{[^}]*padding-bottom:\s*calc\(58px/,
      /\.search-overlay\.search-mobile \.search-sheet\s*\{[^}]*padding-bottom:\s*calc\(58px/,
    ]) {
      assert.match(css, selector);
    }
    assert.match(css, /\.mobile-tab-bar\s*\{[^}]*position:\s*fixed[^}]*z-index:\s*10003/);
  });

  it('stacks the focus editor dialog above the fixed tab bar (#10453)', () => {
    // It inherits .modal-overlay's 9999; on a short phone screen the tab bar
    // (10003) then covered the editor's Save and Cancel and took their taps.
    const rule = css.match(/\n\.focus-editor-overlay \{([^}]*)\}/);
    assert.ok(rule, '.focus-editor-overlay rule');
    const zIndex = Number(rule[1].match(/z-index:\s*(\d+)/)?.[1]);
    assert.ok(zIndex > 10003, `z-index ${zIndex} is above the tab bar`);
  });

  it('shows first-time mobile visitors the map, and keeps it collapsed only for viewers who collapsed it', () => {
    // The map is the product's first impression; a first visit landed on a
    // paused player and a black webcam box instead. Tapping Today or the
    // collapse control still saves 'true', so a viewer's own choice persists.
    // The inline shell scripts and the hydrated reader must agree, or the map
    // collapses then snaps open on boot.
    assert.match(layout, /loadFromStorage<boolean>\('mobile-map-collapsed', false\)/);
    const shellReads = shell.match(/localStorage\.getItem\('mobile-map-collapsed'\)[!=]==?'(?:true|false)'/g) ?? [];
    assert.equal(shellReads.length, 2, 'both pre-paint scripts read the preference');
    for (const read of shellReads) assert.equal(read, "localStorage.getItem('mobile-map-collapsed')==='true'");
    assert.doesNotMatch(shell, /var mapCollapsed=true;/);
  });

  it('caps the expanded mobile map to a short strip so a content panel shows on the first screen (#10457)', () => {
    // The Map tab opens the section fullscreen, which restates its own height,
    // so the in-flow map never needs to fill the viewport.
    const rule = css.match(/\n  \.map-section \{([^}]*)\}/);
    assert.ok(rule, 'mobile .map-section rule');
    assert.match(rule[1], /height:\s*calc\(100dvh \* 0\.32\) !important/);
    assert.doesNotMatch(rule[1], /min-height:\s*60vh/);
    assert.match(css, /\.map-section\.live-news-fullscreen \{\s*height: auto !important;/);
    // The ruler's panel does not fit the strip, so it is hidden there only.
    assert.match(css, /\.map-section:not\(\.live-news-fullscreen\) \.map-distance-control \{\s*display: none;/);
    // The time range and the reset/locate buttons covered half the strip (#11157).
    assert.match(css, /\.map-section:not\(\.live-news-fullscreen\) \.time-slider,\s*\.map-section:not\(\.live-news-fullscreen\) \.map-controls \[data-action="reset"\],\s*\.map-section:not\(\.live-news-fullscreen\) \.map-controls \.zoom-reset,\s*\.map-section:not\(\.live-news-fullscreen\) \.map-controls \.map-locate \{\s*display: none;/);
  });

  it('keeps map controls in a fullscreen map while a fullscreen panel still hides them (#11157)', () => {
    const handlers = readFileSync(new URL('../src/app/event-handlers.ts', import.meta.url), 'utf8');
    assert.match(handlers, /document\.body\.classList\.toggle\('map-fullscreen-active', isFullscreen\)/);
    for (const control of ['time-slider', 'deckgl-layer-toggles', 'map-legend', 'map-controls', 'map-timestamp', 'layer-toggles']) {
      const hides = css.match(new RegExp(`body\\.live-news-fullscreen-active([^\\s,{]*) \\.${control},?\\s`, 'g')) ?? [];
      assert.ok(hides.length > 0, `${control} is hidden behind a fullscreen panel`);
      for (const hide of hides) assert.match(hide, /:not\(\.map-fullscreen-active\)/, `${control} stays visible in a fullscreen map`);
    }
  });

  it('lets the open phone layer list size to its toggles and scroll instead of zooming it (#11157, #13098)', () => {
    const rule = css.match(/\n  \.layer-toggles\.map-control-panel:not\(\.deckgl-layer-toggles\):not\(\.map-control-collapsed\) \{([^}]*)\}/);
    assert.ok(rule, 'mobile open layer list rule');
    assert.match(rule[1], /top: 8px;/);
    assert.match(rule[1], /bottom: auto;/);
    assert.match(rule[1], /max-height: calc\(100% - 66px\);/);
    assert.match(rule[1], /overflow-y: auto;/);
    assert.match(rule[1], /overscroll-behavior: contain;/);
    const map = readFileSync(new URL('../src/components/Map.ts', import.meta.url), 'utf8');
    const longPress = readFileSync(new URL('../src/utils/long-press.ts', import.meta.url), 'utf8');
    assert.match(map, /'wheel',\s*\(e\) => \{\s*\/\/[^\n]*\n\s*if \(e\.target instanceof Element && e\.target\.closest\(MAP_OVERLAY_SELECTOR\)\) return;\s*e\.preventDefault\(\);/);
    assert.match(longPress, /export const MAP_OVERLAY_SELECTOR\s*=\s*'[^']*\.layer-toggles[^']*';/);
  });
});

describe('3D globe controls on phones (#11157)', () => {
  it('re-shows the globe layer list that the blanket phone rule hides', () => {
    assert.match(css, /body:not\(\.live-news-fullscreen-active\) \.globe-mode > \.layer-toggles\.map-control-panel,\s*body\.map-fullscreen-active \.globe-mode > \.layer-toggles\.map-control-panel \{\s*display: flex !important;/);
  });

  it('fits the open globe layer list to the map strip, above the time range', () => {
    assert.match(css, /\.globe-mode > \.deckgl-layer-toggles \{\s*max-height: calc\(100% - 20px\);\s*\}/);
    assert.match(css, /\.globe-mode > \.deckgl-layer-toggles:not\(\.map-control-collapsed\) \{\s*z-index: 101;/);
    assert.match(css, /\.globe-mode > \.deckgl-layer-toggles \.toggle-list \{\s*max-height: none !important;/);
  });

  it('gives the globe a time range wired to MapContainer', () => {
    assert.match(globe, /this\.createLayerToggles\(\);\s*this\.createTimeSlider\(\);/);
    assert.match(globe, /onTimeRangeChanged\(cb: \(r: TimeRange\) => void\): void \{ this\.onTimeRangeChangeCb = cb; \}/);
    assert.match(globe, /this\.onTimeRangeChangeCb\?\.\(range\);\s*this\.updateTimeSliderButtons\(\);/);
  });

  it('applies the time range to timed markers, not only UKMTO incidents', () => {
    assert.match(globe, /markers\.filter\(m => m\._time == null \|\| m\._time >= cutoff\)/);
    for (const field of ['occurredAt', 'e.date', 'e.time', 'acq_date', 'pubDate', 'startDate', 'e.timestamp', 'a.onset', 'updatedAt', 'lastAisUpdate', 'observedAt', 'detected_at', 's.datetime', 'a.reported', 'd.timestamp']) {
      assert.ok(globe.includes(`_time: parseTimestamp(`) && new RegExp(`_time: parseTimestamp\\([^)]*${field.replace('.', '\\.')}`).test(globe), field);
    }
    assert.match(globe, /this\.inTimeRange\(this\.stormTrackPaths\)/);
    assert.match(globe, /this\.inTimeRange\(this\.imageryFootprintPolygons\)/);
    assert.match(globe, /if \(this\.timedPaths\(\)\.length !== this\.shownTimedPaths\) this\.flushPaths\(\);\s*if \(this\.timedPolygons\(\)\.length !== this\.shownTimedPolygons\) this\.flushPolygons\(\);/);
    assert.match(globe, /if \(source && !cluster\) \{/);
    assert.match(globe, /this\.inTimeRange\(this\.stormConePolygons\)/);
    assert.match(globe, /_kind: 'notamRing' as const,[^}]*_time: parseTimestamp\(d\.updatedAt\)/);
    assert.match(globe, /add\('military', this\.clusterMarkersInRange\(cutoff\)\)/);
    assert.match(globe, /vesselCount: vessels\.length/);
    assert.match(globe, /if \(vessels\.length < 2\) return null;/);
    assert.match(globe, /const anchor = pickClusterAnchor\(vessels\);/);
    assert.match(globe, /_lat: cluster\.lat, _lng: cluster\.lon, vesselCount: cluster\.vesselCount/);
    assert.match(globe, /if \(this\.layers\.natural\) this\.flushPaths\(\);\s*if \(this\.layers\.satellites \|\| this\.layers\.natural\) this\.flushPolygons\(\);/);
    assert.match(globe, /aria-pressed="\$\{this\.timeRange === range\}"/);
    assert.match(globe, /btn\.setAttribute\('aria-pressed', String\(btn\.dataset\.range === this\.timeRange\)\)/);
  });
});
