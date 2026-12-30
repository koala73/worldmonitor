// Fenced atomic publication for one story-alias cohort.
//
// A digest build first obtains KEYS[1] with SET NX PX and passes that unique
// value as ARGV[1]. This script verifies the lease at Redis execution time
// before it writes any aliases. The check is a fencing token: an older request
// delayed past its lease cannot overwrite a newer cohort after the lock has
// expired or changed owners.
//
// KEYS[1] is the publication-lock key; KEYS[2..] are member alias keys.
// ARGV: 1=lock token, 2=canonical hash, 3=alias TTL seconds.
// Returns 1 when the complete cohort was written, 0 when the writer is stale.
//
// docker/redis-rest-proxy.mjs carries a byte-identical pinned copy because it
// allowlists EVAL scripts by exact text. Keep the two copies in sync.
export const STORY_ALIAS_PUBLISH_SCRIPT = [
  "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end",
  'for index = 2, #KEYS do',
  "  redis.call('SET', KEYS[index], ARGV[2], 'EX', ARGV[3])",
  'end',
  'return 1',
].join('\n');

// Consecutive singletons only. KEYS[1] is the lease, ARGV[1] its token.
// Each KEYS[i] has its own (possibly adopted) canonical in ARGV[i], then
// one trailing TTL. Redis does not roll back earlier writes on Lua errors.
export const STORY_ALIAS_SINGLETONS_SCRIPT = [
  'local n = #KEYS',
  "if n < 3 or n > 33 or #ARGV ~= n+1 or ARGV[1] == '' then return 0 end",
  'local ttl = ARGV[n+1]',
  "if #ttl > 9 or not ttl:match('^[1-9]%d*$') then return 0 end",
  "local prefix = KEYS[1]:match('^(.*)story:alias:publish%-lock:v1$')",
  "if not prefix or redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end",
  "local base = prefix .. 'story:alias:v1:'",
  'for i = 2, n do',
  "  if KEYS[i]:sub(1, #base) ~= base or #KEYS[i] == #base or ARGV[i] == '' then return 0 end",
  'end',
  'for i = 2, n do',
  "  redis.call('SET', KEYS[i], ARGV[i], 'EX', ttl)",
  'end',
  'return 1',
].join('\n');
