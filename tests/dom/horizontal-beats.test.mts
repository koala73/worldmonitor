import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mountSignupLifecycleOverlay,
  SIGNUP_LIFECYCLE_OVERLAY_ID,
} from '@/components/SignupLifecycleOverlay';
import {
  addBeat,
  FOLLOWED_BEATS_STORAGE_KEY,
  getAnonymousFollowedBeats,
  removeBeat,
} from '@/services/followed-beats';
import { __setClerkInstanceForTests } from '@/services/clerk';

describe('Horizontal beats (D0 overlay + anonymous storage)', () => {
  afterEach(() => {
    document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)?.remove();
    localStorage.removeItem(FOLLOWED_BEATS_STORAGE_KEY);
    __setClerkInstanceForTests(null);
    vi.restoreAllMocks();
  });

  it('defaults D0 to Beats (Global) on cold signup, follows selected beat on 1-click trial start, and switches to Countries', async () => {
    const startTrial = vi.fn().mockResolvedValue({
      ok: true,
      startedAt: 1_796_860_800_000,
      endsAt: 1_797_465_600_000,
      pausedRealtimeAlerts: false,
    });
    const followCountry = vi.fn().mockResolvedValue({ ok: true });
    const followBeat = vi.fn().mockResolvedValue({ ok: true, beats: ['shipping'], count: 1 });
    const markAction = vi.fn().mockResolvedValue(true);

    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      emailVerified: true,
      deps: { startTrial, followCountry, followBeat, markAction },
    });

    const startBtn = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(startBtn.textContent).toBe('Start 7-day Pro Daily Brief (Global)');
    expect(handle.element.querySelector('[data-lifecycle-beat][aria-pressed="true"]')).toBeNull();

    // Click Shipping & Chokepoints chip
    const shippingChip = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-beat="shipping"]')!;
    shippingChip.click();
    await vi.waitFor(() => {
      expect(followBeat).toHaveBeenCalledWith('shipping');
      expect(startBtn.getAttribute('data-lifecycle-selected-beat')).toBe('shipping');
      expect(startBtn.textContent).toContain('Start 7-day Pro Daily Brief for Shipping');
    });

    expect(markAction).toHaveBeenCalledWith('beat_followed');
    expect(markAction).not.toHaveBeenCalledWith('country_followed');

    // Click primary CTA -> starts D0 trial without calling followCountry
    startBtn.click();
    await vi.waitFor(() => {
      expect(startTrial).toHaveBeenCalledWith('d0');
    });
    expect(followCountry).not.toHaveBeenCalled();

    // Switch to Countries tab -> shows country chips
    const countriesTab = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-focus-tab="countries"]')!;
    countriesTab.click();
    expect(handle.element.querySelector<HTMLElement>('[data-lifecycle-pane="countries"]')?.hidden).toBe(false);
    expect(handle.element.querySelector<HTMLElement>('[data-lifecycle-pane="beats"]')?.hidden).toBe(true);
    handle.close();
  });

  it.each(['beats', 'countries'])('starts a global trial from the %s tab without following anything', async (tab) => {
    const startTrial = vi.fn().mockResolvedValue({
      ok: true, startedAt: 1_796_860_800_000, endsAt: 1_797_465_600_000, pausedRealtimeAlerts: false,
    });
    const followCountry = vi.fn();
    const followBeat = vi.fn();
    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      emailVerified: true,
      deps: { startTrial, followCountry, followBeat },
    });
    handle.element.querySelector<HTMLButtonElement>(`[data-lifecycle-focus-tab="${tab}"]`)!.click();
    const startBtn = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(startBtn.textContent).toBe('Start 7-day Pro Daily Brief (Global)');
    startBtn.click();
    await vi.waitFor(() => expect(startTrial).toHaveBeenCalledWith('d0'));
    expect(followBeat).not.toHaveBeenCalled();
    expect(followCountry).not.toHaveBeenCalled();
    handle.close();
  });

  it('pre-selects and follows the recent beat before starting the trial', async () => {
    const order: string[] = [];
    const startTrial = vi.fn().mockImplementation(async () => {
      order.push('startTrial');
      return { ok: true, startedAt: 1_796_860_800_000, endsAt: 1_797_465_600_000, pausedRealtimeAlerts: false };
    });
    const followCountry = vi.fn().mockResolvedValue({ ok: true });
    const followBeat = vi.fn().mockImplementation(async (id: string) => {
      order.push(`followBeat:${id}`);
      return { ok: true, beats: [id], count: 1 };
    });

    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      emailVerified: true,
      recentBeatId: 'shipping',
      deps: { startTrial, followCountry, followBeat },
    });

    const startBtn = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(startBtn.textContent).toBe('Start 7-day Pro Daily Brief for Shipping');
    expect(handle.element.querySelector('[data-lifecycle-beat="shipping"]')?.getAttribute('aria-pressed')).toBe('true');
    startBtn.click();
    await vi.waitFor(() => expect(startTrial).toHaveBeenCalledWith('d0'));
    expect(order).toEqual(['followBeat:shipping', 'startTrial']);
    expect(followCountry).not.toHaveBeenCalled();
    handle.close();
  });

  it('wires the Beats/Countries tabs to their panels and moves between them with arrow keys', () => {
    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      emailVerified: true,
      deps: { startTrial: vi.fn(), followCountry: vi.fn(), followBeat: vi.fn() },
    });
    const tab = (name: string) => handle.element.querySelector<HTMLButtonElement>(`[data-lifecycle-focus-tab="${name}"]`)!;
    const pane = (name: string) => handle.element.querySelector<HTMLElement>(`[data-lifecycle-pane="${name}"]`)!;
    for (const name of ['beats', 'countries']) {
      expect(pane(name).getAttribute('role')).toBe('tabpanel');
      expect(tab(name).getAttribute('aria-controls')).toBe(pane(name).id);
      expect(pane(name).getAttribute('aria-labelledby')).toBe(tab(name).id);
    }
    expect(tab('beats').tabIndex).toBe(0);
    expect(tab('countries').tabIndex).toBe(-1);

    tab('beats').focus();
    tab('beats').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(tab('countries').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab('countries'));
    expect(pane('countries').hidden).toBe(false);
    expect(tab('countries').tabIndex).toBe(0);
    expect(tab('beats').tabIndex).toBe(-1);

    tab('countries').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(document.activeElement).toBe(tab('beats'));
    expect(pane('beats').hidden).toBe(false);
    tab('beats').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(document.activeElement).toBe(tab('countries'));
    handle.close();
  });

  it('defaults D0 to Countries when arriving from a Country Brief (recentCountryCode set) and surfaces FREE_CAP on 2nd beat', async () => {
    const startTrial = vi.fn().mockResolvedValue({
      ok: true,
      startedAt: 1_796_860_800_000,
      endsAt: 1_797_465_600_000,
      pausedRealtimeAlerts: false,
    });
    const followCountry = vi.fn().mockResolvedValue({ ok: true });
    const followBeat = vi.fn().mockResolvedValue({ ok: false, reason: 'FREE_CAP', currentCount: 1, limit: 1 });

    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      emailVerified: true,
      recentCountryCode: 'IR',
      deps: { startTrial, followCountry, followBeat },
    });

    const startBtn = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(startBtn.textContent).toContain('Iran');
    expect(handle.element.querySelector<HTMLElement>('[data-lifecycle-pane="countries"]')?.hidden).toBe(false);

    // Switch to Beats tab and click a beat that returns FREE_CAP — leave the Beats tab without a selection
    handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-focus-tab="beats"]')!.click();
    handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-beat="cyber"]')!.click();
    await vi.waitFor(() => {
      expect(handle.element.textContent).toContain('Free accounts can follow 1 global beat');
      expect(startBtn.hasAttribute('data-lifecycle-selected-beat')).toBe(false);
      expect(startBtn.textContent).toBe('Start 7-day Pro Daily Brief (Global)');
    });
    handle.close();
  });

  it('enforces 1-beat free cap in anonymous localStorage mode and allows switching after remove', async () => {
    __setClerkInstanceForTests(null);
    expect(getAnonymousFollowedBeats()).toEqual([]);

    const r1 = await addBeat('energy');
    expect(r1).toEqual({ ok: true, beats: ['energy'], count: 1 });

    const r2 = await addBeat('macro');
    expect(r2).toEqual({ ok: false, reason: 'FREE_CAP', currentCount: 1, limit: 1 });

    const r3 = await removeBeat('energy');
    expect(r3).toEqual({ ok: true, beats: [], count: 0 });

    const r4 = await addBeat('macro');
    expect(r4).toEqual({ ok: true, beats: ['macro'], count: 1 });
  });
});
