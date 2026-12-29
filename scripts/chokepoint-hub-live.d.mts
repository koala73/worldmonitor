export const CHOKEPOINT_HUB_LIVE_SLUG: string;
export const CHOKEPOINT_HUB_SOURCE_SLUG: string;

export const CHOKEPOINT_SCORE_INPUTS: ReadonlyArray<{ id: string; label: string }>;
export const CHOKEPOINT_SCORE_CONTEXT_ONLY: ReadonlyArray<string>;

export interface ChokepointHubStatic {
  id: string;
  slug: string;
  displayName: string;
  region: string;
}

export interface ChokepointHubRow {
  chokepoint: { id: string; slug: string; displayName: string };
  region: string;
  score: number;
  status: string;
  congestion: string;
  aisSnapshotAvailable: boolean;
  asOf: string;
}

export interface ChokepointHubFaq {
  question: string;
  answer: string;
}

export function chokepointHubStatusForScore(score: number): string;
export function formatProseList(items: unknown[]): string;

export function chokepointHubRow(
  entry: ChokepointHubStatic,
  reading: { score: unknown; status: unknown; congestion: unknown; aisSnapshotAvailable: unknown; asOf: string },
): ChokepointHubRow;

export function chokepointHubLiveRows(payload: unknown, statics: ChokepointHubStatic[], now?: number): ChokepointHubRow[];

export function chokepointHubFaqs(rows: ChokepointHubRow[], options?: { live?: boolean }): ChokepointHubFaq[];

export function chokepointHubItemProperties(row: ChokepointHubRow): Array<Record<string, unknown>>;

export function renderChokepointHubLiveSection(rows: ChokepointHubRow[], options?: { live?: boolean }): string;

export function renderChokepointHubSourceLine(input: {
  live?: boolean;
  asOf?: string;
  snapshotPath: string;
  registryPath: string;
  publishedLabel?: string;
}): string;

export function chokepointHubStatics(html: string, idForName: (displayName: string) => string | undefined): ChokepointHubStatic[];

export function chokepointHubHead(input: { count: number; live?: boolean; capturedAt?: string }): {
  title: string;
  description: string;
};

export function replaceChokepointHubHead(html: string, head: { title: string; description: string }): string | null;

export function replaceChokepointHubLd(
  html: string,
  rows: ChokepointHubRow[],
  faqs: ChokepointHubFaq[],
  options?: { description?: string },
): string | null;
