import type { Command } from '@/config/commands';

export type SearchResultType =
  | 'country'
  | 'news'
  // A headline the dashboard served earlier and no longer holds (server history).
  | 'headline'
  | 'hotspot'
  | 'market'
  | 'prediction'
  | 'conflict'
  | 'base'
  | 'pipeline'
  | 'cable'
  | 'datacenter'
  | 'earthquake'
  | 'outage'
  | 'nuclear'
  | 'irradiator'
  | 'techcompany'
  | 'ailab'
  | 'startup'
  | 'techevent'
  | 'techhq'
  | 'accelerator'
  | 'exchange'
  | 'financialcenter'
  | 'centralbank'
  | 'commodityhub'
  | 'flight'
  // A realtime alert delivered to the signed-in user (ListSentAlerts).
  | 'alert';

export interface SearchResult {
  type: SearchResultType;
  id: string;
  title: string;
  subtitle?: string;
  /** Outlets carrying the story this row stands for, its own included. Set when there is more than one. */
  storySources?: string[];
  data: unknown;
}

export interface SearchableHeadlineOutlet {
  title: string;
  source: string;
  publishedAt: number;
  /** Present when this outlet is openable and not already loaded, so it can stand alone if split from a story. */
  link?: string;
  subtitle?: string;
  data?: unknown;
}

export interface SearchableSource {
  type: SearchResultType;
  items: {
    id: string;
    title: string;
    subtitle?: string;
    /** What a query matches in place of `subtitle`, when that shows text nobody searches for, such as an age. */
    matchSubtitle?: string;
    searchText?: string;
    /** Publication time (Unix ms). Newest first within a rank, and what lets copies of one story share a row. */
    publishedAt?: number;
    /** Other outlets already folded into this row by the server. */
    otherSources?: readonly string[];
    /** Full metadata for server-folded outlets so the client can revalidate or split them when leads change. */
    otherHeadlines?: readonly SearchableHeadlineOutlet[];
    /** Not a row: its outlets belong to the listed headline with this id or title. */
    joinOnly?: boolean;
    data: unknown;
  }[];
}

export interface SearchCommandMatch {
  kind: 'command';
  command: Command;
  score: number;
  title: string;
  subtitle: string;
}

export interface SearchEntityMatch {
  kind: 'result';
  result: SearchResult;
  score: number;
}

export type SearchMatch = SearchCommandMatch | SearchEntityMatch;

export function searchMatchIdentity(match: SearchMatch): string {
  if (match.kind === 'command') return JSON.stringify(['command', match.command.id]);
  const flightLayer = match.result.type === 'flight'
    ? String((match.result.data as { layer?: unknown }).layer ?? '')
    : '';
  // Indexed subtitle text (prices, probabilities, flight status) can update
  // without changing the logical target. Keep it out of the identity so an
  // opener can resolve and dispatch the fresh payload after a benign refresh.
  return JSON.stringify([
    'result',
    match.result.type,
    match.result.id,
    match.result.title,
    flightLayer,
  ]);
}
