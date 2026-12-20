/**
 * Panel <-> beat soft-wall wiring (PR #12327). Panel only talks to the
 * registry; this proves it mounts the handle, reports its suppressed state,
 * refreshes on lock / unlock / collapse / show / hide, and tears it down.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { Panel } from '@/components/Panel';
import {
  registerPanelBeatSoftWallFactory,
  type PanelBeatSoftWallFactory,
} from '@/components/panel-beat-soft-wall-registry';

import { initTestI18n } from './helpers/i18n.mts';

beforeAll(async () => {
  await initTestI18n();
});

afterEach(() => {
  registerPanelBeatSoftWallFactory(null);
  document.body.innerHTML = '';
});

describe('Panel beat soft-wall wiring', () => {
  it('mounts the registered handle and refreshes it on every visibility or lock change', () => {
    const refresh = vi.fn();
    const destroy = vi.fn();
    let suppressed: (() => boolean) | null = null;
    const factory: PanelBeatSoftWallFactory = vi.fn((options) => {
      suppressed = options.isPanelSuppressed;
      const element = document.createElement('div');
      element.className = 'fake-beat-soft-wall';
      return { element, refresh, destroy };
    });
    registerPanelBeatSoftWallFactory(factory);

    const panel = new Panel({ id: 'supply-chain', title: 'Supply Chain' });
    document.body.appendChild(panel.getElement());

    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ panelId: 'supply-chain' }));
    expect(panel.getElement().querySelector('.fake-beat-soft-wall')).not.toBeNull();
    expect(suppressed!()).toBe(false);

    panel.hide();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(suppressed!()).toBe(true);
    panel.show();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(suppressed!()).toBe(false);

    panel.showLocked(['Pro feature']);
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(suppressed!()).toBe(true);
    panel.unlockPanel();
    expect(refresh).toHaveBeenCalledTimes(4);
    expect(suppressed!()).toBe(false);

    panel.destroy();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('mounts nothing when no factory is registered', () => {
    const panel = new Panel({ id: 'supply-chain', title: 'Supply Chain' });
    expect(panel.getElement().querySelector('.panel-beat-soft-wall-host')).toBeNull();
    panel.destroy();
  });
});
