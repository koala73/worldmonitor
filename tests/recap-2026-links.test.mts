import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { BEATS } from '../src/recap/beats.ts';
import { buildExplorerHash, buildExplorerUrl, getExplorerConfig, joinExplorerBaseAndHash } from '../src/recap/links.ts';

describe('WorldMonitor Recap 2026 explorer override URL validation', () => {
  it('disables explorer links by default when no override or env URL is set', () => {
    assert.deepEqual(getExplorerConfig(''), { enabled: false, baseUrl: '' });
    assert.equal(buildExplorerUrl('#tab=Overview', ''), null);
  });

  it('accepts same-origin relative paths and preserves query parameters', () => {
    assert.deepEqual(
      getExplorerConfig('?explorer=/recap-2026-explorer/index.html'),
      { enabled: true, baseUrl: '/recap-2026-explorer/index.html' },
    );
    assert.deepEqual(
      getExplorerConfig('?explorer=%2Fexplorer%3Fmode%3Dfull%26v%3D2'),
      { enabled: true, baseUrl: '/explorer?mode=full&v=2' },
    );
    assert.equal(
      buildExplorerUrl(buildExplorerHash({ tab: 'Signals', month: 3 }), '?explorer=/explorer'),
      '/explorer#tab=Signals&month=3',
    );
    assert.equal(
      buildExplorerUrl('#tab=Timeline', '?explorer=%2Fexplorer%3Fmode%3Dfull%23tab%3DOverview'),
      '/explorer?mode=full#tab=Timeline',
    );
    assert.equal(
      joinExplorerBaseAndHash('/view.html?mode=full#tab=Overview', '#tab=Timeline'),
      '/view.html?mode=full#tab=Timeline',
    );
    assert.equal(
      joinExplorerBaseAndHash('/view.html?mode=full#tab=Overview', 'tab=Signals&month=3'),
      '/view.html?mode=full#tab=Signals&month=3',
    );
  });

  it('explicitly disables explorer when ?explorer=off or ?explorer=0', () => {
    assert.deepEqual(getExplorerConfig('?explorer=off'), { enabled: false, baseUrl: '' });
    assert.deepEqual(getExplorerConfig('?explorer=0'), { enabled: false, baseUrl: '' });
  });

  it('rejects external origins, scheme-relative URLs, backslashes, credentials, and control-character bypasses', () => {
    const hostileOverrides = [
      '?explorer=//evil.example/phish',
      '?explorer=/.//evil.example',
      '?explorer=/%2e//evil.example',
      '?explorer=https://www.worldmonitor.app//evil.example',
      '?explorer=/%09/evil.example',
      '?explorer=/%0a/evil.example',
      '?explorer=/%0d/evil.example',
      '?explorer=/%09%0a%0d/evil.example/path',
      '?explorer=https://evil.example/phish',
      '?explorer=http://evil.example/phish',
      '?explorer=%5C%5Cevil.example/phish',
      '?explorer=/%5Cevil.example/phish',
      '?explorer=https://user:pass@www.worldmonitor.app/x',
      '?explorer=javascript:alert(1)',
    ];

    for (const search of hostileOverrides) {
      assert.deepEqual(
        getExplorerConfig(search),
        { enabled: false, baseUrl: '' },
        `expected hostile override ${search} to be rejected`,
      );
      assert.equal(
        buildExplorerUrl('#tab=Overview', search),
        null,
        `expected buildExplorerUrl to return null for ${search}`,
      );
    }
  });

  it('keeps every exported beat headline <= 25 words with zero database jargon', () => {
    assert.equal(BEATS.length, 9);
    const jargonRe = /\b(UCDP|UNHCR|PortWatch|FRED|ERA5|NOAA|USGS|GDACS|EONET)\b/;
    for (const beat of BEATS) {
      const wc = beat.headline.trim().split(/\s+/).length;
      assert.ok(wc <= 25, `Beat ${beat.code} headline has ${wc} words (> 25): "${beat.headline}"`);
      assert.ok(!jargonRe.test(beat.headline), `Beat ${beat.code} headline leaks technical jargon: "${beat.headline}"`);
    }
  });
});
