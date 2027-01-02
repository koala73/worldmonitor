import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildTelegramChannelFiles } from '../scripts/generate-telegram-channel-trust.mjs';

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
const build = (channels, sharedOutlets = {}) => buildTelegramChannelFiles({ channels: { full: channels } }, sharedOutlets, new Set(['INTL']));
const without = (field) => {
  const { [field]: _omitted, ...rest } = channel();
  return rest;
};

describe('Telegram channel trust generator', () => {
  it('publishes the editorial tier, not the poll priority, and keeps the outlet profile apart', () => {
    assert.deepEqual(build([channel()]), {
      trust: [{
        handle: 'samplefeed', name: 'Sample Feed', tier: 4, type: 'market', risk: 'medium', note: 'Sample aggregator', repeatsOtherOutlets: true,
      }],
      outlets: { 'Sample Feed': channel().outlet },
    });
  });

  it('leaves a disabled channel out of the trust file but keeps its outlet profile', () => {
    assert.deepEqual(build([channel({ enabled: false })]), { trust: [], outlets: { 'Sample Feed': channel().outlet } });
  });

  it('requires an answer to whether the channel repeats other outlets', () => {
    assert.throws(() => build([without('repeatsOtherOutlets')]), /samplefeed: repeatsOtherOutlets must be true or false/);
  });

  it('requires a trust rating', () => {
    assert.throws(() => build([without('trust')]), /trust\.tier must be 1 to 4[\s\S]*trust\.type[\s\S]*trust\.risk[\s\S]*trust\.note/);
  });

  for (const field of Object.keys(channel())) {
    it(`rejects a record without ${field}`, () => {
      assert.throws(() => build([without(field)]), new RegExp(`\\b${field}\\b`));
    });
  }

  it('checks the optional trust fields', () => {
    const { trust } = channel();
    assert.throws(() => build([channel({ trust: { ...trust, knownBiases: 'sample' } })]), /trust\.knownBiases must be a list of text/);
    assert.throws(() => build([channel({ trust: { ...trust, stateAffiliated: true } })]), /trust\.stateAffiliated must be text/);
    assert.equal(build([channel({ trust: { ...trust, stateAffiliated: 'Iran', knownBiases: ['sample'] } })]).trust.length, 1);
  });

  it('checks the poll settings and the outlet fields', () => {
    assert.throws(() => build([channel({ tier: 4 })]), /tier \(poll priority\) must be 1 to 3/);
    assert.throws(() => build([channel({ maxMessages: 0 })]), /maxMessages must be/);
    assert.throws(
      () => build([channel({ outlet: {} })]),
      /outlet: invalid country[\s\S]*outlet: invalid audience[\s\S]*outlet: invalid language[\s\S]*outlet: invalid ownershipClass/,
    );
  });

  it('wants the outlet profile in exactly one place', () => {
    const shared = { 'Sample Feed': {} };
    assert.throws(() => build([without('outlet')]), /outlet is required/);
    assert.throws(() => build([channel()], shared), /outlet is already in/);
    assert.equal(build([without('outlet')], shared).trust.length, 1);
  });

  it('rejects a misspelled field and a handle that differs only in case', () => {
    assert.throws(() => build([channel({ repeatOtherOutlets: true })]), /unknown field repeatOtherOutlets/);
    assert.throws(() => build([channel(), channel({ handle: 'SampleFeed', label: 'Other' })]), /same handle samplefeed/);
  });
});
