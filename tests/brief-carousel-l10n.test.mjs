// Carousel images for localized briefs: owned font loading, script-aware
// typography, safe headline cuts, and no silent @vercel/og font fallback.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  CarouselFontError,
  buildCarouselTree,
  carouselGlyphText,
  carouselPageText,
  loadCarouselFonts,
  renderCarouselImageResponse,
} from '../server/_shared/brief-carousel-render.ts';
import { rtlTextElement, rtlWords } from '../server/_shared/brief-carousel-bidi.ts';
import { CAROUSEL_FIXTURES } from './fixtures/brief-carousel-fonts/envelopes.mjs';
import { installFontStub } from './fixtures/brief-carousel-fonts/stub.mjs';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const PAGES = ['cover', 'threads', 'story'];
const allText = (env) => PAGES.flatMap((p) => carouselPageText(env, p));
const unique = (env, tag) => ({ ...env, data: { ...env.data, stories: [{ ...env.data.stories[0], headline: `${env.data.stories[0].headline} ${tag}` }] } });

function styles(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.props?.style) out.push(node.props.style);
  const c = node.props?.children;
  (Array.isArray(c) ? c : [c]).forEach((n) => styles(n, out));
  return out;
}

async function assertPng(res, label) {
  assert.equal(res.status, 200, label);
  const buf = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...buf.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47], `${label}: PNG magic`);
  assert.ok(buf.byteLength > 5_000 && buf.byteLength < 500_000, `${label}: ${buf.byteLength} B`);
}

describe('carouselPageText', () => {
  it('lists every string each page draws', () => {
    const env = CAROUSEL_FIXTURES.en;
    const cover = carouselPageText(env, 'cover');
    for (const s of ['WORLDMONITOR', 'ISSUE Nº 27.05', '27 May 2026', 'WorldMonitor', 'Brief.', 'Good evening', 'Open for full brief']) assert.ok(cover.includes(s), `cover: ${s}`);
    const threads = carouselPageText(env, 'threads');
    for (const s of ['Energy —', env.data.digest.threads[0].teaser, "Today's Threads"]) assert.ok(threads.includes(s), `threads: ${s}`);
    const story = carouselPageText(env, 'story');
    for (const s of ['Energy', 'IR', 'high', env.data.stories[0].headline, 'Source · Reuters']) assert.ok(story.includes(s), `story: ${s}`);
  });
});

describe('loadCarouselFonts', () => {
  it('English and Latin-1 French request no font at all', async () => {
    // The "open" arrow is drawn as a vector, so the base Latin file covers the whole cover.
    for (const lang of ['en', 'fr']) {
      const log = installFontStub();
      const fonts = await loadCarouselFonts(allText(CAROUSEL_FIXTURES[lang]), lang);
      assert.deepEqual(log.loader, [], `${lang}: no extra font request`);
      assert.deepEqual(fonts, []);
      assert.ok(!allText(CAROUSEL_FIXTURES[lang]).join('').includes('→'), `${lang}: no arrow glyph in the drawn text`);
    }
  });

  it('Russian, Greek, Japanese, Hindi, Thai, Arabic and Persian each request their mapped family once', async () => {
    const expected = { ru: 'Noto+Serif', el: 'Noto+Serif', ja: 'Noto+Sans+JP', hi: 'Noto+Sans+Devanagari', th: 'Noto+Sans+Thai', zh: 'Noto+Sans+SC', ko: 'Noto+Sans+KR', ar: 'Noto+Sans+Arabic', fa: 'Noto+Sans+Arabic' };
    for (const [lang, family] of Object.entries(expected)) {
      const log = installFontStub();
      const fonts = await loadCarouselFonts(allText(unique(CAROUSEL_FIXTURES[lang], `${lang}-once`)), lang);
      assert.equal(log.loader.filter((f) => f === family).length, 1, `${lang}: ${family} once`);
      assert.equal(new Set(log.loader).size, log.loader.length, `${lang}: no family twice`);
      const cjk = fonts.find((f) => f.name === family.replaceAll('+', ''));
      if (lang === 'ja') assert.equal(cjk.lang, 'ja-JP');
      if (lang === 'zh') assert.equal(cjk.lang, 'zh-CN');
      // Persian ZWNJ comes from the Arabic subset, not from a Noto Serif request.
      if (lang === 'fa') assert.deepEqual(log.loader, ['Noto+Sans+Arabic']);
    }
  });

  it('a failed or timed-out fetch throws CarouselFontError', async () => {
    installFontStub({ fail: 'Noto+Sans+JP' });
    await assert.rejects(loadCarouselFonts(['日本 fail'], 'ja'), (err) => err instanceof CarouselFontError && err.family === 'Noto+Sans+JP');
    installFontStub({ timeout: 'Noto+Sans+Thai' });
    await assert.rejects(loadCarouselFonts(['ไทย timeout'], 'th'), (err) => err instanceof CarouselFontError && /timed out/.test(err.message));
  });

  it('routes supplementary-plane Han to the language Han family', async () => {
    // U+20BB7 is a Japanese name character above U+FFFF.
    const log = installFontStub();
    await assert.rejects(loadCarouselFonts(['\u{20BB7}野家'], 'ja'), CarouselFontError);
    assert.ok(log.loader.includes('Noto+Sans+JP'), 'requested from the Japanese family');
    assert.ok(!log.loader.includes('Noto+Serif'), 'not from the Latin serif');
  });

  it('a downloaded subset that lacks a requested character throws CarouselFontError', async () => {
    // The fixture JP font is a subset of the fixture text, so U+20BB7 is absent:
    // the same as Google omitting a character the family does not have.
    installFontStub();
    await assert.rejects(
      loadCarouselFonts(['\u{20BB7}野家'], 'ja'),
      (err) => err instanceof CarouselFontError && err.family === 'Noto+Sans+JP' && /U\+20BB7/.test(err.message),
    );
    // Characters the subset has load normally.
    const fonts = await loadCarouselFonts(allText(CAROUSEL_FIXTURES.ja), 'ja');
    assert.ok(fonts.some((f) => f.name === 'NotoSansJP'));
  });
});

describe('carousel glyph text', () => {
  const withHeadline = (env, headline) => ({ ...env, data: { ...env.data, stories: [{ ...env.data.stories[0], headline }] } });

  it('uppercases only the rows the layout uppercases', async () => {
    // "µ" is in the base file; its uppercase "Μ" (Greek) is not. The headline is not uppercased.
    const env = withHeadline(CAROUSEL_FIXTURES.en, 'Particles under 5 µm found in drinking water samples');
    const log = installFontStub();
    for (const page of PAGES) assert.deepEqual(await loadCarouselFonts(carouselGlyphText(env, page), 'en'), [], page);
    assert.deepEqual(log.loader, []);
    // An uppercased row is drawn in capitals, so its capitals are what the font needs.
    assert.ok(carouselGlyphText(CAROUSEL_FIXTURES.en, 'cover').includes('GOOD EVENING'));
  });

  it('drops emoji the base font cannot draw, so one in a headline does not fail the render', async () => {
    const env = withHeadline(CAROUSEL_FIXTURES.en, 'Iran 🇮🇷 talks resume 👩\u200D🔬 in Geneva ✈️ today™');
    const text = carouselPageText(env, 'story').join(' ');
    assert.ok(!/\p{Regional_Indicator}|\u{1F469}|\u2708/u.test(text), text);
    assert.ok(text.includes('Iran talks resume in Geneva today™'), text);
    const log = installFontStub();
    const res = await renderCarouselImageResponse(env, 'story');
    assert.equal(res.status, 200);
    assert.deepEqual(log.loader, []);
  });
});

describe('localized carousel renders', () => {
  const RENDER_TIMEOUT = 60_000;

  it('each fixture language renders to a valid PNG and the vendored fallback fetches no font', { timeout: RENDER_TIMEOUT }, async () => {
    const log = installFontStub();
    for (const [lang, env] of Object.entries(CAROUSEL_FIXTURES)) {
      const pages = ['en', 'ja', 'ar', 'fa'].includes(lang) ? PAGES : ['story'];
      for (const page of pages) await assertPng(await renderCarouselImageResponse(env, page), `${lang}/${page}`);
    }
    assert.deepEqual(log.vendored, [], 'every drawn character must be covered before Satori asks @vercel/og');
  });

  it('non-Latin scripts drop letter-spacing, uppercase and italic from the element tree', () => {
    for (const lang of ['ja', 'zh', 'ko', 'hi', 'th', 'ar', 'fa']) {
      for (const page of PAGES) {
        const all = styles(buildCarouselTree(CAROUSEL_FIXTURES[lang], page));
        assert.ok(all.every((s) => !('letterSpacing' in s) && !('textTransform' in s) && s.fontStyle !== 'italic'), `${lang}/${page}`);
      }
    }
    for (const lang of ['en', 'ru', 'el']) {
      const all = styles(buildCarouselTree(CAROUSEL_FIXTURES[lang], 'cover'));
      assert.ok(all.some((s) => s.textTransform === 'uppercase') && all.some((s) => s.fontStyle === 'italic'), `${lang} keeps Latin typography`);
    }
  });

  it('Thai text carries word-break marks so Satori can wrap it', () => {
    const story = carouselPageText(CAROUSEL_FIXTURES.th, 'story');
    assert.ok(story.some((s) => s.includes('\u200B')));
    assert.ok(!carouselPageText(CAROUSEL_FIXTURES.ja, 'story').some((s) => s.includes('\u200B')));
  });

  it('the story headline is cut with truncateForDisplay and never splits a character', () => {
    const ja = CAROUSEL_FIXTURES.ja;
    const longJa = { ...ja, data: { ...ja.data, stories: [{ ...ja.data.stories[0], headline: ja.data.stories[0].headline.repeat(3) }] } };
    const jaHeadline = carouselPageText(longJa, 'story')[3];
    assert.ok(jaHeadline.endsWith('…'));
    assert.ok([...new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(jaHeadline)].length <= 80);
    const emoji = { ...CAROUSEL_FIXTURES.en, data: { ...CAROUSEL_FIXTURES.en.data, stories: [{ ...CAROUSEL_FIXTURES.en.data.stories[0], headline: '🇮🇷'.repeat(200) }] } };
    const cut = carouselPageText(emoji, 'story')[3];
    assert.ok(cut.endsWith('…'));
    assert.equal(cut.slice(0, -1).length % 4, 0, 'flag emoji are never split');
    assert.equal(carouselPageText(CAROUSEL_FIXTURES.en, 'story')[3], CAROUSEL_FIXTURES.en.data.stories[0].headline);
  });
});

describe('right-to-left carousel', () => {
  const RTL_LETTER = /[\p{Script=Arabic}\p{Script=Hebrew}]/u;
  // The words of `text` as drawn: the first piece of each word is its rightmost.
  const drawn = (text) => rtlWords(text).map((w) => w.join('|'));

  it('keeps word order, joins left-to-right runs and keeps their order', () => {
    // Satori 0.33.5 drew this run in the wrong order (#10906).
    assert.deepEqual(drawn('المصدر · Reuters 27.05'), ['المصدر', '·', 'Reuters 27.05']);
    assert.deepEqual(drawn('27 مايو 2026'), ['27', 'مايو', '2026']);
    assert.deepEqual(drawn('خام Brent عند 84.20 دولارًا'), ['خام', 'Brent', 'عند', '84.20', 'دولارًا']);
  });

  it('mirrors brackets and places neutrals by the bidi algorithm', () => {
    // An opening bracket at the start of a right-to-left run is drawn as ")".
    assert.deepEqual(drawn('(تقرير 27 مايو)'), [')|تقرير', '27', 'مايو|(']);
    // After Arabic letters a number is an Arabic number, so "%" stays right to left (left of the number).
    assert.deepEqual(drawn('بنسبة 12.5%'), ['بنسبة', '12.5|%']);
    assert.deepEqual(drawn('معًا.'), ['معًا|.']);
  });

  it('draws Persian digits left to right, one by one, so HarfBuzz cannot reverse them', () => {
    assert.deepEqual(drawn('در ۸۴٫۲۰ دلار'), ['در', '۰|۲|٫|۴|۸', 'دلار']);
  });

  it('keeps the space between Latin text and Persian digits in one left-to-right run', () => {
    // Persian digits after Latin letters join the Latin run, and the digits
    // are drawn one by one, so a space beside them is a piece of its own. The
    // run stays one word, so a line never breaks inside it.
    assert.deepEqual(drawn('نفت Brent ۸۴٫۲۰ دلار'), ['نفت', '۰|۲|٫|۴|۸| |Brent', 'دلار']);
    assert.deepEqual(drawn('گوشی iPhone ۱۶ Pro'), ['گوشی', 'Pro| |۶|۱| |iPhone']);
    assert.deepEqual(drawn('در Q۳ 2026 و'), ['در', '2026| |۳|Q', 'و']);
  });

  it('leaves the line height to an ancestor that sets one', () => {
    // Walks the tree and returns each right-to-left text box (the word row
    // with a word-space gap) with whether an ancestor sets lineHeight.
    const textBoxes = (node, inherited = false, out = []) => {
      if (!node || typeof node !== 'object') return out;
      const style = node.props?.style ?? {};
      if (style.columnGap === '0.28em') out.push({ style, inherited });
      const set = inherited || style.lineHeight !== undefined;
      const kids = node.props?.children;
      for (const c of Array.isArray(kids) ? kids : [kids]) textBoxes(c, set, out);
      return out;
    };
    for (const lang of ['ar', 'fa']) {
      for (const page of PAGES) {
        const boxes = textBoxes(buildCarouselTree(CAROUSEL_FIXTURES[lang], page));
        assert.ok(boxes.length > 0, `${lang}/${page}: no right-to-left text`);
        for (const { style, inherited } of boxes) {
          if (inherited) assert.equal(style.lineHeight, undefined, `${lang}/${page}: overrides an ancestor line height`);
          else assert.equal(style.lineHeight, 1.2, `${lang}/${page}: no line height`);
        }
      }
    }
  });

  it('keeps ZWNJ inside its word so the letters around it shape as one run', () => {
    assert.deepEqual(drawn('می\u{200C}کند'), ['می\u{200C}کند']);
  });

  it('draws a multi-word Latin run and the punctuation around it as one right-aligned text', () => {
    // A run wider than the line wraps inside its own box. Split into pieces,
    // the quotes landed at the wrong ends and the lines sat on the left.
    const text = 'قال "The Federal Reserve will continue to monitor inflation closely and act as appropriate" يوم الخميس';
    assert.deepEqual(drawn(text), ['قال', '"The Federal Reserve will continue to monitor inflation closely and act as appropriate"', 'يوم', 'الخميس']);
    // Mirrored brackets fold in visual order.
    assert.deepEqual(drawn('بيان (The International Atomic Energy Agency) اليوم'), ['بيان', '(The International Atomic Energy Agency)', 'اليوم']);
    const runs = [];
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.props?.children === '"The Federal Reserve will continue to monitor inflation closely and act as appropriate"') runs.push(node.props.style);
      const kids = node.props?.children;
      (Array.isArray(kids) ? kids : [kids]).forEach(walk);
    };
    walk(rtlTextElement(text));
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.textAlign, 'right');
  });

  it('drops bidi control marks, which have no glyph, so they start no font request', async () => {
    assert.deepEqual(drawn('\u{200F}قال\u{200E} Reuters\u{200F} \u{2067}اليوم\u{2069}\u{061C}'), ['قال', 'Reuters', 'اليوم']);
    const env = CAROUSEL_FIXTURES.fa;
    const marked = {
      ...env,
      data: {
        ...env.data,
        digest: { ...env.data.digest, greeting: `\u{200F}${env.data.digest.greeting}` },
        stories: [{ ...env.data.stories[0], headline: `\u{200F}${env.data.stories[0].headline}\u{200E}`, source: 'Reuters\u{200F}' }],
      },
    };
    for (const page of PAGES) {
      for (const text of carouselGlyphText(marked, page)) assert.ok(!/[\u{061C}\u{200E}\u{200F}\u{202A}-\u{202E}\u{2066}-\u{2069}]/u.test(text), `${page}: ${JSON.stringify(text)}`);
    }
    const log = installFontStub();
    for (const page of PAGES) await assertPng(await renderCarouselImageResponse(unique(marked, `rlm-${page}`), page), `fa/${page}`);
    // Earlier renders may have cached the Arabic subset; no other family is asked for.
    assert.ok(log.loader.every((family) => family === 'Noto+Sans+Arabic'), JSON.stringify(log.loader));
    assert.deepEqual(log.vendored, []);
  });

  it('hands Satori only single-direction words and lays rows out right to left', () => {
    for (const lang of ['ar', 'fa']) {
      for (const page of PAGES) {
        const tree = buildCarouselTree(CAROUSEL_FIXTURES[lang], page);
        for (const text of carouselPageText(CAROUSEL_FIXTURES[lang], page)) {
          if (!RTL_LETTER.test(text)) continue;
          assert.ok(!/\s/u.test(text) && !/\p{Script=Latin}/u.test(text), `${lang}/${page}: ${JSON.stringify(text)}`);
        }
        const all = styles(tree);
        assert.ok(all.every((s) => s.display !== 'flex' || s.flexDirection === 'row-reverse' || s.flexDirection === 'column'), `${lang}/${page}: a row runs left to right`);
        assert.ok(all.some((s) => s.flexWrap === 'wrap'), `${lang}/${page}: text wraps`);
      }
    }
  });

  it('a story left in English keeps its own left-to-right layout inside an Arabic or Thai brief', async () => {
    const teaser = 'U.S. officials said the strait (Hormuz) stays open.';
    const headline = `U.S. officials said the strait stays open while insurers reprice Gulf risk (again). ${'Tanker owners wait. '.repeat(6)}`.trim();
    const partial = (lang) => {
      const env = structuredClone(CAROUSEL_FIXTURES[lang]);
      env.data.digest.threads = [...env.data.digest.threads, { tag: 'Energy', teaser, lang: 'en' }];
      Object.assign(env.data.stories[0], { category: 'Energy', headline, lang: 'en' });
      return env;
    };
    const englishNodes = (node, out = []) => {
      if (!node || typeof node !== 'object') return out;
      if (node.props?.lang === 'en') out.push(node);
      const c = node.props?.children;
      (Array.isArray(c) ? c : [c]).forEach((n) => englishNodes(n, out));
      return out;
    };
    for (const lang of ['ar', 'th', 'ja']) {
      const env = partial(lang);
      const [row, ...others] = englishNodes(buildCarouselTree(env, 'threads'));
      assert.equal(others.length, 0, `${lang}: only the English thread is marked`);
      assert.notEqual(row.props.style.flexDirection, 'row-reverse');
      assert.deepEqual(row.props.children.map((n) => n.props.children), ['Energy —', teaser]);
      const [tag, title] = englishNodes(buildCarouselTree(env, 'story'));
      assert.equal(tag.props.children, 'Energy');
      // Cut like English text: at a word, not at the 80-character limit for Japanese.
      assert.ok(title.props.children.length > 100 && headline.startsWith(title.props.children.slice(0, -1)), title.props.children);
    }
    installFontStub();
    for (const page of ['threads', 'story']) await assertPng(await renderCarouselImageResponse(partial('ar'), page), `ar partial/${page}`);
  });

  it('keeps the left-to-right layout for other languages', () => {
    for (const lang of ['en', 'fr', 'ja']) {
      assert.ok(styles(buildCarouselTree(CAROUSEL_FIXTURES[lang], 'story')).every((s) => s.flexDirection !== 'row-reverse'), lang);
    }
  });
});
