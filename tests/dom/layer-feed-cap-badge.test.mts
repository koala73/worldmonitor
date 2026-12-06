/**
 * #11883: the Fires feed sends only the strongest 500 of all detections, so the
 * Fires layer row must say the map is a capped subset rather than every fire.
 */
import { beforeEach, describe, expect, it } from 'vitest';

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
