import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { EventHandlerManager } from '@/app/event-handlers';
import { CountryDeepDivePanel } from '@/components/CountryDeepDivePanel';
import { initTestI18n } from './helpers/i18n.mts';

beforeAll(async () => {
  await initTestI18n();
});

afterEach(() => {
  document.getElementById('deep-dive-close')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  document.getElementById('country-deep-dive-panel')?.remove();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('UI SVG icons replacing missing-glyph Unicode symbols (#11065)', () => {
  it('renders inline SVGs on the Country Brief maximize button and switches between expand and collapse', () => {
    const panel = new CountryDeepDivePanel();
    panel.show('Germany', 'DE', null, null);

    const maxBtn = document.querySelector<HTMLButtonElement>('.cdp-maximize-btn');
    expect(maxBtn).not.toBeNull();
    expect(maxBtn!.querySelector('svg')).not.toBeNull();
    expect(maxBtn!.textContent).not.toContain('\u26F6');
    const expandMarkup = maxBtn!.innerHTML;

    panel.maximize();
    expect(maxBtn!.querySelector('svg')).not.toBeNull();
    expect(maxBtn!.textContent).not.toContain('\u229F');
    const collapseMarkup = maxBtn!.innerHTML;
    expect(collapseMarkup).not.toBe(expandMarkup);

    // Switching countries while maximized must rebuild the button with the collapse icon.
    panel.show('France', 'FR', null, null);
    const rebuiltMaxBtn = document.querySelector<HTMLButtonElement>('.cdp-maximize-btn');
    expect(rebuiltMaxBtn).not.toBeNull();
    expect(rebuiltMaxBtn!.innerHTML).toBe(collapseMarkup);

    panel.minimize();
    expect(rebuiltMaxBtn!.innerHTML).toBe(expandMarkup);
  });

  it('toggles distinct expand and collapse SVGs on #fullscreenBtn during fullscreenchange and webkitfullscreenchange', () => {
    const container = document.createElement('div');
    const button = document.createElement('button');
    button.id = 'fullscreenBtn';
    document.body.append(container, button);

    const manager = new EventHandlerManager({
      container,
      isDesktopApp: false,
      panels: {},
      panelSettings: {},
      mapLayers: {},
      map: { resize: vi.fn(), setIsResizing: vi.fn() },
    } as never, {} as never);
    manager.init();

    try {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: document.documentElement });
      document.dispatchEvent(new Event('fullscreenchange'));
      expect(button.querySelector('svg')).not.toBeNull();
      expect(button.textContent).not.toContain('\u26F6');
      expect(button.classList.contains('active')).toBe(true);
      const exitMarkup = button.innerHTML;

      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
      document.dispatchEvent(new Event('fullscreenchange'));
      expect(button.querySelector('svg')).not.toBeNull();
      expect(button.textContent).not.toContain('\u26F6');
      expect(button.classList.contains('active')).toBe(false);
      const enterMarkup = button.innerHTML;

      expect(exitMarkup).not.toBe(enterMarkup);

      Object.defineProperty(document, 'webkitFullscreenElement', { configurable: true, value: document.documentElement });
      document.dispatchEvent(new Event('webkitfullscreenchange'));
      expect(button.innerHTML).toBe(exitMarkup);
      expect(button.classList.contains('active')).toBe(true);

      Object.defineProperty(document, 'webkitFullscreenElement', { configurable: true, value: null });
      document.dispatchEvent(new Event('webkitfullscreenchange'));
      expect(button.innerHTML).toBe(enterMarkup);
      expect(button.classList.contains('active')).toBe(false);
    } finally {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
      Object.defineProperty(document, 'webkitFullscreenElement', { configurable: true, value: null });
      manager.destroy();
    }
  });

});
