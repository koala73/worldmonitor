// Intelligence findings toggle (#11687): mount the notifications settings
// panel as a signed-in PRO account against fixture channel data, switch the
// "Intelligence findings" row on, and check the save carries the opt-in
// event type. Same direct-mount approach as notifications-free-ladder.mjs.
// The entitlement module has no setter, so the dev server's transformed
// module gets a capture-only setter appended in the browser; nothing on disk
// changes. Screenshots are TEST DATA by construction.
export default async function run({ page, base, shot, log }) {
  const fixture = {
    channels: [
      { channelType: 'telegram', verified: true, chatId: '1' },
      { channelType: 'slack', verified: true, slackChannelName: 'alerts', slackTeamName: 'Acme' },
      { channelType: 'email', verified: true, email: 'pro@worldmonitor.test' },
    ],
    alertRules: [{
      variant: 'full', enabled: true, eventTypes: [], sensitivity: 'critical',
      channels: ['telegram', 'slack', 'email'], digestMode: 'realtime', countries: [],
    }],
  };
  const saves = [];
  await page.route('**/api/notification-channels*', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(fixture) });
    }
    try { saves.push(JSON.parse(route.request().postData() ?? 'null')); } catch { /* not JSON */ }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  await page.route(/\/src\/services\/entitlements\.ts(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const body = `${await response.text()}
export function __setEntitlementStateForCapture(state) { currentState = state; setEntitlementVerificationStatus('ready'); notifyListeners(state); }`;
    return route.fulfill({ response, body });
  });

  await page.goto(`${base}/dashboard`);
  await page.waitForSelector('html[data-wm-event-handlers-ready]', { timeout: 60_000 });

  await page.evaluate(async () => {
    const ent = await import('/src/services/entitlements.ts');
    ent.__setEntitlementStateForCapture({ planKey: 'pro_monthly', features: { tier: 1 }, validUntil: Date.now() + 86_400_000 });
    const channels = await import('/src/services/notification-channels.ts');
    channels.__setNotificationChannelsClientDepsForTests({ getClerkToken: async () => 'e2e-fixture-token' });
    const m = await import('/src/services/notifications-settings.ts');
    for (const el of Array.from(document.body.children)) el.style.display = 'none';
    document.body.style.background = 'var(--bg, #0a0e1a)';
    for (const el of [document.documentElement, document.body]) {
      el.style.height = 'auto';
      el.style.minHeight = '100vh';
      el.style.overflow = 'visible';
    }
    const host = document.createElement('div');
    host.className = 'modal unified-settings-modal';
    host.style.cssText = 'position:relative;min-height:100vh;max-height:none;overflow:visible;display:flex;align-items:flex-start;justify-content:center;background:var(--bg,#0a0e1a);padding:24px 12px;';
    const inner = document.createElement('div');
    inner.className = 'unified-settings-tab-panel active';
    inner.style.cssText = 'display:block;max-width:560px;width:100%;';
    host.appendChild(inner);
    document.body.appendChild(host);
    const rendered = m.renderNotificationsSettings({ isSignedIn: true });
    inner.innerHTML = rendered.html;
    rendered.attach(inner);
  });

  const toggle = page.locator('#usFindingAlerts');
  await toggle.waitFor({ state: 'attached', timeout: 30_000 });
  if (await toggle.isDisabled()) throw new Error('Intelligence findings toggle is locked for a Pro account');
  const row = page.locator('.ai-flow-toggle-row', { has: toggle });
  await row.scrollIntoViewIfNeeded();
  await shot('findings-off', { locator: row });

  await row.locator('.ai-flow-switch').click();
  await page.waitForFunction(() => document.querySelector('#usFindingAlerts')?.checked === true);
  const deadline = Date.now() + 10_000;
  while (!saves.some((s) => JSON.stringify(s ?? '').includes('intelligence_finding')) && Date.now() < deadline) {
    await page.waitForTimeout(250);
  }
  const saved = saves.find((s) => JSON.stringify(s ?? '').includes('intelligence_finding'));
  if (!saved) throw new Error(`no save carried intelligence_finding: ${JSON.stringify(saves)}`);
  log('saved', JSON.stringify(saved));
  await shot('findings-on', { locator: row });
  await shot('findings-panel-desktop', { fullPage: true });

  await page.setViewportSize({ width: 390, height: 844 });
  await row.scrollIntoViewIfNeeded();
  await shot('findings-on-mobile');
}
