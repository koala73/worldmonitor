// Machine translation sometimes emits letters from the wrong writing system: Cyrillic
// inside Latin words ("недostupni" in hr), Chinese inside Bulgarian or Thai, a Latin
// "i" inside Ukrainian. It also sometimes answers in the wrong language altogether
// (Polish in the Bulgarian catalog). Every catalog is checked for the first; catalogs
// with their own script are also checked for whole sentences in a Latin-script language.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG_DIRS = ['src/locales', 'pro-test/src/locales'];

// Scripts a language writes in besides Latin, which every catalog needs for product names.
const NATIVE_SCRIPTS = {
  ar: ['Arabic'],
  bg: ['Cyrillic'],
  el: ['Greek'],
  fa: ['Arabic'],
  hi: ['Devanagari'],
  ja: ['Han', 'Hiragana', 'Katakana'],
  ko: ['Hangul'],
  ru: ['Cyrillic'],
  th: ['Thai'],
  uk: ['Cyrillic'],
  zh: ['Han', 'Bopomofo'],
};

// Only these separate words from Latin tokens, so a Latin letter touching one is a typo.
// Arabic, Persian, Thai, Hindi, Korean and CJK legitimately attach particles to acronyms.
const NO_LATIN_MIXING = new Set(['bg', 'el', 'ru', 'uk']);

// Korean writes a Hanja gloss in brackets after an ambiguous word: 주(州).
const HANJA_GLOSS = /\(\p{Script=Han}+\)/gu;

function* strings(value, path) {
  if (typeof value === 'string') yield [path, value];
  else if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) yield* strings(child, path ? `${path}.${key}` : key);
}

const load = (file) => new Map(strings(JSON.parse(readFileSync(file, 'utf8')), ''));
const scriptClass = (scripts) => new RegExp(`[${scripts.map((script) => `\\p{Script_Extensions=${script}}`).join('')}]`, 'u');

for (const dir of CATALOG_DIRS) {
  const english = load(resolve(ROOT, dir, 'en.json'));
  const files = readdirSync(resolve(ROOT, dir)).filter((file) => file.endsWith('.json'));

  describe(`${dir} writing systems`, () => {
    for (const file of files) {
      const language = basename(file, '.json').split(/[.-]/)[0];
      const native = NATIVE_SCRIPTS[language] ?? [];
      const allowed = scriptClass(['Latin', 'Common', 'Inherited', ...native]);
      const catalog = load(resolve(ROOT, dir, file));

      it(`${file} has no letters from another writing system`, () => {
        const offenders = [];
        for (const [path, text] of catalog) {
          const checked = language === 'ko' ? text.replace(HANJA_GLOSS, '') : text;
          const foreign = (checked.match(/\p{L}/gu) ?? []).filter((letter) => !allowed.test(letter));
          const mixed = NO_LATIN_MIXING.has(language)
            ? (checked.match(/\p{L}+/gu) ?? []).filter((word) => /\p{Script=Latin}/u.test(word) && scriptClass(native).test(word))
            : [];
          if (foreign.length || mixed.length) offenders.push(`${path}: [${[...foreign, ...mixed].join(' ')}] ${text}`);
        }
        assert.deepEqual(offenders, []);
      });

      if (native.length === 0) continue;

      // A sentence with no native letters is legitimate only when it is the English fallback.
      it(`${file} has no sentence in another Latin-script language or outdated English`, () => {
        const nativeLetter = scriptClass(native);
        const offenders = [...catalog]
          .filter(([path, text]) => !(text.match(/\p{L}/gu) ?? []).some((letter) => nativeLetter.test(letter)) && text !== english.get(path) && (text.replace(/\{\{[^}]*\}\}/g, '').match(/\p{L}{2,}/gu) ?? []).length >= 4)
          .map(([path, text]) => `${path}: ${text}`);
        assert.deepEqual(offenders, []);
      });
    }
  });
}
