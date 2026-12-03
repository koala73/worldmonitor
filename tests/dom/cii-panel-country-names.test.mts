/**
 * The Country Instability panel names each country in the reader's language,
 * resolved from the score's ISO code, while the share story keeps the feed name.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { i18nEngine } from '@/services/i18n';
import { CIIPanel } from '@/components/CIIPanel';
import type { CachedCIIScore, CachedRiskScores } from '@/services/cached-risk-scores';
import en from '@/locales/en.json';
import fr from '@/locales/fr.json';

function useLanguage(lng: 'en' | 'fr'): void {
  if (!i18nEngine.isInitialized) i18nEngine.init({ lng, fallbackLng: 'en', resources: { en: en as Record<string, unknown> } });
  if (!i18nEngine.hasResourceBundle('fr')) i18nEngine.addResourceBundle('fr', fr, true, true);
  i18nEngine.changeLanguage(lng);
}

const score = (code: string, name: string): CachedCIIScore => ({
  code, name, score: 70, level: 'high', trend: 'stable', change24h: 0,
  components: { unrest: 1, conflict: 2, security: 3, information: 4 }, lastUpdated: null,
});

const cached = (cii: CachedCIIScore[]): CachedRiskScores => ({
  cii,
  strategicRisk: { score: 0, level: 'low', trend: 'stable', lastUpdated: null, contributors: [] } as unknown as CachedRiskScores['strategicRisk'],
  protestCount: 0, computedAt: null, cached: true, degraded: false, stale: false,
});

let panel: CIIPanel | null = null;
afterEach(() => { panel?.destroy(); panel = null; document.body.innerHTML = ''; useLanguage('en'); });

function render(): HTMLElement {
  panel = new CIIPanel();
  document.body.appendChild(panel.getElement());
  panel.renderFromCached(cached([score('DE', 'Germany'), score('CI', "Cote d'Ivoire")]));
  return panel.getElement();
}

describe('CIIPanel country names', () => {
  it('shows French names from the ISO code and keeps the feed name for sharing', () => {
    useLanguage('fr');
    const el = render();
    const names = [...el.querySelectorAll('.cii-country .cii-name')].map((n) => n.textContent);
    expect(names).toEqual([new Intl.DisplayNames(['fr'], { type: 'region' }).of('DE'), new Intl.DisplayNames(['fr'], { type: 'region' }).of('CI')]);
    expect(names).not.toContain('Germany');
    expect(el.querySelector<HTMLElement>('.cii-share-btn[data-code="DE"]')?.dataset.name).toBe('Germany');
  });

  it('keeps the feed names in English', () => {
    useLanguage('en');
    const names = [...render().querySelectorAll('.cii-country .cii-name')].map((n) => n.textContent);
    expect(names).toEqual(['Germany', "Cote d'Ivoire"]);
  });
});
