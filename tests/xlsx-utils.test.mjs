import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from '@e965/xlsx';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import {
  readXlsxWorkbook,
  xlsxCellValue,
  xlsxIndexedRows,
  xlsxSheetBounds,
  xlsxSheetRows,
} from '../scripts/_xlsx-utils.mjs';

function buildXlsx(sheets) {
  const wb = XLSX.utils.book_new();
  for (const [name, sheet] of sheets) {
    XLSX.utils.book_append_sheet(
      wb,
      Array.isArray(sheet) ? XLSX.utils.aoa_to_sheet(sheet, { UTC: true }) : sheet,
      name,
    );
  }
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', UTC: true }));
}

describe('scripts/_xlsx-utils.mjs', () => {
  it('preserves UTC midnight dates and cached formula values', () => {
    const sheet = {
      A1: { t: 'd', v: new Date('2026-03-16T00:00:00Z') },
      B1: { t: 'n', f: 'SUM(1,2)', v: 246.9 },
      C1: { t: 'e', v: 0x07 },
      D1: { t: 'z' },
      '!ref': 'A1:D1',
    };
    const wb = readXlsxWorkbook(buildXlsx([['Data', sheet]]));
    const parsed = wb.Sheets.Data;
    assert.ok(parsed.A1.v instanceof Date);
    assert.equal(parsed.A1.v.toISOString(), '2026-03-16T00:00:00.000Z');
    assert.equal(xlsxCellValue(parsed.B1), 246.9);
    assert.equal(xlsxCellValue(parsed.C1), undefined);
    assert.equal(xlsxCellValue(parsed.D1), undefined);
  });

  it('supports single-sheet selective reads (sheets: 0) without loading later sheets', () => {
    const buf = buildXlsx([
      ['First', [['a', 1]]],
      ['Second', [['b', 2]]],
    ]);
    const wb = readXlsxWorkbook(buf, { sheets: 0 });
    assert.deepEqual(wb.SheetNames, ['First', 'Second']);
    assert.ok(wb.Sheets.First);
    assert.equal(wb.Sheets.Second, undefined);
    assert.deepEqual(xlsxSheetRows(wb.Sheets.First), [['a', 1]]);
  });

  it('clips far-right columns without densifying intermediate empty cells', () => {
    const sheet = {
      A1: { t: 's', v: 'keep' },
      XFD1: { t: 'n', v: 99 },
      XFD2: { t: 'n', v: 100 },
      '!ref': 'A1:XFD2',
    };
    const wb = readXlsxWorkbook(buildXlsx([['Wide', sheet]]));
    assert.deepEqual(xlsxSheetRows(wb.Sheets.Wide, { clipCols: 10 }), [['keep']]);
  });

  it('rejects sheets whose bounds exceed maxRows or maxCols before materializing rows', () => {
    const tall = buildXlsx([['Tall', { A1048576: { t: 'n', v: 1 }, '!ref': 'A1048576:A1048576' }]]);
    const wbTall = readXlsxWorkbook(tall, { sheetRows: 101 });
    assert.equal(xlsxSheetBounds(wbTall.Sheets.Tall).rowCount, 1048576);
    assert.throws(
      () => xlsxSheetRows(wbTall.Sheets.Tall, { maxRows: 100, sizeLimitError: 'too tall' }),
      /too tall/,
    );

    const wideCol = XLSX.utils.encode_cell({ r: 0, c: 500 });
    const wide = buildXlsx([['Wide', { [wideCol]: { t: 'n', v: 1 }, '!ref': `${wideCol}:${wideCol}` }]]);
    const wbWide = readXlsxWorkbook(wide);
    assert.throws(
      () => xlsxSheetRows(wbWide.Sheets.Wide, { maxCols: 200, sizeLimitError: 'too wide' }),
      /too wide/,
    );
  });

  it('handles includeEmptyRows and 1-based xlsxIndexedRows lookups', () => {
    const sheet = {
      A1: { t: 's', v: 'row1' },
      C3: { t: 'n', v: 42 },
      '!ref': 'A1:C3',
    };
    const wb = readXlsxWorkbook(buildXlsx([['Sparse', sheet]]));
    assert.deepEqual(xlsxSheetRows(wb.Sheets.Sparse), [['row1'], [undefined, undefined, 42]]);
    assert.deepEqual(xlsxSheetRows(wb.Sheets.Sparse, { includeEmptyRows: true }), [
      ['row1'],
      [],
      [undefined, undefined, 42],
    ]);

    const { rowCount, rows } = xlsxIndexedRows(wb.Sheets.Sparse);
    assert.equal(rowCount, 3);
    assert.equal(rows.get(1)?.get(1), 'row1');
    assert.equal(rows.get(2), undefined);
    assert.equal(rows.get(3)?.get(3), 42);
  });

  it('expands merged-cell top-left values across spanned cells within size and clip limits', () => {
    const sheet = XLSX.utils.aoa_to_sheet([
      ['Header', null, 'Unit', 'Items'],
      [null, null, null, null],
      ['Row', 1, null, null],
    ], { UTC: true });
    sheet['!merges'] = [
      { s: { r: 0, c: 0 }, e: { r: 0, c: 1 } },
      { s: { r: 0, c: 2 }, e: { r: 1, c: 2 } },
      { s: { r: 0, c: 3 }, e: { r: 1, c: 3 } },
    ];
    const wb = readXlsxWorkbook(buildXlsx([['Merged', sheet]]));
    assert.deepEqual(xlsxSheetRows(wb.Sheets.Merged), [
      ['Header', 'Header', 'Unit', 'Items'],
      [undefined, undefined, 'Unit', 'Items'],
      ['Row', 1],
    ]);
    assert.deepEqual(xlsxSheetRows(wb.Sheets.Merged, { clipCols: 3 }), [
      ['Header', 'Header', 'Unit'],
      [undefined, undefined, 'Unit'],
      ['Row', 1],
    ]);
  });

  it('rejects forged small !ref sheets containing far-right or far-down cells by default', () => {
    const forgedWide = {
      '!ref': 'A1:B2',
      A1: { t: 's', v: 'ok' },
      XFD1: { t: 'n', v: 1 },
    };
    assert.throws(() => xlsxSheetRows(forgedWide), /exceeds size limit/);
    assert.throws(() => xlsxIndexedRows(forgedWide), /exceeds size limit/);

    const forgedTall = {
      '!ref': 'A1:B2',
      A1: { t: 's', v: 'ok' },
      A60000: { t: 'n', v: 1 },
    };
    assert.throws(() => xlsxSheetRows(forgedTall), /exceeds size limit/);
    assert.throws(() => xlsxIndexedRows(forgedTall), /exceeds size limit/);
  });

  it('preserves Excel error cells when preserveErrors is enabled', () => {
    const sheet = {
      '!ref': 'A1:B1',
      A1: { t: 'n', v: 10 },
      B1: { t: 'e', v: 0x07, w: '#DIV/0!' },
    };
    assert.deepEqual(xlsxSheetRows(sheet), [[10]]);
    assert.deepEqual(xlsxSheetRows(sheet, { preserveErrors: true }), [[10, '#DIV/0!']]);
  });

  it('rejects hostile oversized merge ranges and unsafe row indices before materializing cells', () => {
    const hostile = {
      A1: { t: 's', v: 'x' },
      '!ref': 'A1:A1',
      '!merges': [{ s: { r: 0, c: 0 }, e: { r: 500_000, c: 0 } }],
    };
    assert.throws(
      () => xlsxSheetRows(hostile, { maxRows: 100, sizeLimitError: 'merge too tall' }),
      /merge too tall/,
    );
    assert.throws(
      () => xlsxSheetRows(hostile, { maxRows: null, maxMergedCells: 1000, sizeLimitError: 'merge budget exceeded' }),
      /merge budget exceeded/,
    );
    const hugeRowIndex = {
      A1: { t: 's', v: 'x' },
      '!ref': 'A1:A1',
      '!merges': [{ s: { r: 1e16, c: 0 }, e: { r: 1e16, c: 1 } }],
    };
    assert.deepEqual(xlsxSheetRows(hugeRowIndex, { maxRows: null }), [['x']]);
  });

  it('rejects ZIP entries declaring huge uncompressed sizes before XLSX inflation (CWE-789)', () => {
    const valid = Buffer.from(buildXlsx([['Data', [['a', 1]]]]));
    // Forge the first local file header uncompressed size to ~4 GB while keeping valid deflate bytes.
    const forged = Buffer.from(valid);
    forged.writeUInt32LE(0xffffff00, 22);
    assert.throws(() => readXlsxWorkbook(forged), /workbook ZIP expands past/);
  });

  it('measures real inflation when the local header hides the size behind a data descriptor (CWE-789)', () => {
    // CD declares 1000 bytes, LFH declares 0 with flag bit 3: SheetJS sizes the inflate from the
    // LFH and grows without bound, so only a real bounded inflate catches it.
    const forged = deflatedWorkbookWithBigSheet(400_000);
    const entry = zipEntries(forged).find((e) => e.name === 'xl/worksheets/sheet1.xml');
    forged.writeUInt16LE(forged.readUInt16LE(entry.local + 6) | 0x8, entry.local + 6);
    forged.writeUInt32LE(0, entry.local + 18);
    forged.writeUInt32LE(0, entry.local + 22);
    forged.writeUInt32LE(1000, entry.cd + 24);
    assert.throws(() => readXlsxWorkbook(forged, { maxExpandedBytes: 200_000 }), /workbook ZIP expands past/);
  });

  it('fails closed when trailing bytes push the end-of-central-directory record out of the search window', () => {
    const big = deflatedWorkbookWithBigSheet(400_000);
    assert.throws(() => readXlsxWorkbook(big, { maxExpandedBytes: 200_000 }), /workbook ZIP expands past/);
    const padded = Buffer.concat([big, Buffer.alloc(70_000)]);
    assert.throws(() => readXlsxWorkbook(padded, { maxExpandedBytes: 200_000 }), /not a readable XLSX ZIP/);
  });

  it('uses the same end-of-central-directory record SheetJS picks (last signature in the file)', () => {
    const valid = buildXlsx([['Data', [['a', 1]]]]);
    const decoy = Buffer.concat([valid, Buffer.from([0x50, 0x4b, 0x05, 0x06])]);
    assert.throws(() => readXlsxWorkbook(decoy), /not a readable XLSX ZIP/);
  });

  it('rejects non-ZIP input instead of letting SheetJS sniff HTML/CSV', () => {
    assert.throws(() => readXlsxWorkbook(Buffer.from('<html><table><tr><td>1</td></tr></table></html>')), /not a readable XLSX ZIP/);
  });

  it('rejects ZIP64 extra fields, ZIP64 locators, and bad local-header signatures', () => {
    // Zip with a 4-byte-longer name, then turn the name's last 4 bytes into a ZIP64 (0x0001) extra
    // field in the local header, the central directory, or both, so each check is reached on its own.
    const withZip64Extra = (headers) => {
      const buf = Buffer.from(zipSync({ 'xl/workbook.xmlXXXX': new Uint8Array(10) }));
      const [entry] = zipEntries(buf);
      const at = {
        local: [entry.local + 30, entry.local + 26, entry.local + 28],
        central: [entry.cd + 46, entry.cd + 28, entry.cd + 30],
      };
      for (const header of headers) {
        const [nameAt, nameLengthAt, extraLengthAt] = at[header];
        const nameLength = buf.readUInt16LE(nameLengthAt) - 4;
        buf.writeUInt16LE(nameLength, nameLengthAt);
        buf.writeUInt16LE(4, extraLengthAt);
        buf.writeUInt16LE(0x0001, nameAt + nameLength);
        buf.writeUInt16LE(0, nameAt + nameLength + 2);
      }
      return buf;
    };
    for (const headers of [['local'], ['central'], ['local', 'central']]) {
      assert.throws(() => readXlsxWorkbook(withZip64Extra(headers)), /not a readable XLSX ZIP \(ZIP64\)/, headers.join('+'));
    }

    const valid = buildXlsx([['Data', [['a', 1]]]]);
    const eocd = valid.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    const withLocator = Buffer.concat([valid.subarray(0, eocd), locator, valid.subarray(eocd)]);
    assert.throws(() => readXlsxWorkbook(withLocator), /not a readable XLSX ZIP \(ZIP64\)/);

    const badLocal = Buffer.from(valid);
    const [, second] = zipEntries(badLocal);
    badLocal.writeUInt32LE(0, second.local);
    assert.throws(() => readXlsxWorkbook(badLocal), /not a readable XLSX ZIP \(local header\)/);

    const renamedLocal = Buffer.from(valid);
    const [, renamed] = zipEntries(renamedLocal);
    renamedLocal[renamed.local + 30] ^= 0x20;
    assert.throws(() => readXlsxWorkbook(renamedLocal), /not a readable XLSX ZIP \(local header\)/);
  });

  it('rejects an archive without a top-level [Content_Types].xml (nested Index.zip fallback)', () => {
    // SheetJS re-reads an inner Index.zip with no size check when [Content_Types].xml is missing.
    const inner = zipSync({ 'xl/big.bin': new Uint8Array(1_000_000) }, { level: 9 });
    const nested = Buffer.from(zipSync({ 'Index.zip': inner }, { level: 0 }));
    assert.throws(() => readXlsxWorkbook(nested), /not a readable XLSX ZIP \(content types\)/);
  });

  it('rejects Apple Numbers .iwa entries, which SheetJS parses before [Content_Types].xml', () => {
    // SheetJS's Snappy decoder for .iwa parts is unbounded and quadratic, so a tiny archive
    // with [Content_Types].xml plus Index/Document.iwa still reaches it.
    const numbers = buildXlsx([['Data', [['a', 1]]]]);
    const withIwa = Buffer.from(zipSync({ ...unzipSync(numbers), 'Index/Document.iwa': new Uint8Array([0, 1, 0, 0, 0]) }));
    assert.throws(() => readXlsxWorkbook(withIwa), /not a readable XLSX ZIP \(Numbers\)/);
  });

  it('charges every sheet reference, since SheetJS re-parses a worksheet part per reference', () => {
    const aoa = Array.from({ length: 200 }, (_, r) => Array.from({ length: 10 }, (_, c) => r * 10 + c));
    const files = unzipSync(buildXlsx([['S0', aoa]]));
    const workbook = strFromU8(files['xl/workbook.xml']);
    const tag = workbook.match(/<sheet [^>]*\/>/)[0];
    const repeat = (n) => {
      const many = Array.from({ length: n }, (_, i) =>
        tag.replace(/name="[^"]*"/, `name="S${i}"`).replace(/sheetId="\d+"/, `sheetId="${i + 1}"`)).join('');
      return Buffer.from(zipSync({ ...files, 'xl/workbook.xml': strToU8(workbook.replace(tag, many)) }));
    };
    const sheetBytes = files['xl/worksheets/sheet1.xml'].length;
    assert.equal(readXlsxWorkbook(repeat(2), { maxExpandedBytes: sheetBytes * 3 }).SheetNames.length, 2);
    assert.throws(() => readXlsxWorkbook(repeat(50), { maxExpandedBytes: sheetBytes * 3 }), /workbook ZIP expands past/);
  });

  it('bounds the heap of the parse itself: a hyperlink range costs a cell per spanned cell', () => {
    // SheetJS creates a cell object for every cell a <hyperlink ref> spans, whatever the
    // read options, so inflated bytes say nothing about what the parse allocates.
    const files = unzipSync(buildXlsx([['Data', [['a', 1]]]]));
    const sheet = strFromU8(files['xl/worksheets/sheet1.xml']);
    const linked = Buffer.from(zipSync({
      ...files,
      'xl/worksheets/sheet1.xml': strToU8(sheet.replace('</worksheet>', '<hyperlinks><hyperlink ref="A1:Z20000" location="Data!A1"/></hyperlinks></worksheet>')),
    }));
    assert.equal(readXlsxWorkbook(buildXlsx([['Data', [['a', 1]]]]), { maxParseHeapMb: 64 }).SheetNames[0], 'Data');
    assert.throws(() => readXlsxWorkbook(linked, { maxParseHeapMb: 64 }), /workbook parse exceeded 64 MB of heap/);
  });

  it('bounds defined names wherever content types put the workbook part', () => {
    // SheetJS finds the workbook through [Content_Types].xml, so a cap keyed on the
    // path xl/workbook.xml would miss a names-heavy workbook moved to xl/main.xml.
    const files = unzipSync(buildXlsx([['Data', [['a', 1]]]]));
    const move = (names) => {
      const moved = { ...files };
      delete moved['xl/workbook.xml'];
      delete moved['xl/_rels/workbook.xml.rels'];
      moved['xl/main.xml'] = strToU8(strFromU8(files['xl/workbook.xml']).replace('</workbook>', `${names}</workbook>`));
      moved['xl/_rels/main.xml.rels'] = files['xl/_rels/workbook.xml.rels'];
      moved['[Content_Types].xml'] = strToU8(strFromU8(files['[Content_Types].xml']).replace('/xl/workbook.xml', '/xl/main.xml'));
      moved['_rels/.rels'] = strToU8(strFromU8(files['_rels/.rels']).replace('xl/workbook.xml', 'xl/main.xml'));
      return Buffer.from(zipSync(moved, { level: 9 }));
    };
    assert.equal(readXlsxWorkbook(move('')).SheetNames[0], 'Data');
    const names = `<definedNames>${'<definedName name="a">B</definedName>'.repeat(400_000)}</definedNames>`;
    assert.throws(() => readXlsxWorkbook(move(names), { maxParseHeapMb: 64 }), /workbook parse exceeded 64 MB of heap/);
  });

  it('bounds the wall time of the parse', () => {
    assert.throws(() => readXlsxWorkbook(buildXlsx([['Data', [['a', 1]]]]), { maxParseMs: 1 }), /workbook parse exceeded 1 ms/);
  });

  it('rejects central records that share one local header', () => {
    // Many directory records resolving to one local header (with a long name) make SheetJS
    // build one name string per record while no data is inflated.
    const name = Buffer.alloc(1000, 0x61);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(name.length, 26);
    const records = Array.from({ length: 3 }, () => {
      const record = Buffer.alloc(46);
      record.writeUInt32LE(0x02014b50, 0);
      record.writeUInt16LE(name.length, 28);
      return Buffer.concat([record, name]);
    });
    const cd = Buffer.concat(records);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(records.length, 8);
    eocd.writeUInt16LE(records.length, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(30 + name.length, 16);
    const shared = Buffer.concat([lfh, name, cd, eocd]);
    assert.throws(() => readXlsxWorkbook(shared), /not a readable XLSX ZIP \(local header\)/);
  });

  it('caps the row width it materializes, not just the cells a merge spans', () => {
    // One vertical merge in the last allowed column widens 50,000 rows to 1,024 slots each.
    const merged = { AMJ1: { t: 'n', v: 1 }, '!ref': 'A1:AMJ50000', '!merges': [XLSX.utils.decode_range('AMJ1:AMJ50000')] };
    assert.throws(() => xlsxSheetRows(merged), /workbook sheet exceeds size limit/);
    assert.throws(() => xlsxIndexedRows(merged, { maxRows: 50_000, maxCols: 1_024 }), /workbook sheet exceeds size limit/);
    // One far-right cell per row does the same without any merge.
    const tall = { '!ref': 'A1:AMJ49999' };
    for (let r = 1; r <= 49_999; r += 1) tall[`AMJ${r}`] = { t: 'n', v: 1 };
    assert.throws(() => xlsxSheetRows(tall), /workbook sheet exceeds size limit/);
  });

  it('caps real cells, not a stale declared <dimension>', () => {
    const sheet = XLSX.utils.aoa_to_sheet([['a', 1], ['b', 2]]);
    sheet['!ref'] = 'A1:AZ30000';
    const wb = readXlsxWorkbook(buildXlsx([['Stale', sheet]]));
    assert.equal(wb.Sheets.Stale['!ref'], 'A1:AZ30000');
    assert.deepEqual(xlsxSheetRows(wb.Sheets.Stale, { maxRows: 20_000, maxCols: 512 }), [['a', 1], ['b', 2]]);
    const { rowCount, rows } = xlsxIndexedRows(wb.Sheets.Stale, { maxRows: 20_000, maxCols: 64 });
    assert.equal(rowCount, 2);
    assert.equal(rows.get(2)?.get(2), 2);
  });

  it('expands merged cells in xlsxIndexedRows like ExcelJS getCell did', () => {
    const sheet = XLSX.utils.aoa_to_sheet([['Date', 'Tenor'], [null, 5]], { UTC: true });
    sheet['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 1, c: 0 } }];
    const wb = readXlsxWorkbook(buildXlsx([['Merged', sheet]]));
    const { rowCount, rows } = xlsxIndexedRows(wb.Sheets.Merged);
    assert.equal(rowCount, 2);
    assert.equal(rows.get(2)?.get(1), 'Date');
    assert.equal(rows.get(2)?.get(2), 5);
  });
});

function zipEntries(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const nameLength = buf.readUInt16LE(at + 28);
    entries.push({
      cd: at,
      nameLength,
      name: buf.subarray(at + 46, at + 46 + nameLength).toString('latin1'),
      local: buf.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return entries;
}

/** A deflated workbook whose sheet XML is padded with whitespace to `sheetBytes`. */
function deflatedWorkbookWithBigSheet(sheetBytes) {
  const files = unzipSync(new Uint8Array(buildXlsx([['Data', [['a', 1]]]])));
  const xml = strFromU8(files['xl/worksheets/sheet1.xml']);
  const padded = xml.replace('<sheetData>', `<sheetData>${' '.repeat(sheetBytes)}`);
  files['xl/worksheets/sheet1.xml'] = strToU8(padded);
  return Buffer.from(zipSync(files, { level: 9 }));
}
