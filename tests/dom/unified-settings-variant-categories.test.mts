import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { UnifiedSettings } from '@/components/UnifiedSettings';
import { getInitialPanelSettingsForVariant, PANEL_CATEGORY_MAP } from '@/config/panels';
import { SITE_VARIANT } from '@/config/variant';
import type { PanelConfig } from '@/types';
import { initTestI18n } from './helpers/i18n.mts';

function createSettings(
  panelSettings: Record<string, PanelConfig> = { markets: { name: 'Markets', enabled: true, priority: 1 } },
): UnifiedSettings {
  return new UnifiedSettings({
    getPanelSettings: () => panelSettings,
    savePanelSettings: () => {},
    getDisabledSources: () => new Set<string>(),
    toggleSource: () => {},
    setSourcesEnabled: () => {},
    getAllSourceNames: () => [],
    getLocalizedPanelName: (_key: string, fallback: string) => fallback,
    resetLayout: () => {},
    isDesktopApp: false,
  });
}

function pillKeys(): string[] {
  return [...document.querySelectorAll<HTMLElement>('#usPanelCatBar [data-panel-cat]')].map((b) => b.dataset.panelCat!);
}

function selectCategory(key: string): string[] {
  const bar = document.querySelector<HTMLElement>('#usPanelCatBar')!;
  const pill = document.createElement('button');
  pill.dataset.panelCat = key;
  bar.appendChild(pill);
  pill.click();
  return [...document.querySelectorAll<HTMLElement>('#usPanelToggles .panel-toggle-item')].map((b) => b.dataset.panel!);
}

beforeAll(async () => {
  await initTestI18n();
});

afterEach(() => {
  document.body.replaceChildren();
});

describe('UnifiedSettings panel categories follow the active variant', () => {
  it('hides categories scoped to another variant, even when they list panels this variant has', () => {
    // Fixture assumptions: tests run as the full variant, and `markets` sits in
    // both the full-scoped marketsFinance and the tech-only techMarkets category.
    expect(SITE_VARIANT).toBe('full');
    expect(PANEL_CATEGORY_MAP.marketsFinance!.variants).toContain('full');
    expect(PANEL_CATEGORY_MAP.marketsFinance!.panelKeys).toContain('markets');
    expect(PANEL_CATEGORY_MAP.techMarkets!.variants).not.toContain('full');
    expect(PANEL_CATEGORY_MAP.techMarkets!.panelKeys).toContain('markets');

    const settings = createSettings();
    settings.open('panels');

    expect(pillKeys()).toContain('marketsFinance');
    expect(pillKeys()).not.toContain('techMarkets');

    // Positive control: the in-variant category lists `markets`.
    expect(selectCategory('marketsFinance')).toContain('markets');
    // A stale or injected out-of-variant category lists nothing.
    expect(selectCategory('techMarkets')).toEqual([]);
    settings.close();
  });

  it('surfaces opt-in-only categories on default full settings and keeps missing opt-in panels unchecked on partial saved settings', () => {
    const defaultSettings = createSettings(getInitialPanelSettingsForVariant('full'));
    defaultSettings.open('panels');

    // Correlation/topical/dataTracking panels are opt-in by default on `full`,
    // yet their category pills remain visible and list disabled panels as unchecked.
    expect(pillKeys()).toContain('correlation');
    expect(pillKeys()).toContain('topical');
    expect(pillKeys()).toContain('dataTracking');

    const correlationPanels = selectCategory('correlation');
    expect(correlationPanels).toContain('military-correlation');

    const militaryToggle = document.querySelector<HTMLElement>(
      '#usPanelToggles .panel-toggle-item[data-panel="military-correlation"]',
    );
    expect(militaryToggle).not.toBeNull();
    expect(militaryToggle?.classList.contains('active')).toBe(false);
    defaultSettings.close();

    // Partial saved settings must also keep missing opt-in variant panels unchecked.
    const partialSettings = createSettings({ markets: { name: 'Markets', enabled: true, priority: 1 } });
    partialSettings.open('panels');
    const partialMilitary = document.querySelector<HTMLElement>(
      '#usPanelToggles .panel-toggle-item[data-panel="military-correlation"]',
    );
    expect(partialMilitary).not.toBeNull();
    expect(partialMilitary?.classList.contains('active')).toBe(false);
    partialSettings.close();
  });
});
