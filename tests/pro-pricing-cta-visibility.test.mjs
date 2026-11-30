// A customer emailed asking how to buy API Starter: only the highlighted Pro
// card had a visible "Get Started". Every other plan's CTA was grey text on a
// grey fill with a faint grey border, so it read as a disabled placeholder.
// Every plan's CTA must look like a button; Pro keeps the filled emphasis.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(repoRoot, 'pro-test/src/components/PricingSection.tsx'), 'utf8');

const tierCta = src.slice(src.indexOf('function TierCta('));
const tierCtaBody = tierCta.slice(0, tierCta.indexOf('\n}\n'));

describe('/pro pricing CTAs', () => {
  it('gives non-highlighted plans an accent-coloured CTA, not grey on grey', () => {
    const match = src.match(/const SECONDARY_CTA_CLASS =\s*'([^']+)'/);
    assert.ok(match, 'SECONDARY_CTA_CLASS must be defined in PricingSection.tsx');
    assert.match(match[1], /\bborder-wm-green\b/);
    assert.match(match[1], /\btext-wm-green\b/);
    assert.doesNotMatch(match[1], /\bborder-wm-border\b/);
  });

  it('uses the shared classes for both the link and the checkout button', () => {
    assert.doesNotMatch(tierCtaBody, /bg-wm-raised border border-wm-border/);
    assert.equal(tierCtaBody.match(/SECONDARY_CTA_CLASS/g)?.length, 2);
    assert.equal(tierCtaBody.match(/PRIMARY_CTA_CLASS/g)?.length, 2);
  });
});
