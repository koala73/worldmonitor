import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { initTestI18n } from './helpers/i18n.mts';

vi.mock('@/services/premium-fetch', () => ({ premiumFetch: vi.fn() }));
import { premiumFetch } from '@/services/premium-fetch';
import { ChatAnalystPanel } from '@/components/ChatAnalystPanel';

function streamResponse(text: string): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ delta: text, done: true })}\n`));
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

  it('tucks domain focus and dashboard control behind the Options toggle with active summary and Escape collapse', async () => {
    const panel = new ChatAnalystPanel();
    const root = panel.getElement();
    document.body.append(root);

    const toggleBtn = root.querySelector<HTMLButtonElement>('.chat-options-toggle')!;
    const drawer = root.querySelector<HTMLElement>('.chat-analyst-options')!;
    const summary = root.querySelector<HTMLElement>('.chat-options-summary')!;
    const pauseBtn = root.querySelector<HTMLButtonElement>('.chat-control-pause')!;

    expect(drawer.hidden).toBe(true);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(summary.hidden).toBe(true);
    expect(pauseBtn.hidden).toBe(true);
    expect(drawer.querySelector('.chat-analyst-chips')).not.toBeNull();
    expect(drawer.querySelector('.chat-analyst-control-bar')).not.toBeNull();

    // Open options drawer.
    toggleBtn.click();
    expect(drawer.hidden).toBe(false);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');

    // Change domain focus and enable dashboard control -> active summary reflects both.
    drawer.querySelector<HTMLButtonElement>('[data-domain="market"]')!.click();
    const checkbox = drawer.querySelector<HTMLInputElement>('.chat-control-toggle')!;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change', { bubbles: true }));

    expect(pauseBtn.hidden).toBe(false);
    expect(summary.hidden).toBe(false);
    expect(summary.textContent).toBe('Market \u00B7 Control on');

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
});
