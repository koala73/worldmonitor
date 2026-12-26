// Reads the pooled country headlines only while they still match the feeds.
//
// The version is a hash of the absolute expiry times of the feed entries and
// their country entries. Every writer sets an expiry, so a new parse, a 304
// renewal, and an entry that expires, is evicted or comes back all change it.
// Nothing has to be added to those writers.
//
// KEYS[1] is the pool key, the rest are the entry keys in reading order.
// ARGV: 1=version the caller already holds ('' for none), 2=feed list ID.
// A stored pool is its 40-character version followed by its body.
// Returns {version, entries present}, followed by the pool when the stored one is
// current and the caller does not already hold it.
//
// docker/redis-rest-proxy.mjs carries a byte-identical pinned copy because it
// allowlists EVAL scripts by exact text. Keep the two copies in sync.
export const COUNTRY_HEADLINE_POOL_SCRIPT = [
  'local expiries, present = {ARGV[2]}, 0',
  'for i = 2, #KEYS do',
  "  local expiry = redis.call('PEXPIRETIME', KEYS[i])",
  '  if expiry ~= -2 then present = present + 1 end',
  "  expiries[i] = string.format('%.0f', expiry)",
  'end',
  "local version = redis.sha1hex(table.concat(expiries, ','))",
  "if version == ARGV[1] or redis.call('GETRANGE', KEYS[1], 0, 39) ~= version then return {version, present} end",
  "return {version, present, redis.call('GET', KEYS[1])}",
].join('\n');
