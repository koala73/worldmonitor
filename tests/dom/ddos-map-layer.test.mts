/**
 * Issue #12330: L7 DDoS targets merge cleanly with L3/L4 targets per country,
 * remain distinguishable in map tooltips/popups, and appear under either the
 * Internet Disruptions (outages) or Cyber Threats map layer.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';
import { ddosMarkerLayer, mergeDdosTargetLocations } from '@/components/ddos-map-locations';
import { DeckGLMap } from '@/components/DeckGLMap';
import { GlobeMap } from '@/components/GlobeMap';
import type { DdosLocationHit } from '@/generated/client/worldmonitor/infrastructure/v1/service_client';

beforeAll(async () => {
  await initTestI18n();
});

const hit = (
  countryCode: string,
  countryName: string,
  percentage: number,
  latitude: number,
  longitude: number,
): DdosLocationHit => ({ countryCode, countryName, percentage, latitude, longitude });

describe('mergeDdosTargetLocations', () => {
  it('merges L3/L4 and L7 hits by country and preserves L7-only countries like Australia', () => {
    const merged = mergeDdosTargetLocations(
      [hit('US', 'United States', 41.2, 37.09, -95.71)],
      [
        hit('US', 'United States', 16.1, 37.09, -95.71),
        hit('AU', 'Australia', 1.17, -25.27, 133.78),
      ],
    );
    expect(merged).toEqual([
      {
        countryCode: 'US',
        countryName: 'United States',
        latitude: 37.09,
        longitude: -95.71,
        percentage: 41.2,
        layer3Percentage: 41.2,
        layer7Percentage: 16.1,
      },
      {
        countryCode: 'AU',
        countryName: 'Australia',
        latitude: -25.27,
        longitude: 133.78,
        percentage: 1.17,
        layer3Percentage: null,
        layer7Percentage: 1.17,
      },
    ]);
  });
});

describe('ddosMarkerLayer', () => {
  it('shows DDoS markers under Cyber Threats when Internet Disruptions is off', () => {
    expect(ddosMarkerLayer({ outages: false, cyberThreats: true })).toBe('cyberThreats');
  });

  it('keeps them under Internet Disruptions when it is on', () => {
    expect(ddosMarkerLayer({ outages: true, cyberThreats: true })).toBe('outages');
    expect(ddosMarkerLayer({ outages: true, cyberThreats: false })).toBe('outages');
  });

  it('hides them when both layers are off', () => {
    expect(ddosMarkerLayer({ outages: false, cyberThreats: false })).toBeNull();
    expect(ddosMarkerLayer({})).toBeNull();
  });
});

describe('DeckGLMap DDoS tooltip distinguishes L3/L4 and L7', () => {
  const getTooltip = (DeckGLMap.prototype as unknown as {
    getTooltip(info: { layer?: { id?: string }; object?: Record<string, unknown> }): { html: string } | null;
  }).getTooltip;

  it('shows L7 label for L7-only target and both labels when a country is hit on both layers', () => {
    const host = {};
    const auTip = getTooltip.call(host, {
      layer: { id: 'ddos-locations-layer' },
      object: { countryName: 'Australia', percentage: 1.17, layer3Percentage: null, layer7Percentage: 1.17 },
    });
    expect(auTip?.html).toContain('Australia');
    expect(auTip?.html).toContain('L7: 1.2%');
    expect(auTip?.html).not.toContain('L3/L4');

    const usTip = getTooltip.call(host, {
      layer: { id: 'ddos-locations-layer' },
      object: { countryName: 'United States', percentage: 41.2, layer3Percentage: 41.2, layer7Percentage: 16.1 },
    });
    expect(usTip?.html).toContain('L3/L4: 41.2%');
    expect(usTip?.html).toContain('L7: 16.1%');
  });
});

describe('GlobeMap DDoS markers', () => {
  const buildMarkerElement = (GlobeMap.prototype as unknown as {
    buildMarkerElement(d: Record<string, unknown>): HTMLElement;
  }).buildMarkerElement;

  it('merges L3 and L7 targets and distinguishes them in the marker element title and color', () => {
    const host = {
      ddosMarkers: [] as Array<Record<string, unknown>>,
      flushMarkers() {},
    };
    GlobeMap.prototype.setDdosLocations.call(
      host as unknown as GlobeMap,
      [hit('US', 'United States', 41.2, 37.09, -95.71)],
      [
        hit('US', 'United States', 16.1, 37.09, -95.71),
        hit('AU', 'Australia', 1.17, -25.27, 133.78),
      ],
    );
    expect(host.ddosMarkers.map((m) => m.id)).toEqual(['ddos-US', 'ddos-AU']);
    expect(host.ddosMarkers[0]).toMatchObject({ layer3Percentage: 41.2, layer7Percentage: 16.1 });
    expect(host.ddosMarkers[1]).toMatchObject({ layer3Percentage: null, layer7Percentage: 1.17 });

    const markerHost = {
      layerGlyphsEnabled: false,
      handleMarkerClick() {},
      handleMarkerHover() {},
      handleMarkerLeave() {},
    };
    const usEl = buildMarkerElement.call(markerHost, host.ddosMarkers[0]!);
    expect(usEl.title).toContain('L3/L4 41.2%');
    expect(usEl.title).toContain('L7 16.1%');
    expect(usEl.innerHTML).toContain('#b400ff');

    const auEl = buildMarkerElement.call(markerHost, host.ddosMarkers[1]!);
    expect(auEl.title).toContain('L7 1.2%');
    expect(auEl.title).not.toContain('L3/L4');
    expect(auEl.innerHTML).toContain('#ec4899');
  });
});
