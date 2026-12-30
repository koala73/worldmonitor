import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PanelLayoutManager } from '@/app/panel-layout';
import { initTestI18n } from './helpers/i18n.mts';

let first: HTMLElement;
let second: HTMLElement;
let cleanups: Array<() => void>;

beforeAll(initTestI18n);
beforeEach(() => {
  document.body.innerHTML = `
    <div id="panelsGrid">
      <div class="panel" data-panel="a"><div class="panel-header"><span class="panel-title">A</span></div></div>
      <div class="panel" data-panel="b"><div class="panel-header"><span class="panel-title">B</span></div></div>
    </div>
    <div id="mapBottomGrid" class="map-bottom-grid"></div>`;
  [first, second] = [...document.querySelectorAll<HTMLElement>('.panel')] as [HTMLElement, HTMLElement];
  cleanups = [];
  const manager = Object.assign(Object.create(PanelLayoutManager.prototype), {
    ctx: { PANEL_ORDER_KEY: 'panel-order' },
    panelDragCleanupHandlers: cleanups,
    bottomSetMemory: new Set<string>(),
    getEffectiveUltraWide: () => true,
    livePanelOrder: () => ['b', 'a'],
  });
  manager.makeDraggable(first, 'a');
});
afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  document.body.replaceChildren();
  localStorage.clear();
});

const press = (key: string): void => {
  first.querySelector('.panel-move-btn')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
};
const drag = (): void => {
  second.getBoundingClientRect = () => new DOMRect(0, 100, 100, 100);
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => second });
  first.querySelector('.panel-title')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
  document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 50, clientY: 190 }));
  document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 50, clientY: 190 }));
};
const notice = (): string | undefined => document.querySelector('.toast-notification')?.textContent ?? undefined;

describe.each<[string, () => void]>([
  ['an arrow key', () => press('ArrowRight')],
  ['Page Down', () => press('PageDown')],
  ['a drag', drag],
])('moving a panel with %s', (_name, move) => {
  it('says so when the browser refuses to save the order', () => {
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    move();
    spy.mockRestore();
    expect(first.previousElementSibling === second || first.parentElement!.id === 'mapBottomGrid').toBe(true);
    expect(notice() ?? '').toContain("Couldn't save");
  });

  it('says nothing when the order is saved', () => {
    move();
    expect(localStorage.getItem('panel-order')).toBe('["b","a"]');
    expect(notice()).toBeUndefined();
  });
});
