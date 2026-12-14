// HSET clears a field's expiry. Apply both in one operation so a failed
// request cannot leave unbounded content or extend another field's lifetime.
// On Redis without field expiry, the earliest deadline must win for the hash.
const WRITE_REPORTS = `
local key = KEYS[1]
for i = 1, #ARGV, 3 do
  local field, value, deadline = ARGV[i], ARGV[i+1], ARGV[i+2]
  redis.call('HSET', key, field, value)
  local result = redis.pcall('HPEXPIREAT', key, deadline, 'FIELDS', 1, field)
  if result.err then
    local fallback = redis.pcall('PEXPIREAT', key, deadline, 'LT')
    if type(fallback) == 'table' and fallback.err then
      redis.call('HDEL', key, field)
      return fallback
    end
  end
end
return 1`;

export function writeReportsCommand(key, entries) {
  return ['EVAL', WRITE_REPORTS, 1, key, ...entries.flat()];
}
