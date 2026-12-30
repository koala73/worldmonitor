/**
 * Map overlays (DeckGL tooltips, globe tooltips, MapPopup) render country
 * names, data enums and numbers in the reader's language instead of English.
 */
import { i18nEngine } from '@/services/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('globe.gl', () => ({ default: vi.fn() }));
import { DeckGLMap } from '@/components/DeckGLMap';
import { GlobeMap } from '@/components/GlobeMap';
import { MapPopup } from '@/components/MapPopup';
import { countryLabel, severityLabel } from '@/components/map-popup-i18n';
import { formatArticleDate } from '@/services/gdelt-intel';
import en from '@/locales/en.json';
import fr from '@/locales/fr.json';
import ja from '@/locales/ja.json';

const bundles = { en, fr, ja } as const;

function useLanguage(lng: keyof typeof bundles): void {
  if (!i18nEngine.isInitialized) {
    i18nEngine.init({ lng, fallbackLng: 'en', resources: { en: en as Record<string, unknown> } });
  }
  for (const [code, bundle] of Object.entries(bundles)) {
    if (!i18nEngine.hasResourceBundle(code)) i18nEngine.addResourceBundle(code, bundle, true, true);
  }
  i18nEngine.changeLanguage(lng);
  if (i18nEngine.language !== lng) throw new Error(`[dom-harness] wanted ${lng}, got ${i18nEngine.language}`);
}

const deckTooltip = (DeckGLMap.prototype as unknown as { getTooltip(info: unknown): { html: string } | null }).getTooltip;

function deckText(id: string, object: Record<string, unknown>): string {
  const host = document.createElement('div');
  host.innerHTML = deckTooltip.call({}, { layer: { id }, object })?.html ?? '';
  return host.textContent ?? '';
}

function globeText(marker: Record<string, unknown>): string {
  const container = document.createElement('div');
  const anchor = document.createElement('button');
  container.appendChild(anchor);
  document.body.appendChild(container);
  const host = {
    container, popup: null, tooltipEl: null as HTMLElement | null, tooltipHideTimer: null,
    hideTooltip() { host.tooltipEl?.remove(); host.tooltipEl = null; },
  };
  const show = (GlobeMap.prototype as unknown as { showMarkerTooltip(m: unknown, a: HTMLElement): void }).showMarkerTooltip;
  show.call(host, { _lat: 1, _lng: 2, ...marker }, anchor);
  return host.tooltipEl?.textContent ?? '';
}

afterEach(() => { document.body.innerHTML = ''; });

describe('country names', () => {
  it('localizes English names and prefers the record ISO code', () => {
    useLanguage('fr');
    expect(countryLabel('Germany')).toBe('Allemagne');
    expect(countryLabel('Deutschland', 'DE')).toBe('Allemagne');
    useLanguage('ja');
    expect(countryLabel('Germany')).toBe('ドイツ');
    useLanguage('en');
    expect(countryLabel('Germany', 'DE')).toBe('Germany');
  });
});

describe('DeckGL tooltips', () => {
  it('shows the country and grouped count in French', () => {
    useLanguage('fr');
    const text = deckText('protest-clusters-layer', { count: 1234, country: 'Germany' });
    expect(text).toContain('Allemagne');
    expect(text).toContain((1234).toLocaleString('fr'));
    expect(text).not.toContain('Germany');
  });

  it('pluralizes count phrases and groups the number for the reader language', () => {
    useLanguage('fr');
    expect(deckText('bases-cluster-layer', { count: 1 })).toBe(fr.components.deckgl.tooltip.basesCount_one.replace('{{value}}', '1'));
    expect(deckText('bases-cluster-layer', { count: 1234 })).toBe(fr.components.deckgl.tooltip.basesCount_other.replace('{{value}}', (1234).toLocaleString('fr')));
    useLanguage('en');
    expect(deckText('bases-cluster-layer', { count: 1234 })).toBe('1,234 bases');
  });

  it('labels the en-route repair ship status and the extreme resilience bands', () => {
    useLanguage('fr');
    expect(deckText('repair-ships-layer', { name: 'Leon Thevenin', status: 'enroute' })).toContain(fr.popups.repairShip.status.enRoute);
    expect(deckText('repair-ships-layer', { name: 'Leon Thevenin', status: 'on-station' })).toContain(fr.popups.repairShip.status.onStation);
    expect(severityLabel('very low', { upper: false })).toBe(fr.popups.levels.veryLow);
    expect(severityLabel('very high', { upper: false })).toBe(fr.popups.levels.veryHigh);
  });

  it('formats decimals and translates evidence labels in Japanese', () => {
    useLanguage('ja');
    const text = deckText('radiation-watch-layer', {
      severity: 'spike', location: 'Fukushima', value: 1.25, unit: 'µSv/h', delta: 0.5, corroborated: true,
    });
    expect(text).toContain(ja.components.deckgl.layers.radiationSpike);
    expect(text).toContain(ja.popups.mapPopup.radiation.confirmed);
    expect(text).toContain(i18nEngine.t('components.deckgl.tooltip.vsBaseline', { delta: '+0.5' }));
  });

  it('labels renewable, pipeline and fuel enums from the catalogue', () => {
    useLanguage('fr');
    expect(deckText('renewable-installations-layer', { name: 'Parc', type: 'wind', capacityMW: 10, country: 'France', year: 2020 }))
      .toContain(fr.components.deckgl.tooltip.renewableTypes.wind);
    expect(deckText('pipelines-layer', { name: 'Druzhba', commodityType: 'oil', badge: 'flowing' }))
      .toContain(fr.popups.statusValues.flowing.toLocaleUpperCase('fr'));
    expect(deckText('fuel-shortages-layer', { country: 'Germany', product: 'diesel', description: 'x', severity: 'confirmed' }))
      .toContain(fr.popups.levels.confirmed.toLocaleUpperCase('fr'));
    expect(deckText('financial-centers-layer', { name: 'Jersey', type: 'offshore' }))
      .toContain(fr.popups.financialCenter.types.offshore);
  });

  it('phrases NOTAM airspace and NO2 activity in the reader language', () => {
    useLanguage('fr');
    const now = Date.now();
    const notam = deckText('notam-airspace-markers', {
      row: { id: 'n1', kind: 'danger', number: 'H1/26', lower: 'SFC', upper: 'FL050', startsAt: now - 3_600_000, endsAt: null },
    });
    expect(notam).toContain(fr.components.deckgl.notam.kinds.danger);
    expect(notam).toContain(fr.components.deckgl.notam.permanent);
    expect(notam).toContain(i18nEngine.t('components.deckgl.notam.groundTo', { to: i18nEngine.t('components.deckgl.notam.feet', { value: (5000).toLocaleString('fr') }) }));
    const endsAt = Date.UTC(2031, 2, 8, 12);
    const notamRow = { id: 'n2', kind: 'danger', number: 'H2/31', lower: 'SFC', upper: 'FL050', startsAt: now - 3_600_000, endsAt };
    expect(deckText('notam-airspace-markers', { row: notamRow })).toContain(new Date(endsAt).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }));
    useLanguage('en');
    expect(deckText('notam-airspace-markers', { row: notamRow })).toContain('Until 8 Mar 2031');
    useLanguage('fr');
    const no2 = deckText('no2-activity-clusters', {
      id: 'c1', kind: 'cluster', label: 'Ruhr', countryCode: null, state: 'weakening', changePercent: -12.5,
      windowStart: '2026-11-01', windowEnd: '2026-11-28', validDays: 20, baselineYears: [], exclusion: null,
    });
    expect(no2).toContain(fr.components.deckgl.no2.industrialCluster);
    expect(no2).toContain(fr.components.deckgl.no2.states.weakening);
    expect(no2).toContain('-12,5%');
    expect(no2).toContain(new Date(Date.UTC(2026, 10, 1)).toLocaleDateString('fr', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' }));
    expect(no2).not.toContain('2026-11-01');
    expect(no2).not.toContain('vs prior years');
  });
});

describe('globe tooltips', () => {
  it('localizes the DDoS target country and share', () => {
    useLanguage('fr');
    const text = globeText({ _kind: 'ddosHit', countryName: 'Germany', percentage: 12.5 });
    expect(text).toContain('Allemagne');
    expect(text).toContain('12,5');
  });

  it('translates cyber severity instead of upper-casing the raw value', () => {
    useLanguage('fr');
    const text = globeText({ _kind: 'cyber', severity: 'critical', type: 'c2', indicator: '203.0.113.9' });
    expect(text).toContain(fr.popups.levels.critical.toLocaleUpperCase('fr'));
    expect(text).not.toContain('CRITICAL');
  });
});

describe('SVG map hotspot popup', () => {
  it('renders the activity tier from its code in the reader language', () => {
    useLanguage('ja');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const popup = new MapPopup(container);
    popup.show({
      type: 'hotspot', x: 10, y: 10,
      data: { id: 'hs-test', name: 'Test', lat: 0, lon: 0, keywords: [], level: 'high', activity: 'breaking' },
    } as never);
    expect(document.body.textContent).toContain(ja.popups.hotspotActivity.breaking);
    expect(document.body.textContent).not.toContain('Breaking news');
    expect(document.body.textContent).toContain(ja.components.strategicRisk.trends.stable.toLocaleUpperCase('ja'));
    expect(document.body.textContent).not.toContain('STABLE');
    popup.hide();
  });

  it('dates the live intel articles in the reader language', () => {
    useLanguage('fr');
    const compact = new Date(Date.now() - 2.5 * 3_600_000).toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
    expect(formatArticleDate(compact)).toBe(i18nEngine.t('popups.timeAgo.h', { count: 2 }));
    expect(formatArticleDate(compact)).not.toContain('ago');
  });
});
