/**
 * #11883: the Fires feed sends only the strongest 500 of all detections, so the
 * Fires layer row must say the map is a capped subset rather than every fire.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MapComponent } from '@/components/Map';
import { renderLayerTruncationBadges, type LayerFeedCap } from '@/utils/layer-truncation-badge';

const FIRES_CAP: LayerFeedCap = { sent: 500, total: 1782, items: 'fire detections', ranking: 'strongest first' };

let root: HTMLElement;
const badge = (layer: string) => root.querySelector<HTMLElement>(`.layer-toggle-row[data-layer="${layer}"] .layer-truncation-count`);

beforeEach(() => {
  root = document.createElement('div');
  root.innerHTML = ['fires', 'conflicts'].map((layer) => `<div class="layer-toggle-row" data-layer="${layer}"><label class="layer-toggle"></label></div>`).join('');
});

describe('renderLayerTruncationBadges feed caps', () => {
  it('discloses a feed-capped layer as shown/total with the ranking', () => {
    const result = renderLayerTruncationBadges(root, {}, 'pan', { fires: FIRES_CAP });

    expect(badge('fires')?.textContent).toBe('500/1782');
    expect(badge('fires')?.title).toBe('The feed sent 500 of 1,782 fire detections (strongest first), so panning or zooming cannot bring in the rest.');
    expect(badge('conflicts')).toBeNull();
    expect(result).toEqual({ disclosed: ['fires'], undisclosed: [] });
  });

  it('counts the drawn markers against the feed total when the map budget also trims the layer', () => {
    renderLayerTruncationBadges(root, { fires: { shown: 200, total: 500 } }, 'rotate', { fires: FIRES_CAP });

    expect(badge('fires')?.textContent).toBe('200/1782');
    expect(badge('fires')?.title).toBe('The feed sent 500 of 1,782 fire detections (strongest first), so rotating or zooming cannot bring in the rest. Of those, the map draws 200 of 500 to keep interaction responsive; rotate or zoom to bring others in.');
  });

  it('reports a feed-capped layer with no toggle row as undisclosed', () => {
    const result = renderLayerTruncationBadges(root, {}, 'pan', { webcams: FIRES_CAP });

    expect(result).toEqual({ disclosed: [], undisclosed: ['webcams'] });
  });

  it('removes the badge once the feed is no longer capped', () => {
    renderLayerTruncationBadges(root, {}, 'pan', { fires: FIRES_CAP });
    renderLayerTruncationBadges(root, {}, 'pan', {});

    expect(badge('fires')).toBeNull();
  });
});

type SvgMap = {
  container: HTMLElement;
  controlDisclosureCleanups: (() => void)[];
  canToggleLayer: () => boolean;
  layerZoomOverrides: Record<string, boolean>;
  scheduleRender: () => void;
  state: { layers: Record<string, boolean>; zoom: number };
  overlayMarkerTruncation: Record<string, unknown>;
  overlayUndisclosedTruncation: string[];
  layerFeedCaps: Record<string, LayerFeedCap>;
  lastTruncationLabelKey: string;
  createLayerToggles: () => HTMLElement;
  updateLayerTruncationLabels: () => void;
};

describe('SVG map feed-cap disclosure', () => {
  let map: SvgMap;

  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    map = Object.create(MapComponent.prototype) as unknown as SvgMap;
    Object.assign(map, {
      container: document.createElement('div'),
      controlDisclosureCleanups: [],
      canToggleLayer: () => true,
      layerZoomOverrides: {},
      scheduleRender: vi.fn(),
      state: { layers: { fires: true }, zoom: 4 },
      overlayMarkerTruncation: {},
      overlayUndisclosedTruncation: [],
      layerFeedCaps: { fires: FIRES_CAP },
      lastTruncationLabelKey: '',
    });
    map.container.appendChild(map.createLayerToggles());
    document.body.append(map.container);
  });

  afterEach(() => {
    map.controlDisclosureCleanups.forEach((cleanup) => cleanup());
    map.container.remove();
    vi.unstubAllGlobals();
  });

  it('shows the capped Fires count on the full dashboard picker', () => {
    map.updateLayerTruncationLabels();

    const firesBadge = map.container.querySelector<HTMLElement>('.layer-toggle-row[data-layer="fires"] .layer-truncation-count');
    expect(firesBadge?.textContent).toBe('500/1782');
    expect(map.overlayUndisclosedTruncation).toEqual([]);
  });
});
