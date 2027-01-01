import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { INTEL_HOTSPOTS } from '../../shared/geo-data';
import { selectHotspotCountryCodes } from '@/services/gdelt-intel';
import { getAppearance } from '@/services/clerk';

const root = process.cwd();
const css = readFileSync(resolve(root, 'src/styles/main.css'), 'utf8');
const mapSrc = readFileSync(resolve(root, 'src/components/Map.ts'), 'utf8');
const deckSrc = readFileSync(resolve(root, 'src/components/DeckGLMap.ts'), 'utf8');
const navSrc = readFileSync(resolve(root, 'src/app/mobile-primary-nav.ts'), 'utf8');
const eventHandlersSrc = readFileSync(resolve(root, 'src/app/event-handlers.ts'), 'utf8');
const sanctionsPanelSrc = readFileSync(resolve(root, 'src/components/SanctionsPressurePanel.ts'), 'utf8');
const settingsSrc = readFileSync(resolve(root, 'src/components/UnifiedSettings.ts'), 'utf8');

describe('dogfood #13098 regressions', () => {
  it('stacks .layer-help-popup above .map-controls, uses fixed overlay on mobile, and closes on Escape', () => {
    const desktopRule = css.match(/\n\.layer-help-popup \{([^}]*)\}/);
    expect(desktopRule).toBeTruthy();
    const desktopZ = Number(desktopRule![1]!.match(/z-index:\s*(\d+)/)?.[1]);
    expect(desktopZ).toBeGreaterThan(500);
    expect(desktopRule![1]).toMatch(/display:\s*flex;/);
    expect(desktopRule![1]).toMatch(/flex-direction:\s*column;/);

    const mobileRule = css.match(/\n {2}\.layer-help-popup \{([^}]*)\}/);
    expect(mobileRule).toBeTruthy();
    expect(mobileRule![1]).toMatch(/position:\s*fixed;/);
    const mobileZ = Number(mobileRule![1]!.match(/z-index:\s*(\d+)/)?.[1]);
    expect(mobileZ).toBeGreaterThan(10003);

    expect(mapSrc).toMatch(/if \(e\.key === 'Escape'\) closePopup\(\);/);
    expect(deckSrc).toMatch(/if \(e\.key === 'Escape'\) closePopup\(\);/);
    expect(eventHandlersSrc).toMatch(/\.country-deep-dive\.active,\s*\.layer-help-popup/);
  });

  it('keeps mobile hotspot sheet handle and tinted sticky headers opaque', () => {
    const handleRule = css.match(/\n\.map-popup-sheet-handle \{([^}]*)\}/);
    expect(handleRule).toBeTruthy();
    expect(handleRule![1]).toMatch(/width:\s*100%;/);
    expect(handleRule![1]).toMatch(/background:\s*var\(--bg\);/);

    expect(css).toMatch(/\.map-popup\.map-popup-sheet \.popup-header \{\s*top:\s*24px;\s*z-index:\s*2;\s*\}/);

    for (const cls of ['hotspot-popup', 'conflict', 'earthquake', 'ais', 'iranEvent']) {
      const rule = css.match(new RegExp(`\\n\\.popup-header\\.${cls} \\{([^}]*)\\}`));
      expect(rule, `.popup-header.${cls} rule`).toBeTruthy();
      expect(rule![1]).toMatch(/background:\s*color-mix\(in srgb,\s*var\(--[^)]+\)\s+\d+%,\s*var\(--bg\)\);/);
    }
  });

  it('maps every curated hotspot to country ISO-2 codes for GDELT Live Intelligence', () => {
    for (const hotspot of INTEL_HOTSPOTS) {
      const codes = selectHotspotCountryCodes(hotspot);
      expect(codes.length, `hotspot ${hotspot.id} must map to at least one country code`).toBeGreaterThan(0);
      for (const code of codes) {
        expect(code).toMatch(/^[A-Z]{2}$/);
      }
    }
    expect(selectHotspotCountryCodes({ id: 'sahel' })).toEqual(['ML', 'BF', 'NE']);
    expect(selectHotspotCountryCodes({ id: 'kyiv' })).toEqual(['UA']);
  });

  it('overrides every dark-mode Clerk element key in light mode so theme switches stay legible', () => {
    const prevTheme = document.documentElement.dataset.theme;
    try {
      document.documentElement.dataset.theme = 'dark';
      const dark = getAppearance();
      document.documentElement.dataset.theme = 'light';
      const light = getAppearance();

      expect(Object.keys(light.elements).sort()).toEqual(Object.keys(dark.elements).sort());
      expect(light.elements.headerTitle.color).toBe('#1a1a1a');
      expect(light.elements.formFieldLabel.color).toBe('#1a1a1a');
    } finally {
      if (prevTheme === undefined) delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = prevTheme;
    }
  });

  it('offsets mobile panel scroll targets below the sticky category bar', () => {
    expect(css).toMatch(/#panelsGrid \.panel \{\s*scroll-margin-top:\s*152px;\s*\}/);
  });

  it('preserves mobile map expanded/collapsed state across Today and Alerts tab switches', () => {
    expect(navSrc).not.toMatch(/collapseMap\(/);
  });

  it('uses getPanelDisplayName for SanctionsPressurePanel so settings and panel header match', () => {
    expect(sanctionsPanelSrc).toMatch(/title:\s*getPanelDisplayName\('sanctions-pressure',\s*'Sanctions Pressure'\)/);
  });

  it('shows an empty-state message when panel filter matches nothing', () => {
    expect(settingsSrc).toMatch(/entries\.length === 0\s*\?\s*`<p class="us-search-empty"/);
  });
});
