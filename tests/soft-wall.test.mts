import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SOFT_WALL_COOLDOWN_MS,
  SOFT_WALL_INTENT_TTL_MS,
  capturePendingBeatFollow,
  capturePendingCountryFollow,
  claimPendingCountryFollow,
  consumePendingBeatFollow,
  consumePendingCountryFollow,
  consumeSoftWallAttribution,
  dismissFollowBarForSession,
  getBeatForPanel,
  getLastViewedBeat,
  getLastViewedCountry,
  isFollowBarDismissedForSession,
  isSoftWallOnCooldown,
  markSoftWallCooldown,
  markWorkspaceSavePromptShown,
  peekPendingBeatFollow,
  peekPendingCountryFollow,
  recordAnonymousCountryBriefOpen,
  recordAnonymousWorkspaceCustomization,
  recordBeatPanelViewed,
  recordCountryBriefViewed,
  recordSoftWallAttribution,
  type SoftWallStorage,
} from '../src/services/soft-wall.ts';
import {
  trackSoftWallCta,
  trackSoftWallDismissed,
  trackSoftWallShown,
  trackSoftWallSignup,
} from '../src/services/analytics.ts';

function createMemoryStorage(): SoftWallStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

describe('earned soft-wall state machine (#12148)', () => {
  it('records and reads the most recently viewed country', () => {
    const session = createMemoryStorage();
    assert.equal(getLastViewedCountry({ session }), null);

    recordCountryBriefViewed('ua', 'Ukraine', { session });
    assert.deepEqual(getLastViewedCountry({ session }), { code: 'UA', name: 'Ukraine' });

    recordCountryBriefViewed('jp', 'Japan', { session });
    assert.deepEqual(getLastViewedCountry({ session }), { code: 'JP', name: 'Japan' });
  });

  it('triggers the 3rd anonymous Country Brief banner once per 7 days', () => {
    const session = createMemoryStorage();
    const local = createMemoryStorage();
    let now = 1_700_000_000_000;
    const stores = { session, local, now: () => now };

    assert.deepEqual(recordAnonymousCountryBriefOpen(stores), {
      openCount: 1,
      shouldShowBanner: false,
    });
    assert.deepEqual(recordAnonymousCountryBriefOpen(stores), {
      openCount: 2,
      shouldShowBanner: false,
    });
    assert.deepEqual(recordAnonymousCountryBriefOpen(stores), {
      openCount: 3,
      shouldShowBanner: true,
    });
    assert.equal(isSoftWallOnCooldown('country-brief-3rd', stores), true);

    assert.deepEqual(recordAnonymousCountryBriefOpen(stores), {
      openCount: 4,
      shouldShowBanner: false,
    });

    now += SOFT_WALL_COOLDOWN_MS + 1;
    assert.equal(isSoftWallOnCooldown('country-brief-3rd', stores), false);
    assert.deepEqual(recordAnonymousCountryBriefOpen(stores), {
      openCount: 5,
      shouldShowBanner: true,
    });
  });

  it('captures, peeks, consumes, and expires pending country follow intents', () => {
    const session = createMemoryStorage();
    let now = 1_700_000_000_000;
    const stores = { session, now: () => now };

    assert.equal(capturePendingCountryFollow('tw', 'Taiwan', stores), true);
    assert.deepEqual(peekPendingCountryFollow(stores), {
      countryCode: 'TW',
      countryName: 'Taiwan',
      savedAt: now,
    });

    const consumed = consumePendingCountryFollow(stores);
    assert.equal(consumed?.countryCode, 'TW');
    assert.equal(consumed?.countryName, 'Taiwan');
    assert.equal(consumePendingCountryFollow(stores), null);

    capturePendingCountryFollow('pt', 'Portugal', stores);
    assert.equal(claimPendingCountryFollow('account-a', stores)?.countryCode, 'PT');
    assert.equal(claimPendingCountryFollow('account-a', stores)?.accountId, 'account-a');
    assert.equal(claimPendingCountryFollow('account-b', stores), null);
    assert.equal(peekPendingCountryFollow(stores), null);

    capturePendingCountryFollow('il', 'Israel', stores);
    now += SOFT_WALL_INTENT_TTL_MS + 1;
    assert.equal(consumePendingCountryFollow(stores), null);
  });

  it('never leaves an unbound follow intent behind when the claim stamp cannot be written', () => {
    const map = new Map<string, string>();
    let writes = 0;
    let removable = true;
    const session: SoftWallStorage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        writes += 1;
        if (writes > 1) throw new Error('QuotaExceededError');
        map.set(key, value);
      },
      removeItem: (key) => {
        if (!removable) throw new Error('SecurityError');
        map.delete(key);
      },
    };
    const stores = { session, now: () => 1_700_000_000_000 };

    capturePendingCountryFollow('pt', 'Portugal', stores);
    // The signed-in account keeps its follow in memory, but no other account can claim it.
    const claimed = claimPendingCountryFollow('account-a', stores);
    assert.equal(claimed?.countryCode, 'PT');
    assert.equal(claimed?.accountId, 'account-a');
    assert.equal(peekPendingCountryFollow(stores), null);
    assert.equal(claimPendingCountryFollow('account-b', stores), null);

    // If the unbound copy cannot be removed either, nobody gets it.
    writes = 0;
    removable = false;
    capturePendingCountryFollow('fr', 'France', stores);
    assert.equal(claimPendingCountryFollow('account-a', stores), null);
    assert.equal(claimPendingCountryFollow('account-b', stores), null);
  });

  it('triggers workspace save nudge after 2 toggles or 1 mission preset with 7-day cooldown', () => {
    const session = createMemoryStorage();
    const local = createMemoryStorage();
    let now = 1_700_000_000_000;
    const stores = { session, local, now: () => now };

    assert.equal(recordAnonymousWorkspaceCustomization('toggle', stores), false);
    assert.equal(recordAnonymousWorkspaceCustomization('toggle', stores), true);
    markWorkspaceSavePromptShown(stores);
    assert.equal(recordAnonymousWorkspaceCustomization('toggle', stores), false);
    assert.equal(recordAnonymousWorkspaceCustomization('mission-preset', stores), false);

    now += SOFT_WALL_COOLDOWN_MS + 1;
    const freshSession = createMemoryStorage();
    assert.equal(
      recordAnonymousWorkspaceCustomization('mission-preset', {
        session: freshSession,
        local,
        now: () => now,
      }),
      true,
    );
  });

  it('tracks session follow-bar dismissal and sign-up attribution', () => {
    const session = createMemoryStorage();
    const local = createMemoryStorage();
    let now = 1_700_000_000_000;
    const stores = { session, local, now: () => now };

    assert.equal(isFollowBarDismissedForSession(stores), false);
    dismissFollowBarForSession(stores);
    assert.equal(isFollowBarDismissedForSession(stores), true);

    recordSoftWallAttribution('workspace-save', stores);
    assert.equal(consumeSoftWallAttribution(stores), 'workspace-save');
    assert.equal(consumeSoftWallAttribution(stores), null);

    markSoftWallCooldown('workspace-save', stores);
    assert.equal(isSoftWallOnCooldown('workspace-save', stores), true);
    now += SOFT_WALL_COOLDOWN_MS + 1;
    assert.equal(isSoftWallOnCooldown('workspace-save', stores), false);
  });

  it('emits clean non-PII Umami events for soft-wall triggers', () => {
    const calls: Array<{ event: string; data: Record<string, unknown> | undefined }> = [];
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        umami: {
          track: (event: string, data?: Record<string, unknown>) => {
            calls.push({ event, data });
          },
        },
      },
    });

    try {
      trackSoftWallShown('country-brief-follow');
      trackSoftWallCta('country-brief-3rd');
      trackSoftWallDismissed('workspace-save');
      trackSoftWallSignup('country-brief-follow');
      trackSoftWallShown('invalid-trigger' as never);

      assert.deepEqual(calls, [
        { event: 'soft-wall-shown', data: { trigger: 'country-brief-follow' } },
        { event: 'soft-wall-cta', data: { trigger: 'country-brief-3rd' } },
        { event: 'soft-wall-dismissed', data: { trigger: 'workspace-save' } },
        { event: 'soft-wall-signup', data: { trigger: 'country-brief-follow' } },
      ]);
    } finally {
      if (previousWindow) {
        Object.defineProperty(globalThis, 'window', previousWindow);
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
    }
  });

  it('rejects invalid ISO codes and unknown attribution triggers', () => {
    const session = createMemoryStorage();
    recordCountryBriefViewed('INVALID', 'Nowhere', { session });
    assert.equal(getLastViewedCountry({ session }), null);
    assert.equal(capturePendingCountryFollow('', 'Empty', { session }), false);
    assert.equal(peekPendingCountryFollow({ session }), null);

    session.setItem(
      'wm-soft-wall-attribution-v1',
      JSON.stringify({ trigger: 'bogus-trigger', savedAt: Date.now() }),
    );
    assert.equal(consumeSoftWallAttribution({ session }), null);
  });

  it('falls back to in-memory cooldown when default localStorage.setItem throws', () => {
    const previousLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => null,
        setItem: () => {
          throw new Error('QuotaExceededError');
        },
        removeItem: () => {},
      },
    });

    try {
      markSoftWallCooldown('workspace-save');
      assert.equal(isSoftWallOnCooldown('workspace-save'), true);
    } finally {
      if (previousLocalStorage) {
        Object.defineProperty(globalThis, 'localStorage', previousLocalStorage);
      } else {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      }
    }
  });

  it('maps horizontal panels to flagship beats and ignores unknown or inherited keys', () => {
    assert.equal(getBeatForPanel('supply-chain'), 'shipping');
    assert.equal(getBeatForPanel('energy-complex'), 'energy');
    assert.equal(getBeatForPanel('commodities'), 'commodities');
    assert.equal(getBeatForPanel('military-correlation'), 'conflict');
    assert.equal(getBeatForPanel('cascade'), 'cyber');
    assert.equal(getBeatForPanel('security'), 'cyber');
    assert.equal(getBeatForPanel('economic'), 'macro');
    assert.equal(getBeatForPanel('macro-signals'), 'macro');
    assert.equal(getBeatForPanel('politics'), null);
    assert.equal(getBeatForPanel('toString'), null);
    assert.equal(getBeatForPanel('constructor'), null);
  });

  it('records last viewed beat, pending beat follow TTL, and 7-day beat-panel-follow cooldown', () => {
    const session = createMemoryStorage();
    const local = createMemoryStorage();
    let now = 5_000_000;
    const stores = { session, local, now: () => now };

    recordBeatPanelViewed('shipping', stores);
    assert.equal(getLastViewedBeat(stores), 'shipping');

    assert.equal(capturePendingBeatFollow('shipping', stores), true);
    assert.equal(peekPendingBeatFollow(stores)?.beatId, 'shipping');
    assert.equal(consumePendingBeatFollow(stores)?.beatId, 'shipping');
    assert.equal(peekPendingBeatFollow(stores), null);

    // TTL expiry
    capturePendingBeatFollow('energy', stores);
    now += SOFT_WALL_INTENT_TTL_MS + 1;
    assert.equal(peekPendingBeatFollow(stores), null);

    // 7-day cooldown
    assert.equal(isSoftWallOnCooldown('beat-panel-follow', stores), false);
    markSoftWallCooldown('beat-panel-follow', stores);
    assert.equal(isSoftWallOnCooldown('beat-panel-follow', stores), true);
    now += SOFT_WALL_COOLDOWN_MS + 1;
    assert.equal(isSoftWallOnCooldown('beat-panel-follow', stores), false);
  });
});
