import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCountryDeepDivePanelHarness } from './helpers/country-deep-dive-panel-harness.mjs';

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for demographics panel work');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('demographics capability country UI registration (#6437)', () => {
  it('mounts an abort-aware premium card through the canonical RPC service', async () => {
    const harness = await createCountryDeepDivePanelHarness({ premiumAccess: true });
    try {
      const panel = harness.createPanel();
      panel.show('Germany', 'DE', {
        score: 42,
        trend: 'stable',
        lastUpdated: '2026-08-18T00:00:00.000Z',
        components: { unrest: 10, conflict: 20, security: 30, information: 40 },
      }, {});

      await waitFor(() => harness.getDemographicsCalls().length === 1);
      assert.deepEqual(harness.getDemographicsCalls(), [{ countryCode: 'DE', hasSignal: true }]);
      assert.match(
        harness.getPanelRoot().textContent,
        /countryBrief\.demographicsCapability\.(title|unavailable)/,
      );
      panel.close();
    } finally {
      harness.cleanup();
    }
  });

  it('does not start a stale country request after the service chunk resolves', async () => {
    const harness = await createCountryDeepDivePanelHarness({ premiumAccess: true });
    try {
      const panel = harness.createPanel();
      const score = {
        score: 42,
        trend: 'stable',
        lastUpdated: '2026-08-18T00:00:00.000Z',
        components: { unrest: 10, conflict: 20, security: 30, information: 40 },
      };
      panel.show('Germany', 'DE', score, {});
      panel.show('France', 'FR', score, {});

      await waitFor(() => harness.getDemographicsCalls().length === 1);
      assert.deepEqual(harness.getDemographicsCalls(), [{ countryCode: 'FR', hasSignal: true }]);
      panel.close();
    } finally {
      harness.cleanup();
    }
  });

  it('does not report a failure from a read that an access re-sync superseded', async () => {
    // syncCountryPremiumSectionsAccess starts a new read without aborting the
    // old one. The new read owns the section; the old one failing afterwards
    // is not a load failure to log or send to Sentry.
    const harness = await createCountryDeepDivePanelHarness({ premiumAccess: true, demographicsMode: 'deferred' });
    try {
      const panel = harness.createPanel();
      panel.show('Germany', 'DE', null, {});
      await waitFor(() => harness.getPendingDemographics().length === 1);
      panel.syncCountryPremiumSectionsAccess(true);
      await waitFor(() => harness.getPendingDemographics().length === 2);

      harness.rejectDemographics(0);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(harness.getSentryExceptions().length, 0);

      harness.rejectDemographics(1);
      await waitFor(() => harness.getSentryExceptions().length === 1);
      panel.close();
    } finally {
      harness.cleanup();
    }
  });
});
