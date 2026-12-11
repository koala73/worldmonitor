/**
 * #10065: MapPopup must not mix the selected locale with hardcoded English.
 * Deterministic labels come from the catalogue; free-form provider prose is
 * left in its original language.
 */
import { i18nEngine } from '@/services/i18n';
import type { AIDataCenter } from '@/types';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('globe.gl', () => ({ default: vi.fn() }));
import { GlobeMap } from '@/components/GlobeMap';
import { MapPopup } from '@/components/MapPopup';
import {
  aptSectorLabel, aptTacticLabel, countryLabel, isSameLocation, localizeRelativePlace,
  parseGdeltReportTitle, severityLabel, statusLabel, weatherEventLabel,
} from '@/components/map-popup-i18n';
import { mapAlert } from '@/services/weather';
import de from '@/locales/de.json';
import en from '@/locales/en.json';

async function useLanguage(lng: 'en' | 'de'): Promise<void> {
  if (!i18nEngine.isInitialized) {
    i18nEngine.init({
      lng, fallbackLng: 'en',
      resources: { en: en as Record<string, unknown>, de: de as Record<string, unknown> },
    });
  } else {
    if (!i18nEngine.hasResourceBundle('de')) i18nEngine.addResourceBundle('de', de, true, true);
    i18nEngine.changeLanguage(lng);
  }
  if (i18nEngine.language !== lng) throw new Error(`[dom-harness] wanted ${lng}, got ${i18nEngine.language}`);
}

let container: HTMLElement;
let popup: MapPopup;
beforeAll(() => useLanguage('de'));
beforeEach(async () => {
  await useLanguage('de');
  container = document.createElement('div');
  document.body.appendChild(container);
  popup = new MapPopup(container);
});
afterEach(() => { popup.hide('replacement'); container.remove(); });

const nuclear = { id: 'n1', name: 'Bushehr', lat: 28.8, lon: 50.9, type: 'plant', status: 'active', operator: 'AEOI' };
const weather = {
  id: 'w1', event: 'Flood Warning', severity: 'Moderate', headline: 'Flood warning issued for the river basin',
  description: 'River levels are rising quickly.', areaDesc: 'Basin', onset: new Date().toISOString(),
  expires: new Date(Date.now() + 3_600_000).toISOString(), coordinates: [], centroid: [0, 0],
};
const apt = {
  id: 'a1', name: 'APT33', aka: 'Elfin', sponsor: 'Iran', lat: 35, lon: 51, mitreId: 'G0064',
  mitreUrl: 'https://attack.mitre.org/groups/G0064/', tactics: ['Initial Access', 'Exfiltration'],
  targetSectors: ['Energy', 'Oil & Gas', 'SWIFT'], description: 'Iranian espionage group.',
};
const quake = {
  id: 'q1', place: '6 km SE of Pitaloza Arriba, Panama', magnitude: 5.2, depthKm: 10,
  location: { latitude: 8, longitude: -80 }, occurredAt: Date.now() - 60_000, sourceUrl: 'https://usgs.gov/x',
};

describe('label helpers in German', () => {
  it('maps severities, statuses, tactics and sectors; unknown values fall back unchanged', () => {
    expect(severityLabel('Moderate', { upper: true })).toBe('MÄSSIG');
    expect(statusLabel('active')).toBe('AKTIV');
    expect(statusLabel('Something Novel')).toBe('SOMETHING NOVEL');
    expect(aptTacticLabel('Initial Access')).toBe(de.popups.aptTactics.initialAccess);
    expect(aptSectorLabel('Oil & Gas')).toBe(de.popups.aptSectors.oilAndGas);
    expect(aptSectorLabel('SWIFT')).toBe('SWIFT');
    expect(aptSectorLabel('NATO')).toBe('NATO');
    expect(aptSectorLabel('NGOs')).toBe(de.popups.aptSectors.ngo);
    expect(aptSectorLabel('Semiconductor')).toBe('Halbleiter');
  });
  it('translates weather event names across sources and falls back for unknown events', () => {
    expect(weatherEventLabel('FLOOD WARNING', { upper: true })).toBe('HOCHWASSERWARNUNG');
    expect(weatherEventLabel('  flood   warning ')).toBe('Hochwasserwarnung');
    expect(weatherEventLabel('freezing rain warning')).toBe(de.popups.weatherEvents.freezingRainWarning);
    expect(weatherEventLabel('ORAGE')).toBe(de.popups.weatherEvents.thunderstorm);
    expect(weatherEventLabel('IMD Coastal Bulletin')).toBe(de.popups.weatherEvents.imdCoastalBulletin);
    expect(weatherEventLabel('Unheard-of Sky Event')).toBe('Unheard-of Sky Event');
    expect(weatherEventLabel('هشدار هواشناسی')).toBe('هشدار هواشناسی');
  });
  it('localizes principal earthquake directions and leaves other phrasings original', () => {
    expect(localizeRelativePlace('6 km SE of Pitaloza Arriba, Panama')).toBe(
      i18nEngine.t('popups.earthquake.relativePlace', { distance: '6', direction: de.popups.compass.se, place: 'Pitaloza Arriba, Panama' }),
    );
    expect(localizeRelativePlace('12 km ESE of Hualien City, Taiwan')).toBe(
      i18nEngine.t('popups.earthquake.relativePlace', { distance: '12', direction: 'ostsüdöstlich', place: 'Hualien City, Taiwan' }),
    );
    expect(localizeRelativePlace('South of the Fiji Islands')).toBe('South of the Fiji Islands');
  });
  it('localizes country names and detects country-level GDELT locations', () => {
    expect(countryLabel('Canada')).toBe('Kanada');
    expect(countryLabel('Atlantis')).toBe('Atlantis');
    expect(isSameLocation('Canada', 'Canada')).toBe(true);
    expect(isSameLocation('Toronto', 'Canada')).toBe(false);
    expect(parseGdeltReportTitle('Canada (33 reports)')).toEqual({ place: 'Canada', count: 33 });
    expect(parseGdeltReportTitle('Clashes in Paris')).toBeNull();
  });
});

describe('MapPopup in German', () => {
  it('shows the nuclear status from the catalogue and keeps the raw value as data', () => {
    popup.show({ type: 'nuclear', data: nuclear as never, x: 10, y: 10 });
    const text = document.body.textContent ?? '';
    expect(text).toContain('AKTIV');
    expect(text).not.toContain('ACTIVE');
  });
  it('localizes weather event and severity, and leaves the provider headline original', () => {
    popup.show({ type: 'weather', data: weather as never, x: 10, y: 10 });
    expect(document.querySelector('.popup-header .popup-badge')?.textContent).toBe('MÄSSIG');
    const title = document.querySelector('.popup-header .popup-title');
    expect(title?.textContent).toBe('HOCHWASSERWARNUNG');
    expect(title?.getAttribute('data-event')).toBe('Flood Warning');
    expect(document.body.textContent).toContain(weather.headline);
  });
  it('shows the issuing authority and an http(s)-only source link for weather alerts', () => {
    popup.show({ type: 'weather', x: 10, y: 10, data: { ...weather, issuedBy: 'NWS Houston/Galveston TX', sourceUrl: 'https://api.weather.gov/alerts/w1' } as never });
    expect(document.body.textContent).toContain(de.popups.mapPopup.issuedBy);
    expect(document.body.textContent).toContain('NWS Houston/Galveston TX');
    const link = document.querySelector<HTMLAnchorElement>('.popup-provenance a.popup-source-link');
    expect(link?.getAttribute('href')).toBe('https://api.weather.gov/alerts/w1');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link?.getAttribute('target')).toBe('_blank');
    popup.show({ type: 'weather', x: 10, y: 10, data: { ...weather, source: 'eccc', sourceUrl: 'javascript:alert(1)' } as never });
    expect(document.body.textContent).toContain('Environment and Climate Change Canada');
    expect(document.querySelector('.popup-provenance a')).toBeNull();
  });
  it('keeps provenance fields when mapping the bootstrap shape', () => {
    const mapped = mapAlert({ ...weather, source: 'swic', authority: 'Météo-France', sourceUrl: 'https://severeweather.wmo.int/x' } as never);
    expect(mapped.issuedBy).toBe('Météo-France');
    expect(mapped.sourceUrl).toBe('https://severeweather.wmo.int/x');
    expect(mapped.source).toBe('swic');
  });
  it('localizes APT tactics and the Targets label, keeping MITRE ids', () => {
    popup.show({ type: 'apt', data: apt as never, x: 10, y: 10 });
    const text = document.body.textContent ?? '';
    expect(text).toContain(de.popups.aptTactics.initialAccess);
    expect(text).toContain(`${de.popups.mapPopup.targets}:`);
    expect(text).not.toContain('Targets:');
    expect(text).toContain('G0064');
    expect(document.querySelector('[data-tactic="Initial Access"]')).not.toBeNull();
  });
  it('localizes the earthquake direction and keeps the original in the title', () => {
    popup.show({ type: 'earthquake', data: quake as never, x: 10, y: 10 });
    const loc = document.querySelector('.popup-location');
    expect(loc?.textContent).toContain(de.popups.compass.se);
    expect(loc?.getAttribute('title')).toBe(quake.place);
  });
  it('does not render "Canada, Canada" for a country-level GDELT signal', () => {
    popup.show({
      type: 'protest', x: 10, y: 10,
      data: {
        id: 'gdelt-ca', title: 'Canada (33 reports)', city: 'Canada', country: 'Canada', eventType: 'protest',
        severity: 'low', confidence: 'low', sourceType: 'gdelt', sources: ['GDELT'], sourceUrls: [], lat: 56, lon: -106,
        time: new Date(), validated: false, fatalities: 0, tags: [], actors: [],
      } as never,
    });
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/Canada, Canada|Kanada, Kanada/);
    expect(text).toContain('Kanada');
    expect(text).not.toContain('reports)');
  });
});

describe('storage facility popup in German', () => {
  it('translates the facility type, badge and atlas action', async () => {
    await useLanguage('de');
    popup.show({
      type: 'storageFacility', x: 10, y: 10,
      data: {
        id: 'okoli', name: 'Okoli UGS', operator: 'PSP d.o.o.', facilityType: 'lng_export',
        country: 'HR', capacityDisplay: '5.8 TWh', badge: 'operational',
      } as never,
    });
    const text = document.body.textContent ?? '';
    expect(text).toContain(de.popups.storageFacility.types.lngExport);
    expect(text).toContain(de.popups.statusValues.operational.toUpperCase());
    expect(document.querySelector('[data-open-storage-atlas]')?.textContent).toBe(de.popups.storageFacility.openInAtlas);
    expect(text).not.toContain('Open in Storage Atlas');
    expect(text).not.toContain('LNG export');
  });
});

// #10190: details preserve the stored precision without claiming live measurements.
describe('datacenter details', () => {
  const dc: AIDataCenter = {
    id: 'dc-55', name: 'NexGen Cloud Hyperstack AQ Compute Supercomputer',
    owner: 'NexGen Cloud', country: 'Norway', lat: 60.472, lon: 8.9689,
    status: 'existing', chipType: 'NVIDIA H100 SXM5 80GB', chipCount: 16384, powerMW: 23.4,
  };

  it.each(['en', 'de'] as const)('provides localized, initially collapsed precise details in %s', async (lng) => {
    await useLanguage(lng);
    popup.show({ type: 'datacenter', data: dc, x: 10, y: 10 });
    const details = document.querySelector('details.datacenter-details') as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(details.textContent).toContain(dc.name);
    expect(details.textContent).toContain(lng === 'de' ? '16.384' : '16,384');
    expect(details.textContent).toContain(lng === 'de' ? '23,4 MW' : '23.4 MW');
    const labels = lng === 'de' ? de : en;
    expect(details.textContent).toContain(labels.popups.datacenter.details.powerCaveat);
    expect(details.textContent).toContain(labels.popups.datacenter.details.locationUnknown);
    expect(details.querySelector('a')?.href).toBe('https://epoch.ai/data/gpu-clusters');
    expect(details.querySelector('img')).toBeNull();
  });

  it('escapes optional metadata and rejects unsafe source links', async () => {
    await useLanguage('en');
    popup.show({ type: 'datacenter', data: {
      ...dc, description: '<img src=x onerror=alert(1)>', sourceUrl: 'javascript:alert(1)',
      powerBasis: 'estimated', metadataReviewedAt: '2026-11-06', firstOperationalDate: '2024-04-19',
    }, x: 10, y: 10 });
    const details = document.querySelector('.datacenter-details')!;
    expect(details.querySelector('img')).toBeNull();
    expect(details.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(details.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(details.textContent).toContain('Estimated');
    expect(details.textContent).toContain('2026-11-06');
    expect(details.textContent).toContain('2024-04-19');
  });

  // Sovereign AI Index rows: no chip count is a real state, bounds keep their qualifier,
  // research systems read in kW, and the popup credits the source the row came from.
  const sovereign: AIDataCenter = {
    id: 'sai-test', name: 'Test AI Factory', owner: 'EuroHPC JU', country: 'Spain', lat: 42.88, lon: -8.55,
    status: 'planned', chipType: '', sovereignAiIndex: true, leadSponsor: 'Ministry of Science; EuroHPC JU',
    budgetUsd: 97_100_000, sourceUrl: 'https://www.eurohpc-ju.europa.eu/', locationPrecision: 'site',
  };

  it('renders an index-only site without a chip count and credits CNAS, not Epoch', async () => {
    await useLanguage('en');
    popup.show({ type: 'datacenter', data: sovereign, x: 10, y: 10 });
    const body = document.querySelector('.popup-body')!;
    const details = body.querySelector('.datacenter-details')!;
    expect(body.querySelector('.popup-stat .stat-value')?.textContent).toBe(en.popups.unknown);
    expect(details.textContent).not.toMatch(/NaN|undefined/);
    expect(details.textContent).toContain('Ministry of Science; EuroHPC JU');
    expect(details.textContent).toContain('$97.1M');
    const links = [...details.querySelectorAll('a')].map((a) => a.href);
    expect(links).toContain('https://interactives.cnas.org/reports/sovereign-ai-index/');
    expect(links).not.toContain('https://epoch.ai/data/gpu-clusters');
    expect(body.querySelector('.popup-attribution')?.textContent).toBe(en.popups.datacenter.attributionSovereign);
  });

  it('credits both datasets on an Epoch row the index also lists', async () => {
    await useLanguage('en');
    popup.show({ type: 'datacenter', data: { ...dc, sovereignAiIndex: true }, x: 10, y: 10 });
    const links = [...document.querySelectorAll('.datacenter-details a')].map((a) => (a as HTMLAnchorElement).href);
    expect(links).toEqual(expect.arrayContaining(['https://epoch.ai/data/gpu-clusters', 'https://interactives.cnas.org/reports/sovereign-ai-index/']));
    expect(document.querySelector('.popup-attribution')?.textContent).toBe(en.popups.datacenter.attributionBoth);
  });

  // Epoch AI Frontier Data Centers campuses (`edc-*`) link and credit that dataset, not GPU Clusters.
  const frontier: AIDataCenter = {
    id: 'edc-test', name: 'Test Campus', owner: 'Google (speculative)', country: 'United States of America', lat: 41.03, lon: -85.05,
    status: 'existing', chipType: 'TPU v7', powerMW: 233, powerBasis: 'estimated', locationPrecision: 'site',
    description: 'Epoch AI estimates 173 MW of IT power in use as of November 2026.',
  };

  it('draws campus rows without a chip count on the SVG map when their H100 equivalent clears the threshold', async () => {
    const { drawsOnSvgMap } = await import('@/components/datacenter-popup-format');
    expect(drawsOnSvgMap({ ...frontier, h100Equivalent: 234_462 })).toBe(true);
    expect(drawsOnSvgMap({ ...frontier, h100Equivalent: 9_000 })).toBe(false);
    expect(drawsOnSvgMap({ ...dc, chipCount: 12_000 })).toBe(true);
    // A reported chip count decides, even when an H100 figure would clear the bar.
    expect(drawsOnSvgMap({ ...dc, chipCount: 4_000, h100Equivalent: 20_000 })).toBe(false);
    expect(drawsOnSvgMap(sovereign)).toBe(false);
  });

  it('credits and links the Frontier Data Centers dataset on a campus row', async () => {
    await useLanguage('en');
    popup.show({ type: 'datacenter', data: frontier, x: 10, y: 10 });
    const links = [...document.querySelectorAll('.datacenter-details a')].map((a) => (a as HTMLAnchorElement).href);
    expect(links).toEqual(['https://epoch.ai/data/ai-data-centers']);
    expect(document.querySelector('.datacenter-details')?.textContent).toContain(en.popups.datacenter.details.datasetFrontier);
    expect(document.querySelector('.popup-attribution')?.textContent).toBe(en.popups.datacenter.attributionFrontier);
  });

  it('shows the H100-equivalent estimate a campus is drawn by, since it has no chip count', async () => {
    await useLanguage('en');
    popup.show({ type: 'datacenter', data: { ...frontier, h100Equivalent: 234_462 }, x: 10, y: 10 });
    const stats = [...document.querySelectorAll('.popup-stat')].map((el) => el.textContent?.replace(/\s+/g, ' ').trim());
    expect(stats).toContain(`${en.popups.datacenter.h100Equivalent} ~234K`);
    expect(document.querySelector('.datacenter-details')?.textContent).toContain('~234,462');
    popup.show({ type: 'datacenterCluster', data: { items: [{ ...frontier, h100Equivalent: 234_462 }, { ...frontier, id: 'edc-2' }], region: 'Indiana', country: 'United States of America' }, x: 10, y: 10 });
    expect(document.querySelector('.cluster-item-detail')?.textContent).toContain(`~234K ${en.popups.datacenter.h100EquivalentShort}`);
  });

  it.each([
    ['minimum', '≥4,000'], ['maximum', '≤4,000'], ['estimated', '~4,000'], [undefined, '4,000'],
  ] as const)('marks a %s chip count', async (chipCountBasis, shown) => {
    await useLanguage('en');
    popup.show({ type: 'datacenter', data: { ...sovereign, chipCount: 4000, chipCountBasis }, x: 10, y: 10 });
    expect(document.querySelector('.datacenter-details')?.textContent).toContain(shown);
  });

  it.each([
    ['minimum', 1500, '≥1K'], ['maximum', 1450, '≤2K'], ['estimated', 1500, '~2K'], [undefined, 1500, '2K'],
    ['minimum', 1_990_000, '≥1.9M'], ['maximum', 1_910_000, '≤2.0M'],
  ] as const)('rounds a compact %s count of %d toward its bound (%s)', async (chipCountBasis, chipCount, shown) => {
    await useLanguage('en');
    popup.show({ type: 'datacenter', data: { ...sovereign, chipCount, chipCountBasis }, x: 10, y: 10 });
    expect(document.querySelector('.popup-stat .stat-value')?.textContent).toBe(shown);
    popup.show({ type: 'datacenterCluster', data: { items: [{ ...sovereign, chipCount, chipCountBasis }, { ...sovereign, id: 'sai-2', chipCount: 10 }], region: 'Spain', country: 'Spain' }, x: 10, y: 10 });
    expect(document.querySelector('.cluster-item-detail')?.textContent).toContain(`${shown} ${en.popups.datacenter.chips}`);
  });

  it('shows sub-megawatt research systems in kW instead of rounding to 0 MW', async () => {
    await useLanguage('en');
    popup.show({ type: 'datacenter', data: { ...sovereign, chipCount: 112, powerMW: 0.0366 }, x: 10, y: 10 });
    const text = document.querySelector('.popup-body')!.textContent!;
    expect(text).toContain('37 kW');
    expect(text).not.toContain('0 MW');
  });

  it('keeps the stored power precision in expanded details and rounds only the summary', async () => {
    await useLanguage('en');
    popup.show({ type: 'datacenter', data: { ...dc, powerMW: 7.124 }, x: 10, y: 10 });
    expect(document.querySelector('.popup-stats')?.textContent).toContain('7.1 MW');
    expect(document.querySelector('.datacenter-details')?.textContent).toContain('7.124 MW');
  });

  describe('cluster', () => {
    const cluster = (items: AIDataCenter[], extra: Record<string, unknown> = {}) => {
      popup.show({ type: 'datacenterCluster', data: { items, region: 'Poland', country: 'Poland', ...extra }, x: 10, y: 10 });
      const body = document.querySelector('.popup-body')!;
      return { total: body.querySelector('.popup-stat .stat-value')!.textContent, attribution: body.querySelector('.popup-attribution')!.textContent };
    };
    const helios: AIDataCenter = { ...sovereign, id: 'sai-helios', chipCount: 464 };
    const gaia: AIDataCenter = { ...sovereign, id: 'sai-gaia', chipCount: 1000, chipCountBasis: 'minimum' };

    it('credits CNAS when Epoch rows in the group are also in the index', async () => {
      await useLanguage('en');
      expect(cluster([{ ...dc, sovereignAiIndex: true }, { ...dc, id: 'dc-56' }]).attribution).toBe(en.popups.datacenter.attributionBoth);
      expect(cluster([dc, { ...dc, id: 'dc-56' }]).attribution).toBe(en.popups.datacenter.attribution);
      expect(cluster([helios, gaia]).attribution).toBe(en.popups.datacenter.attributionSovereign);
      expect(cluster([frontier, { ...frontier, id: 'edc-2' }]).attribution).toBe(en.popups.datacenter.attributionFrontier);
      expect(cluster([frontier, dc]).attribution).toBe(en.popups.datacenter.attributionFrontierClusters);
      expect(cluster([frontier, helios]).attribution).toBe(en.popups.datacenter.attributionFrontierSovereign);
      expect(cluster([frontier, dc, helios]).attribution).toBe(en.popups.datacenter.attributionAll);
    });

    it('marks a total that includes a lower bound or an unreported count as a lower bound', async () => {
      await useLanguage('en');
      expect(cluster([helios, gaia]).total).toBe('≥1K');
      expect(cluster([helios, { ...sovereign, id: 'sai-none' }]).total).toBe('≥464');
      expect(cluster([helios, { ...helios, id: 'sai-h2' }]).total).toBe('928');
      // A lower bound rounds down: 4,728 guaranteed reads ≥4K, never ≥5K.
      expect(cluster([{ ...helios, chipCount: 4088 }, { ...helios, id: 'sai-h2', chipCount: 640 }, { ...sovereign, id: 'sai-none' }]).total).toBe('≥4K');
      expect(cluster([], { count: 2, totalChips: 1_990_000, chipUnknownCount: 1, chipLowerBoundCount: 0, chipApproximateCount: 0 }).total).toBe('≥1.9M');
    });

    it('marks a total that includes an upper bound or an estimate as approximate', async () => {
      await useLanguage('en');
      expect(cluster([helios, { ...gaia, chipCountBasis: 'maximum' }]).total).toBe('~1K');
      expect(cluster([helios, { ...gaia, chipCountBasis: 'estimated' }]).total).toBe('~1K');
    });

    it('shows an unknown total when no member reports a count, including map clusters that pass their own sums', async () => {
      await useLanguage('en');
      expect(cluster([{ ...sovereign, id: 'a' }, { ...sovereign, id: 'b' }]).total).toBe(en.popups.unknown);
      expect(cluster([], { count: 2, totalChips: 0, chipUnknownCount: 2, chipLowerBoundCount: 0, chipApproximateCount: 0 }).total).toBe(en.popups.unknown);
      expect(cluster([], { count: 3, totalChips: 1464, chipUnknownCount: 1, chipLowerBoundCount: 1, chipApproximateCount: 0 }).total).toBe('≥1K');
    });
  });

  it('shows missing power as unknown and preserves a zero value', async () => {
    await useLanguage('en');
    for (const powerMW of [undefined, 0]) {
      popup.show({ type: 'datacenter', data: { ...dc, powerMW }, x: 10, y: 10 });
      expect(document.querySelector('.datacenter-details')?.textContent).toContain(
        powerMW === undefined ? en.popups.datacenter.details.notAvailable : '0 MW',
      );
    }
  });
});

it('opens the shared datacenter popup from a globe marker', async () => {
  await useLanguage('en');
  const anchor = document.createElement('button');
  container.append(anchor);
  const host = Object.assign(Object.create(GlobeMap.prototype), {
    container, popup, hideTooltip: vi.fn(), showMarkerTooltip: vi.fn(),
  });
  host.handleMarkerClick({ _kind: 'datacenter', id: 'dc-55' }, anchor);
  expect(document.querySelector('.datacenter-details')?.textContent).toContain('23.4 MW');
  expect(host.hideTooltip).toHaveBeenCalledOnce();
  expect(host.showMarkerTooltip).not.toHaveBeenCalled();
});
