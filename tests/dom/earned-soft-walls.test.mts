import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mountSignupLifecycleOverlay,
  SIGNUP_LIFECYCLE_OVERLAY_ID,
  type SignupLifecycleOverlayDeps,
} from '@/components/SignupLifecycleOverlay';
import {
  isWorkspaceSavePillPresent,
  mountWorkspaceSavePill,
  WORKSPACE_SAVE_PILL_ID,
} from '@/components/WorkspaceSavePill';
import {
  consumeSoftWallAttribution,
  isSoftWallOnCooldown,
} from '@/services/soft-wall';

function makeOverlayDeps(
  overrides: Partial<SignupLifecycleOverlayDeps> = {},
): SignupLifecycleOverlayDeps {
  return {
    startTrial: vi.fn(async () => ({
      ok: true as const,
      startedAt: Date.parse('2026-12-10T12:00:00Z'),
      endsAt: Date.parse('2026-12-17T12:00:00Z'),
      pausedRealtimeAlerts: false,
    })),
    followCountry: vi.fn(async () => ({ ok: true as const })),
    markAction: vi.fn(async () => true),
    openNotificationsSettings: vi.fn(),
    ...overrides,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe('Earned soft-walls & pre-selected Day-0 digest trial (#12148)', () => {
  afterEach(() => {
    document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)?.remove();
    document.getElementById(WORKSPACE_SAVE_PILL_ID)?.remove();
    localStorage.clear();
    sessionStorage.clear();
    delete (window as { umami?: unknown }).umami;
    vi.restoreAllMocks();
  });

  it('pre-selects the most recently viewed country in SignupLifecycleOverlay and follows it on 1-click trial start', async () => {
    const deps = makeOverlayDeps();
    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      emailVerified: true,
      recentCountryCode: 'JP',
      deps,
    });

    const el = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    const startBtn = el.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(startBtn.getAttribute('data-lifecycle-selected-country')).toBe('JP');
    expect(startBtn.textContent).toBe(
      'Start 7-day Pro Daily Brief for Japan (Free, auto-stops, no card)',
    );

    const jpChip = el.querySelector<HTMLButtonElement>('[data-lifecycle-country="JP"]')!;
    expect(jpChip).not.toBeNull();
    expect(jpChip.getAttribute('aria-pressed')).toBe('true');

    startBtn.click();
    await flush();

    expect(deps.followCountry).toHaveBeenCalledWith('JP');
    expect(deps.startTrial).toHaveBeenCalledWith('d0');
    const followOrder = (deps.followCountry as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    const trialOrder = (deps.startTrial as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    expect(followOrder).toBeLessThan(trialOrder);
    expect(deps.markAction).toHaveBeenCalledWith('trial_started');
    handle.close();
  });

  it('falls back to the top featured hotspot when no recent country was viewed and updates CTA on chip click', async () => {
    const deps = makeOverlayDeps();
    const handle = mountSignupLifecycleOverlay({
      mode: 'd0',
      emailVerified: true,
      recentCountryCode: null,
      deps,
    });

    const el = document.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)!;
    const startBtn = el.querySelector<HTMLButtonElement>('[data-lifecycle-start-trial]')!;
    expect(startBtn.getAttribute('data-lifecycle-selected-country')).toBe('US');
    expect(startBtn.textContent).toBe(
      'Start 7-day Pro Daily Brief for United States (Free, auto-stops, no card)',
    );

    const uaChip = el.querySelector<HTMLButtonElement>('[data-lifecycle-country="UA"]')!;
    uaChip.click();
    await flush();

    expect(startBtn.getAttribute('data-lifecycle-selected-country')).toBe('UA');
    expect(startBtn.textContent).toBe(
      'Start 7-day Pro Daily Brief for Ukraine (Free, auto-stops, no card)',
    );
    expect(deps.followCountry).toHaveBeenCalledWith('UA');
    handle.close();
  });

  it('mounts WorkspaceSavePill, emits Umami telemetry, records attribution on CTA, and enforces cooldown on dismiss', () => {
    const events: Array<{ event: string; data?: Record<string, unknown> }> = [];
    (window as { umami?: { track: (e: string, d?: Record<string, unknown>) => void } }).umami = {
      track: (event, data) => events.push({ event, data }),
    };

    const openSignUp = vi.fn();
    mountWorkspaceSavePill({ openSignUp });

    expect(isWorkspaceSavePillPresent()).toBe(true);
    const pill = document.getElementById(WORKSPACE_SAVE_PILL_ID)!;
    expect(pill.textContent).toContain('Save this workspace across devices — Free account');
    expect(events).toEqual([{ event: 'soft-wall-shown', data: { trigger: 'workspace-save' } }]);

    pill.querySelector<HTMLButtonElement>('[data-soft-wall-action="cta"]')!.click();
    expect(openSignUp).toHaveBeenCalledTimes(1);
    expect(isWorkspaceSavePillPresent()).toBe(false);
    expect(consumeSoftWallAttribution()).toBe('workspace-save');
    expect(events).toContainEqual({ event: 'soft-wall-cta', data: { trigger: 'workspace-save' } });

    localStorage.clear();
    const onDismiss = vi.fn();
    mountWorkspaceSavePill({ openSignUp, onDismiss });
    document
      .getElementById(WORKSPACE_SAVE_PILL_ID)!
      .querySelector<HTMLButtonElement>('[data-soft-wall-action="dismiss"]')!
      .click();

    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(isWorkspaceSavePillPresent()).toBe(false);
    expect(isSoftWallOnCooldown('workspace-save')).toBe(true);
    expect(events).toContainEqual({
      event: 'soft-wall-dismissed',
      data: { trigger: 'workspace-save' },
    });
  });
});
