// @vitest-environment jsdom

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { initTestI18n } from './helpers/i18n.mts';

vi.mock('@/services/premium-fetch', () => ({ premiumFetch: vi.fn() }));
// The locked preview differs per site variant, and an exported VITE_VARIANT
// would otherwise choose it.
vi.mock('@/config/variant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config/variant')>()),
  SITE_VARIANT: 'full',
}));
import { premiumFetch } from '@/services/premium-fetch';
import { ChatAnalystPanel } from '@/components/ChatAnalystPanel';
import { PanelGateReason } from '@/services/panel-gating';
import * as analytics from '@/services/analytics';
import { t } from '@/services/i18n';

function streamResponse(text: string, actions: unknown[] = []): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      for (const action of actions) {
        controller.enqueue(enc.encode(`data: ${JSON.stringify({ action })}\n`));
      }
      controller.enqueue(enc.encode(`data: ${JSON.stringify({ delta: text, done: true })}\n`));
      controller.close();
    },
  });
  return new Response(stream);
}

beforeAll(initTestI18n);

afterEach(() => {
  vi.mocked(premiumFetch).mockReset();
  localStorage.clear();
  document.body.replaceChildren();
});

describe('ChatAnalystPanel simplified UI', () => {
  it('shows starter prompts only on the empty chat screen and restores them on clear()', async () => {
    const panel = new ChatAnalystPanel();
    const root = panel.getElement();
    document.body.append(root);

    expect(root.querySelector('.chat-analyst-empty')).not.toBeNull();
    expect(root.querySelectorAll('.chat-analyst-quick .chat-quick-btn').length).toBeGreaterThan(0);
    expect(root.querySelector<HTMLButtonElement>('.chat-analyst-clear')?.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('.chat-analyst-export')?.disabled).toBe(true);

    // Input row contains only the textarea and the Send button (no Clear/Export icon cluster).
    const inputRow = root.querySelector('.chat-analyst-input-row')!;
    expect(inputRow.querySelector('.chat-analyst-clear')).toBeNull();
    expect(inputRow.querySelector('.chat-analyst-export')).toBeNull();
    expect(inputRow.querySelector('.chat-analyst-send')).not.toBeNull();

    vi.mocked(premiumFetch).mockResolvedValue(streamResponse('Brief summary.'));
    await panel.send('What moved oil today?');

    expect(root.querySelector('.chat-analyst-empty')).toBeNull();
    expect(root.querySelector('.chat-analyst-quick')).toBeNull();
    expect(root.querySelector<HTMLButtonElement>('.chat-analyst-clear')?.disabled).toBe(false);
    expect(root.querySelector<HTMLButtonElement>('.chat-analyst-export')?.disabled).toBe(false);

    root.querySelector<HTMLButtonElement>('.chat-analyst-clear')!.click();
    expect(root.querySelector('.chat-analyst-empty')).not.toBeNull();
    expect(root.querySelectorAll('.chat-analyst-quick .chat-quick-btn').length).toBeGreaterThan(0);
    expect(root.querySelector<HTMLButtonElement>('.chat-analyst-clear')?.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('.chat-analyst-export')?.disabled).toBe(true);

    panel.destroy();
  });

  it('keeps only Focus inside the Options drawer (no dashboard-control checkbox or Pause button) and collapses on Escape/send', async () => {
    const panel = new ChatAnalystPanel();
    const root = panel.getElement();
    document.body.append(root);

    const toggleBtn = root.querySelector<HTMLButtonElement>('.chat-options-toggle')!;
    const drawer = root.querySelector<HTMLElement>('.chat-analyst-options')!;
    const summary = root.querySelector<HTMLElement>('.chat-options-summary')!;

    expect(drawer.hidden).toBe(true);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(summary.hidden).toBe(true);
    expect(drawer.querySelector('.chat-analyst-chips')).not.toBeNull();
    expect(drawer.querySelector('.chat-analyst-control-bar')).toBeNull();
    expect(drawer.querySelector('.chat-control-toggle')).toBeNull();
    expect(drawer.querySelector('.chat-control-pause')).toBeNull();

    // Open options drawer.
    toggleBtn.click();
    expect(drawer.hidden).toBe(false);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');

    // Change domain focus -> active summary reflects Focus only.
    drawer.querySelector<HTMLButtonElement>('[data-domain="market"]')!.click();
    expect(summary.hidden).toBe(false);
    expect(summary.textContent).toBe('Market');

    // Escape closes the drawer without letting Escape bubble to an outer floating dialog.
    const parentEsc = vi.fn();
    document.addEventListener('keydown', parentEsc);
    try {
      drawer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(drawer.hidden).toBe(true);
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
      expect(parentEsc).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', parentEsc);
    }

    // Sending a message auto-collapses an open options drawer.
    toggleBtn.click();
    expect(drawer.hidden).toBe(false);
    vi.mocked(premiumFetch).mockResolvedValue(streamResponse('Market reply.'));
    await panel.send('Check Brent crude');
    expect(drawer.hidden).toBe(true);

    panel.destroy();
  });

  it('renders inline Undo for auto-executed navigation and 1-click confirm/handoff chips in the DOM', async () => {
    const panel = new ChatAnalystPanel();
    const root = panel.getElement();
    document.body.append(root);

    const undoSpy = vi.fn(async () => 'undone' as const);
    const handler = vi.fn((action: { type: string }) => ({
      ok: true,
      status: 'applied' as const,
      actionType: action.type as 'set_view',
      label: action.type === 'set_view' ? 'Show Europe' : 'Open Account & Plans',
      message: 'Done',
      targets: [],
      undo: action.type === 'set_view' ? undoSpy : undefined,
    }));
    panel.setDashboardActionHandler(handler);

    vi.mocked(premiumFetch).mockResolvedValue(streamResponse('Moving to Europe.', [
      { type: 'set_view', label: 'Show Europe', view: 'eu' },
      { type: 'open_billing', label: 'Open Account & Plans', intent: 'upgrade' },
    ]));
    await panel.send('Pan the map to Europe');
    await Promise.resolve();

    // set_view auto-executed; open_billing waited for click.
    expect(handler).toHaveBeenCalledTimes(1);
    const undoBtn = root.querySelector<HTMLButtonElement>('.chat-action-undo-btn')!;
    expect(undoBtn).not.toBeNull();
    undoBtn.click();
    await vi.waitFor(() => {
      expect(undoSpy).toHaveBeenCalledTimes(1);
      expect(root.querySelector('.chat-action-chip--undone')).not.toBeNull();
    });

    const handoffBtn = root.querySelector<HTMLButtonElement>('.chat-action-chip--handoff')!;
    expect(handoffBtn).not.toBeNull();
    handoffBtn.click();
    await vi.waitFor(() => {
      expect(handler).toHaveBeenCalledTimes(2);
    });

    panel.destroy();
  });

  it('auto-applies a streamed country focus and holds a layer change behind a confirm chip', async () => {
    const panel = new ChatAnalystPanel();
    const root = panel.getElement();
    document.body.append(root);

    const handler = vi.fn((action: { type: string }) => ({
      ok: true,
      status: 'applied' as const,
      actionType: action.type as 'focus_country',
      label: action.type === 'focus_country' ? 'Focus Ukraine' : 'Show Pipelines',
      message: 'Done',
      targets: [],
      undo: async () => 'undone' as const,
    }));
    panel.setDashboardActionHandler(handler);

    vi.mocked(premiumFetch).mockResolvedValue(streamResponse('Moving to Ukraine.', [
      { type: 'focus_country', label: 'Focus Ukraine', iso2: 'UA' },
      { type: 'set_layers', label: 'Show Pipelines', layers: { pipelines: true } },
    ]));
    await panel.send('Zoom the map to Ukraine and turn on the pipelines layer');
    await Promise.resolve();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]![0]).toMatchObject({ type: 'focus_country', iso2: 'UA' });
    expect(root.querySelector('.chat-action-undo-btn')).not.toBeNull();

    const confirmBtn = root.querySelector<HTMLButtonElement>('.chat-action-chip--confirm')!;
    expect(confirmBtn.textContent).toContain('Show Pipelines');
    confirmBtn.click();
    await vi.waitFor(() => {
      expect(handler).toHaveBeenCalledTimes(2);
    });
    expect(handler.mock.calls[1]![0]).toMatchObject({ type: 'set_layers', layers: { pipelines: true } });

    panel.destroy();
  });

  it('keeps a tab-bound Undo retryable and says which tab it needs', async () => {
    const panel = new ChatAnalystPanel();
    const root = panel.getElement();
    document.body.append(root);

    const outcomes: Array<'wrong_tab' | 'undone'> = ['wrong_tab', 'undone'];
    const undoSpy = vi.fn(async () => outcomes.shift()!);
    panel.setDashboardActionHandler(vi.fn(() => ({
      ok: true,
      status: 'applied' as const,
      actionType: 'set_view' as const,
      label: 'Show Europe',
      message: 'Done',
      targets: [],
      undo: undoSpy,
    })));

    vi.mocked(premiumFetch).mockResolvedValue(streamResponse('Moving to Europe.', [
      { type: 'set_view', label: 'Show Europe', view: 'eu' },
    ]));
    await panel.send('Pan the map to Europe');
    await Promise.resolve();

    const undoBtn = root.querySelector<HTMLButtonElement>('.chat-action-undo-btn')!;
    undoBtn.click();
    await vi.waitFor(() => expect(undoSpy).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(undoBtn.disabled).toBe(false));
    expect(undoBtn.textContent).toBe('Undo');
    expect(undoBtn.title).toMatch(/switch back to the tab/i);

    undoBtn.click();
    await vi.waitFor(() => expect(root.querySelector('.chat-action-chip--undone')).not.toBeNull());

    panel.destroy();
  });

  it('places action chips and Undo after the reply body so scrolling to bottom keeps them visible', async () => {
    const panel = new ChatAnalystPanel();
    const root = panel.getElement();
    document.body.append(root);

    const messagesEl = root.querySelector<HTMLElement>('.chat-analyst-messages')!;
    Object.defineProperty(messagesEl, 'scrollHeight', { value: 960, configurable: true });

    panel.setDashboardActionHandler((action: { type: string }) => ({
      ok: true,
      status: 'applied' as const,
      actionType: action.type as 'open_panel',
      label: 'Open CII',
      message: 'Opened CII.',
      targets: [{ target: 'cii', status: 'applied' as const }],
      undo: async () => 'undone' as const,
    }));

    const longReply = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1} with live geopolitical analysis.`).join('\n\n');
    vi.mocked(premiumFetch).mockResolvedValue(streamResponse(longReply, [
      { type: 'open_panel', label: 'Open CII', panelId: 'cii' },
    ]));

    await panel.send('open the CII panel');
    await vi.waitFor(() => {
      expect(root.querySelector('.chat-action-undo-btn')).not.toBeNull();
    });

    const bubble = root.querySelector('.chat-msg-assistant')!;
    const body = bubble.querySelector('.chat-msg-body')!;
    const chipRow = bubble.querySelector('.chat-action-chip-row')!;
    const undoBtn = bubble.querySelector('.chat-action-undo-btn')!;

    expect(Boolean(body.compareDocumentPosition(chipRow) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(body.compareDocumentPosition(undoBtn) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(messagesEl.scrollTop).toBe(960);

    panel.destroy();
  });

  it('keeps real action chips in an owned footer outside sanitized reply markup even if the reply contains a spoofed .chat-action-chips div', async () => {
    const panel = new ChatAnalystPanel();
    const root = panel.getElement();
    document.body.append(root);

    // Hold the action until the sanitized reply (with its spoofed footer) is in
    // the DOM, so the real chip is inserted while the look-alike exists.
    panel.setDashboardActionHandler(async (action: { type: string }) => {
      await vi.waitFor(() => {
        expect(root.querySelector('.chat-msg-body .chat-action-chips')?.textContent).toBe('spoofed');
      });
      return {
        ok: true,
        status: 'applied' as const,
        actionType: action.type as 'open_panel',
        label: 'Open CII',
        message: 'Opened CII.',
        targets: [{ target: 'cii', status: 'applied' as const }],
        undo: async () => 'undone' as const,
      };
    });

    const spoofedReply = 'Analysis.\n\n<div class="chat-action-chips">spoofed</div>\n\nClosing line.';
    vi.mocked(premiumFetch).mockResolvedValue(streamResponse(spoofedReply, [
      { type: 'open_panel', label: 'Open CII', panelId: 'cii' },
    ]));

    await panel.send('open the CII panel');
    await vi.waitFor(() => {
      expect(root.querySelector('.chat-action-undo-btn')).not.toBeNull();
    });

    const bubble = root.querySelector('.chat-msg-assistant')!;
    const body = bubble.querySelector('.chat-msg-body')!;
    const undoBtn = bubble.querySelector('.chat-action-undo-btn')!;
    const chipRow = bubble.querySelector('.chat-action-chip-row')!;

    expect(body.contains(chipRow)).toBe(false);
    expect(body.contains(undoBtn)).toBe(false);
    expect(chipRow.parentElement?.parentElement).toBe(bubble);
    expect(Boolean(body.compareDocumentPosition(chipRow) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    const spoof = body.querySelector('.chat-action-chips')!;
    expect(spoof.textContent).toBe('spoofed');
    expect(spoof.children.length).toBe(0);

    panel.destroy();
  });

  it('keeps an earlier reply confirm chip in view without jumping to the newest reply', async () => {
    const panel = new ChatAnalystPanel();
    const root = panel.getElement();
    document.body.append(root);

    const messagesEl = root.querySelector<HTMLElement>('.chat-analyst-messages')!;
    Object.defineProperty(messagesEl, 'scrollHeight', { value: 1200, configurable: true });

    panel.setDashboardActionHandler((action: { type: string }) => ({
      ok: true,
      status: 'applied' as const,
      actionType: action.type as 'enable_panel',
      label: 'Enable Forecasts',
      message: 'Enabled Forecasts.',
      targets: [{ target: 'forecast', status: 'applied' as const }],
      undo: async () => 'undone' as const,
    }));

    vi.mocked(premiumFetch).mockResolvedValueOnce(streamResponse('First reply with confirm action.', [
      { type: 'enable_panel', label: 'Enable Forecasts', panelId: 'forecast', openAfter: true },
    ]));
    await panel.send('Add Forecasts panel');

    vi.mocked(premiumFetch).mockResolvedValueOnce(streamResponse('Second newer reply.'));
    await panel.send('Summarize Europe');
    // Let the second reply's deferred markdown finalize finish before the user scrolls up.
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Simulate user scrolling up to the earlier confirm chip whose row extends slightly below the viewport.
    messagesEl.scrollTop = 180;
    const confirmBtn = root.querySelector<HTMLButtonElement>('.chat-action-chip--confirm')!;
    const earlierRow = confirmBtn.closest<HTMLElement>('.chat-action-chip-row')!;
    const rowScrollSpy = vi.fn();
    earlierRow.scrollIntoView = rowScrollSpy;
    vi.spyOn(messagesEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 360, 260));
    vi.spyOn(earlierRow, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 340, 320, 44));

    confirmBtn.click();
    await vi.waitFor(() => {
      expect(earlierRow.querySelector('.chat-action-undo-btn')).not.toBeNull();
    });

    // Adjusts only messagesEl.scrollTop (+24px to expose bottom 384 inside container bottom 360), never outer ancestors or bottom 1200.
    expect(messagesEl.scrollTop).toBe(204);
    expect(rowScrollSpy).not.toHaveBeenCalled();

    panel.destroy();
  });

  it('renders an interactive example preview for anonymous and free-tier users while preserving gate CTA and analytics', () => {
    const clickSpy = vi.spyOn(analytics, 'trackPanelGateClick');
    const onSignIn = vi.fn();
    const onUpgrade = vi.fn();

    const panel = new ChatAnalystPanel();
    const root = panel.getElement();
    document.body.append(root);

    panel.showGatedCta(PanelGateReason.ANONYMOUS, onSignIn);

    const lockedState = root.querySelector<HTMLElement>('.panel-locked-state.chat-analyst-locked');
    expect(lockedState).not.toBeNull();
    expect(root.querySelector('.chat-locked-headline')?.textContent).toMatch(/ask live questions/i);
    expect(root.querySelector('.chat-locked-badge')?.textContent).toMatch(/example output/i);
    expect(root.querySelectorAll('.chat-locked-caps li')).toHaveLength(3);

    const tabs = Array.from(root.querySelectorAll<HTMLButtonElement>('.chat-locked-tab'));
    // Every sample is laid out and one is shown, so the window keeps one height across tabs.
    const cards = Array.from(root.querySelectorAll<HTMLElement>('.chat-locked-card'));
    const shownCards = () => cards.filter((card) => !card.classList.contains('chat-locked-card--inactive'));
    const textsOf = (selector: string) => Array.from(shownCards()[0]!.querySelectorAll(selector), (el) => el.textContent);
    expect(tabs).toHaveLength(3);
    expect(cards).toHaveLength(3);
    expect(shownCards()).toEqual([cards[0]]);
    cards.forEach((card, index) => {
      expect(card.id).toMatch(/^wm-analyst-preview-panel-\d+-\w+$/);
      expect(card.getAttribute('role')).toBe('tabpanel');
      expect(card.tabIndex).toBe(0);
      expect(tabs[index]?.getAttribute('aria-controls')).toBe(card.id);
      expect(card.getAttribute('aria-labelledby')).toBe(tabs[index]?.id);
    });
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    const [firstQuestion] = textsOf('.chat-locked-question');

    // The first sample is an analysis: report headers and source chips, no action chips.
    expect(textsOf('.chat-locked-section-label')).toEqual(['SITUATION', 'ANALYSIS', 'WATCH']);
    expect(textsOf('.chat-locked-source').length).toBeGreaterThan(0);
    expect(textsOf('.chat-locked-actions')).toEqual([]);
    expect(textsOf('.chat-locked-note')).toEqual([]);

    // The gate keeps its translated description.
    expect(root.querySelector('.panel-locked-desc')?.textContent).toBe(t('premium.signInToUnlock'));

    // The samples scroll in their own region and the gate sits outside it, so
    // nothing scrolls beneath the button in a short panel.
    const [previewBody, gateFooter] = Array.from(lockedState!.children);
    expect(lockedState!.children).toHaveLength(2);
    expect(previewBody?.className).toBe('chat-locked-body');
    expect(gateFooter?.className).toBe('chat-locked-footer');
    expect(previewBody?.contains(root.querySelector('.chat-locked-headline'))).toBe(true);
    expect(previewBody?.contains(root.querySelector('.chat-locked-cards'))).toBe(true);
    expect(previewBody?.contains(root.querySelector('.chat-locked-caps'))).toBe(true);
    expect(gateFooter?.contains(root.querySelector('.panel-locked-desc'))).toBe(true);
    expect(gateFooter?.contains(root.querySelector('.panel-locked-cta'))).toBe(true);

    // Switching tabs shows the other sample and updates aria-selected.
    tabs[1]!.click();
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('false');
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
    expect(shownCards()).toEqual([cards[1]]);
    expect(textsOf('.chat-locked-question')[0]).not.toBe(firstQuestion);

    // Repeat showGatedCta with the same reason must not reset the selected preview tab.
    panel.showGatedCta(PanelGateReason.ANONYMOUS, onSignIn);
    expect(root.querySelectorAll<HTMLButtonElement>('.chat-locked-tab')[1]?.getAttribute('aria-selected')).toBe('true');

    // Keyboard ArrowRight advances to the third sample tab.
    tabs[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(tabs[2]?.getAttribute('aria-selected')).toBe('true');

    // Home and End jump to the first and last sample.
    tabs[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tabs[0]);
    tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(tabs[2]?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tabs[2]);

    // The third sample is a dashboard command: action chips, no report headers, no source chips.
    expect(textsOf('.chat-locked-action-pill')).toEqual([
      '\u2197 Focus map on Ukraine',
      '\u2197 Show the Conflict Zones layer',
    ]);
    expect(shownCards()).toEqual([cards[2]]);
    expect(textsOf('.chat-locked-note')).toEqual([
      'Map and panel changes apply at once and can be undone. Layer changes wait for one click.',
    ]);
    expect(textsOf('.chat-locked-section-label')).toEqual([]);
    expect(textsOf('.chat-locked-sources')).toEqual([]);

    // Original CTA button keeps its analytics + action wiring.
    const signInBtn = root.querySelector<HTMLButtonElement>('.panel-locked-cta')!;
    expect(signInBtn.dataset.dashboardInteraction).toBe('signin');
    signInBtn.click();
    expect(onSignIn).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledWith('chat-analyst', PanelGateReason.ANONYMOUS);

    // Transitioning ANONYMOUS -> FREE_TIER updates the CTA and keeps the preview.
    panel.showGatedCta(PanelGateReason.FREE_TIER, onUpgrade);
    const upgradeBtn = root.querySelector<HTMLButtonElement>('.panel-locked-cta')!;
    expect(root.querySelector('.panel-locked-state.chat-analyst-locked')).not.toBeNull();
    expect(upgradeBtn.dataset.dashboardInteraction).toBe('upgrade');
    expect(root.querySelector('.panel-locked-desc')?.textContent).toBe(t('premium.upgradeDesc'));
    upgradeBtn.click();
    expect(onUpgrade).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledWith('chat-analyst', PanelGateReason.FREE_TIER);

    // Unlocking removes the preview and restores the real chat composer.
    panel.unlockPanel();
    expect(root.querySelector('.chat-analyst-locked')).toBeNull();
    expect(root.querySelector('.chat-analyst-input')).not.toBeNull();

    clickSpy.mockRestore();
    panel.destroy();
  });

  it('keeps billing-recovery gates uncluttered without acquisition preview chrome', () => {
    const panel = new ChatAnalystPanel();
    const root = panel.getElement();
    document.body.append(root);

    for (const reason of [
      PanelGateReason.PAYMENT_ON_HOLD,
      PanelGateReason.RENEWAL_PENDING,
      PanelGateReason.RENEWAL_FAILED,
      PanelGateReason.LAPSED,
    ]) {
      panel.showGatedCta(reason, () => {});
      expect(root.querySelector('.panel-locked-state')).not.toBeNull();
      expect(root.querySelector('.chat-analyst-locked')).toBeNull();
      expect(root.querySelector('.chat-locked-card')).toBeNull();
    }

    panel.destroy();
  });
});
