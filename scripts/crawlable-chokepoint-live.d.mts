import type { ChokepointStatusView } from './crawlable-live-tools.mjs';

export interface ChokepointPulse extends Omit<ChokepointStatusView, 'fetchedAt'> {
  navigationalWarningsAvailable: boolean;
  aisSnapshotAvailable: boolean;
  asOf: string;
}

export function chokepointPulseRecord(view: ChokepointStatusView): ChokepointPulse;

export const CHOKEPOINT_ANSWER_HEAD_ATTRIBUTE: string;

export function renderChokepointLiveSection(input: {
  chokepoint: { id: string; displayName: string };
  pulse: Partial<ChokepointPulse> | null;
  live?: boolean;
  answerHead?: boolean;
}): string;

export interface ChokepointAnswerHead {
  title: string;
  description: string;
}

export function chokepointAnswerHead(input: {
  displayName: string;
  pulse: Partial<ChokepointPulse> | null;
}): ChokepointAnswerHead | null;

export function replaceChokepointAnswerHead(
  html: string,
  head: ChokepointAnswerHead & { dateModified: string },
): string | null;

export function replaceChokepointLiveSection(html: string, section: string): string | null;
