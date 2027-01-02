import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  WM_SESSION_DEGRADED_FALLBACK_COPY,
  describeWmSessionDegradation,
} from '../src/services/wm-session-copy.ts';

const ALL_REASONS = ['mint_failed', 'retry_401', 'cookie_not_persisted'] as const;

describe('describeWmSessionDegradation', () => {
  it('returns distinct non-empty messages and directs users to cookie settings only for cookie_not_persisted', () => {
    const messages = ALL_REASONS.map((reason) => {
      const message = describeWmSessionDegradation(reason);
      assert.equal(typeof message, 'string');
      assert.ok(message.trim().length > 0);
      assert.equal(
        /cookie/i.test(message),
        reason === 'cookie_not_persisted',
        `cookie advice must appear only for cookie_not_persisted, got "${message}" for ${reason}`,
      );
      return message;
    });
    assert.equal(new Set(messages).size, messages.length);
  });

  it('aligns cookie_not_persisted with the legacy no-detail fallback constant', () => {
    assert.equal(
      describeWmSessionDegradation('cookie_not_persisted'),
      WM_SESSION_DEGRADED_FALLBACK_COPY,
    );
  });
});
