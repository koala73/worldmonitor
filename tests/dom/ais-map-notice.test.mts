import { describe, expect, it, vi } from 'vitest';

vi.mock('@/services/i18n', () => ({
  t: (key: string, params?: Record<string, string>) => (params?.names ? `${key}:${params.names}` : key),
  getCurrentLanguage: () => 'en',
}));

const { fillAisMapNotice } = await import('../../src/components/ais-map-notice');

describe('fillAisMapNotice', () => {
  it('keeps open credits open when it is called again with the same sources', () => {
    const el = document.createElement('div');
    fillAisMapNotice(el, ['pelyr']);
    const details = el.querySelector('details')!;
    details.open = true;

    fillAisMapNotice(el, ['pelyr']);
    expect(el.querySelector('details')).toBe(details);
    expect(details.open).toBe(true);
  });

  it('rebuilds when the sources change', () => {
    const el = document.createElement('div');
    fillAisMapNotice(el, ['pelyr']);
    expect(el.querySelector('.ais-map-notice-credits')).not.toBeNull();

    fillAisMapNotice(el, ['aisstream']);
    expect(el.querySelector('.ais-map-notice-credits')).toBeNull();
    expect(el.querySelector('.ais-map-notice-gap')).toBeNull();
    expect(el.textContent).toContain('components.map.aisNotice');
  });
});

describe('the notice as map chrome', () => {
  it('counts as a map control, so presses and drags on it leave the map alone', async () => {
    const { isMapControlTarget } = await import('../../src/utils/long-press');
    const el = document.createElement('div');
    el.className = 'ais-map-notice';
    fillAisMapNotice(el, ['pelyr']);
    expect(isMapControlTarget(el.querySelector('li'))).toBe(true);
  });
});
