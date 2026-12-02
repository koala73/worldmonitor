import * as XLSX from '@e965/xlsx';

/**
 * Parse an XLSX buffer/Uint8Array with UTC dates and minimal metadata overhead.
 */
export function readXlsxWorkbook(bytes, options = {}) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return XLSX.read(input, {
    type: 'array',
    cellDates: true,
    UTC: true,
    cellFormula: false,
    cellHTML: false,
    cellStyles: false,
    dense: false,
    ...options,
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
      if (startR < 0 || startC < 0 || endR < startR || endC < startC) continue;
      if (maxRows != null && endR >= maxRows) throw new Error(sizeLimitError);
      if (effectiveMaxCols != null && endC >= effectiveMaxCols) throw new Error(sizeLimitError);
      if (clipCols != null && startC >= clipCols) continue;
      const effectiveEndC = clipCols != null ? Math.min(endC, clipCols - 1) : endC;
      const master = rowMap.get(startR)?.[startC];
      if (master === undefined) continue;
      const area = (endR - startR + 1) * (effectiveEndC - startC + 1) - 1;
      if (area <= 0) continue;
      expandedCells += area;
      if (expandedCells > maxMergedCells) throw new Error(sizeLimitError);
      for (let r = startR; r <= endR; r += 1) {
        let row = rowMap.get(r);
        if (!row) {
          row = [];
          rowMap.set(r, row);
        }
        for (let c = startC; c <= effectiveEndC; c += 1) {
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
