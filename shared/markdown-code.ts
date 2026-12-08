/**
 * Fenced-code reading shared by the analyst's citation trim (server and
 * client) and its streaming Markdown balancer (client), so both agree on
 * which lines are code. No dependencies: it runs in the edge bundle.
 */

const LIST_MARKER_RE = /^(?:[-*+]|\d{1,9}[.)])[ \t]+/;
const FENCE_RE = /^(`{3,}|~{3,})(.*)$/;

/** A fence still open at the end of the text. */
export interface OpenFence {
  /** The opener's character, `` ` `` or `~`. */
  ch: string;
  /** The opener's length; a closer needs at least this many. */
  len: number;
  /**
   * The fence sits in a blockquote or list item. Markdown closes it when that
   * container ends, and a closer added at the top level would open a new block.
   */
  nested: boolean;
}

export interface FencedCodeScan {
  /** One entry per line: true for a fence delimiter or a line inside a fence. */
  codeLines: boolean[];
  open: OpenFence | null;
}

/** The line after its blockquote markers (`> `, nested), found in one pass. */
function stripQuoteMarkers(line: string): string {
  let at = 0;
  for (;;) {
    let i = at;
    while (i < line.length && i - at < 3 && line[i] === ' ') i += 1;
    if (line[i] !== '>') break;
    at = line[i + 1] === ' ' ? i + 2 : i + 1;
  }
  return at === 0 ? line : line.slice(at);
}

/** Columns of leading whitespace (a tab counts as four) and the rest of the line. */
function splitIndent(line: string): [number, string] {
  let width = 0;
  let i = 0;
  for (; i < line.length; i += 1) {
    if (line[i] === ' ') width += 1;
    else if (line[i] === '\t') width += 4;
    else break;
  }
  return [width, line.slice(i)];
}

/**
 * Find the fenced code blocks in `lines`.
 *
 * Follows CommonMark closely enough for streamed answers: a fence opens with
 * three or more backticks or tildes, indented at most three columns from its
 * container (a blockquote or a list item's content), and closes only with the
 * same character, at least as many of them, and nothing after. A backtick
 * fence whose info string holds a backtick is inline code, not a fence. A
 * delimiter indented four or more columns outside a list item is indented
 * code, not a fence. Linear: one pass over the lines.
 */
export function scanFencedCode(lines: readonly string[]): FencedCodeScan {
  const codeLines: boolean[] = [];
  let open: OpenFence | null = null;
  let openQuoted = false; // the open fence sits in a blockquote
  let openListContent = -1; // content column of the open fence's list item, or -1
  let listContent = -1; // content column of the current list item, or -1
  for (const raw of lines) {
    const unquoted = stripQuoteMarkers(raw);
    let [indent, body] = splitIndent(unquoted);
    // A fence in a container ends with it: a line outside the blockquote, or a
    // non-blank line indented less than the list item's content.
    if (open && ((openQuoted && unquoted === raw)
      || (openListContent >= 0 && body !== '' && indent < openListContent))) {
      open = null;
      listContent = -1;
    }
    let inList = false;
    if (!open) {
      const marker = indent <= 3 ? LIST_MARKER_RE.exec(body) : null;
      if (marker) {
        listContent = indent + marker[0].length;
        [indent, body] = [0, body.slice(marker[0].length)];
        inList = true;
      } else if (listContent >= 0 && indent >= listContent) {
        indent -= listContent;
        inList = true;
      } else if (body !== '' && indent === 0) {
        listContent = -1;
      }
    } else if (listContent >= 0 && indent >= listContent) {
      indent -= listContent;
    }
    const fence = indent <= 3 ? FENCE_RE.exec(body) : null;
    if (open) {
      codeLines.push(true);
      const run = fence?.[1] ?? '';
      if (fence && run[0] === open.ch && run.length >= open.len && (fence[2] ?? '').trim() === '') open = null;
      continue;
    }
    const run = fence?.[1] ?? '';
    if (!fence || (run[0] === '`' && (fence[2] ?? '').includes('`'))) {
      codeLines.push(false);
      continue;
    }
    codeLines.push(true);
    openQuoted = unquoted !== raw;
    openListContent = inList ? listContent : -1;
    open = { ch: run[0] ?? '', len: run.length, nested: inList || openQuoted };
  }
  return { codeLines, open };
}
