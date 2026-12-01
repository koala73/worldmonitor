import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { initTestI18n } from './helpers/i18n.mts';

vi.mock('@/services/premium-fetch', () => ({ premiumFetch: vi.fn() }));
import { premiumFetch } from '@/services/premium-fetch';
import { ChatAnalystPanel } from '@/components/ChatAnalystPanel';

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
});
