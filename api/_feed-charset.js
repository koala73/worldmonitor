/** Bytes needed to read a byte-order mark or an XML prolog. */
export const FEED_CHARSET_SNIFF_BYTES = 256;

// WHATWG names of the encodings where one byte is always one character.
const SINGLE_BYTE_ENCODING = /^(?:windows-(?:125\d|874)|iso-8859-|koi8-|ibm866|macintosh|x-mac-cyrillic)/;

// One Content-Type parameter: a token name, then a quoted string (which may
// hold escaped quotes) or a bare value.
const HEADER_PARAMETER = /(?:^|[;,\s])([^\s;,="]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;,"]*))/g;

// Reads whole parameters, so `other="; charset=x"` cannot pass for a charset.
// MIMEType is not available in the Edge runtime.
function headerCharset(contentType) {
  for (const [, name, quoted, bare] of contentType.matchAll(HEADER_PARAMETER)) {
    if (name.toLowerCase() === 'charset') return (quoted?.replace(/\\(.)/g, '$1') ?? bare).replace(/^'(.*)'$/, '$1');
  }
  return undefined;
}

/**
 * The encoding a feed body declares, as a name TextDecoder accepts: the
 * byte-order mark, else the Content-Type charset, else the XML prolog's
 * encoding, else UTF-8. Folha de S.Paulo serves ISO-8859-1 with a bare
 * `text/xml`, so the prolog matters. An unknown label falls back to UTF-8.
 *
 * @param {Uint8Array} bytes
 * @param {string | null} contentType
 * @returns {string}
 */
export function feedEncoding(bytes, contentType) {
  // A byte-order mark wins over any declaration, as in browsers. UTF-16 has
  // no ASCII prolog to sniff, so without a header the BOM is the only sign.
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  let label = headerCharset(contentType ?? '');
  if (!label) {
    // The prolog is ASCII in every encoding a feed declares, so a Latin-1
    // read of the first bytes finds it without knowing the charset yet.
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, FEED_CHARSET_SNIFF_BYTES));
    label = /^\s*<\?xml[^>]*\bencoding\s*=\s*["']([\w.:-]+)["']/i.exec(head)?.[1];
  }
  if (!label) return 'utf-8';
  let encoding;
  try {
    ({ encoding } = new TextDecoder(label));
  } catch {
    return 'utf-8';
  }
  // XML opens with ASCII, so UTF-16 has a zero in its first two bytes. Without
  // one the label is wrong.
  if (encoding.startsWith('utf-16') && bytes[0] && bytes[1]) return 'utf-8';
  return encoding;
}

/**
 * @param {string} encoding
 * @returns {boolean}
 */
export function isSingleByteEncoding(encoding) {
  return SINGLE_BYTE_ENCODING.test(encoding);
}

/**
 * Decode a feed body in the charset it declares. A single-byte label on a
 * body that is valid UTF-8 is wrong: Sunny Skyz declares ISO-8859-1 and sends
 * UTF-8, and real legacy text almost never forms valid UTF-8 sequences.
 *
 * @param {Uint8Array} bytes
 * @param {string | null} contentType
 * @returns {string}
 */
export function decodeFeedBody(bytes, contentType) {
  const encoding = feedEncoding(bytes, contentType);
  if (isSingleByteEncoding(encoding)) {
    try {
      // `stream` allows a body cut at the size cap to end mid-character.
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
    } catch {
      // Not UTF-8: the declared encoding stands.
    }
  }
  return new TextDecoder(encoding).decode(bytes);
}
