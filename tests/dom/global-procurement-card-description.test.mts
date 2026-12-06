import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ListGlobalTendersResponse } from '@/generated/client/worldmonitor/economic/v1/service_client';

import { initTestI18n } from './helpers/i18n.mts';

vi.mock('@/services/panel-gating', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/panel-gating')>(),
  hasPremiumAccess: () => true,
}));

const { GlobalProcurementPanel } = await import('@/components/GlobalProcurementPanel');

const CONTENT_DEBOUNCE_MS = 150;

function response(description: string, availability = 'available'): ListGlobalTendersResponse {
  return {
    tenders: [{
      id: 'tender-1',
      source: 'contracts-finder',
      sourceNoticeId: 'notice-1',
      officialUrl: 'https://example.com/notice',
      title: 'Tree Works',
      description,
      status: 'active',
      categoryCodes: [],
      sectors: [],
      eligibilityRequirements: [],
      submissionUrls: [],
      participationMode: '',
    }],
    nextCursor: '',
    fetchedAt: '2026-12-04T12:00:00.000Z',
    dataAvailable: true,
    availability,
    sourceStatuses: [],
    total: 1,
    appliedFilters: [],
    countryCoverage: 'not_requested',
  };
}

beforeAll(async () => {
  await initTestI18n();
});

describe('Global procurement card description', () => {
  let panel: InstanceType<typeof GlobalProcurementPanel>;

  afterEach(() => {
    panel.destroy();
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  function render(data: ListGlobalTendersResponse): HTMLElement {
    vi.useFakeTimers();
    panel = new GlobalProcurementPanel();
    document.body.appendChild(panel.getElement());
    panel.unlockPanel();
    panel.update(data);
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS + 1);
    return panel.getElement();
  }

  it('replaces http(s) URLs in the description with short external links', () => {
    const url = 'https://londonconstructionprogramme.co.uk/services/dynamic-purchasing-systems/';
    const el = render(response(`Additional information: ${url} <b>x</b> javascript:alert(1)`));
    const desc = el.querySelector('.award-desc');
    if (!desc) throw new Error('description missing');
    const links = [...desc.querySelectorAll('a')];
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toBe(url);
    expect(links[0]!.textContent).toBe('londonconstructionprogramme.co.uk ↗');
    expect(desc.textContent).not.toContain('/services/dynamic-purchasing-systems/');
    expect(links[0]!.getAttribute('target')).toBe('_blank');
    expect(links[0]!.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(desc.querySelector('b')).toBeNull();
    expect(desc.textContent).toContain('<b>x</b> javascript:alert(1)');
  });

  it('keeps trailing sentence punctuation out of the link', () => {
    const el = render(response('See https://www.example.org/a/b. Then apply.'));
    const link = el.querySelector('.award-desc a');
    expect(link?.getAttribute('href')).toBe('https://www.example.org/a/b');
    expect(el.querySelector('.award-desc')?.textContent).toBe('See example.org ↗. Then apply.');
  });

  it('stops the text at the preview limit after a link that crosses it', () => {
    const el = render(response(`${'a'.repeat(230)} https://example.org/ ${'b'.repeat(1000)}`));
    const text = el.querySelector('.award-desc')?.textContent ?? '';
    expect(text).toBe(`${'a'.repeat(230)} example.org ↗…`);
  });

  it('keeps balanced closing brackets inside the link and strips unmatched ones', () => {
    const el = render(response('See https://example.org/tender_(2026) and (https://example.org/x).'));
    const links = [...el.querySelectorAll('.award-desc a')].map((a) => a.getAttribute('href'));
    expect(links).toEqual(['https://example.org/tender_(2026)', 'https://example.org/x']);
    expect(el.querySelector('.award-desc')?.textContent).toBe('See example.org ↗ and (example.org ↗).');
  });

  it('does not show a partial-coverage banner', () => {
    const el = render(response('Plain text', 'partial'));
    expect(el.textContent).not.toContain('Partial coverage');
    expect(el.querySelector('.economic-warning')).toBeNull();
  });
});
