import { afterEach, describe, expect, it, vi } from 'vitest';
import { Panel } from '@/components/Panel';
import { showToast } from '@/utils/toast';
import { resolveMissionPreview } from '@/services/mission-preview-registry';

class TestPanel extends Panel {
  constructor(id: string, title: string, infoTooltip?: string) {
    super({ id, title, infoTooltip });
  }

  public renderText(text: string): void {
    const div = document.createElement('div');
    div.className = 'test-body';
    div.textContent = text;
    this.setContentNodes(div);
  }
}

describe('dogfood #12519 regressions', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('floats methodology popovers on body, keeps at most one open, and closes on Escape', () => {
    const first = new TestPanel('p1', 'Panel One', '<strong>Title</strong><ul><li><strong>A</strong>: alpha</li></ul>');
    const second = new TestPanel('p2', 'Panel Two', '<strong>Second</strong><ul><li><strong>B</strong>: beta</li></ul>');
    document.body.append(first.getElement(), second.getElement());

    const firstBtn = first.getElement().querySelector<HTMLButtonElement>('.panel-info-btn')!;
    const secondBtn = second.getElement().querySelector<HTMLButtonElement>('.panel-info-btn')!;
    first.getElement().style.setProperty('--wm-panel-effective-scale', '1.5');

    firstBtn.click();
    const visibleAfterFirst = document.querySelectorAll<HTMLElement>('.panel-info-tooltip.visible');
    expect(visibleAfterFirst).toHaveLength(1);
    expect(visibleAfterFirst[0]!.parentElement).toBe(document.body);
    expect(visibleAfterFirst[0]!.classList.contains('panel-info-tooltip--floating')).toBe(true);
    expect(visibleAfterFirst[0]!.style.getPropertyValue('--wm-panel-effective-scale')).toBe('1.5');
    expect(firstBtn.getAttribute('aria-expanded')).toBe('true');

    secondBtn.click();
    const visibleAfterSecond = document.querySelectorAll('.panel-info-tooltip.visible');
    expect(visibleAfterSecond).toHaveLength(1);
    expect(firstBtn.getAttribute('aria-expanded')).toBe('false');
    expect(secondBtn.getAttribute('aria-expanded')).toBe('true');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelectorAll('.panel-info-tooltip.visible')).toHaveLength(0);
    expect(secondBtn.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(secondBtn);

    secondBtn.click();
    expect(document.querySelectorAll('body > .panel-info-tooltip')).toHaveLength(1);
    second.destroy();
    expect(document.querySelectorAll('body > .panel-info-tooltip')).toHaveLength(0);
    first.destroy();
  });

  it('keeps Pro preview attached inside panel-content across re-renders and matches BTC macro copy', () => {
    const panel = new TestPanel('macro-signals', 'Bitcoin Market Conditions');
    document.body.append(panel.getElement());

    const previewEl = document.createElement('section');
    previewEl.className = 'pro-preview';
    panel.getContentHost().appendChild(previewEl);
    panel.setProPreviewElement(previewEl);

    panel.renderText('7 free BTC signals');
    expect(panel.getContentHost().contains(previewEl)).toBe(true);
    expect(panel.getContentHost().querySelector('.test-body')?.textContent).toBe('7 free BTC signals');
    expect(panel.getContentHost().lastElementChild).toBe(previewEl);

    const spec = resolveMissionPreview('macro-market-watch', 'macro-signals');
    expect(spec?.unlockCopy).toContain('BTC');
    expect(spec?.unlockCopy.toLowerCase()).not.toContain('sovereign debt');

    panel.destroy();
  });

  it('renders an Undo action button in showToast and invokes onClick once', () => {
    const onUndo = vi.fn();
    showToast('Mission preset applied: Markets & Macro', 8000, {
      label: 'Undo',
      onClick: onUndo,
    });

    const toast = document.querySelector('.toast-notification');
    const actionBtn = toast?.querySelector<HTMLButtonElement>('.toast-notification-action');
    expect(toast?.classList.contains('toast-notification--action')).toBe(true);
    expect(actionBtn?.textContent).toBe('Undo');

    actionBtn!.click();
    actionBtn!.click();
    expect(onUndo).toHaveBeenCalledTimes(1);
  });
});
