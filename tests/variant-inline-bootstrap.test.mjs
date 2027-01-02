// Committed-HTML contract by design (#8690, section 2): this suite pins
// variant-host declarations and the inline script's CSP hash in vercel.json.
// Runtime module tests do not check the committed HTML and header policy
// that the browser reads before those modules run.
//
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const indexHtml = readFileSync(resolve(__dirname, '../index.html'), 'utf-8');
const vercelConfig = JSON.parse(readFileSync(resolve(__dirname, '../vercel.json'), 'utf-8'));
const csp = vercelConfig.headers
  .find((entry) => entry.headers?.some(
    (header) => header.key === 'X-Frame-Options' && header.value === 'SAMEORIGIN',
  ))
  ?.headers
  ?.find((header) => header.key === 'Content-Security-Policy')
  ?.value ?? '';
const variantBootstrapScript = indexHtml.match(/<script data-wm-prepaint>([\s\S]*?)<\/script>/)?.[1];

describe('variant inline bootstrap', () => {
  it('detects every public variant host before the app bundle loads', () => {
    assert.ok(variantBootstrapScript, 'index.html must include the inline variant bootstrap script');
    for (const variant of ['happy', 'tech', 'finance', 'commodity', 'energy']) {
      const dataset = {};
      const win = {};
      win.self = win;
      win.top = win;
      runInNewContext(variantBootstrapScript, {
        window: win,
        location: { hostname: `${variant}.worldmonitor.app`, search: '' },
        document: {
          documentElement: {
            dataset,
            classList: { add() {} },
            removeAttribute(attr) {
              if (attr === 'data-variant') delete dataset.variant;
            },
          },
        },
        localStorage: { getItem: () => null, removeItem() {} },
      });
      assert.equal(
        dataset.variant,
        variant,
        `index.html inline bootstrap must set data-variant for ${variant}.worldmonitor.app`,
      );
    }
  });

  it('allows the inline variant bootstrap through the CSP', () => {
    assert.ok(variantBootstrapScript, 'index.html must include the inline variant bootstrap script');
    const hash = createHash('sha256').update(variantBootstrapScript).digest('base64');
    assert.ok(
      csp.includes(`'sha256-${hash}'`),
      `Vercel Content-Security-Policy must include sha256-${hash} for the inline variant bootstrap script`,
    );
  });
});
