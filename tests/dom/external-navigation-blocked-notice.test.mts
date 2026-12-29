/**
 * Sentry WORLDMONITOR-1ED: a caller that must not leave the page
 * (`sameTabFallback: false`) got `'failed'` back when the browser refused the
 * new tab, and the user saw nothing happen. Safari, a PlayStation 5 browser
 * and an Electron wrapper all reported it, from the GitHub star prompt and the
 * Cmd+K headline results.
 *
 * The page now offers the same URL as a real link. Clicking an anchor is a
 * fresh user navigation, which popup blockers allow, and the dashboard stays
 * where it is until the user chooses the link.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sentry = vi.hoisted(() => ({
  messages: [] as Array<{ message: string; reason: unknown }>,
  breadcrumbs: [] as Array<{ category?: string; level?: string; data?: Record<string, unknown> }>,
}));
vi.mock('@/bootstrap/sentry-defer', () => ({
  enqueueSentryCall: (fn: (client: unknown) => void) => fn({
    captureMessage: (message: string, ctx?: { tags?: { reason?: unknown } }) => {
      sentry.messages.push({ message, reason: ctx?.tags?.reason });
    },
    addBreadcrumb: (crumb: { category?: string; level?: string; data?: Record<string, unknown> }) => {
      sentry.breadcrumbs.push(crumb);
    },
  }),
}));
vi.mock('@/services/i18n', () => ({
  t: (key: string, opts?: { host?: string }) => (opts?.host ? `${key}:${opts.host}` : key),
}));

import { openExternalUrl } from '@/services/external-navigation';

const ARTICLE = 'https://news.example.com/world/story?id=7';

let openResult: Window | null;
let assigned: string[];

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await vi.dynamicImportSettled();
}

function notice(): HTMLElement | null {
  return document.querySelector('.toast-notification');
}

beforeEach(() => {
  sentry.messages.length = 0;
  sentry.breadcrumbs.length = 0;
  openResult = null;
  assigned = [];
  vi.spyOn(window, 'open').mockImplementation(() => openResult);
  vi.spyOn(window.location, 'assign').mockImplementation((url: string | URL) => {
    assigned.push(String(url));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('a blocked new tab for a caller that stays on the page', () => {
  it('offers the URL as a link instead of doing nothing', async () => {
    const outcome = await openExternalUrl(ARTICLE, null, { sameTabFallback: false });
    await settle();

    expect(outcome).toBe('failed');
    expect(assigned).toEqual([]);
    const el = notice();
    expect(el, 'a notice must appear').not.toBeNull();
    expect(el!.textContent).toContain('components.externalNavigation.blocked');
    const link = el!.querySelector('a');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe(ARTICLE);
    expect(link!.getAttribute('target')).toBe('_blank');
    expect(link!.getAttribute('rel')?.split(/\s+/)).toContain('noopener');
    expect(link!.textContent).toBe('components.externalNavigation.openLink:news.example.com');
  });

  it('takes the notice down once the link is used', async () => {
    await openExternalUrl(ARTICLE, null, { sameTabFallback: false });
    await settle();
    const link = notice()!.querySelector('a')!;
    let connectedAtActivation: boolean | undefined;
    // Runs after the notice's own listener, where the browser would follow
    // the link: a disconnected anchor does not navigate.
    document.addEventListener('click', () => { connectedAtActivation = link.isConnected; });
    link.addEventListener('click', (e) => e.preventDefault());
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(connectedAtActivation).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(notice()).toBeNull();
  });

  it('leaves the link to the browser instead of the UTM interceptor', async () => {
    // The interceptor reroutes external `_blank` clicks through window.open,
    // which is the call that was just refused.
    const { installUtmInterceptor } = await import('@/utils/utm');
    installUtmInterceptor();
    await openExternalUrl(ARTICLE, null, { sameTabFallback: false });
    await settle();
    const link = notice()!.querySelector('a')!;
    expect(link.getAttribute('referrerpolicy')).toBe('no-referrer');
    const opensBefore = vi.mocked(window.open).mock.calls.length;
    let prevented: boolean | undefined;
    // Record, then cancel: happy-dom would otherwise follow the link over the network.
    document.addEventListener('click', (e) => { prevented = e.defaultPrevented; e.preventDefault(); });
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    expect(prevented).toBe(false);
    expect(vi.mocked(window.open).mock.calls.length).toBe(opensBefore);
  });

  it('keeps one notice when the user clicks again', async () => {
    await openExternalUrl(ARTICLE, null, { sameTabFallback: false });
    await openExternalUrl(ARTICLE, null, { sameTabFallback: false });
    await settle();
    expect(document.querySelectorAll('.toast-notification')).toHaveLength(1);
  });
});

describe('outcomes that need no notice', () => {
  it('shows nothing when the tab opened', async () => {
    openResult = { opener: null } as unknown as Window;
    expect(await openExternalUrl(ARTICLE, null, { sameTabFallback: false })).toBe('popup');
    await settle();
    expect(notice()).toBeNull();
  });

  it('shows nothing when the default same-tab fallback navigated', async () => {
    expect(await openExternalUrl(ARTICLE)).toBe('same-tab');
    await settle();
    expect(assigned).toEqual([ARTICLE]);
    expect(notice()).toBeNull();
  });

  it('never offers a URL the opener refused', async () => {
    expect(await openExternalUrl('javascript:alert(1)', null, { sameTabFallback: false })).toBe('failed');
    expect(await openExternalUrl('http://news.example.com/', null, { sameTabFallback: false })).toBe('failed');
    await settle();
    expect(notice()).toBeNull();
  });
});

describe('what a refused open reports', () => {
  it('records a blocked tab as a breadcrumb, not a warning, once the link is offered', async () => {
    // Since the link notice, a blocked tab is an expected state: in-app
    // browsers, consoles and per-site pop-up settings refuse it every time.
    await openExternalUrl(ARTICLE, null, { sameTabFallback: false });
    await settle();
    expect(sentry.messages).toEqual([]);
    expect(sentry.breadcrumbs).toHaveLength(1);
    expect(sentry.breadcrumbs[0]).toMatchObject({
      category: 'external-navigation',
      data: { reason: 'popup-blocked', origin: 'https://news.example.com' },
    });
    // The URL itself stays out of telemetry: portal session URLs are bearer-like.
    expect(JSON.stringify(sentry.breadcrumbs)).not.toContain('story?id=7');
  });

  it('still warns when the opener refuses the URL outright', async () => {
    await openExternalUrl('javascript:alert(1)', null, { sameTabFallback: false });
    expect(sentry.messages).toEqual([
      { message: '[external-navigation] open_url failed', reason: 'rejected-scheme' },
    ]);
  });

  it('still warns when even the same-tab fallback throws', async () => {
    vi.mocked(window.location.assign).mockImplementation(() => { throw new Error('refused'); });
    expect(await openExternalUrl(ARTICLE)).toBe('failed');
    expect(sentry.messages).toEqual([
      { message: '[external-navigation] open_url failed', reason: 'same-tab-assign-failed' },
    ]);
  });
});
