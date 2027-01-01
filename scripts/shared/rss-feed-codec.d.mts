export declare function crc32(bytes: Uint8Array): number;
export declare function base64(bytes: Uint8Array): string;
export declare function encodeFeedEntry<T>(entry: T): T | { parsedAt: number; rssGzipV1: string };
export declare function decodeFeedEntry(value: unknown): unknown;
