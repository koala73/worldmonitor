/**
 * Right-to-left layout for the brief carousel (Arabic, Persian).
 *
 * Satori 0.33.5 has no bidi algorithm: it lays every line out left to
 * right. With `direction: 'rtl'` it drops word spaces, leaves lines
 * left-aligned and draws mixed runs such as `المصدر · Reuters 27.05` in
 * the wrong order (#10906). HarfBuzz does shape a single Arabic word
 * correctly, so this module hands Satori nothing longer than one
 * single-direction run and does the ordering in flexbox instead:
 *
 *  - The Unicode Bidirectional Algorithm (bidi-js) resolves a level for
 *    every character, with a right-to-left paragraph direction.
 *  - Right-to-left text is cut at its spaces into words. Inside a word,
 *    each run of letters (with its marks and joiners) stays one piece so
 *    its letters join; every other right-to-left character is a piece of
 *    its own, mirrored when the algorithm says so (brackets).
 *  - A left-to-right run (`Reuters 27.05`, a number, a Latin name) is one
 *    piece in its own order, spaces included.
 *  - Words go in a `row-reverse` + `wrap` container with a word-space gap,
 *    and the pieces of a word in a `row-reverse` container with none. The
 *    first word sits on the right edge, Satori wraps the lines itself, and
 *    every line reads right to left.
 */

import bidiFactory, { type Bidi } from 'bidi-js';

let _bidi: Bidi | null = null;
const bidi = (): Bidi => (_bidi ??= bidiFactory());

// Hebrew and Arabic blocks, including presentation forms.
const STRONG_RTL_RE = /[\u{0590}-\u{08FF}\u{FB1D}-\u{FDFF}\u{FE70}-\u{FEFC}]/u;
// Characters that belong to the letter run around them: letters, combining
// marks (harakat), tatweel and the zero-width joiners (Persian ZWNJ).
const JOINING_RE = /[\p{L}\p{M}\u{0640}\u{200C}\u{200D}]/u;
// Arabic-script characters that can sit in a left-to-right run: Arabic-Indic
// and Persian digits and their separators. HarfBuzz shapes any run of Arabic
// script right to left, so each is drawn alone.
const ARABIC_SCRIPT_RE = /[\u{0600}-\u{06FF}\u{0750}-\u{077F}\u{08A0}-\u{08FF}\u{FB50}-\u{FDFF}\u{FE70}-\u{FEFF}]/u;
const SPACE_RE = /\s/u;
// Bidi control marks (ALM, LRM, RLM, embeddings, overrides, isolates). They
// have no glyph, and a font request for one could fail the render, so they
// are removed before the algorithm runs.
const BIDI_CONTROL_RE = /[\u{061C}\u{200E}\u{200F}\u{202A}-\u{202E}\u{2066}-\u{2069}]/gu;

/** `text` without bidi control marks. */
function stripBidiControls(text: string): string {
  return text.replace(BIDI_CONTROL_RE, '');
}

/** True when `text` holds right-to-left letters, so it is laid out right to left. */
export function hasRtl(text: string): boolean {
  return STRONG_RTL_RE.test(text);
}

/** A piece that stands for a word space inside one left-to-right run. */
const WORD_SPACE = ' ';

/**
 * A left-to-right run as pieces in right-to-left draw order. Arabic-script
 * characters are pieces of their own; the rest stays in runs. A space next
 * to an Arabic-script character becomes a WORD_SPACE piece, because the
 * pieces of a word are drawn with no gap between them.
 */
function ltrPieces(run: string): string[] {
  const parts = run.trim().match(new RegExp(`${ARABIC_SCRIPT_RE.source}|[^${ARABIC_SCRIPT_RE.source.slice(1, -1)}]+`, 'gu')) ?? [];
  const pieces: string[] = [];
  for (const part of parts) {
    const word = part.trim();
    if (SPACE_RE.test(part[0]!)) pieces.push(WORD_SPACE);
    if (word) pieces.push(word);
    if (word && SPACE_RE.test(part[part.length - 1]!)) pieces.push(WORD_SPACE);
  }
  return pieces.reverse();
}

/**
 * The words of `text` in logical order, each split into the pieces Satori
 * draws one by one, in right-to-left draw order (the first piece is the
 * rightmost). Each piece's own characters are in the order Satori must draw
 * them. Exported for tests.
 */
export function rtlWords(input: string): string[][] {
  const text = stripBidiControls(input);
  const { levels } = bidi().getEmbeddingLevels(text, 'rtl');
  const mirrored = bidi().getMirroredCharactersMap(text, levels);
  const words: string[][] = [];
  let word: string[] = [];
  let piece = '';
  let pieceKind: 'ltr' | 'letters' | null = null;

  const endPiece = () => {
    if (pieceKind === 'ltr') word.push(...ltrPieces(piece));
    else if (piece) word.push(piece);
    piece = '';
    pieceKind = null;
  };
  const endWord = () => {
    endPiece();
    if (word.length > 0) words.push(word);
    word = [];
  };

  // Walk code units so indices match bidi-js; keep surrogate pairs together.
  for (let i = 0; i < text.length; i += 1) {
    const start = i;
    const ch = String.fromCodePoint(text.codePointAt(i)!);
    const level = levels[i]!;
    i += ch.length - 1;
    if (level % 2 === 0) {
      // Left-to-right run: one piece in its own order, spaces included.
      if (pieceKind !== 'ltr') endPiece();
      pieceKind = 'ltr';
      piece += ch;
    } else if (SPACE_RE.test(ch)) {
      endWord();
    } else if (JOINING_RE.test(ch)) {
      if (pieceKind !== 'letters') endPiece();
      pieceKind = 'letters';
      piece += ch;
    } else {
      endPiece();
      piece = mirrored.get(start) ?? ch;
      endPiece();
    }
  }
  endWord();
  // A left-to-right run can end in spaces that sit between it and the next
  // right-to-left word; those are the word gap, not part of the run. A
  // WORD_SPACE piece is a space inside the run and stays.
  return words
    .map((w) => w.map((p) => (p === WORD_SPACE ? p : p.trim())).filter(Boolean))
    .filter((w) => w.length > 0)
    .map(foldLtrRun);
}

/**
 * A word made of a multi-word left-to-right run and the punctuation around
 * it, with no right-to-left script, as one piece in visual order. A run wider
 * than the line wraps inside its own box; as one text, the punctuation stays
 * at the run's ends and Satori wraps it like any left-to-right text.
 */
function foldLtrRun(word: string[]): string[] {
  if (word.length < 2 || !word.some((p) => p !== WORD_SPACE && SPACE_RE.test(p))) return word;
  const visual = [...word].reverse().join('');
  return STRONG_RTL_RE.test(visual) || ARABIC_SCRIPT_RE.test(visual) ? word : [visual];
}

type CarouselStyle = Record<string, unknown>;
/** A Satori element as the carousel builds it: a tag, its style and children. */
export type CarouselNode = {
  type: string;
  props: { style?: CarouselStyle; children?: CarouselChild | CarouselChild[]; [prop: string]: unknown };
};
type CarouselChild = CarouselNode | string | number | boolean | null | undefined;

const box = (children: CarouselChild[], style: CarouselStyle): CarouselNode => ({ type: 'div', props: { style: { display: 'flex', ...style }, children } });

// Satori's `normal` line height follows each face's own metrics, and the
// Arabic face is taller than the Latin one, so its words would sit lower.
// A fixed line height puts both on one baseline.
const RTL_LINE_HEIGHT = 1.2;
// The width of a word space: the gap between words and a WORD_SPACE piece.
const WORD_GAP = '0.28em';

/**
 * The Satori element that draws `text` right to left. With `wrap` it breaks
 * lines between words; Satori measures a wrapping box at its narrowest when
 * nothing fixes its width, so text sized by its content (a row item) passes
 * `wrap: false`. layoutRtl passes `lineHeight` only when no ancestor sets
 * one; without it the text inherits the ancestor's.
 */
export function rtlTextElement(text: string, wrap = true, lineHeight?: number): CarouselNode {
  const piece = (p: string): CarouselNode => (p === WORD_SPACE
    ? { type: 'div', props: { style: { width: WORD_GAP } } }
    // A multi-word left-to-right run that wraps keeps its lines on the right edge.
    : { type: 'div', props: { ...(SPACE_RE.test(p) ? { style: { textAlign: 'right' } } : {}), children: p } });
  const words = rtlWords(text).map((pieces) => (pieces.length === 1
    ? piece(pieces[0]!)
    : box(pieces.map(piece), { flexDirection: 'row-reverse' })));
  return box(words, {
    flexDirection: 'row-reverse',
    columnGap: WORD_GAP,
    ...(wrap ? { flexWrap: 'wrap' } : {}),
    ...(lineHeight === undefined ? {} : { lineHeight }),
  });
}

const isRow = (style: CarouselStyle | undefined): boolean => style?.display === 'flex' && (style.flexDirection === undefined || style.flexDirection === 'row' || style.flexDirection === 'row-reverse');

/**
 * Turns a carousel page tree into its right-to-left form, in place: rows
 * run right to left, text blocks in a column sit on its right edge, and
 * every string with right-to-left letters becomes an rtlTextElement.
 * `rowItem` is true when `node` is an item of a row. A node with `lang: 'en'`
 * holds English text and keeps its left-to-right layout.
 */
export function layoutRtl(node: CarouselChild, rowItem = false, inheritedLineHeight = false): void {
  if (!node || typeof node !== 'object' || node.props?.lang === 'en') return;
  const style = node.props?.style;
  const lineHeightSet = inheritedLineHeight || style?.lineHeight !== undefined;
  if (style?.display === 'flex' && (style.flexDirection === undefined || style.flexDirection === 'row')) style.flexDirection = 'row-reverse';
  const row = isRow(style);
  const column = style?.display === 'flex' && style.flexDirection === 'column';
  // Text in a row item that does not grow is sized by its content.
  const wrap = !rowItem || style?.flex !== undefined;
  const children = node.props?.children;
  const list = Array.isArray(children) ? children : [children];
  const mapped = list.map((c) => {
    if (typeof c === 'string') {
      if (!hasRtl(c)) return stripBidiControls(c);
      // Satori refuses a text block whose child has several children; as a
      // column the block also stretches the words to its full width.
      if (node.props.style?.display === undefined) node.props.style = { ...node.props.style, display: 'flex', flexDirection: 'column' };
      return rtlTextElement(c, wrap && !row, lineHeightSet ? undefined : RTL_LINE_HEIGHT);
    }
    if (c && typeof c === 'object') {
      const cs = c.props?.style;
      if (column && cs && cs.alignSelf === undefined) {
        // A capped block keeps a definite width, so its words wrap at the cap.
        if (cs.maxWidth !== undefined) Object.assign(cs, { width: '100%', alignSelf: 'flex-end' });
        // A Latin-only block (the wordmark) moves to the right edge.
        else if (typeof c.props.children === 'string' && !hasRtl(c.props.children)) cs.alignSelf = 'flex-end';
      }
      layoutRtl(c, row, lineHeightSet);
    }
    return c;
  });
  if (Array.isArray(children)) node.props.children = mapped;
  else if (children !== undefined) node.props.children = mapped[0];
}
