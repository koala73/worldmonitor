/**
 * Where a panel lands when it mounts after boot (#11894). The "+ Add panels"
 * blocks close the grid, so a newly enabled panel must land before them.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { PanelLayoutManager } from '@/app/panel-layout';
import { initTestI18n } from './helpers/i18n.mts';

beforeAll(initTestI18n);

const insertByOrder = Reflect.get(PanelLayoutManager.prototype, 'insertByOrder') as
  (this: { resolvedPanelOrder: string[] }, grid: HTMLElement, el: HTMLElement, key: string) => void;

function slot(attrs: { panel?: string; className?: string }): HTMLElement {
  const el = document.createElement('div');
  if (attrs.panel) el.dataset.panel = attrs.panel;
  if (attrs.className) el.className = attrs.className;
  return el;
}

function gridWith(...panels: string[]): HTMLElement {
  const grid = document.createElement('div');
  for (const key of panels) grid.append(slot({ panel: key }));
  grid.append(
    slot({ className: 'add-panel-block add-panel-bar' }),
    slot({ className: 'add-panel-block ai-widget-block' }),
    slot({ className: 'add-panel-block mcp-panel-block' }),
  );
  return grid;
}

const layoutOf = (grid: HTMLElement): string[] =>
  Array.from(grid.children, (c) => (c as HTMLElement).dataset.panel ?? c.className.split(' ')[1]!);

describe('PanelLayoutManager.insertByOrder', () => {
  it('mounts before the next resolved panel in the grid', () => {
    const grid = gridWith('a', 'c');
    insertByOrder.call({ resolvedPanelOrder: ['a', 'b', 'c'] }, grid, slot({ panel: 'b' }), 'b');
    expect(layoutOf(grid)).toEqual(['a', 'b', 'c', 'add-panel-bar', 'ai-widget-block', 'mcp-panel-block']);
  });

  it('mounts the last panel in the order before the add-panel blocks', () => {
    const grid = gridWith('a', 'b');
    insertByOrder.call({ resolvedPanelOrder: ['a', 'b', 'monitors'] }, grid, slot({ panel: 'monitors' }), 'monitors');
    expect(layoutOf(grid)).toEqual(['a', 'b', 'monitors', 'add-panel-bar', 'ai-widget-block', 'mcp-panel-block']);
  });

  it('mounts a panel missing from the order before the add-panel blocks', () => {
    const grid = gridWith('a');
    insertByOrder.call({ resolvedPanelOrder: ['a'] }, grid, slot({ panel: 'x' }), 'x');
    expect(layoutOf(grid)).toEqual(['a', 'x', 'add-panel-bar', 'ai-widget-block', 'mcp-panel-block']);
  });

  it('appends to a grid without add-panel blocks', () => {
    const grid = document.createElement('div');
    grid.append(slot({ panel: 'a' }));
    insertByOrder.call({ resolvedPanelOrder: ['a', 'b'] }, grid, slot({ panel: 'b' }), 'b');
    expect(layoutOf(grid)).toEqual(['a', 'b']);
  });
});
