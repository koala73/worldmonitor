import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { PanelLayoutManager } from '@/app/panel-layout';
import { getInitialPanelSettingsForVariant, VARIANT_DEFAULTS } from '@/config/panels';
import { t } from '@/services/i18n';

import { initTestI18n } from './helpers/i18n.mts';

beforeAll(async () => {
  await initTestI18n();
});

afterEach(() => {
  document.body.replaceChildren();
});

describe('PanelLayoutManager add-panel footer bar live refresh', () => {
  it('updates hidden-panel count on applyPanelSettings and falls back to Add Panel at zero', () => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'add-panel-block add-panel-bar';
    const labelEl = document.createElement('span');
    labelEl.className = 'add-panel-label';
    btn.appendChild(labelEl);
    document.body.appendChild(btn);

    const panelSettings = getInitialPanelSettingsForVariant('full');
    const fullDefaults = VARIANT_DEFAULTS.full ?? [];
    const initialHidden = fullDefaults.filter(
      (key) => key !== 'map' && !panelSettings[key]?.enabled,
    ).length;

    const layout = Object.create(PanelLayoutManager.prototype) as {
      ctx: {
        panelSettings: typeof panelSettings;
        panels: Record<string, never>;
        isDesktopApp: boolean;
      };
      deferredPanelMounts: Map<string, never>;
      addPanelBlockBtn: HTMLButtonElement;
      addPanelLabelEl: HTMLSpanElement;
      mobilePanelNav: null;
      syncAllMissionPreviews: () => void;
      applyPanelSettings: () => void;
    };

    layout.ctx = { panelSettings, panels: {}, isDesktopApp: false };
    layout.deferredPanelMounts = new Map<string, never>();
    layout.addPanelBlockBtn = btn;
    layout.addPanelLabelEl = labelEl;
    layout.mobilePanelNav = null;
    layout.syncAllMissionPreviews = () => {};

    layout.applyPanelSettings();
    expect(btn.dataset.hiddenPanelCount).toBe(String(initialHidden));
    expect(labelEl.textContent).toBe(t('components.panel.addPanelsMore', { count: initialHidden }));
    expect(btn.getAttribute('aria-label')).toBe(t('components.panel.addPanelsMore', { count: initialHidden }));

    // Enabling an opt-in panel decrements the live counter.
    panelSettings['live-webcams']!.enabled = true;
    layout.applyPanelSettings();
    expect(btn.dataset.hiddenPanelCount).toBe(String(initialHidden - 1));
    expect(labelEl.textContent).toBe(t('components.panel.addPanelsMore', { count: initialHidden - 1 }));
    expect(btn.getAttribute('aria-label')).toBe(t('components.panel.addPanelsMore', { count: initialHidden - 1 }));

    // Enabling every variant catalog panel falls back to the base Add Panel label.
    for (const key of fullDefaults) {
      if (panelSettings[key]) {
        panelSettings[key]!.enabled = true;
      }
    }
    layout.applyPanelSettings();
    expect(btn.dataset.hiddenPanelCount).toBe('0');
    expect(labelEl.textContent).toBe(t('components.panel.addPanel'));
    expect(btn.getAttribute('aria-label')).toBe(t('components.panel.addPanel'));
  });
});
