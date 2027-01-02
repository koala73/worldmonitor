import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  getEntitlementFeatures,
  PRODUCT_CATALOG,
} from '../convex/config/productCatalog.ts';

describe('product catalog allowance invariants', () => {
  it('every catalog entry sets apiDailyAllowance explicitly as a non-negative finite number', () => {
    for (const [planKey, entry] of Object.entries(PRODUCT_CATALOG)) {
      assert.equal(
        typeof entry.features.apiDailyAllowance,
        'number',
        `${planKey} must set apiDailyAllowance explicitly`,
      );
      assert.ok(
        Number.isFinite(entry.features.apiDailyAllowance) && entry.features.apiDailyAllowance >= 0,
        `${planKey} apiDailyAllowance must be finite and non-negative`,
      );
    }
  });

  it('plans without apiAccess have zero apiDailyAllowance', () => {
    for (const [planKey, entry] of Object.entries(PRODUCT_CATALOG)) {
      if (!entry.features.apiAccess) {
        assert.equal(
          getEntitlementFeatures(planKey).apiDailyAllowance,
          0,
          `${planKey} has apiAccess=false so apiDailyAllowance must be 0`,
        );
      }
    }
  });

  it('sets dashboardAiCallsPerDay explicitly for every catalog entry', () => {
    for (const [planKey, entry] of Object.entries(PRODUCT_CATALOG)) {
      const limit = entry.features.planLimits?.dashboardAiCallsPerDay;
      assert.ok(
        typeof limit === 'number' || limit === null,
        `${planKey} must set dashboardAiCallsPerDay explicitly`,
      );
    }
  });
});
