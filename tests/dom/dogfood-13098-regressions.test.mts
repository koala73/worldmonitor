import { describe, expect, it } from 'vitest';

import { INTEL_HOTSPOTS } from '../../shared/geo-data';
import { selectHotspotCountryCodes } from '@/services/gdelt-intel';
import { getAppearance } from '@/services/clerk';

describe('dogfood #13098 regressions', () => {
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
      expect(light.elements.headerTitle.color).not.toBe(dark.elements.headerTitle.color);
      expect(light.elements.formFieldLabel.color).not.toBe(dark.elements.formFieldLabel.color);
    } finally {
      if (prevTheme === undefined) delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = prevTheme;
    }
  });
});
