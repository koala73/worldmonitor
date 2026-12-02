import * as XLSX from '@e965/xlsx';

const MAX_EXCEL_ROW = 1_048_575;
const MAX_EXCEL_COL = 16_383;
const DEFAULT_MAX_ZIP_DECLARED_BYTES = 100_000_000;

/**
 * Guard against ZIP local/central-directory headers declaring huge uncompressed
 * sizes (CWE-789) before `@e965/xlsx`'s pure-JS inflater preallocates buffers.
 */
function assertZipDeclaredSizeWithin(input, maxDeclaredBytes) {
  if (input.byteLength < 22 || input[0] !== 0x50 || input[1] !== 0x4b) return;
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const searchStart = Math.max(0, input.byteLength - 65_557);
  let eocd = -1;
  for (let i = input.byteLength - 22; i >= searchStart; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return;

  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff || cdOffset + cdSize > eocd) {
    throw new Error('workbook ZIP directory exceeds size limit');
  }

  let totalDeclared = 0;
  let at = cdOffset;
  const cdEnd = cdOffset + cdSize;
  while (at + 46 <= cdEnd) {
    if (view.getUint32(at, true) !== 0x02014b50) break;
    const cdUncomp = view.getUint32(at + 24, true);
    const nameLen = view.getUint16(at + 28, true);
    const extraLen = view.getUint16(at + 30, true);
    const commentLen = view.getUint16(at + 32, true);
    const localOffset = view.getUint32(at + 42, true);
    if (cdUncomp === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('workbook ZIP declared size exceeds limit');
    }
    let lfhUncomp = 0;
    if (localOffset + 30 <= input.byteLength && view.getUint32(localOffset, true) === 0x04034b50) {
      lfhUncomp = view.getUint32(localOffset + 22, true);
      if (lfhUncomp === 0xffffffff) {
        throw new Error('workbook ZIP declared size exceeds limit');
      }
    }
    totalDeclared += Math.max(cdUncomp, lfhUncomp);
    if (totalDeclared > maxDeclaredBytes) {
      throw new Error('workbook ZIP declared size exceeds limit');
    }
    at += 46 + nameLen + extraLen + commentLen;
  }
}

/**
 * Parse an XLSX buffer/Uint8Array with UTC dates and minimal metadata overhead.
 */
export function readXlsxWorkbook(bytes, options = {}) {
  const { maxDeclaredBytes = DEFAULT_MAX_ZIP_DECLARED_BYTES, ...xlsxOptions } = options;
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (maxDeclaredBytes != null) {
    assertZipDeclaredSizeWithin(input, maxDeclaredBytes);
  }
  return XLSX.read(input, {
    type: 'array',
    cellDates: true,
    UTC: true,
    cellFormula: false,
    cellHTML: false,
    cellStyles: false,
    dense: false,
    ...xlsxOptions,
  });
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
 * Extract 0-indexed row arrays from a sparse SheetJS worksheet without
 * densifying far-right columns (CWE-770).
 *
 * - `maxRows` / `maxCols`: reject sheets whose declared bounds or merges exceed the cap.
 * - `clipCols`: ignore cells at 0-based column index >= `clipCols`.
 * - `includeEmptyRows`: emit empty `[]` rows for gaps from row 0 to the last
 *   populated row (matching ExcelJS `eachRow({ includeEmpty: true })`).
 * - `expandMerges`: replicate each merge's top-left value across its spanned
 *   cells within bounds (matching ExcelJS merged-cell semantics).
 */
export function xlsxSheetRows(sheet, {
  maxRows = 50_000,
  maxCols,
  clipCols = null,
  includeEmptyRows = false,
  expandMerges = true,
  preserveErrors = false,
  maxMergedCells = 100_000,
  sizeLimitError = 'workbook sheet exceeds size limit',
} = {}) {
  if (!sheet) return [];
  const effectiveMaxCols = maxCols !== undefined ? maxCols : clipCols == null ? 1_024 : null;
  const { rowCount, colCount } = xlsxSheetBounds(sheet);
  if ((maxRows != null && rowCount > maxRows) || (effectiveMaxCols != null && colCount > effectiveMaxCols)) {
    throw new Error(sizeLimitError);
  }

  const rowMap = new Map();
  let maxPopulatedRow = -1;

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
 * lookups (matching 1-based getRow/getCell indexing) with bounded dimensions.
 */
export function xlsxIndexedRows(sheet, {
  maxRows = 50_000,
  maxCols = 1_024,
  preserveErrors = false,
  sizeLimitError = 'workbook sheet exceeds size limit',
} = {}) {
  const rows = new Map();
  let rowCount = 0;
  if (!sheet) return { rowCount, rows };

  const bounds = xlsxSheetBounds(sheet);
  if ((maxRows != null && bounds.rowCount > maxRows) || (maxCols != null && bounds.colCount > maxCols)) {
    throw new Error(sizeLimitError);
  }

  for (const key of Object.keys(sheet)) {
    if (key.startsWith('!')) continue;
    const { r, c } = XLSX.utils.decode_cell(key);
    if (maxRows != null && r >= maxRows) throw new Error(sizeLimitError);
    if (maxCols != null && c >= maxCols) throw new Error(sizeLimitError);
    const value = xlsxCellValue(sheet[key], { preserveErrors });
    if (value === undefined) continue;
    const rowNumber = r + 1;
    const colNumber = c + 1;
    let cols = rows.get(rowNumber);
    if (!cols) {
      cols = new Map();
      rows.set(rowNumber, cols);
    }
    cols.set(colNumber, value);
    if (rowNumber > rowCount) rowCount = rowNumber;
  }

  return { rowCount, rows };
}
