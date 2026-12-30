'use strict';

const { promisify } = require('node:util');
const gzip = promisify(require('node:zlib').gzip);

// Cache only the ordered RPC slice. The publication UUID is inside the gzip
// checksum so a stale body cannot acquire a newer identity from separate meta.
// Keep the limits in sync with list-ucdp-events.ts. Never truncate to fit.
async function publishUcdpRpc({ events, candidateVersion, fetchedAt }, groupId, set) {
  try {
    const json = JSON.stringify({ groupId, events, candidateVersion: candidateVersion ?? '' });
    if (Buffer.byteLength(json) > 4 * 1024 * 1024) throw new Error('payload too large');
    const encoded = (await gzip(json)).toString('base64');
    if (encoded.length > 1024 * 1024) throw new Error('compressed payload too large');
    if (!await set('conflict:ucdp-events-rpc:v1', encoded, 86400)) throw new Error('SET failed');
    if (!await set('seed-meta:conflict:ucdp-events-rpc', { fetchedAt, recordCount: events.length, groupId }, 604800)) {
      throw new Error('seed-meta SET failed');
    }
  } catch (err) {
    console.warn('[UCDP] RPC projection write failed:', err.message);
  }
}

module.exports = { publishUcdpRpc };
