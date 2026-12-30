import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createCountryDeepDivePanelHarness } from './helpers/country-deep-dive-panel-harness.mjs';

async function settleWidgets(harness) {
  for (let i = 0; i < 25 && !harness.getWidgets().length; i++) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

it('keeps all fetched headlines while marking only the first three for summary', async () => {
  const harness = await createCountryDeepDivePanelHarness();
  try {
    const panel = harness.createPanel();
    panel.show('United States', 'US', null, {});
    const titles = ['Federal budget', 'Housing supply', 'Energy output', 'Port traffic', 'Crop forecast', 'Debt auction',
      'Factory orders', 'Defense contract', 'Election results', 'Storm warning', 'Technology exports'];
    panel.updateNews(titles.map((title, i) => ({ title, source: 'Reuters', link: `https://example.com/${i}`, pubDate: '2026-09-05T12:00:00Z' })));
    const root = harness.getPanelRoot();
    assert.equal(root.querySelectorAll('.cdp-news-item').length, 11);
    assert.equal(root.querySelectorAll('.cdp-expanded-only .cdp-news-item').length, 8);
    assert.match(root.querySelector('#cdp-section-news').textContent, /Read all 11 headlines/);
    await settleWidgets(harness);
    panel.hide();
  } finally {
    harness.cleanup();
  }
});

it('loads the scenario after premium access arrives and discards an older entitlement request', async () => {
  const harness = await createCountryDeepDivePanelHarness({ deferCostShock: true });
  try {
    const panel = harness.createPanel();
    panel.show('United States', 'US', null, {});
    panel.updateTradeExposure({ iso2: 'US', hs2: '27', primaryChokepointId: 'panama', vulnerabilityIndex: 20,
      exposures: [{ chokepointId: 'panama', chokepointName: 'Panama Canal', exposureScore: 20, coastSide: '', shockSupported: true }], fetchedAt: '' });
    assert.equal(harness.getCostShockRequests().length, 0);
    harness.setPremiumAccess(true);
    panel.syncCountryPremiumSectionsAccess(true);
    const first = harness.getCostShockRequests()[0];
    assert.equal(first.chokepoint, 'panama');
    harness.setPremiumAccess(false);
    panel.syncCountryPremiumSectionsAccess(false);
    assert.equal(first.signal.aborted, true);
    first.resolve(null);
    await Promise.resolve();
    assert.ok(harness.getPanelRoot().querySelector('#cdp-section-scenario .cdp-pro-locked'));
    harness.setPremiumAccess(true);
    panel.syncCountryPremiumSectionsAccess(true);
    panel.updateTradeExposure({ iso2: 'US', hs2: '27', primaryChokepointId: 'panama', vulnerabilityIndex: 20,
      exposures: [{ chokepointId: 'panama', chokepointName: 'Panama Canal', exposureScore: 20, coastSide: '', shockSupported: true }], fetchedAt: '' });
    harness.getCostShockRequests()[1].resolve(null);
    await Promise.resolve();
    assert.match(harness.getPanelRoot().querySelector('#cdp-section-scenario').textContent, /No cost shock scenario/);
    await settleWidgets(harness);
    panel.hide();
  } finally {
    harness.cleanup();
  }
});

it('lists cited evidence under the brief sources in summary and full views', async () => {
  const harness = await createCountryDeepDivePanelHarness();
  try {
    const panel = harness.createPanel();
    panel.show('Finland', 'FI', null, {});
    panel.updateBrief({
      code: 'FI',
      country: 'Finland',
      brief: "SITUATION NOW\nFinland's fiscal space scores 28 of 100 in the Country Resilience Index. [E2]",
      sources: [{ title: 'Finland budget talks', source: 'Yle', url: 'https://example.com/fi' }],
      evidence: [{ id: 'E2', kind: 'resilience', label: 'Fiscal space', value: '28 of 100', factText: '', asOf: '2026-09-21T00:00:00.000Z', url: '' }],
    });
    // The mini DOM keeps trusted HTML as a string, so read each footer host's markup.
    const root = harness.getPanelRoot();
    const hosts = [...root.querySelectorAll('.cdp-summary-only'), ...root.querySelectorAll('.cdp-expanded-only')]
      .map((node) => node.innerHTML)
      .filter((html) => html.includes('cdp-brief-evidence'));
    assert.equal(hosts.length >= 2, true, 'summary and expanded views each list the evidence');
    for (const html of hosts) {
      assert.match(html, /<details class="cdp-brief-sources cdp-brief-evidence">E2 Fiscal space<\/details>/);
      assert.ok(html.indexOf('Finland budget talks') < html.indexOf('cdp-brief-evidence'), 'evidence follows the sources list');
    }
    await settleWidgets(harness);
    panel.hide();
  } finally {
    harness.cleanup();
  }
});

it('clears premium trade evidence on revocation and cannot reuse it on regrant', async () => {
  const harness = await createCountryDeepDivePanelHarness({ premiumAccess: true, deferCostShock: true });
  try {
    const panel = harness.createPanel(); panel.show('United States', 'US', null, {});
    panel.updateTradeExposure({ iso2: 'US', hs2: '27', primaryChokepointId: 'panama', vulnerabilityIndex: 20,
      exposures: [{ chokepointId: 'panama', chokepointName: 'Private Panama evidence', exposureScore: 20, coastSide: '', shockSupported: true }], fetchedAt: '' });
    const root = harness.getPanelRoot();
    assert.match(root.querySelector('#cdp-section-trade').textContent, /Private Panama evidence/);
    const reads = harness.getCostShockRequests().length;
    harness.setPremiumAccess(false); panel.syncCountryPremiumSectionsAccess(false);
    assert.doesNotMatch(root.querySelector('#cdp-section-trade').textContent, /Private Panama evidence/);
    assert.match(root.querySelector('#cdp-section-trade').textContent, /PRO/);
    harness.setPremiumAccess(true); panel.syncCountryPremiumSectionsAccess(true);
    assert.equal(harness.getCostShockRequests().length, reads, 'regrant requires new authorized trade observations');
    panel.hide();
  } finally { harness.cleanup(); }
});

it('keeps topic navigation working when an outside script rewrites a section index link', async () => {
  const harness = await createCountryDeepDivePanelHarness();
  try {
    const panel = harness.createPanel();
    panel.show('Sudan', 'SD', null, {});
    const root = harness.getPanelRoot();
    const index = root.querySelector('.cdp-section-index');
    const original = index.querySelector('[data-section-link="news"]');
    // Page translators and extensions can replace nodes they rewrite. The copy
    // carries the same attribute but is not the element the brief created.
    const copy = harness.document.createElement('button');
    copy.setAttribute('data-section-link', 'news');
    index.insertBefore(copy, original);
    original.remove();
    index.querySelector('[data-section-link="trade"]').remove();

    // selectTopic runs the same applyView as the topic and mode buttons.
    panel.selectTopic('economy');
    assert.equal(root.querySelector('#cdp-section-trade').hidden, false, 'economy keeps its own sections');
    assert.equal(root.querySelector('#cdp-section-military').hidden, true, 'economy hides security sections');
    assert.equal(root.querySelector('.cdp-section-index').hidden, false);
    assert.equal(copy.hidden, true, 'the replacement link follows its hidden news card');
    panel.selectTopic('security');
    assert.equal(root.querySelector('#cdp-section-military').hidden, false);
    assert.equal(copy.hidden, false, 'the replacement link reappears with its news card');

    const reports = harness.getSentryMessages().filter(({ message }) => message === 'Country brief section index lost a link');
    assert.equal(reports.length, 1, 'one report per opened brief');
    const { extra, tags, level } = reports[0].context;
    assert.equal(level, 'warning');
    assert.equal(tags.surface, 'country-deep-dive');
    assert.deepEqual(extra.detached, ['news', 'trade']);
    assert.deepEqual(extra.unindexed, []);
    assert.equal(extra.sections, extra.links);
    await settleWidgets(harness);
    panel.hide();
  } finally {
    harness.cleanup();
  }
});
