/**
 * Upper-cased popup labels must follow the UI language, not the runtime's
 * default locale. `toLocaleUpperCase()` with no argument uses the browser or
 * OS locale, so a Turkish UI on an English system printed "MÜLTECILER"
 * instead of "MÜLTECİLER", and an English UI on a Turkish system printed
 * "DİSPLACEMENT".
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { renderCrossBorderPopup } from '@/components/cross-border-marker';
import { displacementFlowMarkers, renderDisplacementPopup } from '@/components/displacement-marker';
import type { CrossBorderPoint } from '@/services/displacement';
import tr from '@/locales/tr.json';
import { initTestI18n, restoreEnglish, useCatalogue } from './helpers/i18n.mts';

beforeAll(initTestI18n);
afterEach(async () => {
  vi.restoreAllMocks();
  await restoreEnglish();
});

/**
 * Model a browser whose default locale is Turkish: Node's ICU upper-cases a
 * bare `toLocaleUpperCase()` with root rules, but Chrome and Firefox use the
 * system locale there.
 */
function useTurkishRuntimeDefault(): void {
  const original = String.prototype.toLocaleUpperCase;
  vi.spyOn(String.prototype, 'toLocaleUpperCase').mockImplementation(function (this: string, locales?: Intl.LocalesArgument) {
    return original.call(this, locales ?? 'tr-TR');
  });
}

const flow = {
  originCode: 'SYR', originName: 'Syria', asylumCode: 'TUR', asylumName: 'Türkiye', refugees: 100,
  originLat: 35, originLon: 38, asylumLat: 39, asylumLon: 35,
};
const arrival: CrossBorderPoint = {
  situation: 'test-route', label: 'Controlled arrivals', kind: 'arrival', country: 'ES',
  individuals: 2500, date: '2026-10-19', change: null, changeSince: '', lastMonth: null,
  accelerating: true, lat: 40, lon: -4, source: 'Controlled publisher', sourceUrl: 'https://example.com/report',
  measure: 'daily', last30Days: 2500, changePct: 100,
};

function text(html: string): string {
  const element = document.createElement('div');
  element.innerHTML = html;
  return element.textContent ?? '';
}

describe('locale-aware upper-casing of popup labels', () => {
  it('upper-cases Turkish labels with the dotted capital İ', async () => {
    await useCatalogue('tr', tr as Record<string, unknown>);
    const popup = text(renderDisplacementPopup(displacementFlowMarkers([flow])[0]!));
    expect(popup).toContain(tr.panels.displacement.toLocaleUpperCase('tr'));
    expect(popup).toContain('MÜLTECİLER');
    expect(popup).not.toContain('MÜLTECILER');

    const crossBorder = text(renderCrossBorderPopup(arrival));
    expect(crossBorder).toContain('SINIR ÖTESİ');
    expect(crossBorder).not.toContain('SINIR ÖTESI');
  });

  it('upper-cases English labels without the Turkish dotted İ on a Turkish system', () => {
    useTurkishRuntimeDefault();
    const popup = text(renderDisplacementPopup(displacementFlowMarkers([flow])[0]!));
    expect(popup).toContain('DISPLACEMENT');
    expect(popup).not.toContain('İ');

    const crossBorder = text(renderCrossBorderPopup(arrival));
    expect(crossBorder).toContain('ACCELERATING');
    expect(crossBorder).not.toContain('İ');
  });
});
