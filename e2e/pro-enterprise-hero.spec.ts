import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

// /pro and the Enterprise view (/pro#enterprise-contact) share one prerendered
// index.html, so its unlayered hero critical CSS stays in force after React
// swaps to the Enterprise page. Keyed on `main>section:first-child`, it took
// the Enterprise hero's content column out of flow and clipped the subtitle
// and CTA below the section's overflow:hidden edge (#11560, finding 2).
//
// This drives the built bundle, like pro-pricing-anchor.spec.ts.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://pro-enterprise-hero.test';
const PRO_INDEX = 'public/pro/index.html';

async function serveBuiltPro(page: Page) {
  expect(
    existsSync(resolve(repoRoot, PRO_INDEX)),
    `${PRO_INDEX} is missing. Run \`npm run build:pro\` first.`,
  ).toBe(true);

  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    const pathname = url.pathname === '/pro' ? '/pro/index.html' : url.pathname;
    const path = resolve(repoRoot, 'public', pathname.replace(/^\//, ''));
    if (!existsSync(path)) return route.abort();
    return route.fulfill({ path });
  });
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`welcome sales link opens the published enquiry form at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    const pricing = readFileSync(resolve(repoRoot, 'public/pricing.md'), 'utf8');
    const json = pricing.match(/## Machine-Readable Summary[\s\S]*?```json\n([\s\S]*?)\n```/)?.[1];
    if (!json) throw new Error('Missing machine-readable pricing summary in public/pricing.md');
    const summary = JSON.parse(json);
    const { enquiry } = summary.plans.find((plan: { name: string }) => plan.name === 'Enterprise');
    await page.setViewportSize(viewport);
    await serveBuiltPro(page);
    await page.goto(`${ORIGIN}/pro/welcome.html`);
    await page.locator('#pricing').getByRole('link', { name: 'Talk to Sales' }).click();
    const target = new URL(enquiry.form_url);
    await expect(page).toHaveURL(ORIGIN + target.pathname + target.hash);
    const form = page.locator('#contact form');
    await expect(form.locator('input[name="name"]')).toBeInViewport();
    for (const field of [...enquiry.required_fields, ...enquiry.optional_fields]) {
      await expect(form.locator(`[name="${field}"]`)).toHaveJSProperty('required', enquiry.required_fields.includes(field));
    }
    await expect(form.locator('.cf-turnstile')).toBeAttached();
  });

  test(`Enterprise hero shows its whole subtitle and CTA at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await serveBuiltPro(page);
    await page.goto(`${ORIGIN}/pro#enterprise-contact`);

    const hero = page.locator('main > section').first();
    const subtitle = hero.locator('h2 + p');
    const cta = hero.locator('[data-umami-event-target="pro-enterprise-hero-talk"]');
    await expect(subtitle).toBeVisible();
    await expect(cta).toBeVisible();

    // Measure section and inner elements in one atomic evaluate so the 100ms
    // smooth-scroll to #contact cannot fire between two IPC round-trips (#12068).
    const { section, children } = await page.evaluate((selectors) => {
      const rect = (sel: string) => {
        const { top, bottom } = document.querySelector(sel)!.getBoundingClientRect();
        return { top, bottom };
      };
      return {
        section: rect('main > section'),
        children: selectors.map((sel) => ({ sel, ...rect(sel) })),
      };
    }, ['main > section h2 + p', 'main > section [data-umami-event-target="pro-enterprise-hero-talk"]']);
    for (const inner of children) {
      expect(inner.bottom, `${inner.sel} must end inside the hero section`).toBeLessThanOrEqual(section.bottom);
      expect(inner.top, `${inner.sel} must start inside the hero section`).toBeGreaterThanOrEqual(section.top);
    }
  });
}
