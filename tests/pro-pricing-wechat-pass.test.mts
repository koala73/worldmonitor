/**
 * Who sees the WeChat Pay pass button on /pro, and which product it sells.
 * The button pulls a buyer off the auto-renewing subscription, so it must
 * stay limited to visitors who look like they are in mainland China.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isMainlandChinaVisitor,
  weChatPassProductId,
} from '../pro-test/src/components/pricing-wechat-pass.ts';

describe('isMainlandChinaVisitor', () => {
  it('a mainland China time zone counts even with an English browser', () => {
    assert.equal(isMainlandChinaVisitor({ timeZone: 'Asia/Shanghai', languages: ['en-US'] }), true);
    assert.equal(isMainlandChinaVisitor({ timeZone: 'Asia/Urumqi', languages: ['en'] }), true);
  });

  it('a Simplified Chinese first language counts outside China time', () => {
    for (const language of ['zh-CN', 'zh', 'zh-Hans', 'zh-Hans-CN']) {
      assert.equal(isMainlandChinaVisitor({ timeZone: 'America/New_York', languages: [language] }), true, language);
    }
  });

  it('Taiwan, Hong Kong and other visitors do not', () => {
    for (const [timeZone, language] of [
      ['Asia/Taipei', 'zh-TW'],
      ['Asia/Hong_Kong', 'zh-HK'],
      ['Asia/Hong_Kong', 'zh-Hant-HK'],
      ['Asia/Singapore', 'en-SG'],
      ['Europe/Paris', 'fr-FR'],
    ]) {
      assert.equal(isMainlandChinaVisitor({ timeZone, languages: [language] }), false, `${timeZone} ${language}`);
    }
  });

  it('only the first preferred language decides', () => {
    assert.equal(isMainlandChinaVisitor({ timeZone: 'Europe/Berlin', languages: ['de-DE', 'zh-CN'] }), false);
  });
});

describe('weChatPassProductId', () => {
  const passes = [{ tierGroup: 'pro', dodoProductId: 'pdt_pass' }];

  it('returns the pass sold for the tier', () => {
    assert.equal(weChatPassProductId('pro', passes), 'pdt_pass');
  });

  it('returns null for a tier with no pass, or before the pass product exists', () => {
    assert.equal(weChatPassProductId('api', passes), null);
    assert.equal(weChatPassProductId('pro', []), null);
  });
});
