import { describe, it, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Product-analytics opt-out vs the collector transport queue. Umami writes are
 * serialized: while one request is in flight, later writes wait in the
 * transport's own queue. Opting out stops new calls upstream, but writes that
 * were already queued must not reach the network afterwards, whether the
 * queue drains normally or is flushed on unload.
 */

const UMAMI_SEND_URL = 'https://abacus.worldmonitor.app/api/send';

type WindowLifecycleHandler = (event?: { persisted?: boolean }) => void;
const windowListeners: Record<string, WindowLifecycleHandler[]> = {};
const storage = new Map<string, string>();
let underlyingFetch: typeof fetch = () => Promise.reject(new TypeError('no fetch stub installed'));

before(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => underlyingFetch(input, init),
      addEventListener: (type: string, handler: WindowLifecycleHandler) => {
        (windowListeners[type] ??= []).push(handler);
      },
      removeEventListener: () => {},
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    },
  });
});

const {
  configureCollectorTransport,
  installCollectorFetchGate,
  resetCollectorTransportForTesting,
  _setCollectorSentryEnqueueForTesting,
  _setCollectorHealthReporterForTesting,
} = await import('../src/services/analytics-collector-transport.ts');
const { ANALYTICS_OPT_OUT_KEY } = await import('../src/utils/analytics-opt-out.ts');

function collectorEventInit(name: string): RequestInit {
  return { method: 'POST', body: JSON.stringify({ type: 'event', payload: { name } }) };
}

function collectorResponse(): Response {
  const body = JSON.stringify({ cache: 'cache-id', sessionId: 'session-id', visitId: 'visit-id' });
  return {
    ok: true,
    status: 200,
    json: async () => ({}),
    text: async () => body,
    clone: () => collectorResponse(),
  } as Response;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

describe('collector transport after a product-analytics opt-out', () => {
  let sent: string[];
  let releaseFirst: () => void;

  beforeEach(() => {
    storage.clear();
    for (const key of Object.keys(windowListeners)) delete windowListeners[key];
    resetCollectorTransportForTesting();
    configureCollectorTransport({ endpoint: UMAMI_SEND_URL, isCriticalEvent: () => false, onOutcome: () => {} });
    _setCollectorSentryEnqueueForTesting(() => {});
    _setCollectorHealthReporterForTesting(() => {});
    sent = [];
    underlyingFetch = (_input, init) => {
      sent.push(String(init?.body));
      if (sent.length === 1) {
        return new Promise<Response>((resolve) => { releaseFirst = () => resolve(collectorResponse()); });
      }
      return Promise.resolve(collectorResponse());
    };
    assert.equal(installCollectorFetchGate(), true);
  });

  after(() => resetCollectorTransportForTesting());

  it('drops writes that were queued behind an in-flight request', async () => {
    void window.fetch(UMAMI_SEND_URL, collectorEventInit('first')).catch(() => {});
    const queued = [
      window.fetch(UMAMI_SEND_URL, collectorEventInit('queued-1')),
      window.fetch(UMAMI_SEND_URL, collectorEventInit('queued-2')),
    ];
    await settle();
    assert.equal(sent.length, 1);

    storage.set(ANALYTICS_OPT_OUT_KEY, '1');
    releaseFirst();
    const outcomes = await Promise.allSettled(queued);
    await settle();

    assert.equal(sent.length, 1, `queued writes reached the network: ${sent.slice(1).join(', ')}`);
    for (const outcome of outcomes) assert.equal(outcome.status, 'rejected');
  });

  it('does not flush queued writes on unload once opted out', async () => {
    const first = window.fetch(UMAMI_SEND_URL, collectorEventInit('first')).catch(() => {});
    void window.fetch(UMAMI_SEND_URL, collectorEventInit('queued-1')).catch(() => {});
    try {
      await settle();
      storage.set(ANALYTICS_OPT_OUT_KEY, '1');

      for (const handler of windowListeners.pagehide ?? []) handler({ persisted: false });
      await settle();

      assert.equal(sent.length, 1, `unload flush sent: ${sent.slice(1).join(', ')}`);
    } finally {
      // Settle the held request so its delivery deadline timer does not outlive the test.
      releaseFirst();
      await first;
    }
  });
});
