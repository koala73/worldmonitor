import { afterEach, describe, expect, it, vi } from 'vitest';
import { Panel } from '@/components/Panel';
import { showToast } from '@/utils/toast';
import { resolveMissionPreview } from '@/services/mission-preview-registry';

class TestPanel extends Panel {
  constructor(id: string, title: string, infoTooltip?: string, collapsible = false) {
    super({ id, title, infoTooltip, collapsible });
  }

  public renderText(text: string): void {
    const div = document.createElement('div');
    div.className = 'test-body';
    div.textContent = text;
    this.setContentNodes(div);
  }
}

const createdPanels: TestPanel[] = [];

function createPanel(id: string, title: string, infoTooltip?: string, collapsible = false): TestPanel {
  const panel = new TestPanel(id, title, infoTooltip, collapsible);
  createdPanels.push(panel);
  return panel;
}

describe('dogfood #12519 regressions', () => {
  afterEach(() => {
    for (const panel of createdPanels.splice(0)) {
      panel.destroy();
    }
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('floats methodology popovers on body, keeps at most one open, and captures Escape ahead of bubble listeners', () => {
    const first = createPanel('p1', 'Panel One', '<strong>Title</strong><ul><li><strong>A</strong>: alpha</li></ul>');
    const second = createPanel('p2', 'Panel Two', '<strong>Second</strong><ul><li><strong>B</strong>: beta</li></ul>');
    document.body.append(first.getElement(), second.getElement());

    const bubbleEscape = vi.fn();
    document.addEventListener('keydown', bubbleEscape);
    try {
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
      expect(bubbleEscape).not.toHaveBeenCalled();

      secondBtn.click();
      expect(document.querySelectorAll('body > .panel-info-tooltip')).toHaveLength(1);
      second.destroy();
      expect(document.querySelectorAll('body > .panel-info-tooltip')).toHaveLength(0);
    } finally {
      document.removeEventListener('keydown', bubbleEscape);
    }
  });

  it('yields Escape to open modals without stealing focus and dismisses on hide, collapse, and anchor scroll', () => {
    const grid = document.createElement('div');
    grid.id = 'panelsGrid';
    const panel = createPanel('p-modal', 'Panel Modal', '<strong>Info</strong>', true);
    const sibling = createPanel('p-sib', 'Sibling');
    grid.append(panel.getElement(), sibling.getElement());
    document.body.appendChild(grid);

    const infoBtn = panel.getElement().querySelector<HTMLButtonElement>('.panel-info-btn')!;
    const modal = document.createElement('div');
    modal.className = 'modal-overlay active';
    const modalBtn = document.createElement('button');
    modal.appendChild(modalBtn);
    document.body.appendChild(modal);
    modalBtn.focus();

    const modalEscape = vi.fn();
    document.addEventListener('keydown', modalEscape);
    try {
      infoBtn.click();
      modalBtn.focus();
      expect(document.querySelectorAll('.panel-info-tooltip.visible')).toHaveLength(1);

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(document.querySelectorAll('.panel-info-tooltip.visible')).toHaveLength(0);
      expect(modalEscape).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(modalBtn);
    } finally {
      document.removeEventListener('keydown', modalEscape);
      modal.remove();
    }

    // Scroll inside tooltip or inside an unrelated sibling panel keeps tooltip open; ancestor scroll closes it.
    infoBtn.click();
    const tooltip = document.querySelector<HTMLElement>('.panel-info-tooltip.visible')!;
    tooltip.dispatchEvent(new Event('scroll', { bubbles: false }));
    expect(tooltip.classList.contains('visible')).toBe(true);

    sibling.getContentHost().dispatchEvent(new Event('scroll', { bubbles: false }));
    expect(tooltip.classList.contains('visible')).toBe(true);

    grid.dispatchEvent(new Event('scroll', { bubbles: false }));
    expect(tooltip.classList.contains('visible')).toBe(false);

    // Panel.hide() dismisses the floating tooltip.
    infoBtn.click();
    expect(document.querySelectorAll('.panel-info-tooltip.visible')).toHaveLength(1);
    panel.hide();
    expect(document.querySelectorAll('.panel-info-tooltip.visible')).toHaveLength(0);
    panel.show();

    // Collapsing dismisses the floating tooltip.
    infoBtn.click();
    expect(document.querySelectorAll('.panel-info-tooltip.visible')).toHaveLength(1);
    panel.setCollapsed(true, { persist: false });
    expect(document.querySelectorAll('.panel-info-tooltip.visible')).toHaveLength(0);
  });

  it('keeps Pro preview attached inside panel-content, preserves focus across re-renders, and never resurrects removed previews on unlock', () => {
    const panel = createPanel('macro-signals', 'Bitcoin Market Conditions');
    document.body.append(panel.getElement());

    const previewEl = document.createElement('section');
    previewEl.className = 'pro-preview';
    const cta = document.createElement('button');
    cta.type = 'button';
    cta.textContent = 'Upgrade to Pro';
    previewEl.appendChild(cta);
    panel.getContentHost().appendChild(previewEl);
    panel.setProPreviewElement(previewEl);
    cta.focus();

    panel.renderText('7 free BTC signals');
    expect(panel.getContentHost().contains(previewEl)).toBe(true);
    expect(panel.getContentHost().querySelector('.test-body')?.textContent).toBe('7 free BTC signals');
    expect(panel.getContentHost().firstElementChild).toBe(previewEl);
    expect(document.activeElement).toBe(cta);

    // Locking snapshots free content without the Pro preview; clearing the preview while locked must not resurrect it on unlock.
    panel.showLocked();
    panel.setProPreviewElement(null);
    previewEl.remove();
    panel.unlockPanel();
    expect(panel.getContentHost().contains(previewEl)).toBe(false);
    expect(panel.getContentHost().querySelector('.test-body')?.textContent).toBe('7 free BTC signals');

    // A still-registered Pro preview stays attached after lock -> unlock.
    const livePreview = document.createElement('section');
    livePreview.className = 'pro-preview';
    panel.setProPreviewElement(livePreview);
    panel.showLocked();
    panel.unlockPanel();
    expect(panel.getContentHost().firstElementChild).toBe(livePreview);

    const spec = resolveMissionPreview('macro-market-watch', 'macro-signals');
    expect(spec?.unlockCopy).toContain('BTC');
    expect(spec?.unlockCopy.toLowerCase()).not.toContain('sovereign debt');
  });

  it('renders an Undo action button in showToast, pauses timer on focus, resumes on blur, and invokes onClick once', () => {
    vi.useFakeTimers();
    const onUndo = vi.fn();
    showToast('Mission preset applied: Markets & Macro', 8000, {
      label: 'Undo',
      onClick: onUndo,
    });

    const toast = document.querySelector<HTMLElement>('.toast-notification');
    const actionBtn = toast?.querySelector<HTMLButtonElement>('.toast-notification-action');
    expect(toast?.classList.contains('toast-notification--action')).toBe(true);
    expect(actionBtn?.textContent).toBe('Undo');

    actionBtn!.dispatchEvent(new FocusEvent('focus'));
    vi.advanceTimersByTime(15000);
    expect(document.querySelector('.toast-notification')).toBe(toast);

    actionBtn!.dispatchEvent(new FocusEvent('blur'));
    vi.advanceTimersByTime(4000);
    expect(document.querySelector('.toast-notification')).toBe(toast);

    actionBtn!.click();
    actionBtn!.click();
    expect(onUndo).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(300);
    expect(document.querySelector('.toast-notification')).toBeNull();
  });
});
