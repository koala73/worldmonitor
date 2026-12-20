import { describe, expect, it, vi } from 'vitest';

vi.mock('globe.gl', () => ({ default: vi.fn() }));
import { GlobeMap } from '@/components/GlobeMap';

// A command (CMD+K, search, agent) enables a layer through enableLayer, not the
// picker. The data loader only fetches a layer it hears about, so the globe must
// report the change the way the flat map does.
describe('GlobeMap.enableLayer', () => {
  it('tells the data loader a command turned a layer on', () => {
    const map = Object.create(GlobeMap.prototype);
    Object.assign(map, {
      layers: { cyberIncidents: false },
      layerTogglesEl: null,
      ensureStaticDataForLayer: vi.fn(),
      flushLayerChannels: vi.fn(),
      enforceLayerLimit: vi.fn(),
      pendingPremiumLayerChanges: new Map(),
    });
    const changed = vi.fn();
    map.setOnLayerChange(changed);
    map.enableLayer('cyberIncidents');
    expect(map.layers.cyberIncidents).toBe(true);
    expect(changed).toHaveBeenCalledWith('cyberIncidents', true, 'programmatic');
  });
});
