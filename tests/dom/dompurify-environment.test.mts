// @vitest-environment jsdom

import DOMPurify from 'dompurify';
import { expect, it } from 'vitest';

it('preserves allowed elements and removes disallowed descendants', () => {
  expect(DOMPurify.sanitize('<p><img src=x></p>', { ALLOWED_TAGS: ['p'] })).toBe('<p></p>');
});
