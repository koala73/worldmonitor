import { TOOL_REGISTRY, buildPublicTool } from '../../api/mcp/registry/index.ts';

// describe_tool advertises each tool's outputSchema as
// `{ type: 'object', anyOf: [<documented shape>, <projection / soft-envelope shapes>] }`
// so a strict client accepts every response kind (api/mcp/structured-content.ts).
// tools/list leaves outputSchema out (Claude Connectors Directory 250 KB limit,
// constants.ts TOOL_LIST_MAX_BYTES), so use describedPublicTool for the
// definition and documentedOutputSchema for its documented shape.
export function describedPublicTool(name) {
  const tool = TOOL_REGISTRY.find((entry) => entry.name === name);
  if (!tool) throw new Error(`${name}: not in TOOL_REGISTRY`);
  return buildPublicTool(tool, { compressDescriptions: false });
}

export function documentedOutputSchema(publicTool) {
  const schema = publicTool?.outputSchema;
  if (!schema || schema.type !== 'object' || !Array.isArray(schema.anyOf)) {
    throw new Error(`${publicTool?.name ?? 'tool'}: outputSchema is not the advertised { type: 'object', anyOf: [...] } form`);
  }
  return schema.anyOf[0];
}
