// Machine translation sometimes slips Cyrillic letters into Latin-script catalogs
// ("недostupni" in hr, "lidarом" in pl, "Konfliktzон" in sv). They render as look-alike
// glyphs, break search and read as typos, so Latin-script catalogs must stay Cyrillic-free.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const LOCALES = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'locales');
const LATIN_SCRIPT = ['cs', 'de', 'en', 'es', 'fr', 'hr', 'hu', 'it', 'nl', 'pl', 'pt', 'ro', 'sv', 'sw', 'tr', 'vi'];
const CYRILLIC = /[Ѐ-ӿ]/;

function* strings(value, path) {
  if (typeof value === 'string') yield [path, value];
  else if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) yield* strings(child, path ? `${path}.${key}` : key);
}

describe('Latin-script locale catalogs', () => {
  for (const locale of LATIN_SCRIPT) {
    it(`${locale} has no Cyrillic letters`, () => {
      const catalog = JSON.parse(readFileSync(resolve(LOCALES, `${locale}.json`), 'utf8'));
      const mixed = [...strings(catalog, '')].filter(([, text]) => CYRILLIC.test(text)).map(([path, text]) => `${path}: ${text}`);
      assert.deepEqual(mixed, []);
    });
  }
});
