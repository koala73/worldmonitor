import { InternalMcpToolError, type ReaderDeps, callConvexInternalBridge } from './readouts';

export async function readGetEntitlements(
  args: Record<string, unknown>,
  deps: ReaderDeps = {},
): Promise<unknown> {
  const userId = typeof args.userId === 'string' ? args.userId.trim() : '';
  const email = typeof args.email === 'string' ? args.email.trim() : '';
  if (!userId && !email) {
    throw new InternalMcpToolError('invalid_args', 'Provide userId or email', 400);
  }
  return callConvexInternalBridge(
    '/api/internal-admin-entitlements',
    {
      ...(userId ? { userId } : {}),
      ...(email ? { email } : {}),
    },
    deps,
  );
}
