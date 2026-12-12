import assert from 'node:assert/strict';
import { it } from 'node:test';
import { CHATGPT_TOOL_LIST_RESPONSE, TOOL_LIST_RESPONSE, TOOL_REGISTRY } from '../api/mcp/registry/index.ts';

const name = 'get_stock_research';

it('omits stock research from discovery while keeping market quotes', async () => {
  for (const tools of [TOOL_LIST_RESPONSE, CHATGPT_TOOL_LIST_RESPONSE]) {
    assert.equal(tools.some(tool => tool.name === name), false);
    assert.ok(tools.some(tool => tool.name === 'get_market_data'));
  }
  const describe = TOOL_REGISTRY.find(tool => tool.name === 'describe_tool');
  const result = await describe._execute({ tool_name: name });
  assert.equal(result.error, 'unknown_tool');
  assert.ok(!result.available.includes(name));
});
