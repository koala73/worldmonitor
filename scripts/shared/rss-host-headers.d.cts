export const RSS_BROWSER_UA: string;
export const RSS_HOST_EXTRA_HEADERS: ReadonlyMap<string, Readonly<Record<string, string>>>;
export function rssHostExtraHeaders(hostname: string): Readonly<Record<string, string>>;
