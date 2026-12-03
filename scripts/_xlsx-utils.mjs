import { spawnSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import * as XLSX from '@e965/xlsx';

const MAX_EXCEL_ROW = 1_048_575;
const MAX_EXCEL_COL = 16_383;
const DEFAULT_MAX_EXPANDED_BYTES = 100_000_000;
// The heaviest live workbook (BoE 2016-2024, 9 MB) parses in about 2 s within 128 MB.
const DEFAULT_MAX_PARSE_HEAP_MB = 256;
const DEFAULT_MAX_PARSE_MS = 60_000;
const EOCD_SEARCH_WINDOW = 65_557;
const XLSX_URL = import.meta.resolve('@e965/xlsx');
// Runs in a child: parse stdin with the given options, report a parse error on
// stdout with exit code 2, and discard the workbook.
const PARSE_PROBE = `
const XLSX = await import(process.argv[1]);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
try {
  XLSX.read(new Uint8Array(Buffer.concat(chunks)), JSON.parse(process.argv[2]));
} catch (err) {
  process.stdout.write(String(err?.message ?? err));
  process.exitCode = 2;
}`;

function hasZip64Extra(view, at, length) {
  const end = at + length;
  while (at + 4 <= end) {
    if (view.getUint16(at, true) === 0x0001) return true;
    at += 4 + view.getUint16(at + 2, true);
  }
  return false;
}

/**
 * Throws unless the XLSX ZIP expands to at most `maxBytes` the way `@e965/xlsx`
 * reads it (CWE-789). SheetJS picks the last end-of-central-directory record,
 * walks its entry count, trusts each local file header's sizes (and ZIP64
 * extras) over the central directory, and inflates from the local header's
 * data start until the deflate stream ends, growing without bound when the
 * local size is 0. So this guard follows the same records, rejects every shape
 * where the two views can differ, and measures real output with a bounded
 * inflate instead of trusting declared sizes. Header and name bytes count too,
 * since SheetJS builds one path string per record, and every record must own
 * its local header. A missing [Content_Types].xml makes SheetJS re-read an
 * inner Index.zip that this walk never measured, and any .iwa part sends it to
 * an unbounded Apple Numbers Snappy decoder first, so both are refused.
 */
function assertXlsxZipWithin(input, maxBytes) {
  const bad = (why) => new Error(`not a readable XLSX ZIP (${why})`);
  const len = input.byteLength;
  if (len < 22 || input[0] !== 0x50 || input[1] !== 0x4b || input[2] !== 0x03 || input[3] !== 0x04) {
    throw bad('signature');
  }
  const view = new DataView(input.buffer, input.byteOffset, len);
  const buf = Buffer.from(input.buffer, input.byteOffset, len);

  // SheetJS scans backwards from the last byte for the first EOCD signature.
  let eocd = -1;
  for (let i = len - 4; i >= Math.max(0, len - EOCD_SEARCH_WINDOW); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0 || eocd + 22 > len) throw bad('end of central directory');
  if (eocd >= 20 && view.getUint32(eocd - 20, true) === 0x07064b50) throw bad('ZIP64');

  const count = view.getUint16(eocd + 8, true);
  if (count !== view.getUint16(eocd + 10, true)) throw bad('entry count');
  let at = view.getUint32(eocd + 16, true);
  let total = 0;
  let largestPart = 0;
  const locals = new Set();
  let hasContentTypes = false;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > len || view.getUint32(at, true) !== 0x02014b50) throw bad('central directory');
    const cdUncompressed = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const local = view.getUint32(at + 42, true);
    if (at + 46 + nameLength + extraLength > len) throw bad('central directory');
    if (hasZip64Extra(view, at + 46 + nameLength, extraLength)) throw bad('ZIP64');
    const name = buf.subarray(at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + view.getUint16(at + 32, true);

    if (locals.has(local) || local + 30 > len || view.getUint32(local, true) !== 0x04034b50) throw bad('local header');
    locals.add(local);
    const method = view.getUint16(local + 8, true);
    const localCompressed = view.getUint32(local + 18, true);
    const localUncompressed = view.getUint32(local + 22, true);
    const localNameLength = view.getUint16(local + 26, true);
    const localExtraLength = view.getUint16(local + 28, true);
    const start = local + 30 + localNameLength + localExtraLength;
    if (start > len) throw bad('local header');
    if (hasZip64Extra(view, local + 30 + localNameLength, localExtraLength)) throw bad('ZIP64');
    if (!buf.subarray(local + 30, local + 30 + localNameLength).equals(name)) throw bad('local header');
    const entryName = name.toString('latin1');
    if (entryName === '[Content_Types].xml') hasContentTypes = true;
    if (/\.iwa$/i.test(entryName)) throw bad('Numbers');
    total += 46 + nameLength + extraLength + 30 + localNameLength + localExtraLength;

    // A preallocation from either declared size counts even if the stream is short.
    let produced;
    if (method === 0) {
      produced = Math.min(localCompressed, len - start);
    } else if (method === 8) {
      const left = maxBytes - total;
      try {
        produced = inflateRawSync(buf.subarray(start), { maxOutputLength: Math.max(1, left + 1) }).length;
      } catch (err) {
        if (err?.code !== 'ERR_BUFFER_TOO_LARGE') throw bad(err.message);
        produced = left + 1;
      }
    } else {
      throw bad(`compression method ${method}`);
    }
    const partBytes = Math.max(produced, localUncompressed, cdUncompressed);
    largestPart = Math.max(largestPart, partBytes);
    total += partBytes;
    if (total > maxBytes) throw new Error(`workbook ZIP expands past ${maxBytes} bytes`);
  }
  if (!hasContentTypes) throw bad('content types');
  return { largestPart };
}

/**
 * Throws unless SheetJS can parse `input` with `readOptions` within `maxHeapMb`
 * of heap and `maxMs` of wall time (CWE-400, CWE-789). What SheetJS allocates
 * follows the elements it reads, not the bytes they inflate to: every cell a
 * <hyperlink ref> spans becomes a cell object, so 2 KB can ask for 17 billion,
 * and defined names, styles, relationships and shared strings cost 66 to 450
 * bytes of heap per tag. SheetJS also finds parts through content types and
 * relationships rather than fixed paths. So no count taken before the parse
 * bounds it; the same parse runs first in a child process that is killed at
 * either limit, and the caller parses only after the child finished.
 */
function assertParseWithin(input, readOptions, maxHeapMb, maxMs) {
  const run = spawnSync(process.execPath, [
    `--max-old-space-size=${maxHeapMb}`, '--input-type=module', '-e', PARSE_PROBE, XLSX_URL, JSON.stringify(readOptions),
  ], { input, timeout: maxMs, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 64 * 1024 });
  if (run.status === 0) return;
  if (run.error?.code === 'ETIMEDOUT') throw new Error(`workbook parse exceeded ${maxMs} ms`);
  if (run.error) throw run.error;
  if (run.status === 2) throw new Error(run.stdout.toString() || 'workbook parse failed');
  throw new Error(`workbook parse exceeded ${maxHeapMb} MB of heap (${run.signal ?? `exit ${run.status}`})`);
}

/**
 * Parse an XLSX buffer/Uint8Array with UTC dates and minimal metadata overhead.
 * Rejects anything that is not a ZIP, any ZIP that would expand past
 * `maxExpandedBytes` (default 100 MB) inside SheetJS, and any workbook whose
 * parse needs more than `maxParseHeapMb` (default 256) of heap or
 * `maxParseMs` (default 60 s).
 */
export function readXlsxWorkbook(bytes, options = {}) {
  const {
    maxExpandedBytes = DEFAULT_MAX_EXPANDED_BYTES,
    maxParseHeapMb = DEFAULT_MAX_PARSE_HEAP_MB,
    maxParseMs = DEFAULT_MAX_PARSE_MS,
    ...xlsxOptions
  } = options;
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const { largestPart } = assertXlsxZipWithin(input, maxExpandedBytes);
  const readOptions = {
    type: 'array',
    cellDates: true,
    UTC: true,
    cellFormula: false,
    cellHTML: false,
    cellStyles: false,
    dense: false,
    ...xlsxOptions,
  };
  assertParseWithin(input, readOptions, maxParseHeapMb, maxParseMs);
  // SheetJS parses a worksheet part once per <sheet> that references it, so the
  // ZIP total undercounts a workbook that lists one large part many times.
  // Charge every listed sheet at the largest part's size before the full parse.
  const sheetCount = XLSX.read(input, { type: 'array', bookSheets: true }).SheetNames.length;
  if (sheetCount * largestPart > maxExpandedBytes) {
    throw new Error(`workbook ZIP expands past ${maxExpandedBytes} bytes`);
  }
  return XLSX.read(input, readOptions);
}

export function xlsxCellValue(cell, { preserveErrors = false } = {}) {
  if (!cell || cell.t === 'z') return undefined;
  if (cell.t === 'e') return preserveErrors ? (cell.w ?? '#ERROR!') : undefined;
  return cell.v;
}

export function xlsxSheetBounds(sheet) {
  const ref = sheet?.['!fullref'] ?? sheet?.['!ref'];
  if (!ref) return { rowCount: 0, colCount: 0, range: null };
  const range = XLSX.utils.decode_range(ref);
  return {
    rowCount: range.e.r + 1,
    colCount: range.e.c + 1,
    range,
  };
}

/**
 * The caps apply to real cells, which the per-cell loop checks. A declared
 * `<dimension>` (`!ref`) can be stale or tool-inflated on a legitimate file, so
 * it is not trusted on its own. Only when SheetJS truncated the sheet
 * (`sheetRows`, which sets `!fullref`) are the dropped cells invisible to that
 * loop, so the declared full range is the only evidence left.
 */
function assertTruncatedBoundsWithin(sheet, maxRows, maxCols, sizeLimitError) {
  if (!sheet?.['!fullref']) return;
  const { rowCount, colCount } = xlsxSheetBounds(sheet);
  if ((maxRows != null && rowCount > maxRows) || (maxCols != null && colCount > maxCols)) {
    throw new Error(sizeLimitError);
  }
}

/**
 * Extract 0-indexed row arrays from a sparse SheetJS worksheet without
 * densifying far-right columns (CWE-770).
 *
 * - `maxRows` / `maxCols`: reject sheets whose cells or merges exceed the cap
 *   (and, for a `sheetRows`-truncated sheet, whose declared full range does).
 * - `clipCols`: ignore cells at 0-based column index >= `clipCols`.
 * - `includeEmptyRows`: emit empty `[]` rows for gaps from row 0 to the last
 *   populated row (matching ExcelJS `eachRow({ includeEmpty: true })`).
 * - `expandMerges`: replicate each merge's top-left value across its spanned
 *   cells within bounds (matching ExcelJS merged-cell semantics).
 * - `maxRowSlots`: cap the summed width of the rows returned. A row is as wide
 *   as its rightmost value and is returned dense, so one far-right cell or
 *   vertical merge costs its full column offset on every row it touches.
 */
export function xlsxSheetRows(sheet, {
  maxRows = 50_000,
  maxCols,
  clipCols = null,
  includeEmptyRows = false,
  expandMerges = true,
  preserveErrors = false,
  maxMergedCells = 100_000,
  maxRowSlots = 5_000_000,
  sizeLimitError = 'workbook sheet exceeds size limit',
} = {}) {
  if (!sheet) return [];
  const effectiveMaxCols = maxCols !== undefined ? maxCols : clipCols == null ? 1_024 : null;
  assertTruncatedBoundsWithin(sheet, maxRows, effectiveMaxCols, sizeLimitError);

  const rowMap = new Map();
  let maxPopulatedRow = -1;
  let rowSlots = 0;
  const widen = (row, width) => {
    if (width <= row.length) return;
    rowSlots += width - row.length;
    if (maxRowSlots != null && rowSlots > maxRowSlots) throw new Error(sizeLimitError);
  };

  for (const key of Object.keys(sheet)) {
    if (key.startsWith('!')) continue;
    const { r, c } = XLSX.utils.decode_cell(key);
    if (clipCols != null && c >= clipCols) continue;
    if (maxRows != null && r >= maxRows) throw new Error(sizeLimitError);
    if (effectiveMaxCols != null && c >= effectiveMaxCols) throw new Error(sizeLimitError);
    const value = xlsxCellValue(sheet[key], { preserveErrors });
    if (value === undefined) continue;
    let row = rowMap.get(r);
    if (!row) {
      row = [];
      rowMap.set(r, row);
    }
    widen(row, c + 1);
    row[c] = value;
    if (r > maxPopulatedRow) maxPopulatedRow = r;
  }

  if (expandMerges && Array.isArray(sheet['!merges'])) {
    let expandedCells = 0;
    for (const merge of sheet['!merges']) {
      if (!merge?.s || !merge?.e) continue;
      const startR = merge.s.r;
      const endR = merge.e.r;
      const startC = merge.s.c;
      const endC = merge.e.c;
      if (
        !Number.isSafeInteger(startR) ||
        !Number.isSafeInteger(endR) ||
        !Number.isSafeInteger(startC) ||
        !Number.isSafeInteger(endC) ||
        startR < 0 ||
        startC < 0 ||
        endR < startR ||
        endC < startC
      ) {
        continue;
      }
      if (endR > MAX_EXCEL_ROW || endC > MAX_EXCEL_COL) throw new Error(sizeLimitError);
      if (maxRows != null && endR >= maxRows) throw new Error(sizeLimitError);
      if (effectiveMaxCols != null && endC >= effectiveMaxCols) throw new Error(sizeLimitError);
      if (clipCols != null && startC >= clipCols) continue;
      const effectiveEndC = clipCols != null ? Math.min(endC, clipCols - 1) : endC;
      const master = rowMap.get(startR)?.[startC];
      if (master === undefined) continue;
      const rowSpan = endR - startR + 1;
      const colSpan = effectiveEndC - startC + 1;
      const area = rowSpan * colSpan - 1;
      if (area <= 0) continue;
      expandedCells += area;
      if (expandedCells > maxMergedCells) throw new Error(sizeLimitError);
      for (let ro = 0; ro < rowSpan; ro += 1) {
        const r = startR + ro;
        let row = rowMap.get(r);
        if (!row) {
          row = [];
          rowMap.set(r, row);
        }
        widen(row, startC + colSpan);
        for (let co = 0; co < colSpan; co += 1) {
          const c = startC + co;
          if (r === startR && c === startC) continue;
          if (row[c] === undefined) row[c] = master;
        }
        if (r > maxPopulatedRow) maxPopulatedRow = r;
      }
    }
  }

  if (maxPopulatedRow < 0) return [];

  if (includeEmptyRows) {
    const out = [];
    for (let r = 0; r <= maxPopulatedRow; r += 1) {
      const row = rowMap.get(r);
      out.push(row ? Array.from(row) : []);
    }
    return out;
  }

  return [...rowMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, row]) => Array.from(row));
}

/**
 * Extract a 1-indexed Map<rowNumber, Map<colNumber, value>> for row/column
 * lookups (matching 1-based ExcelJS getRow/getCell indexing, including the
 * master value on merged cells) with the same bounds as `xlsxSheetRows`.
 */
export function xlsxIndexedRows(sheet, {
  maxRows = 50_000,
  maxCols = 1_024,
  preserveErrors = false,
  sizeLimitError = 'workbook sheet exceeds size limit',
} = {}) {
  const rows = new Map();
  const grid = xlsxSheetRows(sheet, { maxRows, maxCols, preserveErrors, sizeLimitError, includeEmptyRows: true });
  grid.forEach((row, r) => {
    const cols = new Map();
    row.forEach((value, c) => {
      if (value !== undefined) cols.set(c + 1, value);
    });
    if (cols.size > 0) rows.set(r + 1, cols);
  });
  return { rowCount: grid.length, rows };
}
