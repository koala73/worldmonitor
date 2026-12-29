import { strict as assert } from 'node:assert';
import { describe, test } from 'node:test';

import { attributionFooterHtml } from '../src/utils/attribution-footer';

describe('attributionFooterHtml extra credits', () => {
  test('renders each extra credit as its own link after the primary credit', () => {
    const html = attributionFooterHtml({
      sourceType: 'classifier',
      creditName: 'Global Energy Monitor',
      creditUrl: 'https://globalenergymonitor.org/',
      extraCredits: [
        { name: '© OpenStreetMap contributors', url: 'https://www.openstreetmap.org/copyright' },
        { name: 'Plain <credit>' },
      ],
    });
    const gem = html.indexOf('Global Energy Monitor');
    const osm = html.indexOf('<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener" class="attr-credit">© OpenStreetMap contributors</a>');
    assert.ok(gem >= 0 && osm > gem, html);
    assert.match(html, /<span class="attr-credit">Plain &lt;credit&gt;<\/span>/);
  });

  test('omitting extra credits leaves the footer unchanged', () => {
    const html = attributionFooterHtml({ sourceType: 'curated', creditName: 'X' });
    assert.equal((html.match(/attr-credit/g) ?? []).length, 1);
  });
});
