import { i18nEngine } from '@/services/i18n';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import en from '@/locales/en.json';

vi.mock('globe.gl', () => ({ default: vi.fn() }));

import { GlobeMap } from '@/components/GlobeMap';
import { MapPopup } from '@/components/MapPopup';
import { CONFLICT_ZONES } from '@/config/geo';

type Zone = (typeof CONFLICT_ZONES)[number];
const zone = (id: string): Zone => CONFLICT_ZONES.find((z) => z.id === id)!;

beforeAll(() => {
  if (!i18nEngine.isInitialized) {
    i18nEngine.init({ lng: 'en', fallbackLng: 'en', resources: { en: en as Record<string, unknown> } });
  }
});
afterEach(() => { vi.unstubAllEnvs(); document.body.innerHTML = ''; });

function popup(conflict: Zone): HTMLElement {
  const host = Object.create(MapPopup.prototype) as { renderConflictPopup(z: Zone): string };
  const el = document.createElement('div');
  el.innerHTML = host.renderConflictPopup(conflict);
  return el;
}

function stat(el: HTMLElement, label: string): HTMLElement | undefined {
  return [...el.querySelectorAll<HTMLElement>('.popup-stat')]
    .find((s) => s.querySelector('.stat-label')?.textContent === label);
}

describe('conflict popup figures', () => {
  it('link each Sudan figure to its source and show the date it counts to', () => {
    const el = popup(zone('sudan'));
    for (const [label, figure] of [['CASUALTIES', zone('sudan').casualties!], ['DISPLACED', zone('sudan').displaced!]] as const) {
      const cell = stat(el, label)!;
      expect(cell.querySelector('.stat-value')?.textContent).toBe(figure.value);
      const link = cell.querySelector<HTMLAnchorElement>('a')!;
      expect(link.getAttribute('href')).toBe(figure.url);
      expect(link.rel).toBe('noopener noreferrer');
      expect(link.textContent).toContain(figure.source);
      expect(link.textContent).toContain(figure.asOf.slice(0, 4));
    }
  });

  it('leaves the cell out when there is no sourced figure', () => {
    const el = popup(zone('strait_hormuz'));
    expect(stat(el, 'CASUALTIES')).toBeUndefined();
    expect(stat(el, 'DISPLACED')).toBeUndefined();
    expect(stat(el, 'START DATE')).toBeDefined();
    expect(el.textContent).not.toContain('Unknown');
  });

  it('shows the date the source gives, at the precision it gives, in any timezone', () => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    const figure = { value: '10 killed', source: 'Test source', url: 'https://example.org/a' };
    const el = popup({ ...zone('sudan'), casualties: { ...figure, asOf: '2026-12-01' }, displaced: { ...figure, asOf: '2026-10' } });
    expect(stat(el, 'CASUALTIES')!.querySelector('a')?.textContent).toBe('Test source · Dec 1, 2026');
    expect(stat(el, 'DISPLACED')!.querySelector('a')?.textContent).toBe('Test source · Oct 2026');
  });
});

describe('globe conflict tooltip', () => {
  it('shows the source and date beside the casualty figure', () => {
    const host = Object.create(GlobeMap.prototype);
    host.container = document.createElement('div');
    host.conflictZoneMarkers = [];
    host.flushMarkers = () => {};
    host.setConflictZones();
    const marker = host.conflictZoneMarkers.find((m: { id: string }) => m.id === 'sudan');
    const anchor = document.createElement('div');
    document.body.append(host.container);
    host.container.append(anchor);
    host.showMarkerTooltip(marker, anchor);
    const figure = zone('sudan').casualties!;
    const link = document.querySelector<HTMLAnchorElement>(`a[href="${figure.url}"]`);
    expect(link?.textContent).toContain(figure.source);
    expect(document.body.textContent).toContain(figure.value);
    host.hideTooltip();
  });
});
