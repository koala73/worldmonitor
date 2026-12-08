/**
 * What WM Analyst shows about the data behind an answer: readable names for the
 * source ids in the SSE `meta` event, the imagery credit line, and how many
 * source chips fit on one line (#12020, #12021).
 */

/**
 * Readable names for the ids in `meta.sources` (SOURCE_LABELS in
 * server/worldmonitor/intelligence/v1/chat-analyst-context.ts). The ids stay
 * stable on the wire; an id missing here shows as sent.
 */
const SOURCE_CHIP_LABELS: Readonly<Record<string, string>> = {
  Articles: 'News articles',
  Brief: 'World brief',
  Risk: 'Instability scores',
  Signals: 'Market signals',
  Forecasts: 'Forecasts',
  Markets: 'Market prices',
  EnergyMix: 'Energy mix',
  CoalSpot: 'Coal price',
  GasTTF: 'European gas price',
  Macro: 'Macro signals',
  Prediction: 'Prediction markets',
  Live: 'Live headlines',
  GasStorage: 'Gas storage',
  Electricity: 'Electricity prices',
  EnergyIntel: 'Energy news',
  SPR: 'US oil reserve',
  Refinery: 'Refinery runs',
  JODIOil: 'Oil supply',
  JODIGas: 'Gas supply',
  IEAStocks: 'Oil stocks',
  ElecMix: 'Power mix',
  Imagery: 'Satellite imagery',
  History: 'Past records',
  Investigations: 'Investigations',
  StockAnalysis: 'Stock analysis',
};

export function sourceChipLabel(id: string): string {
  return Object.prototype.hasOwnProperty.call(SOURCE_CHIP_LABELS, id) ? SOURCE_CHIP_LABELS[id]! : id;
}

/** The server lists at most two countries of eight sites, one scene credit each, then the orbit credit. */
const MAX_CREDITS = 17;
const MAX_CREDIT_CHARS = 160;

/** The `meta.imageryCredits` lines, checked: short single-line strings, each once. */
export function parseImageryCredits(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const credits: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const line = item.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
    if (!line || line.length > MAX_CREDIT_CHARS || credits.includes(line)) continue;
    credits.push(line);
    if (credits.length === MAX_CREDITS) break;
  }
  return credits;
}

/**
 * How many chips, in order, fit on one line of `available` pixels, leaving room
 * for a "+N" chip of `moreWidth` when any are left over. Every chip when all fit.
 */
export function chipsOnOneLine(widths: readonly number[], available: number, gap: number, moreWidth: number): number {
  const total = widths.reduce((sum, width, i) => sum + width + (i > 0 ? gap : 0), 0);
  if (total <= available) return widths.length;
  let used = 0;
  for (let i = 0; i < widths.length; i += 1) {
    const next = used + (i > 0 ? gap : 0) + widths[i]!;
    if (next + gap + moreWidth > available) return i;
    used = next;
  }
  return widths.length;
}
