// @vitest-environment jsdom

import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { describe, expect, it } from 'vitest';

import { DEDUCTION_PURIFY_CONFIG } from '../../src/components/DeductionPanel';

// DeductionPanel renders LLM markdown that was grounded on untrusted RSS
// headlines. Default DOMPurify keeps <img> and <a href>, which is enough for a
// prompt-injected headline to plant a tracking pixel or an outbound link in
// the analysis. The panel's config must reduce the output to text structure.
describe('DEDUCTION_PURIFY_CONFIG', () => {
  const tags = new Set(DEDUCTION_PURIFY_CONFIG.ALLOWED_TAGS);

  it('keeps paragraph and emphasis markup while removing images and links', () => {
    const result = DOMPurify.sanitize(
      '<p><strong>Summary</strong> <a href="https://example.com">Source</a><img src="example.png"></p>',
      DEDUCTION_PURIFY_CONFIG,
    );
    expect(result).toBe('<p><strong>Summary</strong> Source</p>');
  });

  it('allows no element that can load a subresource or navigate', () => {
    for (const tag of ['img', 'a', 'picture', 'source', 'video', 'audio', 'iframe', 'object', 'embed',
      'svg', 'use', 'form', 'input', 'button', 'link', 'style', 'script', 'base', 'meta']) {
      expect(tags.has(tag), tag).toBe(false);
    }
  });

  it('keeps the structure the deduction prompt produces', () => {
    for (const tag of ['p', 'strong', 'em', 'ul', 'ol', 'li', 'h2', 'h3', 'blockquote', 'code', 'pre', 'br']) {
      expect(tags.has(tag), tag).toBe(true);
    }
  });

  it('continues a numbered list that a paragraph interrupts (#11992)', async () => {
    const el = document.createElement('div');
    el.innerHTML = DOMPurify.sanitize(
      await marked.parse('1. First\n2. Second\n\nA note between items.\n\n3. Third\n4. Fourth'),
      DEDUCTION_PURIFY_CONFIG,
    );
    expect([...el.querySelectorAll('ol')].map((ol) => ol.start)).toEqual([1, 3]);
  });

  it('allows only class and the list start number, no data- and no aria- attributes', () => {
    // `start` is a list number: it loads nothing and browsers ignore a non-numeric value.
    expect(DEDUCTION_PURIFY_CONFIG.ALLOWED_ATTR).toEqual(['class', 'start']);
    expect(DEDUCTION_PURIFY_CONFIG.ALLOW_DATA_ATTR).toBe(false);
    expect(DEDUCTION_PURIFY_CONFIG.ALLOW_ARIA_ATTR).toBe(false);
  });
});
