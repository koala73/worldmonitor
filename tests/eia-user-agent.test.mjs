// api.eia.gov sits behind Akamai, which since 2026-12-19 answers 403
// "Access Denied" to browser-style and bare User-Agents (CHROME_UA, "node",
// "WorldMonitor/1.0") and 200 to an honest UA carrying a contact URL.
// Every seeder that calls EIA must send EIA_USER_AGENT.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { EIA_USER_AGENT } from '../scripts/_seed-utils.mjs';

const SCRIPTS = join(import.meta.dirname, '..', 'scripts');
const EIA_CALLERS = readdirSync(SCRIPTS)
  .filter((f) => /\.(mjs|cjs|js)$/.test(f) && f !== 'crawlable-sources-page.mjs')
  .filter((f) => readFileSync(join(SCRIPTS, f), 'utf8').includes('https://api.eia.gov'));

describe('EIA User-Agent', () => {
  it('is an honest UA with a contact URL, not a browser string', () => {
    assert.equal(typeof EIA_USER_AGENT, 'string');
    assert.doesNotMatch(EIA_USER_AGENT, /Mozilla|Chrome|Safari/);
    assert.match(EIA_USER_AGENT, /^WorldMonitor\/\S+ \(\+https:\/\/www\.worldmonitor\.app\)$/);
  });

  it('finds the known EIA callers', () => {
    for (const f of ['seed-economy.mjs', 'seed-eia-petroleum.mjs', 'seed-electricity-prices.mjs', 'seed-fuel-prices.mjs', 'seed-oil-trade-series.mjs']) {
      assert.ok(EIA_CALLERS.includes(f), `${f} no longer calls api.eia.gov; update this list`);
    }
  });

  for (const f of EIA_CALLERS) {
    it(`${f} sends EIA_USER_AGENT on every EIA request`, () => {
      const src = readFileSync(join(SCRIPTS, f), 'utf8');
      // An EIA URL passed to the shared eiaFetchJson helper is covered by the
      // helper's own headers; any other EIA URL is fetched a few lines later,
      // so the first User-Agent after it is the one that request sends.
      const blocks = [];
      const helper = src.match(/async function eiaFetchJson[\s\S]*?\n}\n/);
      if (helper) blocks.push(helper[0]);
      for (const m of src.matchAll(/https:\/\/api\.eia\.gov/g)) {
        const lineStart = src.lastIndexOf('\n', m.index) + 1;
        if (/\beiaFetchJson\(/.test(src.slice(lineStart, m.index))) continue;
        blocks.push(src.slice(m.index, m.index + 900));
      }
      assert.ok(blocks.length > 0);
      for (const b of blocks) {
        const ua = b.match(/'User-Agent':\s*([A-Za-z_][\w.]*)/);
        assert.equal(ua?.[1], 'EIA_USER_AGENT', `EIA request in ${f} does not send EIA_USER_AGENT:\n${b.slice(0, 300)}`);
      }
    });
  }
});
