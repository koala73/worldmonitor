import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDigestTrialIntent, type EmailDigestTrialSource } from '../src/services/signup-lifecycle.ts';

describe('createDigestTrialIntent Day-2+ S1 vs legacy S0 attribution', () => {
  it('preserves utm_content=s1 across capture, storage reload, and restore', () => {
    const backing = new Map<string, string>();
    const storage = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, v); },
      removeItem: (k: string) => { backing.delete(k); },
    };

    const opened: Array<{ userId: string; source?: EmailDigestTrialSource }> = [];
    let authUserId: string | null = null;
    const now = 1_797_200_000_000;

    const intent = createDigestTrialIntent({
      getAuth: () => ({ isPending: false, userId: authUserId }),
      openSignIn: () => {},
      openTrialConfirm: (userId, source) => { opened.push({ userId, source }); },
      now: () => now,
      storage,
    });

    let replacedUrl = '';
    const captured = intent.capture(
      { href: 'https://www.worldmonitor.app/dashboard?action=start-digest-trial&utm_source=email&utm_content=s1' },
      (next) => { replacedUrl = next; },
    );
    assert.equal(captured, true);
    assert.equal(intent.canResumeAfterReload(), true);
    assert.equal(replacedUrl.includes('action=start-digest-trial'), false);
    assert.equal(intent.resume(), 'sign-in');

    // Simulate page reload after sign-in using the same sessionStorage
    authUserId = 'user_day2_s1';
    const reloadedIntent = createDigestTrialIntent({
      getAuth: () => ({ isPending: false, userId: authUserId }),
      openSignIn: () => {},
      openTrialConfirm: (userId, source) => { opened.push({ userId, source }); },
      now: () => now + 5_000,
      storage,
    });

    assert.equal(reloadedIntent.resume(), 'opened');
    assert.deepEqual(opened, [{ userId: 'user_day2_s1', source: 's1' }]);

    // Restore after failed chunk load preserves s1 source
    assert.equal(reloadedIntent.restore(), true);
    assert.equal(reloadedIntent.resume(), 'opened');
    assert.deepEqual(opened.at(-1), { userId: 'user_day2_s1', source: 's1' });
  });

  it('defaults legacy s0 email links without utm_content=s1 to source s0', () => {
    const opened: Array<{ userId: string; source?: EmailDigestTrialSource }> = [];
    const intent = createDigestTrialIntent({
      getAuth: () => ({ isPending: false, userId: 'user_legacy_s0' }),
      openSignIn: () => {},
      openTrialConfirm: (userId, source) => { opened.push({ userId, source }); },
      storage: null,
    });

    assert.equal(
      intent.capture(
        { href: 'https://www.worldmonitor.app/dashboard?action=start-digest-trial&utm_content=s0' },
        () => {},
      ),
      true,
    );
    assert.equal(intent.canResumeAfterReload(), false);
    assert.equal(intent.resume(), 'opened');
    assert.deepEqual(opened, [{ userId: 'user_legacy_s0', source: undefined }]);
  });
});
