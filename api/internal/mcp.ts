import { handleInternalMcpRequest } from '../../server/_shared/internal-mcp/handler';

export const config = { runtime: 'edge' };

export default function handler(req: Request, ctx?: { waitUntil?: (p: Promise<unknown>) => void }): Promise<Response> {
  return handleInternalMcpRequest(req, ctx);
}
