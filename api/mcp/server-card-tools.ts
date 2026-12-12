import { TOOL_CATEGORY_BY_NAME } from './domains';
import { TOOL_LIST_RESPONSE } from './registry/index';

/**
 * The server card's `tools` list: one public preview per registry tool.
 *
 * scripts/generate-public-product-facts.mjs writes it into
 * public/.well-known/mcp/server-card.json, and api/mcp/handler.ts rebuilds the
 * card from the same projection, so the bundle does not carry a second copy of
 * every tool description.
 *
 * A tool with no category gets no `worldmonitor/category` key. The generator
 * rejects that state, which fails the deploy build (prebuild:full runs
 * product:facts) and tests/mcp-domains.test.mjs. Leaving the key out keeps a
 * discovery request from throwing if the mismatch reaches a runtime anyway.
 */
export function serverCardTools(
  categories: Readonly<Record<string, string>> = TOOL_CATEGORY_BY_NAME,
) {
  return TOOL_LIST_RESPONSE.map((tool) => ({
    name: tool.name,
    description: tool.description,
    _meta: {
      ...(tool._meta.ui ? { ui: { ...tool._meta.ui } } : {}),
      'worldmonitor/access': tool._meta['worldmonitor/access'],
      ...(categories[tool.name] ? { 'worldmonitor/category': categories[tool.name] } : {}),
    },
  }));
}
