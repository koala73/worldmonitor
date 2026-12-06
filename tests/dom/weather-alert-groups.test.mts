// Weather alerts that share one map point must all be reachable (#11863).
// On 2026-12-05 the WMO SWIC feed placed 7 red Serbian snow-and-ice warnings
// on one country centroid; the map drew 7 stacked markers and only the top
// one could be clicked. The fixture mirrors that payload.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MapPopup, weatherPopupContent } from '@/components/MapPopup';
import { groupWeatherAlertsByPoint, type WeatherAlert } from '@/services/weather';
import { initTestI18n } from './helpers/i18n.mts';

beforeAll(() => initTestI18n());

const SERBIA: [number, number] = [21.005859, 44.016521];
const REGIONS = ['Backa', 'Srem', 'Banat', 'Pomoravlje', 'Belgrade', 'Sumadija', 'Western Serbia'];

const alert = (overrides: Partial<WeatherAlert>): WeatherAlert => ({
  id: `swic-${overrides.areaDesc ?? 'x'}`,
  event: 'Snow and Ice red',
  severity: 'Extreme',
  headline: `Snow and Ice ${overrides.areaDesc ?? 'x'} red`,
  description: `Snow and Ice ${overrides.areaDesc ?? 'x'} red`,
  areaDesc: 'x',
  onset: new Date(Date.now() - 3_600_000),
  expires: new Date(Date.now() + 3_600_000),
  coordinates: [],
  centroid: SERBIA,
  countryCode: 'RS',
  source: 'swic',
  ...overrides,
});

const serbian = REGIONS.map((areaDesc) => alert({ areaDesc }));

describe('groupWeatherAlertsByPoint', () => {
  it('puts every alert at one point in one group', () => {
    const lone = alert({ areaDesc: 'Oslo', centroid: [10.75, 59.91], countryCode: 'NO' });
    const groups = groupWeatherAlertsByPoint([...serbian, lone]);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.map((a) => a.areaDesc)).toEqual(REGIONS);
    expect(groups[1]).toEqual([lone]);
  });

  it('leads each group with its most severe alert so the marker shows the worst one', () => {
    const minor = alert({ areaDesc: 'Novi Sad', severity: 'Minor' });
    const severe = alert({ areaDesc: 'Nis', severity: 'Severe' });
    const extreme = alert({ areaDesc: 'Belgrade', severity: 'Extreme' });
    const [group] = groupWeatherAlertsByPoint([minor, severe, extreme]);
    expect(group!.map((a) => a.severity)).toEqual(['Extreme', 'Severe', 'Minor']);
  });

  it('skips alerts without a centroid', () => {
    expect(groupWeatherAlertsByPoint([alert({ centroid: undefined })])).toEqual([]);
  });
});

describe('weather popup for co-located alerts', () => {
  let container: HTMLElement;
  let popup: MapPopup;
  const click = (selector: string) => {
    const button = document.querySelector<HTMLButtonElement>(selector);
    expect(button?.tagName).toBe('BUTTON');
    button!.click();
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    popup = new MapPopup(container);
  });
  afterEach(() => {
    popup.hide('replacement');
    container.remove();
  });

  it('lists all seven alerts and opens each one, with Back returning to the list', () => {
    popup.show({ ...weatherPopupContent(serbian), x: 10, y: 10 });
    const items = [...document.querySelectorAll<HTMLButtonElement>('[data-weather-index]')];
    expect(items.map((item) => item.textContent)).toEqual(REGIONS.map((region) => expect.stringContaining(region)));

    REGIONS.forEach((region, index) => {
      click(`[data-weather-index="${index}"]`);
      expect(document.querySelector('.popup-headline')?.textContent).toBe(`Snow and Ice ${region} red`);
      expect(document.querySelector('.popup-back')).toBe(document.activeElement);
      click('.popup-back');
      expect(document.querySelectorAll('[data-weather-index]')).toHaveLength(REGIONS.length);
      expect(document.activeElement?.getAttribute('data-weather-index')).toBe(String(index));
    });
  });

  it('opens a lone alert directly, without a list or Back button', () => {
    popup.show({ ...weatherPopupContent([serbian[0]!]), x: 10, y: 10 });
    expect(document.querySelector('[data-weather-index]')).toBeNull();
    expect(document.querySelector('.popup-back')).toBeNull();
    expect(document.querySelector('.popup-headline')?.textContent).toBe('Snow and Ice Backa red');
  });

  it('hides the description when it repeats the headline', () => {
    popup.show({ type: 'weather', data: alert({ areaDesc: 'Backa', description: '  snow and ice   BACKA red ' }), x: 10, y: 10 });
    expect(document.querySelector('.popup-headline')?.textContent).toBe('Snow and Ice Backa red');
    expect(document.querySelector('.popup-body > .popup-description')).toBeNull();
  });

  it('keeps a description that adds information', () => {
    popup.show({ type: 'weather', data: alert({ areaDesc: 'Backa', description: 'Up to 30 cm of snow and black ice.' }), x: 10, y: 10 });
    expect(document.querySelector('.popup-body > .popup-description')?.textContent).toBe('Up to 30 cm of snow and black ice.');
  });
});

describe('deck.gl weather markers', () => {
  // The committed layer must carry its own groups. A side lookup rebuilt by the
  // next createWeatherLayer call drifts from the layer on screen when that
  // rebuild is never committed (buildLayers throws, the catch keeps the old layer).
  it('opens the whole group from a committed marker after a later, uncommitted rebuild', async () => {
    const { DeckGLMap } = await import('@/components/DeckGLMap');
    const show = vi.fn();
    const map = Object.assign(Object.create(DeckGLMap.prototype), { popup: { show } });
    const committed = map.createWeatherLayer(serbian);
    map.createWeatherLayer(serbian.map((a) => ({ ...a }))); // refreshed feed, build then fails
    map.handleClick({ layer: { id: 'weather-layer' }, object: committed.props.data[0], x: 10, y: 10 });
    expect(show).toHaveBeenCalledOnce();
    const shown = show.mock.calls[0]![0];
    expect(shown.type).toBe('weatherGroup');
    expect(shown.data.alerts.map((a: WeatherAlert) => a.areaDesc)).toEqual(REGIONS);
    // The hover tooltip describes the marker's lead alert.
    const tooltip = map.getTooltip({ layer: { id: 'weather-layer' }, object: committed.props.data[0] });
    expect(tooltip.html).toContain('Snow and Ice red');
    expect(tooltip.html).toContain('Backa');
  });
});

describe('SVG map weather markers', () => {
  // The overlay budget (#7112) counts slice entries as markers, so the slice must
  // hold one entry per drawn marker. Budgeting each alert spent 7 slots on one
  // Serbian marker and could cut some members of a group but not others.
  it('budgets one marker per point and keeps every alert at the point for its popup', async () => {
    const { MapComponent } = await import('@/components/Map');
    const map = Object.create(MapComponent.prototype);
    const lone = alert({ areaDesc: 'Oslo', centroid: [10.75, 59.91], countryCode: 'NO' });
    Object.assign(map, {
      state: { layers: { weather: true }, timeRange: 'all' },
      isMobile: false,
      weatherAlerts: [...serbian, lone],
      earthquakes: [], conflictEvents: [], iranEvents: [], protests: [], naturalEvents: [],
      radiationObservations: [], outages: [], cableAdvisories: [], flightDelays: [],
      militaryFlights: [], militaryVessels: [], militaryFlightClusters: [], militaryVesselClusters: [],
      firmsFireData: [], aircraftPositions: [], newsLocations: [],
    });
    const markers = map.overlayFeedSlices().weather as WeatherAlert[];
    expect(markers.map((a) => a.areaDesc)).toEqual(['Backa', 'Oslo']);
    expect(map.weatherAlertGroups.get(markers[0]).map((a: WeatherAlert) => a.areaDesc)).toEqual(REGIONS);
    expect(map.weatherAlertGroups.get(markers[1])).toEqual([lone]);
  });
});

describe('3D globe weather markers', () => {
  // The globe drew one glyph per alert and a click showed a tooltip for the top
  // one only, so the rest of a shared point was unreachable (#11871).
  let container: HTMLElement;
  let globe: {
    popup: MapPopup;
    setWeatherAlerts(alerts: WeatherAlert[]): void;
    weatherMarkersInRange(cutoff: number | null): unknown[];
    buildMarkerElement(marker: unknown): HTMLElement;
  };
  const lone = alert({ areaDesc: 'Oslo', centroid: [10.75, 59.91], countryCode: 'NO', severity: 'Severe' });

  beforeEach(async () => {
    const { GlobeMap } = await import('@/components/GlobeMap');
    container = document.createElement('div');
    document.body.append(container);
    globe = Object.assign(Object.create(GlobeMap.prototype), { container, popup: new MapPopup(container), flushMarkers: vi.fn(), weatherMarkersByContent: new Map() });
  });
  afterEach(() => {
    globe.popup.hide('replacement');
    container.remove();
  });

  const openMarker = (marker: unknown) => {
    const element = globe.buildMarkerElement(marker);
    container.append(element);
    element.click();
  };

  it('draws one marker per point and lists every alert at it, each opening with Back to the list', () => {
    globe.setWeatherAlerts([...serbian, lone]);
    const markers = globe.weatherMarkersInRange(null);
    expect(markers).toHaveLength(2);
    openMarker(markers[0]);
    const items = [...document.querySelectorAll<HTMLButtonElement>('.map-popup [data-weather-index]')];
    expect(items.map((item) => item.textContent)).toEqual(REGIONS.map((region) => expect.stringContaining(region)));
    items[6]!.click();
    expect(document.querySelector('.popup-headline')?.textContent).toBe('Snow and Ice Western Serbia red');
    document.querySelector<HTMLButtonElement>('.popup-back')!.click();
    expect(document.querySelectorAll('[data-weather-index]')).toHaveLength(REGIONS.length);
  });

  it('opens a lone alert directly', () => {
    globe.setWeatherAlerts([...serbian, lone]);
    openMarker(globe.weatherMarkersInRange(null)[1]);
    expect(document.querySelector('[data-weather-index]')).toBeNull();
    expect(document.querySelector('.popup-headline')?.textContent).toBe('Snow and Ice Oslo red');
  });

  it('keeps a point\'s marker across refreshes until the alerts at it change', () => {
    globe.setWeatherAlerts([...serbian, lone]);
    const [serbia, oslo] = globe.weatherMarkersInRange(null);
    expect(globe.weatherMarkersInRange(null)[0]).toBe(serbia);
    globe.setWeatherAlerts(structuredClone([...serbian, lone]));
    expect(globe.weatherMarkersInRange(null)).toEqual([serbia, oslo]);
    expect(globe.weatherMarkersInRange(null)[0]).toBe(serbia);
    globe.setWeatherAlerts([...serbian.slice(0, 6), { ...lone, headline: 'Snow and Ice Oslo orange' }]);
    const [fewer, changedOslo] = globe.weatherMarkersInRange(null);
    expect(fewer).not.toBe(serbia);
    expect(changedOslo).not.toBe(oslo);
  });

  it('lists only the alerts at a point that are inside the time range', () => {
    const old = alert({ areaDesc: 'Old', onset: new Date(Date.now() - 72 * 3_600_000) });
    globe.setWeatherAlerts([...serbian, old]);
    openMarker(globe.weatherMarkersInRange(Date.now() - 24 * 3_600_000)[0]);
    expect(document.querySelectorAll('[data-weather-index]')).toHaveLength(REGIONS.length);
    expect(document.querySelector('.map-popup')?.textContent).not.toContain('Old');
  });
});
