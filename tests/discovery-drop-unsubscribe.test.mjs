import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import {
  buildDiscoveryDropWarRoomUrl,
  validateVariantHostInvestigationUrl,
} from '../scripts/lib/discovery-drops.mjs';

const require = createRequire(import.meta.url);
const {
  appendUnsubscribeText,
  engagementTagsFor,
  injectUnsubscribeFooterHtml,
  listUnsubscribeHeaders,
  unsubscribeUrlFor,
} = require('../scripts/lib/email-unsubscribe.cjs');

describe('Discovery Drop unsubscribe & Variant-Host URLs', () => {
  it('mints one-click List-Unsubscribe headers and engagement tags for discovery_drop', () => {
    const channel = {
      userId: 'user_drop_1',
      unsubscribeUrls: {
        brief: 'https://example.convex.site/email/unsubscribe?t=brief',
        alerts: 'https://example.convex.site/email/unsubscribe?t=alerts',
        discovery_drop: 'https://example.convex.site/email/unsubscribe?t=drop123',
      },
    };
    const url = unsubscribeUrlFor(channel, 'discovery_drop');
    assert.equal(url, 'https://example.convex.site/email/unsubscribe?t=drop123');
    assert.deepEqual(listUnsubscribeHeaders(url), {
      'List-Unsubscribe': '<https://example.convex.site/email/unsubscribe?t=drop123>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    assert.deepEqual(engagementTagsFor(channel, 'discovery_drop'), [
      { name: 'wm_uid', value: 'user_drop_1' },
      { name: 'wm_kind', value: 'discovery_drop' },
    ]);

    const html = injectUnsubscribeFooterHtml('<p>Card<!--wm-unsubscribe-slot--></p>', url, 'Unsubscribe from Discovery Drops');
    assert.match(html, /https:\/\/example\.convex\.site\/email\/unsubscribe\?t=drop123/);
    assert.match(html, /Unsubscribe from Discovery Drops/);
    const text = appendUnsubscribeText('Body', url, 'Unsubscribe from Discovery Drops');
    assert.match(text, /Unsubscribe from Discovery Drops: https:\/\/example\.convex\.site\/email\/unsubscribe\?t=drop123/);
  });

  it('builds origin-safe Variant-Host URLs without ?ref= or userId leakage', () => {
    assert.equal(
      buildDiscoveryDropWarRoomUrl({ variant: 'full', investigationId: 'inv-red-sea-1' }),
      'https://www.worldmonitor.app/?investigation=inv-red-sea-1',
    );
    assert.equal(
      buildDiscoveryDropWarRoomUrl({ variant: 'finance', investigationId: 'inv-oil-2' }),
      'https://finance.worldmonitor.app/?investigation=inv-oil-2',
    );
    assert.equal(
      buildDiscoveryDropWarRoomUrl({ variant: 'tech', investigationId: 'inv-fab-3' }),
      'https://tech.worldmonitor.app/?investigation=inv-fab-3',
    );

    assert.equal(validateVariantHostInvestigationUrl('http://finance.worldmonitor.app/?investigation=inv-1'), null);
    assert.equal(validateVariantHostInvestigationUrl('https://evil.example/?investigation=inv-1'), null);
    assert.equal(validateVariantHostInvestigationUrl('https://finance.worldmonitor.app/?investigation=inv-1&ref=mail'), null);
    assert.equal(validateVariantHostInvestigationUrl('https://finance.worldmonitor.app/?investigation=inv-1&userId=u1'), null);
    assert.equal(validateVariantHostInvestigationUrl('https://user:pass@finance.worldmonitor.app/?investigation=inv-1'), null);
    assert.equal(validateVariantHostInvestigationUrl('https://finance.worldmonitor.app/dashboard?investigation=inv-1'), null);
  });
});
