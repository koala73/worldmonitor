// WTO's bulk download of the two indicators the trade flows are built from
// (ITS_MTV_AX and ITS_MTV_AM). stats.wto.org serves it without the timeseries
// API, so it still answers when that API is down. Compared on 2026-12-20 with
// the last series the API had given us: 14,836 values over 259 economies, all
// equal, none missing.
import { Unzip, UnzipInflate } from 'fflate';
import { CHROME_UA } from './_seed-utils.mjs';

export const WTO_BULK_FLOWS_URL = 'https://stats.wto.org/assets/UserGuide/merchandise_values_annual_dataset.zip';

const CSV_NAME = 'merchandise_values_annual_dataset.csv';
const HEADER = 'IndicatorCategory,IndicatorCode,Indicator,ReporterCode,ReporterISO3A,Reporter,PartnerCode,PartnerISO3A,Partner,ProductClassificationCode,ProductClassification,ProductCode,Product,PeriodCode,Period,FrequencyCode,Frequency,UnitCode,Unit,Year,ValueFlagCode,ValueFlag,Value';
const COLUMNS = HEADER.split(',');
// 2.2 MB zipped and 70 MB unzipped on 2026-12-20.
const MAX_DOWNLOAD_BYTES = 20_000_000;
const MAX_CSV_BYTES = 300_000_000;
// The file held 259 economies. A file with far fewer is cut short or reshaped.
const MIN_REPORTERS = 200;

function splitCsvRow(line) {
  const cells = [];
  const cell = /(?:"((?:[^"]|"")*)"|([^",]*))(,|$)/y;
  for (;;) {
    const m = cell.exec(line);
    if (!m) return null;
    cells.push(m[1] === undefined ? m[2] : m[1].replaceAll('""', '"'));
    if (m[3] === '') return cell.lastIndex === line.length ? cells : null;
  }
}

/**
 * Rows per reporter code, shaped like the API rows buildFlowRecords folds.
 * Inflates in pieces, so the 70 MB CSV is never held whole. Throws on anything
 * that is not a complete, recent copy of the dataset.
 */
export function parseWtoBulkFlowZip(bytes, { maxBytes = MAX_CSV_BYTES, now = new Date() } = {}) {
  const byReporter = new Map();
  let newestYear = 0;
  let sawHeader = false;
  const readLine = (line) => {
    if (!sawHeader) {
      if (line !== HEADER) throw new Error('WTO bulk file header changed');
      sawHeader = true;
      return;
    }
    if (!line.includes('ITS_MTV_A')) return;
    const cells = splitCsvRow(line);
    if (cells?.length !== COLUMNS.length) throw new Error('WTO bulk file has an unreadable row');
    const r = Object.fromEntries(COLUMNS.map((name, i) => [name, cells[i]]));
    if (r.IndicatorCode !== 'ITS_MTV_AX' && r.IndicatorCode !== 'ITS_MTV_AM') return;
    if (r.ProductCode !== 'TO' || r.PartnerCode !== '000') return;
    // Regions carry letter codes; 000 is the World itself.
    if (!/^\d{3}$/.test(r.ReporterCode) || r.ReporterCode === '000') return;
    if (r.UnitCode !== 'USM') throw new Error(`WTO bulk file unit changed to ${r.UnitCode}`);
    const year = Number(r.Year);
    const value = r.Value === '' ? NaN : Number(r.Value);
    if (!Number.isInteger(year) || !Number.isFinite(value)) return;
    newestYear = Math.max(newestYear, year);
    if (!byReporter.has(r.ReporterCode)) byReporter.set(r.ReporterCode, []);
    byReporter.get(r.ReporterCode).push({ year, indicator: r.IndicatorCode, value, reporterName: r.Reporter, partnerName: r.Partner });
  };

  const decoder = new TextDecoder('windows-1252');
  let tail = '';
  let size = 0;
  let found = false;
  let finished = false;
  const unzip = new Unzip((file) => {
    if (file.name !== CSV_NAME) return;
    found = true;
    file.ondata = (err, chunk, final) => {
      if (err) throw err;
      size += chunk.length;
      if (size > maxBytes) throw new Error(`WTO bulk file expands past ${maxBytes} bytes`);
      const lines = (tail + decoder.decode(chunk, { stream: !final })).split('\n');
      tail = final ? '' : lines.pop();
      for (const line of lines) if (line !== '') readLine(line.endsWith('\r') ? line.slice(0, -1) : line);
      finished = final;
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  const STEP = 16_384;
  for (let at = 0; at < bytes.length; at += STEP) unzip.push(bytes.subarray(at, at + STEP), at + STEP >= bytes.length);
  if (!found) throw new Error('WTO bulk file is not a readable ZIP of the dataset');
  if (!finished) throw new Error('WTO bulk file is incomplete');
  if (byReporter.size < MIN_REPORTERS) throw new Error(`WTO bulk file has only ${byReporter.size} economies`);
  if (newestYear < now.getFullYear() - 2) throw new Error(`WTO bulk file's newest year is ${newestYear}`);
  return byReporter;
}

export async function fetchWtoBulkFlowRows({ maxDownloadBytes = MAX_DOWNLOAD_BYTES } = {}) {
  const resp = await fetch(WTO_BULK_FLOWS_URL, {
    headers: { 'User-Agent': CHROME_UA },
    signal: AbortSignal.timeout(60_000),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  if (Number(resp.headers.get('content-length')) > maxDownloadBytes) throw new Error('WTO bulk file exceeds its size limit');
  const parts = [];
  let size = 0;
  for await (const chunk of resp.body) {
    size += chunk.byteLength;
    if (size > maxDownloadBytes) throw new Error('WTO bulk file exceeds its size limit');
    parts.push(chunk);
  }
  return parseWtoBulkFlowZip(Buffer.concat(parts));
}
