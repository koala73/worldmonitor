/**
 * Datacenter rows that share a site are fanned out on a ring of screen pixels (#12331).
 * The SVG map's overlays sit inside a wrapper scaled by the zoom, so a plain pixel
 * offset in left/top grew with zoom (18 px at zoom 1, 108 px at zoom 6). The marker
 * stays on its projected point and its fan-out offset is counter-scaled like its size.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('globe.gl', () => ({ default: vi.fn() }));

import { AI_DATA_CENTERS } from '@/config/ai-datacenters';
import { MapComponent } from '@/components/Map';
import type { AIDataCenter } from '@/types';
import { drawsOnSvgMap } from '@/components/datacenter-popup-format';
import { initTestI18n } from './helpers/i18n.mts';

beforeAll(initTestI18n);

type DatacenterMarkerMap = { createDatacenterMarker: (dc: AIDataCenter, pos: [number, number]) => HTMLElement };

const map = (): DatacenterMarkerMap => Object.assign(Object.create(MapComponent.prototype), {
  container: document.createElement('div'),
  popup: { show: vi.fn() },
  highlightedAssets: { datacenter: new Set<string>() },
}) as DatacenterMarkerMap;

const row = (id: string) => AI_DATA_CENTERS.find((dc) => dc.id === id)!;

describe('SVG map datacenter marker', () => {
  it('keeps a stacked marker on its site and counter-scales the fan-out offset', () => {
    // dc-38 is one of five LLNL systems on one point, so it carries a fan-out offset.
    const marker = map().createDatacenterMarker(row('dc-38'), [100, 120]);
    expect(marker.style.left).toBe('100px');
    expect(marker.style.top).toBe('120px');
    expect(marker.style.translate).toMatch(/^calc\(-?\d+px \* var\(--marker-scale, 1\)\) calc\(-?\d+px \* var\(--marker-scale, 1\)\)$/);
    expect(marker.style.translate).not.toBe('calc(0px * var(--marker-scale, 1)) calc(0px * var(--marker-scale, 1))');
  });

  it('draws a circle sized by power, not an emoji, so a gigawatt campus outsizes a small cluster', () => {
    const size = (id: string) => parseFloat(map().createDatacenterMarker(row(id), [0, 0]).style.getPropertyValue('--dc-size'));
    const campus = map().createDatacenterMarker(row('edc-meta-hyperion'), [0, 0]);
    expect(campus.textContent).toBe('');
    expect(campus.getAttribute('aria-label')).toBe(row('edc-meta-hyperion').name);
    expect(size('edc-meta-hyperion')).toBeGreaterThan(20);
    expect(size('edc-meta-hyperion')).toBeGreaterThan(size('dc-38') * 3);
  });

  it('leaves a marker that has its site to itself unshifted', () => {
    const lone = AI_DATA_CENTERS.find((dc) =>
      drawsOnSvgMap(dc)
      && AI_DATA_CENTERS.filter((o) => o.lat === dc.lat && o.lon === dc.lon).length === 1)!;
    const marker = map().createDatacenterMarker(lone, [10, 20]);
    expect(marker.style.left).toBe('10px');
    expect(marker.style.translate).toBe('');
  });
});
