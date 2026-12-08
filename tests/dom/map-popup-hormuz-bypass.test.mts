import { i18nEngine } from '@/services/i18n';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '@/locales/en.json';

vi.mock('globe.gl', () => ({ default: vi.fn() }));
vi.mock('@/config/orbital-watch-flag', () => ({ ORBITAL_WATCH_ENABLED: false }));

import { MapPopup } from '@/components/MapPopup';
import { renderHormuzBypassPopup, type HormuzBypassPopupData } from '@/components/map-popup-hormuz';

const FUJAIRAH_MARKER: HormuzBypassPopupData = {
  kind: 'fujairah',
  lat: 25.18,
  lon: 56.39,
  title: 'MT FRONT ALTAIR',
  subtitle: 'MH · 299k DWT',
  barrels: 2_050_000,
  durationHours: 18.5,
  sanctioned: false,
  status: 'loading',
  dwt: 299_000,
  lastPoll: '2026-12-04T18:01:23+00:00',
  stale: false,
};

const STS_SANCTIONED_MARKER: HormuzBypassPopupData = {
  kind: 'sts',
  lat: 24.92,
  lon: 57.11,
  title: 'MT SHADOW ONE ↔ MT RECEIVER TWO',
  subtitle: 'PA / CM',
  barrels: 1_240_000,
  durationHours: 14.2,
  sanctioned: true,
  status: 'active_transfer',
  closestKm: 0.12,
  lastPoll: '2026-12-04T18:01:23+00:00',
  stale: true,
};

beforeAll(() => {
  if (!i18nEngine.isInitialized) {
    i18nEngine.init({ lng: 'en', fallbackLng: 'en', resources: { en: en as Record<string, unknown> } });
  }
});

beforeEach(() => {
  document.body.innerHTML = '';
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('hormuz bypass map popup (#11725)', () => {
  it('renders Fujairah bypass loading details with cargo, DWT, UTC poll time, and CC BY 4.0 credit', () => {
    const html = renderHormuzBypassPopup(FUJAIRAH_MARKER);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const text = doc.body.textContent ?? '';

    expect(doc.querySelector('.popup-badge.verified')?.textContent).toBe('BYPASS');
    expect(text).toContain('MT FRONT ALTAIR');
    expect(text).toContain('Fujairah Pipeline Bypass Loading');
    expect(text).toContain('2.05M bbl');
    expect(text).toContain('18.5h');
    expect(text).toContain('299k DWT');
    expect(text).toContain('25.18°, 56.39°');
    expect(text).toContain('2026-12-04 18:01 UTC');
    expect(text).toContain('Hormuz Ship Monitor');
    expect(text).not.toContain('Sanctions match');
  });

  it('renders sanctioned Gulf of Oman STS transfers with separation, sanctions callout, and stale note', () => {
    const html = renderHormuzBypassPopup(STS_SANCTIONED_MARKER);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const text = doc.body.textContent ?? '';

    expect(doc.querySelector('.popup-badge.critical')?.textContent).toBe('SANCTIONED');
    expect(text).toContain('MT SHADOW ONE ↔ MT RECEIVER TWO');
    expect(text).toContain('Gulf of Oman STS Transfer');
    expect(text).toContain('1.24M bbl');
    expect(text).toContain('0.12 km');
    expect(text).toContain('2026-12-04 18:01 UTC (stale)');
    expect(text).toContain('OFAC / US-CSL / SEMA');
  });

  it('escapes hostile vessel names and flags', () => {
    const html = renderHormuzBypassPopup({
      ...FUJAIRAH_MARKER,
      title: '<img src=x onerror=alert(1)>',
      subtitle: '<script>evil()</script>',
    });
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>');
  });

  it('opens and closes cleanly through MapPopup.show()', () => {
    const popup = new MapPopup(document.body);

    popup.show({ type: 'hormuzBypass', data: STS_SANCTIONED_MARKER, x: 160, y: 120 });
    const popupEl = document.querySelector('.map-popup') as HTMLElement | null;
    expect(popupEl).not.toBeNull();
    expect(popupEl?.textContent).toContain('MT SHADOW ONE ↔ MT RECEIVER TWO');
    expect(popupEl?.querySelector('.popup-badge.critical')?.textContent).toBe('SANCTIONED');

    const closeBtn = popupEl?.querySelector('.popup-close') as HTMLButtonElement | null;
    closeBtn?.click();
    expect(document.querySelector('.map-popup')).toBeNull();
  });
});
