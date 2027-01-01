// The same handler as api/mcp.ts, placed in Virginia next to Redis and Convex.
// vercel.json sends an MCP request here only when it carries a credential
// header, because those calls make several sequential Redis round trips.
// Placement only: the handler authenticates every request on both entries.
export const config = { runtime: 'edge', regions: ['iad1'] };

export { default } from './mcp/handler';
