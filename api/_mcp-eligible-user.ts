// The one writer of the durable MCP offer-eligibility marker. The MCP
// dispatcher (api/mcp) and the first-party grant mint (api/internal) both use
// it, so the key shape, TTL and timeout cannot drift between them.
import { MCP_ELIGIBLE_USER_TTL_SECONDS, mcpEligibleUserKey } from '../shared/mcp-attribution';
import { redisPipeline as rawRedisPipeline } from './_upstash-json.js';

const MCP_ELIGIBLE_USER_WRITE_TIMEOUT_MS = 400;

/**
 * Best-effort unprefixed Redis write (`mcp:eligible-user:<userId>`, 30d TTL)
 * with a bounded 400ms timeout so warm `/mcp-upgrade` clicks never race
 * background `waitUntil` flushes and Redis hiccups never stall the caller.
 */
export async function markMcpEligibleUserInRedis(userId: string): Promise<void> {
  if (!userId || !process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) return;
  try {
    await rawRedisPipeline(
      [['SET', mcpEligibleUserKey(userId), '1', 'EX', String(MCP_ELIGIBLE_USER_TTL_SECONDS)]],
      MCP_ELIGIBLE_USER_WRITE_TIMEOUT_MS,
      true,
    );
  } catch {
    // Best-effort eligibility hint only.
  }
}
