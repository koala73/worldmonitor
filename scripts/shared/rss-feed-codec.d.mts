export declare function encodeFeedEntry<T>(entry: T): T | { parsedAt: number; rssGzipV1: string };
export declare function decodeFeedEntry(value: unknown): unknown;
