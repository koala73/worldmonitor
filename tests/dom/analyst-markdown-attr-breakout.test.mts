// @vitest-environment jsdom

/**
 * Review of #12028: the post-processor spliced wrapper tags into HTML that
 * DOMPurify had already serialized. A browser that leaves `<` and `>`
 * unescaped in attribute values (the HTML serializer escaped only `&`, `"`
 * and no-break space until 2025) lets a `<table>` inside a class value match,
 * and the inserted quote ends the attribute, so text in the value becomes
 * markup. The post-processor now runs before sanitizing, so DOMPurify has the
 * last word on every byte.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderAnalystMarkdown } from '@/utils/analyst-answer';

const innerHtml = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML')!;

/**
 * jsdom escapes `<` and `>` in attribute values, as current browsers do. To
 * test the browsers that do not, read innerHTML with those two unescaped
 * inside attribute values only, which is what DOMPurify then returns.
 */
function serializeLikeAnOlderBrowser(): void {
  Object.defineProperty(Element.prototype, 'innerHTML', {
    ...innerHtml,
    get(this: Element) {
      return (innerHtml.get!.call(this) as string)
        .replace(/="([^"]*)"/g, (_, value: string) => `="${value.replace(/&lt;/g, '<').replace(/&gt;/g, '>')}"`);
    },
  });
}

const ATTACKS = [
  `<p class='<table>"><img src=x onerror=alert(1)>'>hi</p>`,
  `<p class='<p><strong>WATCH</strong> "><img src=x onerror=alert(1)>'>hi</p>`,
  `<p class='<p><strong>SIGNAL</strong></p>"><img src=x onerror=alert(1)>'>hi</p>`,
];

describe('analyst markdown post-processing cannot break out of an attribute', () => {
  beforeEach(serializeLikeAnOlderBrowser);
  afterEach(() => { Object.defineProperty(Element.prototype, 'innerHTML', innerHtml); });

  it.each(ATTACKS)('renders no element from attribute text: %s', (raw) => {
    const html = String(renderAnalystMarkdown(raw));
    Object.defineProperty(Element.prototype, 'innerHTML', innerHtml);
    const host = document.createElement('div');
    host.innerHTML = html;
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('[onerror]')).toBeNull();
  });

  it('still wraps a table and promotes a header', () => {
    const html = String(renderAnalystMarkdown('**SIGNAL**\n\n| A | B |\n|---|---|\n| 1 | 2 |'));
    Object.defineProperty(Element.prototype, 'innerHTML', innerHtml);
    const host = document.createElement('div');
    host.innerHTML = html;
    expect(host.querySelector('.chat-section-header')?.textContent).toBe('SIGNAL');
    expect(host.querySelector('.chat-table-scroll > table')).not.toBeNull();
  });
});
