import { afterEach, expect, it, vi } from 'vitest';

const hydrated = vi.hoisted(() => ({
  value: undefined as unknown,
  handler: null as ((key: string, signal?: AbortSignal) => Promise<unknown>) | null,
}));
vi.mock('@/components/Panel', () => ({ Panel: class {
  protected abortController = new AbortController();
  content = document.body.appendChild(document.createElement('div'));
  element = this.content;
  protected get signal(): AbortSignal { return this.abortController.signal; }
  showError(message: string) { this.content.textContent = `error:${message}`; }
  setSafeContent(value: unknown) { this.content.innerHTML = String(value); }
  destroy() {
    this.abortController.abort();
    this.element.remove();
  }
} }));
vi.mock('@/services/i18n', () => ({ t: (key: string) => key }));
vi.mock('@/services/bootstrap', () => ({
  getHydratedData: () => hydrated.value,
  ensureHydrated: (key: string, signal?: AbortSignal) => (
    hydrated.handler ? hydrated.handler(key, signal) : Promise.resolve(hydrated.value)
  ),
}));
import { AAIISentimentPanel } from '@/components/AAIISentimentPanel';

afterEach(() => {
  hydrated.value = undefined;
  hydrated.handler = null;
  document.body.innerHTML = '';
});

it('shows the survey date without the internal acquisition tag', async () => {
  const latest = { date: '2026-11-19', bullish: 33.3, bearish: 42.2, neutral: 24.4, spread: -8.9 };
  hydrated.value = {
    seededAt: '2026-11-20T00:00:00.000Z', fallback: false, source: 'html', latest, previous: null, avg8w: null,
    historicalAvg: { bullish: 37.5, bearish: 31, neutral: 31.5 },
    extremes: { spreadBelow20: 0, bullishAbove50: 0, bearishAbove50: 0 }, weeks: [latest],
  };
  await new AAIISentimentPanel().fetchData();
  const text = document.body.textContent ?? '';
  expect(text).toContain('Survey: 2026-11-19');
  expect(text).not.toContain('(html)');
  expect(text).not.toContain('8-Week Moving Average');
});

it('aborts ensureHydrated and skips showError when destroyed mid-fetch', async () => {
  let resolveHydrated!: (value: unknown) => void;
  let capturedSignal: AbortSignal | undefined;
  hydrated.handler = (_key, signal) => {
    capturedSignal = signal;
    return new Promise((resolve) => { resolveHydrated = resolve; });
  };
  const panel = new AAIISentimentPanel();
  const showErrorSpy = vi.spyOn(panel, 'showError');
  const pending = panel.fetchData();
  expect(capturedSignal?.aborted).toBe(false);
  panel.destroy();
  expect(capturedSignal?.aborted).toBe(true);
  resolveHydrated(undefined);
  await expect(pending).resolves.toBe(false);
  expect(showErrorSpy).not.toHaveBeenCalled();
});
