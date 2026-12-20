import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { ACQUISITION_COOKIE_NAME, FIRST_TOUCH_REISSUE_PATH } from '../shared/acquisition-source.ts';
import { FIRST_TOUCH_SCRIPT_TAG, FIRST_TOUCH_SCRIPT_URL, buildFirstTouchScript } from '../scripts/first-touch-script.mjs';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const SCRIPT: string = buildFirstTouchScript();

/** Run the built script as a page would, returning what it stored and sent. */
function load({ href = 'https://www.worldmonitor.app/countries/iran/', prerendering = false } = {}) {
  const beacons: string[] = [];
  const listeners = new Map<string, () => void>();
  const document = {
    cookie: '', referrer: 'https://www.google.com/search?q=x', prerendering,
    addEventListener: (type: string, listener: () => void) => { listeners.set(type, listener); },
  };
  const navigator = { sendBeacon: (url: string) => { beacons.push(url); return true; } };
  vm.runInNewContext(SCRIPT, { document, navigator, location: new URL(href), URL, URLSearchParams });
  return { document, beacons, listeners };
}

describe('the first-touch script for pages with no app bundle', () => {
  it('records the landing page and asks the server to repeat the cookie', () => {
    const { document, beacons } = load();
    const [pair] = document.cookie.split(';');
    assert.ok(pair!.startsWith(`${ACQUISITION_COOKIE_NAME}=`));
    const record = JSON.parse(decodeURIComponent(pair!.slice(ACQUISITION_COOKIE_NAME.length + 1)));
    assert.equal(record.referrer, 'google.com');
    assert.equal(record.path, '/countries/iran/');
    assert.deepEqual(beacons, [FIRST_TOUCH_REISSUE_PATH]);
  });

  it('waits until a prerendered page is opened', () => {
    const { document, beacons, listeners } = load({ prerendering: true });
    assert.equal(document.cookie, '');
    assert.equal(beacons.length, 0);
    listeners.get('prerenderingchange')!();
    assert.match(document.cookie, /^wm-acq=/);
    assert.equal(beacons.length, 1);
  });

  it('is on the static pages and the blog layout', () => {
    for (const page of [
      'public/trust/index.html', 'public/agent/index.html', 'public/security/index.html', 'public/mcp-setup.html',
    ]) {
      assert.ok(read(page).includes(FIRST_TOUCH_SCRIPT_TAG), page);
    }
    // `is:inline` keeps Astro from bundling the tag; it is gone from the built page.
    assert.ok(read('blog-site/src/layouts/Base.astro').replaceAll('<script is:inline ', '<script ').includes(FIRST_TOUCH_SCRIPT_TAG));
  });

  it('runs on the standalone app pages that load neither the dashboard bundle nor the static tag', () => {
    for (const entry of ['src/verify-main.ts', 'src/mcp-upgrade-main.ts', 'src/mcp-grant-main.ts', 'src/desktop-sign-in-main.ts']) {
      assert.match(read(entry), /^import '\.\/bootstrap\/first-touch-page';$/m, entry);
    }
  });

  it('is loaded by the docs, where Mintlify runs each .js file in its folder on every page', () => {
    const appended: { src?: string }[] = [];
    const run = (hostname: string) => vm.runInNewContext(read('docs/first-touch.js'), {
      location: { hostname },
      document: { createElement: () => ({}), head: { appendChild: (node: { src?: string }) => { appended.push(node); } } },
    });
    run('worldmonitor.mintlify.app');
    assert.equal(appended.length, 0, 'the docs preview host has no such file');
    run('www.worldmonitor.app');
    assert.deepEqual(appended.map((node) => node.src), [FIRST_TOUCH_SCRIPT_URL]);
  });
});
