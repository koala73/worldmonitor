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

export function xlsxCellValue(cell) {
  if (!cell || cell.t === 'z' || cell.t === 'e') return undefined;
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
 * - `maxRows` / `maxCols`: reject sheets whose declared bounds exceed the cap.
 * - `clipCols`: ignore cells at 0-based column index >= `clipCols`.
 * - `includeEmptyRows`: emit empty `[]` rows for gaps from row 0 to the last
 *   populated row (matching ExcelJS `eachRow({ includeEmpty: true })`).
 */
export function xlsxSheetRows(sheet, {
  maxRows = null,
  maxCols = null,
  clipCols = null,
  includeEmptyRows = false,
  sizeLimitError = 'workbook sheet exceeds size limit',
} = {}) {
  if (!sheet) return [];
  const { rowCount, colCount } = xlsxSheetBounds(sheet);
  if ((maxRows != null && rowCount > maxRows) || (maxCols != null && colCount > maxCols)) {
    throw new Error(sizeLimitError);
  }

  const rowMap = new Map();
  let maxPopulatedRow = -1;

  for (const key of Object.keys(sheet)) {
    if (key.startsWith('!')) continue;
    const { r, c } = XLSX.utils.decode_cell(key);
    if (clipCols != null && c >= clipCols) continue;
    if (maxRows != null && r >= maxRows) throw new Error(sizeLimitError);
    if (maxCols != null && c >= maxCols) throw new Error(sizeLimitError);
    const value = xlsxCellValue(sheet[key]);
    if (value === undefined) continue;
    let row = rowMap.get(r);
    if (!row) {
      row = [];
      rowMap.set(r, row);
    }
    row[c] = value;
    if (r > maxPopulatedRow) maxPopulatedRow = r;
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
 * lookups (matching ExcelJS 1-based getRow/getCell indexing).
 */
export function xlsxIndexedRows(sheet) {
  const rows = new Map();
  let rowCount = 0;
  if (!sheet) return { rowCount, rows };

  for (const key of Object.keys(sheet)) {
    if (key.startsWith('!')) continue;
    const { r, c } = XLSX.utils.decode_cell(key);
    const value = xlsxCellValue(sheet[key]);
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
