/** Public, display-only links. Never copy account, referral or checkout parameters. */
export function planReviewPath(tierKey: string, billing: 'monthly' | 'annual'): string {
  return `/pro?billing=${billing}&review=${encodeURIComponent(tierKey)}`;
}
