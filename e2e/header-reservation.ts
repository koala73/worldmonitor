import { expect, type Page } from '@playwright/test';

export const HEADER_AUTH_SLOT_WIDTH = 200;

type Box = {
  height: number;
  width: number;
  x: number;
  y: number;
};

const waitForLayoutFrame = async (page: Page): Promise<void> => {
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
};

const expectBoxesToMatch = (actual: Box, expected: Box, message: string): void => {
  expect(Math.abs(actual.x - expected.x), `${message} x`).toBeLessThanOrEqual(1);
  expect(Math.abs(actual.y - expected.y), `${message} y`).toBeLessThanOrEqual(1);
  expect(Math.abs(actual.width - expected.width), `${message} width`).toBeLessThanOrEqual(1);
  expect(Math.abs(actual.height - expected.height), `${message} height`).toBeLessThanOrEqual(1);
};

export const assertSignedOutAuthHydrationKeepsHeaderStable = async (page: Page): Promise<void> => {
  await page.locator('.header').waitFor();
  const result = await page.evaluate(() => {
    const header = document.querySelector<HTMLElement>('.header');
    const authMount = document.getElementById('authWidgetMount');
    if (!header || !authMount) {
      throw new Error('missing header auth reservation elements');
    }

    const rectOf = (element: Element): Box => {
      const rect = element.getBoundingClientRect();
      return {
        height: rect.height,
        width: rect.width,
        x: rect.x,
        y: rect.y,
      };
    };

    const beforeHeaderBox = rectOf(header);
    const beforeAuthMountBox = rectOf(authMount);
    const pendingSkeletonCount = authMount.querySelectorAll('.auth-header-skeleton').length;

    const widget = document.createElement('div');
    widget.className = 'auth-header-widget';

    const freeReason = document.createElement('span');
    freeReason.className = 'auth-free-reason';
    freeReason.textContent = 'Free: save your layout, follow countries, get alerts';
    widget.appendChild(freeReason);

    const signInButton = document.createElement('button');
    signInButton.className = 'auth-signin-btn';
    signInButton.type = 'button';
    signInButton.textContent = 'Sign In';
    widget.appendChild(signInButton);

    authMount.replaceChildren(widget);

    return {
      beforeAuthMountBox,
      beforeHeaderBox,
      pendingSkeletonCount,
    };
  });

  await waitForLayoutFrame(page);

  const hydrated = await page.evaluate(() => {
    const header = document.querySelector<HTMLElement>('.header');
    const authMount = document.getElementById('authWidgetMount');
    const widget = authMount?.querySelector<HTMLElement>('.auth-header-widget');
    if (!header || !authMount || !widget) {
      throw new Error('missing hydrated header auth elements');
    }

    const rectOf = (element: Element): Box => {
      const rect = element.getBoundingClientRect();
      return {
        height: rect.height,
        width: rect.width,
        x: rect.x,
        y: rect.y,
      };
    };

    return {
      afterAuthMountBox: rectOf(authMount),
      afterHeaderBox: rectOf(header),
      hydratedWidgetBox: rectOf(widget),
      authMountMinWidth: getComputedStyle(authMount).minWidth,
      hasCreateAccount: Boolean(widget.querySelector('.auth-signup-link')),
      hasFreeReason: Boolean(widget.querySelector('.auth-free-reason')),
      signInCount: widget.querySelectorAll('.auth-signin-btn').length,
    };
  });

  expect(hydrated.authMountMinWidth).toBe('72px');
  expect(result.beforeAuthMountBox.width).toBeGreaterThanOrEqual(72);
  expect(result.beforeAuthMountBox.width).toBeLessThanOrEqual(HEADER_AUTH_SLOT_WIDTH + 1);
  expect(hydrated.afterAuthMountBox.width).toBeGreaterThanOrEqual(72);
  expect(hydrated.afterAuthMountBox.width).toBeLessThanOrEqual(HEADER_AUTH_SLOT_WIDTH + 1);
  expect(hydrated.hydratedWidgetBox.width).toBeGreaterThan(70);
  expect(hydrated.hydratedWidgetBox.width).toBeLessThanOrEqual(HEADER_AUTH_SLOT_WIDTH + 1);
  expect(hydrated.hasCreateAccount).toBe(false);
  expect(hydrated.hasFreeReason).toBe(true);
  expect(hydrated.signInCount).toBe(1);
  if (result.pendingSkeletonCount > 0) {
    expect(result.pendingSkeletonCount).toBe(2);
  }
  expectBoxesToMatch(hydrated.afterAuthMountBox, result.beforeAuthMountBox, 'auth mount');
  expectBoxesToMatch(hydrated.afterHeaderBox, result.beforeHeaderBox, 'header');
};

const PHONE_SWEEP_WIDTHS = [320, 360, 390, 480] as const;

export const assertPhoneHeaderAuthStaysInViewport = async (page: Page): Promise<void> => {
  const originalViewport = page.viewportSize();
  try {
    await page.evaluate(() => {
      const authMount = document.getElementById('authWidgetMount');
      if (!authMount) throw new Error('missing #authWidgetMount');

      const widget = document.createElement('div');
      widget.className = 'auth-header-widget';

      const freeReason = document.createElement('span');
      freeReason.className = 'auth-free-reason';
      freeReason.textContent = 'Free: save your layout, follow countries, get alerts';
      widget.appendChild(freeReason);

      const signInButton = document.createElement('button');
      signInButton.className = 'auth-signin-btn';
      signInButton.type = 'button';
      signInButton.textContent = 'Sign In';
      widget.appendChild(signInButton);

      authMount.replaceChildren(widget);
    });

    for (const width of PHONE_SWEEP_WIDTHS) {
      await page.setViewportSize({ width, height: 844 });
      await waitForLayoutFrame(page);

      const layout = await page.evaluate(() => {
        const rectOf = (el: Element | null) => {
          if (!el) return null;
          const rect = el.getBoundingClientRect();
          return {
            height: rect.height,
            left: rect.left,
            right: rect.right,
            width: rect.width,
          };
        };
        const authMount = document.getElementById('authWidgetMount');
        return {
          authMount: rectOf(authMount),
          headerLeft: rectOf(document.querySelector('.header-left')),
          headerRight: rectOf(document.querySelector('.header-right')),
          logoMobile: rectOf(document.querySelector('.logo-mobile')),
          mobileSearch: rectOf(document.getElementById('mobileSearchBtn')),
          scrollWidth: document.documentElement.scrollWidth,
          signInBtn: rectOf(authMount?.querySelector('.auth-signin-btn') ?? null),
          viewport: window.innerWidth,
        };
      });

      expect(layout.scrollWidth, `signed-out @ ${width}px scrollWidth`).toBeLessThanOrEqual(layout.viewport);
      expect(layout.authMount, `signed-out @ ${width}px authMount`).not.toBeNull();
      expect(layout.signInBtn, `signed-out @ ${width}px signInBtn`).not.toBeNull();
      expect(layout.logoMobile, `signed-out @ ${width}px logoMobile`).not.toBeNull();
      expect(layout.mobileSearch, `signed-out @ ${width}px mobileSearch`).not.toBeNull();
      expect(layout.headerLeft, `signed-out @ ${width}px headerLeft`).not.toBeNull();
      expect(layout.headerRight, `signed-out @ ${width}px headerRight`).not.toBeNull();

      expect(layout.authMount!.width, `signed-out @ ${width}px authMount width`).toBeGreaterThanOrEqual(72);
      expect(layout.authMount!.right, `signed-out @ ${width}px authMount right`).toBeLessThanOrEqual(layout.viewport + 1);
      expect(layout.signInBtn!.width, `signed-out @ ${width}px signInBtn width`).toBeGreaterThanOrEqual(72);
      expect(layout.signInBtn!.height, `signed-out @ ${width}px signInBtn height`).toBeGreaterThanOrEqual(30);
      expect(layout.signInBtn!.height, `signed-out @ ${width}px signInBtn height`).toBeLessThanOrEqual(34);
      expect(layout.signInBtn!.left, `signed-out @ ${width}px signInBtn left`).toBeGreaterThanOrEqual(0);
      expect(layout.signInBtn!.right, `signed-out @ ${width}px signInBtn right`).toBeLessThanOrEqual(layout.viewport + 1);
      expect(layout.headerLeft!.right, `signed-out @ ${width}px header overlap`).toBeLessThanOrEqual(layout.headerRight!.left + 1);
      expect(layout.logoMobile!.width, `signed-out @ ${width}px logoMobile width`).toBeGreaterThan(0);
      expect(layout.mobileSearch!.width, `signed-out @ ${width}px mobileSearch width`).toBeGreaterThanOrEqual(28);
      expect(layout.logoMobile!.right, `signed-out @ ${width}px logo/search overlap`).toBeLessThanOrEqual(layout.mobileSearch!.left + 1);
    }

    await page.evaluate(() => {
      const authMount = document.getElementById('authWidgetMount');
      if (!authMount) throw new Error('missing #authWidgetMount');

      const pending = document.createElement('div');
      pending.className = 'auth-header-widget auth-header-widget-pending';
      pending.setAttribute('aria-busy', 'true');

      const reasonSkeleton = document.createElement('span');
      reasonSkeleton.className = 'auth-header-skeleton auth-header-skeleton-reason';
      pending.appendChild(reasonSkeleton);

      const signInSkeleton = document.createElement('span');
      signInSkeleton.className = 'auth-header-skeleton auth-header-skeleton-signin';
      pending.appendChild(signInSkeleton);

      authMount.replaceChildren(pending);
    });

    for (const width of [320, 390] as const) {
      await page.setViewportSize({ width, height: 844 });
      await waitForLayoutFrame(page);

      const pendingLayout = await page.evaluate(() => {
        const authMount = document.getElementById('authWidgetMount');
        const skeleton = authMount?.querySelector('.auth-header-skeleton-signin');
        const mountRect = authMount?.getBoundingClientRect();
        const skeletonRect = skeleton?.getBoundingClientRect();
        return {
          mountRight: mountRect?.right ?? 0,
          mountWidth: mountRect?.width ?? 0,
          scrollWidth: document.documentElement.scrollWidth,
          skeletonHeight: skeletonRect?.height ?? 0,
          skeletonRight: skeletonRect?.right ?? 0,
          skeletonWidth: skeletonRect?.width ?? 0,
          viewport: window.innerWidth,
        };
      });

      expect(pendingLayout.scrollWidth, `pending @ ${width}px scrollWidth`).toBeLessThanOrEqual(pendingLayout.viewport);
      expect(pendingLayout.mountWidth, `pending @ ${width}px mount width`).toBeGreaterThanOrEqual(72);
      expect(pendingLayout.mountRight, `pending @ ${width}px mount right`).toBeLessThanOrEqual(pendingLayout.viewport + 1);
      expect(pendingLayout.skeletonWidth, `pending @ ${width}px skeleton width`).toBeGreaterThanOrEqual(70);
      expect(pendingLayout.skeletonHeight, `pending @ ${width}px skeleton height`).toBeGreaterThanOrEqual(30);
      expect(pendingLayout.skeletonHeight, `pending @ ${width}px skeleton height`).toBeLessThanOrEqual(34);
      expect(pendingLayout.skeletonRight, `pending @ ${width}px skeleton right`).toBeLessThanOrEqual(pendingLayout.viewport + 1);
    }
  } finally {
    if (originalViewport) {
      await page.setViewportSize(originalViewport);
    }
  }
};
