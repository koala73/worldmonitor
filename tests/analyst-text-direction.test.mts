import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { textDirection } from '../src/utils/analyst-markdown.ts';

// ---------------------------------------------------------------------------
// #12017 — right-to-left answers
// ---------------------------------------------------------------------------

describe('textDirection (#12017)', () => {
  it('reads Arabic, Persian and Hebrew answers as rtl', () => {
    assert.equal(textDirection('الوضع في سوريا مستقر نسبياً اليوم.'), 'rtl');
    assert.equal(textDirection('وضعیت در ایران امروز آرام است.'), 'rtl');
    assert.equal(textDirection('המצב בישראל מתוח.'), 'rtl');
  });

  it('keeps an Arabic answer rtl when it opens with an English header and figures', () => {
    assert.equal(textDirection('**SITUATION**\nسجلت سوريا 76 نقطة (falling) على مؤشر عدم الاستقرار، مع استمرار التوتر في الشمال.'), 'rtl');
  });

  it('keeps English and other left-to-right answers ltr', () => {
    assert.equal(textDirection('**SITUATION**\nSyria scores 76 and is falling.'), 'ltr');
    assert.equal(textDirection('日本の状況は安定しています。'), 'ltr');
    assert.equal(textDirection(''), 'ltr');
    assert.equal(textDirection('42 [1]'), 'ltr');
  });

  it('counts Arabic-script letters, not Arabic-Indic digits', () => {
    assert.equal(textDirection('GDP ١٢٣٤٥٦'), 'ltr');
    assert.equal(textDirection('الناتج المحلي ١٢٣٤٥٦ GDP'), 'rtl');
  });

  it('keeps an English answer that quotes an Arabic name ltr', () => {
    assert.equal(textDirection('Protesters in Beirut chanted "ثورة" outside parliament on Friday.'), 'ltr');
  });
});
