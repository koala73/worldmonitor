import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildExplorerHash, buildExplorerUrl, getExplorerConfig } from '../src/wrapped/links.ts';

describe('Wrapped 2026 explorer override URL validation', () => {
  it('disables explorer links by default when no override or env URL is set', () => {
    assert.deepEqual(getExplorerConfig(''), { enabled: false, baseUrl: '' });
    assert.equal(buildExplorerUrl('#tab=Overview', ''), null);
  });

  it('accepts same-origin relative paths and preserves query parameters', () => {
    assert.deepEqual(
      getExplorerConfig('?explorer=/wrapped-2026-explorer/index.html'),
      { enabled: true, baseUrl: '/wrapped-2026-explorer/index.html' },
    );
    assert.deepEqual(
      getExplorerConfig('?explorer=%2Fexplorer%3Fmode%3Dfull%26v%3D2'),
      { enabled: true, baseUrl: '/explorer?mode=full&v=2' },
    );
    assert.equal(
      buildExplorerUrl(buildExplorerHash({ tab: 'Signals', month: 3 }), '?explorer=/explorer'),
      '/explorer#tab=Signals&month=3',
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
});
