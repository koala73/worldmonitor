// Globe (3D) Data Centers marks are CSS circles inside a 20 px flex hit target. A campus larger than
// that (Meta Hyperion, 25 px) must stay round, not shrink to 20 px wide. Run headed (WM_VERIFY_HEADED=1).
import { seedProfile, waitForBoot, waitForMap } from './_profile.mjs';
export default async function ({ page, base, shot, log }) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await seedProfile(page);
  await page.goto(`${base}/dashboard?layers=datacenters&lat=32&lon=-92&zoom=3`, { waitUntil: 'domcontentloaded' });
  await waitForBoot(page);
  await waitForMap(page);
  await page.getByRole('button', { name: /^3D$/ }).first().click();
  const marker = page.locator('[title^="Meta Hyperion"]').first();
  await marker.waitFor({ timeout: 30000 });
  await page.waitForTimeout(1500);
  const box = await marker.evaluate((el) => {
    const dot = el.firstElementChild.firstElementChild;
    const r = dot.getBoundingClientRect();
    return { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, style: dot.getAttribute('style') };
  });
  log('hyperion globe dot', box);
  await shot('globe');
  // The intended diameter is the inline width (the shared power scale); Hyperion's is larger than the 20 px target.
  const intended = parseFloat(/width:\s*([\d.]+)px/.exec(box.style ?? '')?.[1] ?? 'NaN');
  if (!(intended > 20)) throw new Error(`Hyperion's intended diameter is ${intended}px, expected more than the 20 px hit target`);
  if (Math.abs(box.w - intended) > 0.5 || Math.abs(box.h - intended) > 0.5) throw new Error(`dot is ${box.w}x${box.h}, expected ${intended}x${intended}`);
  if (Math.abs(box.w - box.h) > 0.5) throw new Error(`dot is ${box.w}x${box.h}, not a circle`);
}
