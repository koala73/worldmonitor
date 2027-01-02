import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  getEntitlementFeatures,
  PLAN_PRECEDENCE,
  PRODUCT_CATALOG,
} from '../convex/config/productCatalog.ts';

const PRO_BUSINESS_KEYS = ['pro_business_monthly', 'pro_business_annual'];

describe('Pro Business catalog invariants', () => {
  it('pro_business_monthly shares tier 1 with Pro and never leaks wm_ API key issuance', () => {
    const features = getEntitlementFeatures('pro_business_monthly');
    assert.equal(features.tier, getEntitlementFeatures('pro_monthly').tier);
    assert.equal(features.apiAccess, false, 'must never leak wm_ API key issuance');
    assert.equal(features.apiRateLimit, 0);
    assert.equal(features.apiDailyAllowance, 0);
  });

  it('pro_business_annual shares the monthly feature set', () => {
    assert.equal(
      getEntitlementFeatures('pro_business_annual'),
      getEntitlementFeatures('pro_business_monthly'),
    );
  });

  it('throws on an unknown planKey (the tierGroup is not one)', () => {
    assert.throws(() => getEntitlementFeatures('pro_business'), /Unknown planKey/);
  });
});

describe('dataExport is the export enforcement field', () => {
  it('every catalog entry sets dataExport explicitly', () => {
    for (const [planKey, entry] of Object.entries(PRODUCT_CATALOG)) {
      assert.equal(
        typeof entry.features.dataExport,
        'boolean',
        `${planKey} must set dataExport explicitly`,
      );
    }
  });

  it('exportFormats agrees with dataExport and the menu capabilities it grants', () => {
    for (const [planKey, entry] of Object.entries(PRODUCT_CATALOG)) {
      const { dataExport, exportFormats } = entry.features;
      assert.deepEqual(
        exportFormats,
        dataExport ? ['csv', 'json', 'pdf'] : [],
        `${planKey} advertises the formats its dataExport flag actually grants`,
      );
    }
  });
});

describe('PLAN_PRECEDENCE invariants', () => {
  it('ranks both Pro Business variants above Pro and below API Starter', () => {
    for (const planKey of PRO_BUSINESS_KEYS) {
      const precedence = PLAN_PRECEDENCE[planKey];
      assert.equal(typeof precedence, 'number', `${planKey} needs a PLAN_PRECEDENCE entry`);
      assert.ok(
        precedence > PLAN_PRECEDENCE.pro_annual,
        `${planKey} (${precedence}) must outrank pro_annual (${PLAN_PRECEDENCE.pro_annual})`,
      );
      assert.ok(
        precedence < PLAN_PRECEDENCE.api_starter,
        `${planKey} (${precedence}) must rank below api_starter (${PLAN_PRECEDENCE.api_starter})`,
      );
    }
    assert.ok(
      PLAN_PRECEDENCE.pro_business_annual > PLAN_PRECEDENCE.pro_business_monthly,
      'the longer commitment outranks monthly at the same tier',
    );
  });

  it('covers every catalog planKey (a missing entry silently degrades to 0)', () => {
    for (const planKey of Object.keys(PRODUCT_CATALOG)) {
      assert.equal(
        typeof PLAN_PRECEDENCE[planKey],
        'number',
        `${planKey} is in PRODUCT_CATALOG but missing from PLAN_PRECEDENCE`,
      );
    }
  });
});
