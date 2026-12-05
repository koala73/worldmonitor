import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  FREE_EMAIL_DOMAINS,
  extractCorporateEmailDomain,
  extractEmailDomain,
} from '../shared/free-email-domains.ts';
import {
  corporateUpgradeHeading,
  getCorporateUpgradeNudge,
} from '../src/services/corporate-domain-nudge.ts';

describe('shared/free-email-domains', () => {
  it('extracts lowercased domain from well-formed emails and rejects malformed input', () => {
    assert.equal(extractEmailDomain('Analyst@Acme-Intel.COM '), 'acme-intel.com');
    assert.equal(extractEmailDomain(''), null);
    assert.equal(extractEmailDomain('no-at-sign'), null);
    assert.equal(extractEmailDomain('@acme.com'), null);
    assert.equal(extractEmailDomain('a@b@c.com'), null);
    assert.equal(extractEmailDomain('a@acme .com'), null);
  });

  it('returns corporate domain only for non-free, non-reserved external domains', () => {
    assert.equal(extractCorporateEmailDomain('analyst@acme-intel.com'), 'acme-intel.com');
    assert.equal(extractCorporateEmailDomain('analyst@testing-corp.com'), 'testing-corp.com');
    assert.equal(extractCorporateEmailDomain('USER@Sub.DefenseCorp.co.uk'), 'sub.defensecorp.co.uk');
    assert.equal(extractCorporateEmailDomain('user@gmail.com'), null);
    assert.equal(extractCorporateEmailDomain('user@PROTON.ME'), null);
    assert.equal(extractCorporateEmailDomain('user@example.com'), null);
    assert.equal(extractCorporateEmailDomain('user@dept.example.com'), null);
    assert.equal(extractCorporateEmailDomain('user@acme.test'), null);
    assert.equal(extractCorporateEmailDomain('user@dev.localhost'), null);
    assert.equal(extractCorporateEmailDomain('user@corp.invalid'), null);
    assert.equal(extractCorporateEmailDomain('user@worldmonitor.app'), null);
    assert.equal(extractCorporateEmailDomain('user@finance.worldmonitor.app'), null);
    assert.equal(extractCorporateEmailDomain('user@localhost'), null);
    assert.equal(extractCorporateEmailDomain('user@.acme.com'), null);
    assert.equal(extractCorporateEmailDomain('user@acme..com'), null);
    assert.equal(extractCorporateEmailDomain(null), null);
    assert.ok(FREE_EMAIL_DOMAINS.has('gmail.com'));
  });
});

describe('getCorporateUpgradeNudge', () => {
  it('returns domain only for active personal Pro plans on a corporate domain', () => {
    assert.deepEqual(
      getCorporateUpgradeNudge({ planKey: 'pro_monthly', status: 'active' }, 'analyst@acme.com'),
      { domain: 'acme.com' },
    );
    assert.deepEqual(
      getCorporateUpgradeNudge({ planKey: 'pro_monthly_mcp', status: 'active' }, 'analyst@acme.com'),
      { domain: 'acme.com' },
    );
    assert.deepEqual(
      getCorporateUpgradeNudge({ planKey: 'pro_annual', status: 'active' }, 'analyst@acme.com'),
      { domain: 'acme.com' },
    );
    assert.equal(corporateUpgradeHeading('acme.com'), 'Using World Monitor at acme.com?');
  });

  it('returns null for free domains, non-personal plans, and non-active statuses', () => {
    assert.equal(getCorporateUpgradeNudge({ planKey: 'pro_monthly', status: 'active' }, 'a@gmail.com'), null);
    assert.equal(getCorporateUpgradeNudge({ planKey: 'pro_monthly', status: 'on_hold' }, 'a@acme.com'), null);
    assert.equal(getCorporateUpgradeNudge({ planKey: 'pro_annual', status: 'cancelled' }, 'a@acme.com'), null);
    assert.equal(getCorporateUpgradeNudge({ planKey: 'pro_business_monthly', status: 'active' }, 'a@acme.com'), null);
    assert.equal(getCorporateUpgradeNudge({ planKey: 'api_business_monthly', status: 'active' }, 'a@acme.com'), null);
    assert.equal(getCorporateUpgradeNudge({ planKey: 'enterprise', status: 'active' }, 'a@acme.com'), null);
    assert.equal(getCorporateUpgradeNudge(null, 'a@acme.com'), null);
  });
});
