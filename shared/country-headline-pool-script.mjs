// Reads the pooled country headlines only while they still match the feeds.
//
// The version is a hash of the feed keys' absolute expiry times. Every writer
// sets an expiry, so a new parse, a 304 renewal, an expired feed and a feed
// that comes back all change it. Nothing has to be added to those writers.
//
// KEYS[1] is the pool key, the rest are the feed keys in reading order.
// ARGV: 1=version the caller already holds ('' for none), 2=feed list ID.
// A stored pool is its 40-character version followed by its body.
// Returns {version}, or {version, pool} when the stored pool is current and
// the caller does not already hold it.
//
// docker/redis-rest-proxy.mjs carries a byte-identical pinned copy because it
// allowlists EVAL scripts by exact text. Keep the two copies in sync.
export const COUNTRY_HEADLINE_POOL_SCRIPT = [
  'local expiries = {ARGV[2]}',
  "for i = 2, #KEYS do expiries[i] = string.format('%.0f', redis.call('PEXPIRETIME', KEYS[i])) end",
  "local version = redis.sha1hex(table.concat(expiries, ','))",
  "if version == ARGV[1] or redis.call('GETRANGE', KEYS[1], 0, 39) ~= version then return {version} end",
  "return {version, redis.call('GET', KEYS[1])}",
].join('\n');
