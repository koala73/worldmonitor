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

  it('defaults D0 to Beats on a new signup with nothing preselected, follows a beat from its chip, and switches to Countries', async () => {
    const followCountry = vi.fn().mockResolvedValue({ ok: true });
    const followBeat = vi.fn().mockResolvedValue({ ok: true, beats: ['shipping'], count: 1 });
    const markAction = vi.fn().mockResolvedValue(true);
    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      deps: { followCountry, followBeat, markAction },
    });
    const followBtn = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-follow]')!;
    expect(followBtn.hidden).toBe(true);
    expect(handle.element.querySelector('[aria-pressed="true"]')).toBeNull();
    // Opening focus is on the text, so Enter does not dismiss the screen.
    expect(document.activeElement).toBe(handle.element.querySelector('.wm-lifecycle-subtitle'));

    const shippingChip = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-beat="shipping"]')!;
    shippingChip.click();
    await vi.waitFor(() => expect(shippingChip.textContent).toBe('✓ Shipping & Chokepoints'));
    expect(followBeat).toHaveBeenCalledExactlyOnceWith('shipping');
    expect(followBtn.hidden).toBe(true);
    expect(markAction).toHaveBeenCalledExactlyOnceWith('beat_followed');
    expect(followCountry).not.toHaveBeenCalled();

    handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-focus-tab="countries"]')!.click();
    expect(handle.element.querySelector<HTMLElement>('[data-lifecycle-pane="countries"]')?.hidden).toBe(false);
    expect(handle.element.querySelector<HTMLElement>('[data-lifecycle-pane="beats"]')?.hidden).toBe(true);
    handle.close();
  });

  it('offers to follow the recent beat in one click', async () => {
    const followCountry = vi.fn();
    const followBeat = vi.fn().mockImplementation(async (id: string) => ({ ok: true, beats: [id], count: 1 }));
    const markAction = vi.fn().mockResolvedValue(true);
    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      recentBeatId: 'shipping',
      deps: { followCountry, followBeat, markAction },
    });
    const followBtn = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-follow]')!;
    expect(followBtn.textContent).toBe('Follow Shipping');
    expect(followBtn.getAttribute('data-umami-event')).toBe('lifecycle-d0-follow-beat');
    expect(handle.element.querySelector('[data-lifecycle-beat="shipping"]')?.getAttribute('aria-pressed')).toBe('true');
    followBtn.click();
    await vi.waitFor(() => expect(markAction).toHaveBeenCalledExactlyOnceWith('beat_followed'));
    expect(followBeat).toHaveBeenCalledExactlyOnceWith('shipping');
    expect(followCountry).not.toHaveBeenCalled();
    handle.close();
  });

  it('does not offer a beat the account already follows', () => {
    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      recentBeatId: 'shipping',
      followedBeatIds: ['shipping'],
      deps: { followCountry: vi.fn(), followBeat: vi.fn() },
    });
    expect(handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-follow]')!.hidden).toBe(true);
    expect(handle.element.querySelector('[data-lifecycle-beat="shipping"]')!.textContent).toBe('✓ Shipping & Chokepoints');
    handle.close();
  });

  it('wires the Beats/Countries tabs to their panels and moves between them with arrow keys', () => {
    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      deps: { followCountry: vi.fn(), followBeat: vi.fn() },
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

  it('defaults D0 to Countries when arriving from a Country Brief, and reports the free beat cap', async () => {
    const followBeat = vi.fn().mockResolvedValue({ ok: false, reason: 'FREE_CAP', currentCount: 1, limit: 1 });
    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      recentCountryCode: 'IR',
      deps: { followCountry: vi.fn(), followBeat },
    });
    const followBtn = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-follow]')!;
    expect(followBtn.textContent).toBe('Follow Iran');
    expect(handle.element.querySelector<HTMLElement>('[data-lifecycle-pane="countries"]')?.hidden).toBe(false);

    // A beat refused by the cap is not left selected, so the button offers no retry that cannot work.
    handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-focus-tab="beats"]')!.click();
    expect(followBtn.hidden).toBe(true);
    const cyber = handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-beat="cyber"]')!;
    cyber.click();
    await vi.waitFor(() => expect(handle.element.textContent).toContain('Free accounts can follow 1 beat'));
    expect(cyber.getAttribute('aria-pressed')).toBe('false');
    expect(followBtn.hidden).toBe(true);

    handle.element.querySelector<HTMLButtonElement>('[data-lifecycle-focus-tab="countries"]')!.click();
    expect(followBtn.hidden).toBe(false);
    expect(followBtn.textContent).toBe('Follow Iran');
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
