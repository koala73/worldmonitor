// The gateway binds this after authenticating the caller. Never derive rights
// or cursor identity from client-provided tier, plan or rate-limit headers.
export interface AccessScope {
  readonly tier: number;
  readonly commercialRedistributionAllowed: boolean;
  readonly principalScope: string;
}

const access = new WeakMap<Request, AccessScope>();

export function bindIncidentAccess(request: Request, scope: AccessScope): void {
  access.set(request, scope);
}

export function resolveAccessScope(request?: Request): AccessScope {
  return (request && access.get(request)) ??
    { tier: 0, commercialRedistributionAllowed: false, principalScope: 'unbound' };
}
