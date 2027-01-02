import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildTelegramChannelTrust } from '../scripts/generate-telegram-channel-trust.mjs';

const channel = (overrides = {}) => ({
  handle: 'samplefeed',
  label: 'Sample Feed',
  topic: 'geopolitics',
  tier: 3,
  enabled: true,
  region: 'global',
  maxMessages: 20,
  trust: { tier: 4, type: 'market', risk: 'medium', note: 'Sample aggregator' },
  repeatsOtherOutlets: true,
  outlet: { country: 'INTL', audience: 'international', language: 'en', ownershipClass: 'unreviewed' },
  ...overrides,
});
const build = (channels, sharedOutlets = {}) => buildTelegramChannelTrust({ channels: { full: channels } }, sharedOutlets);
const without = (field) => {
  const { [field]: _omitted, ...rest } = channel();
  return rest;
};

describe('Telegram channel trust generator', () => {
  it('publishes the editorial tier, not the poll priority, and leaves the outlet profile out', () => {
    assert.deepEqual(build([channel()]), [{
      handle: 'samplefeed', name: 'Sample Feed', tier: 4, type: 'market', risk: 'medium', note: 'Sample aggregator', repeatsOtherOutlets: true,
    }]);
  });

  it('leaves out a disabled channel', () => {
    assert.deepEqual(build([channel({ enabled: false })]), []);
  });

  it('requires an answer to whether the channel repeats other outlets', () => {
    assert.throws(() => build([without('repeatsOtherOutlets')]), /samplefeed: repeatsOtherOutlets must be true or false/);
  });

  it('requires a trust rating', () => {
    assert.throws(() => build([without('trust')]), /trust\.tier must be 1 to 4[\s\S]*trust\.type[\s\S]*trust\.risk[\s\S]*trust\.note/);
  });

  it('wants the outlet profile in exactly one place', () => {
    const shared = { 'Sample Feed': {} };
    assert.throws(() => build([without('outlet')]), /outlet is required/);
    assert.throws(() => build([channel()], shared), /outlet is already in/);
    assert.equal(build([without('outlet')], shared).length, 1);
  });

  it('rejects a misspelled field and a handle that differs only in case', () => {
    assert.throws(() => build([channel({ repeatOtherOutlets: true })]), /unknown field repeatOtherOutlets/);
    assert.throws(() => build([channel(), channel({ handle: 'SampleFeed', label: 'Other' })]), /same handle samplefeed/);
  });
});
