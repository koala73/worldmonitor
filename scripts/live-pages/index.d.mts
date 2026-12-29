export interface LiveTopicPage {
  readonly slug: string;
  readonly path: string;
  readonly statusPath: string;
  readonly h1: string;
  readonly description: string;
  readonly publishedDescription?: string;
  record(payload: unknown, now?: number): object;
  headerCopy?(reading: object | null, options: { live: boolean }): { eyebrow: string; lede: string };
  liveMeta?(reading: object | null): { title: string; description: string } | null;
  renderSection(reading: object | null, options: { live: boolean }): string;
  renderFigure?(tools: { worldMapSvg(options: { label: string; className?: string }): string }): string;
  /** Script source the page builder inlines after the body, outside the live section. */
  readonly script?: string;
}

export const LIVE_TOPIC_PAGES: readonly LiveTopicPage[];
export function liveTopicPageForPath(pathname: string): LiveTopicPage | null;
export function liveTopicRpcPath(page: LiveTopicPage): string;
export function liveTopicReading(page: LiveTopicPage, payload: unknown, now?: number): object | null;
