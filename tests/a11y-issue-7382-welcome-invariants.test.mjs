// Text checks that stay (#8690, section 2) for the welcome-page a11y
// invariants from #7382. The parts the prerender renders (nav lockup,
// Launch CTA label, footer contrast, studio byline) now run against the
// built page in tests/pro-welcome-a11y-built.test.mjs. What remains here is
// client-only or outside the pro build:
// - the press row (PressNav) and the Enterprise view's lockup are rendered by
//   the React app after hydration, not by prerender.mjs, so their markup is
//   only in the TSX;
// - the Enterprise lockup's hash-clearing click handler is behaviour of a
//   hash route the prerender never visits;
// - blog-site/src/layouts/Base.astro belongs to a separate Astro build that
//   the test runners do not produce.
// Move the client-only checks into the built-output suite when prerendered.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

const read = (path) => readFileSync(resolve(root, path), 'utf8');

const pressNav = read('pro-test/src/components/PressNav.tsx');
const app = read('pro-test/src/App.tsx');

describe('welcome a11y invariants (#7382)', () => {
  it('keeps the press-row label at solid muted contrast (no opacity fade)', () => {
    // #7383 added this row with the same opacity-60 fade #7414 swept out of
    // Footer/Logo, so it kept color-contrast red at 3.42:1 against #020202.
    assert.doesNotMatch(pressNav, /opacity-\d+/);
    assert.match(pressNav, /text-wm-muted/);
  });

  it('never nests an interactive control around the lockup', () => {
    // <a href="#"><Logo /></a> on the Enterprise page put an anchor inside an
    // anchor: invalid HTML.
    // Matched line-wise on purpose — an `onClick={(e) => ...}` attribute
    // contains a bare `>`, so a `<a[^>]*>` pattern stops short and can never
    // see the <Logo /> that follows.
    const wrapped = app
      .split('\n')
      .filter((line) => line.includes('<Logo') && /<a[\s>]/.test(line));
    assert.deepEqual(wrapped, [], 'Logo must not be wrapped in an anchor');
  });
});
