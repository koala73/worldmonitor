export const FEED_CHARSET_SNIFF_BYTES: number;
export function feedEncoding(bytes: Uint8Array, contentType: string | null): string;
export function isSingleByteEncoding(encoding: string): boolean;
export function decodeFeedBody(bytes: Uint8Array, contentType: string | null): string;
