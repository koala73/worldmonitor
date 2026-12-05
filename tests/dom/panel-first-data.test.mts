/**
 * Panels feed the `wm:first-data` north star through `reportDataPainted()`,
 * called from a content-write callback so a debounced write counts when it
 * lands. A locked panel shows an upgrade CTA, not data, so it never reports.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { reportFirstData } = vi.hoisted(() => ({ reportFirstData: vi.fn() }));

vi.mock('@/bootstrap/first-data-mark', () => ({ reportFirstData }));

import { Panel } from '@/components/Panel';
import { unsafeRawHtml } from '@/utils/sanitize';

import { initTestI18n } from './helpers/i18n.mts';

const CONTENT_DEBOUNCE_MS = 150;

class DataPanel extends Panel {
  paint(html: string): void {
    this.setSafeContent(unsafeRawHtml(html, 'test fixture'), () => this.reportDataPainted());
  }
}

let panel: DataPanel;

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  vi.useFakeTimers();
  reportFirstData.mockClear();
  panel = new DataPanel({ id: 'first-data-probe', title: 'Probe' });
  document.body.appendChild((panel as unknown as { element: HTMLElement }).element);
});

afterEach(() => {
  panel.destroy();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('Panel.reportDataPainted', () => {
  it('reports the panel content once the debounced write lands', () => {
    panel.paint('<p>Brent 81.20</p>');
    expect(reportFirstData).not.toHaveBeenCalled();

    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);
    const content = (panel as unknown as { content: HTMLElement }).content;
    expect(content.textContent).toBe('Brent 81.20');
    expect(reportFirstData).toHaveBeenCalledWith('first-data-probe', content);
  });

  it('does not report a locked panel', () => {
    panel.showLocked(['Live data']);
    panel.paint('<p>Brent 81.20</p>');
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);

    expect(reportFirstData).not.toHaveBeenCalled();
  });
});
