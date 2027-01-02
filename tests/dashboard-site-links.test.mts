import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DASHBOARD_EXTERNAL_SITE_LINKS,
  DASHBOARD_REFERENCE_LINKS,
  DASHBOARD_SITE_ORIGIN,
  resolveDashboardSiteOrigin,
} from '../src/config/dashboard-reference-links.ts';
import { dashboardSiteLinksHtml } from '../src/utils/dashboard-site-links.ts';

describe('dashboard site links (#10461)', () => {
  it('renders every site destination into the Settings row', () => {
    const html = dashboardSiteLinksHtml(DASHBOARD_SITE_ORIGIN);
    for (const { path } of DASHBOARD_REFERENCE_LINKS) {
      assert.ok(html.includes(`href="${DASHBOARD_SITE_ORIGIN}${path}"`), `missing ${path}`);
    }
    assert.ok(html.includes(`href="${DASHBOARD_SITE_ORIGIN}/pro#pricing"`));
    for (const { href } of DASHBOARD_EXTERNAL_SITE_LINKS) {
      assert.ok(html.includes(`href="${href}"`), `missing ${href}`);
    }
    assert.match(html, /aria-label="World Monitor site"/);
  });

  it('keeps reference destinations local for self-hosted and localhost dashboards', () => {
    assert.equal(resolveDashboardSiteOrigin({ isDesktopApp: false, hostname: 'localhost' }), '');
    assert.equal(resolveDashboardSiteOrigin({ isDesktopApp: false, hostname: 'dash.example.com' }), '');
    assert.equal(
      resolveDashboardSiteOrigin({ isDesktopApp: false, hostname: 'www.worldmonitor.app' }),
      DASHBOARD_SITE_ORIGIN,
    );
    assert.equal(
      resolveDashboardSiteOrigin({ isDesktopApp: true, hostname: 'localhost' }),
      DASHBOARD_SITE_ORIGIN,
    );
    const html = dashboardSiteLinksHtml('');
    for (const { path } of DASHBOARD_REFERENCE_LINKS) {
      assert.ok(html.includes(`href="${path}"`), `self-host missing relative ${path}`);
      assert.ok(!html.includes(`href="${DASHBOARD_SITE_ORIGIN}${path}"`), `self-host must not force www for ${path}`);
    }
    assert.ok(html.includes('href="/pro#pricing"'));
  });
});
