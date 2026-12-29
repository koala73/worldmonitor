import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/Panel', () => ({
  Panel: class {
    content = document.body.appendChild(document.createElement('div'));
    element = this.content;
    count = 0;
    newBadge = 0;
    showLoading(msg: string) { this.content.textContent = msg; }
    setCount(n: number) { this.count = n; }
    setNewBadge(n: number) { this.newBadge = n; }
    clearNewBadge() { this.newBadge = 0; }
    setSafeContent(value: unknown) { this.content.innerHTML = String(value); }
    show() { /* no-op */ }
    hide() { /* no-op */ }
    destroy() { this.element.remove(); }
  },
}));

vi.mock('@/services/i18n', () => ({
  getLocale: () => 'en-US',
  t: (key: string, params?: Record<string, string>) => {
    if (!params) return key;
    return `${key}:${JSON.stringify(params)}`;
  },
}));

import { UkraineSirensPanel } from '@/components/UkraineSirensPanel';

afterEach(() => {
  document.body.innerHTML = '';
});

describe('UkraineSirensPanel', () => {
  it('shows unavailable (never all-clear) when feed is stale or frozen', () => {
    const panel = new UkraineSirensPanel();

    panel.setData({
      available: false,
      unavailableReason: 'upstream_frozen',
      alerts: [],
      source: 'Vadym Klymenko API',
      feedTimestampMs: Date.now() - 30_000,
      fetchedAtMs: Date.now(),
      totalMonitoredOblasts: 24,
    });

    expect(document.body.querySelector('.oref-unavailable')).not.toBeNull();
    expect(document.body.querySelector('.oref-ok')).toBeNull();
    expect(document.body.textContent).toContain('components.ukraineSirens.unavailable');
    expect(document.body.textContent).toContain('components.ukraineSirens.reasonFrozen');
    panel.destroy();
  });

  it('shows active oblasts and marks held alerts as clearing', () => {
    const panel = new UkraineSirensPanel();
    const now = Date.now();

    panel.setData({
      available: true,
      unavailableReason: '',
      alerts: [
        { id: 'UA-12', name: 'Dnipropetrovsk oblast', nameUk: 'Дніпропетровська область', changedAtMs: now - 5 * 60_000, held: false },
        { id: 'UA-30', name: 'Kyiv', nameUk: 'м. Київ', changedAtMs: now - 10 * 60_000, held: true },
      ],
      source: 'Vadym Klymenko API',
      feedTimestampMs: now - 10_000,
      fetchedAtMs: now,
      totalMonitoredOblasts: 24,
    });

    expect(document.body.querySelector('.oref-danger')).not.toBeNull();
    expect(document.body.textContent).toContain('Dnipropetrovsk oblast');
    expect(document.body.textContent).toContain('Kyiv');
    expect(document.body.querySelector('.ukraine-held-badge')?.textContent).toBe('components.ukraineSirens.clearing');
    panel.destroy();
  });

  it('shows all-clear only when feed is available with 0 active alerts', () => {
    const panel = new UkraineSirensPanel();
    const now = Date.now();

    panel.setData({
      available: true,
      unavailableReason: '',
      alerts: [],
      source: 'Vadym Klymenko API',
      feedTimestampMs: now - 5_000,
      fetchedAtMs: now,
      totalMonitoredOblasts: 24,
    });

    expect(document.body.querySelector('.oref-ok')).not.toBeNull();
    expect(document.body.querySelector('.oref-unavailable')).toBeNull();
    panel.destroy();
  });

  it('invokes lifecycle handlers on fetchData, hide, show, and destroy', async () => {
    const panel = new UkraineSirensPanel();
    const onFetch = vi.fn().mockResolvedValue(undefined);
    const onHide = vi.fn();
    const onShow = vi.fn();
    const onDestroy = vi.fn();
    panel.setLifecycleHandlers({ onFetch, onHide, onShow, onDestroy });

    await panel.fetchData();
    expect(onFetch).toHaveBeenCalledTimes(1);

    panel.hide();
    expect(onHide).toHaveBeenCalledTimes(1);

    panel.show();
    expect(onShow).toHaveBeenCalledTimes(1);

    panel.destroy();
    expect(onDestroy).toHaveBeenCalledTimes(1);
  });
});
