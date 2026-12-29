import { afterAll, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => ({ global: [] as string[], premium: [] as string[], access: { pro: false } }));
vi.hoisted(() => { globalThis.fetch = async input => { reads.global.push(String(input)); throw new Error('Shock scenario fixtures forbid unauthenticated reads'); }; });
vi.mock('@/services/premium-fetch', () => ({
  premiumFetch: async (input: RequestInfo | URL) => {
    reads.premium.push(String(input));
    return new Response(JSON.stringify({ products: [], limitations: [], coverageLevel: 'partial' }), { status: 200 });
  },
}));
vi.mock('@/services/panel-gating', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/panel-gating')>(),
  hasPremiumAccess: () => reads.access.pro,
}));

import { CountryDeepDivePanel } from '@/components/CountryDeepDivePanel';

afterAll(() => { expect(reads.global).toEqual([]); });

function makePanel(): CountryDeepDivePanel {
  const panel = Object.create(CountryDeepDivePanel.prototype) as CountryDeepDivePanel;
  Reflect.set(panel, 'currentCode', 'JP');
  Reflect.set(panel, 'abortController', new AbortController());
  Reflect.set(panel, 'sections', []);
  Reflect.set(panel, 'destroyIntelMemory', () => {});
  Reflect.set(panel, 'renderDefenseIndustrialBase', () => {});
  return panel;
}

function render(panel: CountryDeepDivePanel): HTMLElement {
  return (Reflect.get(panel, 'renderShockScenarioWidget') as () => HTMLElement).call(panel);
}

function widget(pro: boolean): HTMLElement {
  reads.access.pro = pro;
  return render(makePanel());
}

it('shows a free caller the PRO lock and never requests the scenario', () => {
  const el = widget(false);
  expect(el.textContent).toContain('Upgrade to PRO for energy shock scenarios');
  expect(el.querySelector('button')).toBeNull();
  expect(el.querySelector('select')).toBeNull();
  expect(reads.premium).toEqual([]);
});

it.each([[false, true], [true, false]])('swaps the open widget when access goes from pro=%s to pro=%s', (before, after) => {
  reads.access.pro = before;
  const panel = makePanel();
  const host = document.body.appendChild(document.createElement('div'));
  host.append(render(panel));
  expect(host.textContent?.includes('Upgrade to PRO')).toBe(!before);
  reads.access.pro = after;
  panel.syncCountryPremiumSectionsAccess(after);
  expect(host.textContent?.includes('Upgrade to PRO')).toBe(!after);
  expect(host.querySelector('button') !== null).toBe(after);
});

it('requests the scenario for a PRO caller through premiumFetch', async () => {
  const el = widget(true);
  expect(el.textContent).not.toContain('Upgrade to PRO');
  el.querySelector<HTMLButtonElement>('button')!.click();
  await vi.waitFor(() => expect(reads.premium).toHaveLength(1));
  expect(reads.premium[0]).toContain('/api/intelligence/v1/compute-energy-shock?country_code=JP&chokepoint_id=hormuz_strait');
});
