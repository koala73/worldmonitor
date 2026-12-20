// The script that records the first touch on pages with no app bundle: the
// crawlable corpus, the blog, the docs and the hand-written public pages. The
// corpus build writes it to public/tools/ beside live-tools.js, whose cache
// headers it shares.

import { fileURLToPath } from 'node:url';

import { buildSync } from 'esbuild';

export const FIRST_TOUCH_SCRIPT_URL = '/tools/first-touch.js';

export const FIRST_TOUCH_SCRIPT_TAG = `<script async nonce="wm-static-bootstrap" src="${FIRST_TOUCH_SCRIPT_URL}"></script>`;

export function buildFirstTouchScript() {
  const result = buildSync({
    entryPoints: [fileURLToPath(new URL('../src/bootstrap/first-touch-page.ts', import.meta.url))],
    bundle: true,
    minify: true,
    format: 'iife',
    target: 'es2020',
    write: false,
    logLevel: 'silent',
  });
  return result.outputFiles[0].text;
}
