import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createI18nEngine, detectNavigatorLanguage, pickSupportedLanguage } from '../shared/i18n-engine.ts';

describe('shared/i18n-engine', () => {
  it('resolves nested keys, falls back to fallbackLng, and interpolates variables', () => {
    const engine = createI18nEngine();
    engine.init({
      lng: 'de',
      fallbackLng: 'en',
      resources: {
        en: { greet: 'Hello {{name}}', onlyEn: 'Fallback {{count}}' },
        de: { greet: 'Hallo {{name}}' },
      },
    });

    assert.equal(engine.t('greet', { name: 'Ada' }), 'Hallo Ada');
    assert.equal(engine.t('onlyEn', { count: 3 }), 'Fallback 3');
    assert.equal(engine.t('greet', { lng: 'en', name: 'Ada' }), 'Hello Ada');
    // Unsupplied placeholder stays intact; explicit null/undefined renders empty.
    assert.equal(engine.t('greet', {}), 'Hallo {{name}}');
    assert.equal(engine.t('greet', { name: undefined }), 'Hallo ');
    assert.equal(engine.t('greet', { name: null }), 'Hallo ');
  });

  it('selects CLDR plural forms via Intl.PluralRules and handles _zero and non-numeric counts', () => {
    const engine = createI18nEngine();
    engine.init({
      lng: 'en',
      fallbackLng: 'en',
      resources: {
        en: {
          items_zero: 'No items',
          items_one: '{{count}} item',
          items_other: '{{count}} items',
          plain_one: '{{count}} hit',
          plain_other: '{{count}} hits',
        },
        ru: {
          plain_one: '{{count}} совпадение',
          plain_few: '{{count}} совпадения',
          plain_many: '{{count}} совпадений',
          plain_other: '{{count}} совпадений',
        },
      },
    });

    assert.equal(engine.t('items', { count: 0 }), 'No items');
    assert.equal(engine.t('items', { count: 1 }), '1 item');
    assert.equal(engine.t('items', { count: 5 }), '5 items');
    assert.equal(engine.t('plain', { count: 0 }), '0 hits');
    // String count does not trigger plural suffix lookup (matches i18next).
    assert.equal(engine.t('plain', { count: '1' }), 'plain');

    engine.changeLanguage('ru');
    assert.equal(engine.t('plain', { count: 1 }), '1 совпадение');
    assert.equal(engine.t('plain', { count: 2 }), '2 совпадения');
    assert.equal(engine.t('plain', { count: 5 }), '5 совпадений');
  });

  it('supports defaultValue, returnObjects, returnNull, and parseMissingKeyHandler', () => {
    const engine = createI18nEngine();
    engine.init({
      lng: 'en',
      fallbackLng: 'en',
      returnNull: false,
      resources: {
        en: {
          list: ['a', 'b'],
          nullable: null,
        },
      },
    });

    assert.deepEqual(engine.tRaw('list', { returnObjects: true }), ['a', 'b']);
    assert.equal(engine.tRaw('missing', { returnObjects: true, defaultValue: null }), null);
    assert.equal(engine.t('missing', { defaultValue: 'Hi {{x}}', x: 7 }), 'Hi 7');
    assert.equal(engine.t('missing', { defaultValue: '' }), '');
    assert.equal(engine.t('nullable', { defaultValue: 'fallback' }), 'fallback');

    const strict = createI18nEngine();
    strict.init({
      lng: 'en',
      resources: { en: { ok: 'yes' } },
      parseMissingKeyHandler: (key) => {
        throw new Error(`missing:${key}`);
      },
    });
    assert.equal(strict.t('ok'), 'yes');
    assert.throws(() => strict.t('nope'), /missing:nope/);
    // The prerender guard must also see keys rescued only by defaultValue,
    // as i18next passed them to parseMissingKeyHandler(key, defaultValue).
    assert.throws(() => strict.t('nope', { defaultValue: 'Fallback' }), /missing:nope/);

    const seen: Array<[string, string | undefined]> = [];
    const lenient = createI18nEngine();
    lenient.init({
      lng: 'en',
      resources: { en: {} },
      parseMissingKeyHandler: (key, defaultValue) => {
        seen.push([key, defaultValue]);
        return defaultValue ?? key;
      },
    });
    assert.equal(lenient.t('gone', { defaultValue: 'Hi {{x}}', x: 7 }), 'Hi 7');
    assert.equal(lenient.t('absent'), 'absent');
    assert.deepEqual(seen, [['gone', 'Hi 7'], ['absent', undefined]]);
  });

  it('deep-merges bundles without mutating source objects or prototype chains', () => {
    const engine = createI18nEngine();
    const shell = { a: { x: 'shell-x', y: 'shell-y' } };
    const full = { a: { y: 'full-y', z: 'full-z' } };
    engine.init({ lng: 'en', resources: { en: shell } });
    engine.addResourceBundle('en', full, true, true);
    engine.addResourceBundle('en', JSON.parse('{"__proto__":{"polluted":"yes"}}'), true, true);

    assert.equal(engine.t('a.x'), 'shell-x');
    assert.equal(engine.t('a.y'), 'full-y');
    assert.equal(engine.t('a.z'), 'full-z');
    assert.equal(shell.a.y, 'shell-y');
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(engine.t('toString'), 'toString');
  });

  it('refuses a bundle that is not an object instead of registering an empty language', () => {
    // A locale chunk that resolves to undefined (Sentry WORLDMONITOR-1EC) must
    // fail loudly: registering it would make hasResourceBundle() true, so the
    // loader treats the language as loaded and never retries.
    const engine = createI18nEngine();
    engine.init({ lng: 'en', resources: { en: { greet: 'Hello' } } });
    for (const bad of [undefined, null, 'oops', ['a']]) {
      assert.throws(
        () => engine.addResourceBundle('fr', bad as unknown as Record<string, unknown>, true, true),
        /resource bundle for "fr" is not an object/,
      );
      assert.equal(engine.hasResourceBundle('fr'), false);
      assert.throws(
        () => engine.addResourceBundle('en', bad as unknown as Record<string, unknown>, true, true),
        /resource bundle for "en" is not an object/,
      );
    }
    assert.equal(engine.t('greet'), 'Hello');
  });

  it('does not silently collapse zh-TW into zh on missing keys', () => {
    const engine = createI18nEngine();
    engine.init({
      lng: 'zh-TW',
      fallbackLng: 'en',
      resources: {
        en: { onlyEn: 'English fallback', shared: 'EN' },
        zh: { onlyEn: 'Simplified leak', shared: 'CN' },
        'zh-TW': { shared: 'TW' },
      },
    });

    assert.equal(engine.t('shared'), 'TW');
    assert.equal(engine.t('onlyEn'), 'English fallback');
  });

  it('detectNavigatorLanguage picks the first supported preference', () => {
    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { languages: ['xx-YY', 'fr-CA', 'en-US'], language: 'en-US' },
    });
    try {
      const supported = new Set(['en', 'fr', 'zh', 'zh-TW']);
      const detected = detectNavigatorLanguage(supported, (tag) => tag.toLowerCase().split('-')[0] || 'en');
      assert.equal(detected, 'fr');
    } finally {
      if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
    }
  });

  it('pickSupportedLanguage skips unsupported query or stored tags instead of forcing English', () => {
    const supported = new Set(['en', 'fr', 'zh', 'zh-TW']);
    const normalize = (tag: string) => (tag.toLowerCase().startsWith('zh-tw') ? 'zh-TW' : tag.toLowerCase().split('-')[0] || 'en');
    assert.equal(pickSupportedLanguage(['xx', 'fr-CA'], supported, normalize), 'fr');
    assert.equal(pickSupportedLanguage([undefined, null, '', 'zh-TW'], supported, normalize), 'zh-TW');
    assert.equal(pickSupportedLanguage(['en-GB', 'fr'], supported, normalize), 'en');
    assert.equal(pickSupportedLanguage(['xx', 'klingon'], supported, normalize), null);
    assert.equal(pickSupportedLanguage([], supported, normalize), null);
  });
});
