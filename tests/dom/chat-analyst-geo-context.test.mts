// @vitest-environment jsdom

/**
 * #12010: the panel sent no geoContext, so the server never knew which country
 * the user was looking at. It now sends the country brief open on the
 * dashboard (a map click opens that brief), and nothing when none is open.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { initTestI18n } from './helpers/i18n.mts';

vi.mock('@/utils/after-paint', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/utils/after-paint')>(),
  yieldToMain: () => Promise.resolve(),
}));
vi.mock('@/services/premium-fetch', () => ({ premiumFetch: vi.fn() }));

import { premiumFetch } from '@/services/premium-fetch';
import { ChatAnalystPanel } from '@/components/ChatAnalystPanel';

function done(): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"delta":"ok"}\ndata: {"done":true}\n'));
      controller.close();
    },
  }));
}

async function sentBody(provider?: () => string | null): Promise<Record<string, unknown>> {
  vi.mocked(premiumFetch).mockReset();
  vi.mocked(premiumFetch).mockImplementation(async () => done());
  const panel = new ChatAnalystPanel();
  if (provider) panel.setGeoContextProvider(provider);
  document.body.append(panel.getElement());
  await panel.send('How is it doing?');
  const init = vi.mocked(premiumFetch).mock.calls[0]?.[1] as RequestInit | undefined;
  panel.destroy();
  return JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
}

beforeAll(initTestI18n);

afterEach(() => {
  document.body.replaceChildren();
});

describe('ChatAnalystPanel geoContext (#12010)', () => {
  it('sends the open country brief as an ISO-2 geoContext', async () => {
    expect((await sentBody(() => 'lb')).geoContext).toBe('LB');
  });

  it('sends no geoContext when no brief is open, the code is not ISO-2, or the lookup throws', async () => {
    expect('geoContext' in await sentBody()).toBe(false);
    expect('geoContext' in await sentBody(() => null)).toBe(false);
    expect('geoContext' in await sentBody(() => 'Lebanon')).toBe(false);
    expect('geoContext' in await sentBody(() => { throw new Error('brief page gone'); })).toBe(false);
  });

  it('reads the open brief when the question is sent, not when the panel was built', async () => {
    let open: string | null = null;
    vi.mocked(premiumFetch).mockReset();
    vi.mocked(premiumFetch).mockImplementation(async () => done());
    const panel = new ChatAnalystPanel();
    panel.setGeoContextProvider(() => open);
    document.body.append(panel.getElement());
    open = 'JP';
    await panel.send('How is it doing?');
    const init = vi.mocked(premiumFetch).mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body)).geoContext).toBe('JP');
    panel.destroy();
  });
});
