import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import mcp, { config as mcpConfig } from '../api/mcp.ts';
import nearRedis, { config as nearRedisConfig } from '../api/mcp-near-redis.ts';
import {
  MCP_CANONICAL_ENDPOINT,
  MCP_CANONICAL_ORIGIN,
  MCP_NEAR_REDIS_PATH,
  MCP_PRODUCT_PATHS,
  MCP_PRODUCTION_ALIAS_LABELS,
  isMcpAliasRequest,
  mcpCanonicalLocation,
} from '../shared/mcp-host-policy.ts';

interface Condition { type: string; key?: string; value?: string }
interface Rewrite { source: string; destination: string; has?: Condition[]; missing?: Condition[] }

const { rewrites } = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')) as { rewrites: Rewrite[] };
// `/api/mcp` is a function file, which Vercel serves before it reads rewrites.
const REWRITTEN_PATHS = MCP_PRODUCT_PATHS.filter((path) => path !== '/api/mcp');

function destinationFor(path: string, headers: Record<string, string>): string | undefined {
  const sent = new Headers(headers);
  return rewrites.find((rule) => rule.source === path && !rule.missing && (rule.has ?? []).every((item) => (
    item.type === 'header' && new RegExp(`^(?:${item.value})$`).test(sent.get(item.key ?? '') ?? '')
  )))?.destination;
}

describe('credentialed MCP calls run next to Redis', () => {
  it('serves both entries with one handler, and pins only the credentialed one', () => {
    assert.equal(nearRedis, mcp);
    assert.deepEqual(nearRedisConfig, { ...mcpConfig, regions: ['iad1'] });
    assert.equal('regions' in mcpConfig, false);
  });

  // The headers api/mcp/auth.ts resolveAuthContext reads. A miss here only
  // changes where the handler runs: it still authenticates every request.
  for (const path of REWRITTEN_PATHS) {
    it(`${path} sends each credential header to the pinned entry and the rest to the nearest region`, () => {
      assert.equal(destinationFor(path, { Authorization: 'Bearer t' }), MCP_NEAR_REDIS_PATH);
      assert.equal(destinationFor(path, { 'X-WorldMonitor-Key': 'k' }), MCP_NEAR_REDIS_PATH);
      assert.equal(destinationFor(path, { authorization: 'Bearer t', 'x-worldmonitor-key': 'k' }), MCP_NEAR_REDIS_PATH);
      assert.equal(destinationFor(path, {}), '/api/mcp');
      assert.equal(destinationFor(path, { 'Mcp-Session-Id': 's' }), '/api/mcp');
    });
  }

  it('never copies a credential into the rewritten URL', () => {
    // Vercel adds the header to the destination query (`?Authorization=$Authorization`)
    // when a `has` header has no value or its value has a named group.
    const rules = rewrites.filter((rule) => rule.destination.startsWith(MCP_NEAR_REDIS_PATH));
    assert.equal(rules.length, REWRITTEN_PATHS.length * 2);
    for (const rule of rules) {
      assert.equal(rule.destination, MCP_NEAR_REDIS_PATH);
      assert.deepEqual(rule.has?.map((item) => item.value), ['.+'], rule.source);
    }
  });

  it('does not open a second transport URL on the alias hosts', async () => {
    assert.equal(mcpCanonicalLocation(MCP_NEAR_REDIS_PATH), MCP_CANONICAL_ENDPOINT);
    assert.equal(isMcpAliasRequest(new URL(MCP_CANONICAL_ORIGIN).host, MCP_NEAR_REDIS_PATH), false);
    for (const label of MCP_PRODUCTION_ALIAS_LABELS) {
      const response = await nearRedis(new Request(`https://${label}.worldmonitor.app${MCP_NEAR_REDIS_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer invalid' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }));
      assert.equal(response.status, 410, label);
    }
  });
});
