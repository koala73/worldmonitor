/**
 * Contextual Pro Business & team-seat upgrade nudge for corporate-domain users
 * currently on a personal Pro plan (`pro_monthly`, `pro_monthly_mcp`,
 * `pro_annual`).
 *
 * Pure helper (no DOM or `mailchecker` dependency) so it stays testable in
 * node and lightweight inside the dashboard Settings chunk.
 */

import { extractCorporateEmailDomain } from '../../shared/free-email-domains';
import { IN_PLACE_UPGRADE_SOURCE_PLANS } from './pro-business-upgrade-copy';

export interface CorporateUpgradeNudge {
  domain: string;
}

/**
 * Returns the corporate domain nudge context when an active personal Pro owner
 * is signed in with a non-free organization email domain, or `null` otherwise.
 */
export function getCorporateUpgradeNudge(
  sub: { planKey: string; status: string } | null,
  userEmail: string | null | undefined,
): CorporateUpgradeNudge | null {
  if (sub === null || sub.status !== 'active' || !IN_PLACE_UPGRADE_SOURCE_PLANS.has(sub.planKey)) {
    return null;
  }
  const domain = extractCorporateEmailDomain(userEmail);
  return domain ? { domain } : null;
}

/** English-only Settings → Account callout copy, matching the Pro Business upgrade dialog. */
export function corporateUpgradeHeading(domain: string): string {
  return `Using World Monitor at ${domain}?`;
}

export const CORPORATE_UPGRADE_DESC =
  'Pro is a personal license for one user. Upgrade to Pro Business for commercial use, CSV/JSON/PDF export, 25 dashboards, and priority support.';

export const CORPORATE_TEAM_SEATS_PREFIX = 'Need seats for teammates?';
export const CORPORATE_TEAM_SEATS_LINK_LABEL = 'API Business (5 seats) & Enterprise →';
