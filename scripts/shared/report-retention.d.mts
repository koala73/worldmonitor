export function writeReportsCommand(
  key: string,
  entries: ReadonlyArray<readonly [string, string, number]>,
): Array<string | number>;
export const DAY_BYTES: number;
export const SOURCE_BYTES: number;
export function extractAtomLink(block: string): string;
export function normalizeReportZone(value: string): string;
export function readReportsCommand(key: string, prefix?: string): Array<string | number>;
export function budgetOmissionEntry(record: {
  reportId: string; sourceId: string; sourcePublishedAt: number; revision: number;
  language: string; geographicScope: readonly string[];
}, expiresAt: number): [string, string, number];
export function boundedReportText(raw: string, maxChars: number): string;
export function decodeHtmlEntities(str: string): string;

export type IngestionGap = { from: number; to: number };
export function ingestionGaps(previous: { gaps?: IngestionGap[]; lastRunAt: number; consecutiveFailures: number } | null | undefined, now: number, failed: boolean): IngestionGap[];
