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
