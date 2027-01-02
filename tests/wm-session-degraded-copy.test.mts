import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  WM_SESSION_DEGRADED_FALLBACK_COPY,
  describeWmSessionDegradation,
} from '../src/services/wm-session-copy.ts';

const ALL_REASONS = ['mint_failed', 'retry_401', 'cookie_not_persisted'] as const;

describe('describeWmSessionDegradation', () => {
  it('returns distinct non-empty messages for each degradation reason', () => {
    const messages = ALL_REASONS.map(describeWmSessionDegradation);
    for (const message of messages) {
      assert.equal(typeof message, 'string');
      assert.ok(message.trim().length > 0);
    }
    assert.equal(new Set(messages).size, messages.length);
  });

  it('aligns cookie_not_persisted with the legacy no-detail fallback constant', () => {
    assert.equal(
      describeWmSessionDegradation('cookie_not_persisted'),
      WM_SESSION_DEGRADED_FALLBACK_COPY,
    );
  });
});
